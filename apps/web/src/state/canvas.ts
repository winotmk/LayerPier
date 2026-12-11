import { create } from 'zustand';
import type {
  CommandResult,
  CommandType,
  EdgeDTO,
  JobDTO,
  Lease,
  NodeDTO,
  NodeStatus,
  PresenceUser,
  ProjectEvent,
  ProjectRole,
  SessionUser,
  VersionDTO
} from '@aiw/contracts';
import { computeNodeStatuses, validateConnect, type StatusModel } from '@aiw/domain';
import { api, ApiError } from '../lib/api';
import { tabId, uuid } from '../lib/ids';
import { applyChanges, mergeGraph, type Change, type GraphState } from './graph';
import type { ConflictState, DraftState, PendingCommand, SaveState, UndoEntry } from './types';

/** 服务端快照：契约之外的 statuses 与 leases 由服务端附带。 */
export interface ProjectSnapshot {
  projectId: string;
  title?: string;
  headSeq: number;
  nodes: NodeDTO[];
  edges: EdgeDTO[];
  versions: VersionDTO[];
  jobs: JobDTO[];
  role: ProjectRole;
  archived: boolean;
  protocolVersion: number;
  statuses?: NodeStatus[];
  leases?: Lease[];
}

interface EnqueueOptions {
  expectedRevs?: Record<string, number>;
  leaseId?: string;
  label?: string;
  undo?: UndoEntry;
  localVersion?: VersionDTO;
  draftToken?: number;
}

export interface CanvasState {
  projectId: string | null;
  title: string;
  ownerId: string | null;
  role: ProjectRole;
  archived: boolean;
  nodes: NodeDTO[];
  edges: EdgeDTO[];
  versions: VersionDTO[];
  jobs: JobDTO[];
  headSeq: number;
  pending: PendingCommand[];
  drafts: Record<string, DraftState & { updatedAt: number }>;
  selection: string[];
  /** 选中节点时需要高亮的上下游节点 ID。 */
  highlight: string[];
  /** 本地拖动预览：命令确认前的临时位置。 */
  dragPositions: Record<string, { x: number; y: number }>;
  saveState: SaveState;
  saveMessage: string | null;
  conflict: ConflictState | null;
  presence: PresenceUser[];
  leases: Record<string, Lease>;
  myLeaseId: string | null;
  myLeaseNodes: string[];
  online: boolean;
  connected: boolean;
  undoStack: UndoEntry[];
  redoStack: UndoEntry[];
  loaded: boolean;
  serverStatuses: NodeStatus[];
  me: SessionUser | null;
  statuses: Record<string, NodeStatus>;
  models: Map<string, StatusModel>;
  /** 显示图：已确认图叠加待确认命令与本地草稿。 */
  display: GraphState;

  setIdentity: (user: SessionUser | null) => void;
  setModels: (models: Map<string, StatusModel>) => void;
  recomputeStatuses: () => void;
  setOnline: (online: boolean) => void;
  setConnected: (connected: boolean) => void;
  loadSnapshot: (snapshot: ProjectSnapshot, title: string, ownerId: string | null) => void;
  setTitle: (title: string) => void;
  setJobs: (jobs: JobDTO[]) => void;
  setPresence: (users: PresenceUser[]) => void;
  setLease: (lease: Lease | null, nodeId: string) => void;
  applyEvent: (event: ProjectEvent) => void;
  enqueue: (type: CommandType, payload: Record<string, unknown>, options?: EnqueueOptions) => Promise<CommandResult>;
  flushNode: (nodeId: string) => Promise<boolean>;
  setDraft: (nodeId: string, patch: Partial<DraftState>) => void;
  clearDraft: (nodeId: string) => void;
  acquireLease: (nodeIds: string[]) => Promise<boolean>;
  renewLeases: () => Promise<void>;
  releaseLease: () => Promise<void>;
  setSelection: (ids: string[]) => void;
  setHighlight: (ids: string[]) => void;
  setDragPositions: (positions: Record<string, { x: number; y: number }>) => void;
  clearDragPositions: () => void;
  deleteNodes: (ids: string[]) => Promise<void>;
  duplicateNodes: (ids: string[]) => Promise<void>;
  connectNodes: (sourceId: string, targetId: string) => Promise<string | null>;
  selectVersion: (nodeId: string, versionId: string) => Promise<void>;
  moveNodes: (moves: Array<{ nodeId: string; x: number; y: number }>) => Promise<void>;
  renameProject: (title: string) => Promise<void>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  setConflict: (conflict: ConflictState | null) => void;
  reloadSnapshot: () => Promise<void>;
  reset: () => void;
}

function graphOf(state: CanvasState): GraphState {
  return { nodes: state.nodes, edges: state.edges, versions: state.versions, title: state.title };
}

function extractRevs(changes: Change[]): Record<string, number> {
  const revs: Record<string, number> = {};
  for (const change of changes) {
    if (change.op === 'node.upsert') {
      const node = change.node as NodeDTO | undefined;
      if (node) revs[node.id] = node.contentRev;
    } else if (change.op === 'node.moved') {
      const id = change.id as string | undefined;
      if (id) revs[id] = Number(change.layoutRev ?? 0);
    }
  }
  return revs;
}

function isEqualParams(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
}

/** 状态对象保持引用稳定，避免无意义的节点重渲染。 */
function sameStatus(a: NodeStatus, b: NodeStatus): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

let pumping = false;

/** 队列发送：单节点命令串行，后续输入在入队时合并。 */
async function pump(get: () => CanvasState, set: (partial: Partial<CanvasState>) => void) {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const state = get();
      if (!state.projectId) break;
      const cmd = state.pending.find((c) => !c.inFlight);
      if (!cmd) break;
      if (!state.online) {
        set({ saveState: 'offline' });
        break;
      }
      set({ pending: state.pending.map((c) => (c.opId === cmd.opId ? { ...c, inFlight: true } : c)), saveState: 'saving' });

      const envelope: Record<string, unknown> = {
        opId: cmd.opId,
        projectId: state.projectId,
        baseSeq: cmd.baseSeq,
        type: cmd.type,
        payload: cmd.payload
      };
      if (cmd.expectedRevs && Object.keys(cmd.expectedRevs).length) envelope.expectedRevs = cmd.expectedRevs;
      if (cmd.leaseId) envelope.leaseId = cmd.leaseId;

      try {
        const result = await api.post<CommandResult>(`/projects/${state.projectId}/commands`, envelope);
        applySuccess(get, set, cmd, result);
      } catch (e) {
        const keep = await applyFailure(get, set, cmd, e);
        if (!keep) break;
      }
    }
  } finally {
    pumping = false;
  }
}

function applySuccess(
  get: () => CanvasState,
  set: (partial: Partial<CanvasState>) => void,
  cmd: PendingCommand,
  result: CommandResult
) {
  const state = get();
  if (!state.pending.some((item) => item.opId === cmd.opId)) return;
  const hasGap = result.headSeq > state.headSeq + 1;
  const graph = result.headSeq <= state.headSeq
    ? graphOf(state)
    : applyChanges(graphOf(state), (result.changes ?? []) as Change[]);
  const pending = state.pending.filter((c) => c.opId !== cmd.opId);

  let undoStack = state.undoStack;
  if (cmd.undo) {
    const entry: UndoEntry = { ...cmd.undo, revAfter: extractRevs((result.changes ?? []) as Change[]) };
    undoStack = [...undoStack, entry].slice(-50);
  }

  const drafts = { ...state.drafts };
  if (cmd.type === 'node.patch') {
    const nodeId = String((cmd.payload as Record<string, unknown>).nodeId);
    const draft = drafts[nodeId];
    if (draft && (cmd as PendingCommand & { draftToken?: number }).draftToken === draft.updatedAt) {
      delete drafts[nodeId];
    }
  }

  set({
    ...graph,
    pending,
    drafts,
    undoStack,
    redoStack: state.redoStack,
    headSeq: Math.max(state.headSeq, result.headSeq ?? state.headSeq),
    saveState: pending.length ? 'saving' : 'saved',
    saveMessage: null
  });
  cmd.resolve?.(result);
  get().recomputeStatuses();
  if (hasGap) void get().reloadSnapshot();
}

async function applyFailure(
  get: () => CanvasState,
  set: (partial: Partial<CanvasState>) => void,
  cmd: PendingCommand,
  error: unknown
): Promise<boolean> {
  const state = get();
  if (!state.pending.some((item) => item.opId === cmd.opId)) return true;

  if (error instanceof ApiError && error.isNetwork) {
    // 网络中断：保留命令与草稿，恢复后按修订号比对再重发
    set({
      pending: state.pending.map((c) => (c.opId === cmd.opId ? { ...c, inFlight: false } : c)),
      saveState: 'offline',
      saveMessage: '网络中断，修改已暂存本地，恢复连接后会继续同步'
    });
    cmd.reject?.(error);
    return false;
  }

  const apiError = error instanceof ApiError ? error : null;
  const projectId = state.projectId;

  // 409：先按 opId 查回执，确认命令是否其实已经生效
  if (apiError && apiError.status === 409 && projectId) {
    try {
      const res = await api.get<{ receipt: CommandResult | null }>(`/projects/${projectId}/receipts/${cmd.opId}`);
      if (res.receipt) {
        applySuccess(get, set, cmd, res.receipt);
        return true;
      }
    } catch {
      /* 回执查询失败按冲突处理 */
    }
    const fresh = get();
    if (!fresh.pending.some((item) => item.opId === cmd.opId)) return true;
    set({
      pending: fresh.pending.filter((c) => c.opId !== cmd.opId),
      saveState: 'conflict',
      saveMessage: apiError.message,
      conflict: {
        opId: cmd.opId,
        type: cmd.type,
        payload: cmd.payload,
        message: apiError.message,
        currentRev: apiError.currentRev,
        fieldErrors: apiError.fieldErrors,
        nodeId: (cmd.payload as Record<string, unknown>).nodeId as string | undefined
      }
    });
    cmd.reject?.(error);
    return true;
  }

  // 其他错误：丢弃命令但保留本地草稿
  const message = apiError?.message ?? '保存失败，请重试';
  set({
    pending: state.pending.filter((c) => c.opId !== cmd.opId),
    saveState: 'error',
    saveMessage: message
  });
  cmd.reject?.(error);
  return true;
}

export const useCanvasStore = create<CanvasState>((set, get) => ({
  projectId: null,
  title: '',
  ownerId: null,
  role: 'viewer',
  archived: false,
  nodes: [],
  edges: [],
  versions: [],
  jobs: [],
  headSeq: 0,
  pending: [],
  drafts: {},
  selection: [],
  highlight: [],
  dragPositions: {},
  saveState: 'idle',
  saveMessage: null,
  conflict: null,
  presence: [],
  leases: {},
  myLeaseId: null,
  myLeaseNodes: [],
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  connected: false,
  undoStack: [],
  redoStack: [],
  loaded: false,
  serverStatuses: [],
  me: null,
  statuses: {},
  models: new Map(),
  display: { nodes: [], edges: [], versions: [], title: '' },

  setIdentity: (user) => set({ me: user }),

  setModels: (models) => {
    set({ models });
    get().recomputeStatuses();
  },

  recomputeStatuses: () => {
    const state = get();
    const graph = mergeGraph(graphOf(state), state.pending);
    const statusNodes = graph.nodes.map((n) => {
      const draft = state.drafts[n.id];
      return {
        id: n.id,
        type: n.type,
        name: draft?.name ?? n.name,
        params: draft?.params ?? n.params,
        modelId: draft?.modelId ?? n.modelId,
        currentVersionId: n.currentVersionId,
        deletedAt: n.deletedAt
      };
    });
    const statusEdges = graph.edges
      .filter((e) => !e.deletedAt)
      .map((e) => ({
        id: e.id,
        sourceId: e.sourceId,
        targetId: e.targetId,
        position: e.position,
        mode: e.mode,
        pinnedVersionId: e.pinnedVersionId,
        deletedAt: e.deletedAt
      }));
    const statusVersions = graph.versions.map((v) => ({
      id: v.id,
      nodeId: v.nodeId,
      number: v.number,
      inputHash: v.inputHash,
      config: v.configSnapshot
        ? {
            prompt: v.configSnapshot.prompt ?? '',
            negativePrompt: v.configSnapshot.negativePrompt,
            size: v.configSnapshot.size,
            quality: v.configSnapshot.quality,
            count: v.configSnapshot.count ?? 1,
            seed: v.configSnapshot.seed,
            transparent: v.configSnapshot.transparent,
            modelKey: `${v.configSnapshot.modelRevisionId}:${v.configSnapshot.modelExternalId}`
          }
        : null,
      inputs: v.inputs.map((i) => ({ position: i.position, sourceVersionId: i.sourceVersionId }))
    }));
    let computed: Map<string, NodeStatus>;
    try {
      computed = computeNodeStatuses({
        nodes: statusNodes,
        edges: statusEdges,
        versions: statusVersions,
        models: state.models,
        versionSha: new Map()
      });
    } catch {
      return;
    }
    const next: Record<string, NodeStatus> = {};
    for (const [nodeId, status] of computed) {
      const previous = state.statuses[nodeId];
      next[nodeId] = previous && sameStatus(previous, status) ? previous : status;
    }
    const display: GraphState = {
      nodes: graph.nodes.map((n) => {
        const draft = state.drafts[n.id];
        const preview = state.dragPositions[n.id];
        const next: NodeDTO = { ...n };
        if (draft) {
          next.name = draft.name;
          next.params = draft.params;
          next.modelId = draft.modelId;
        }
        if (preview) {
          next.x = preview.x;
          next.y = preview.y;
        }
        return next;
      }),
      edges: graph.edges,
      versions: graph.versions,
      title: graph.title
    };
    set({ statuses: next, display });
  },

  setOnline: (online) => {
    const state = get();
    if (state.online === online && (!online || state.saveState !== 'offline')) return;
    set({
      online,
      saveState: online ? (state.pending.length ? 'saving' : 'saved') : 'offline',
      saveMessage: online ? null : '当前离线，画布处于只读状态，修改会暂存在本地'
    });
    if (online) {
      set({ pending: state.pending.map((c) => ({ ...c, inFlight: false })) });
      // 恢复后先补齐事件并比较修订号，只有修订号一致才重发
      void (async () => {
        await get().reloadSnapshot();
        const fresh = get();
        const stale = fresh.pending.filter((cmd) => {
          if (!cmd.expectedRevs) return false;
          return Object.entries(cmd.expectedRevs).some(([objectId, rev]) => {
            const node = fresh.nodes.find((n) => n.id === objectId);
            if (node) return node.contentRev !== rev && node.layoutRev !== rev;
            const edge = fresh.edges.find((e) => e.id === objectId);
            if (edge) return edge.rev !== rev;
            return false;
          });
        });
        if (stale.length) {
          const first = stale[0]!;
          for (const cmd of stale) cmd.reject?.(new Error('离线期间的修改与远端内容不一致'));
          set({
            pending: fresh.pending.filter((c) => !stale.some((s) => s.opId === c.opId)),
            saveState: 'conflict',
            saveMessage: '离线期间的修改与远端内容不一致，需要确认后才能继续',
            conflict: {
              opId: first.opId,
              type: first.type,
              payload: first.payload,
              message: '离线期间的修改与远端内容不一致，需要确认后才能继续',
              nodeId: (first.payload as Record<string, unknown>).nodeId as string | undefined
            }
          });
        }
        void pump(get, set);
      })();
    }
  },

  setConnected: (connected) => set({ connected }),

  loadSnapshot: (snapshot, title, ownerId) => {
    set({
      projectId: snapshot.projectId,
      title,
      ownerId,
      role: snapshot.role,
      archived: snapshot.archived,
      nodes: snapshot.nodes,
      edges: snapshot.edges,
      versions: snapshot.versions,
      jobs: snapshot.jobs ?? [],
      headSeq: snapshot.headSeq,
      serverStatuses: snapshot.statuses ?? [],
      leases: Object.fromEntries((snapshot.leases ?? []).map((l) => [l.nodeId, l])),
      pending: [],
      drafts: {},
      selection: [],
      conflict: null,
      saveState: 'saved',
      saveMessage: null,
      undoStack: [],
      redoStack: [],
      loaded: true
    });
    get().recomputeStatuses();
  },

  setTitle: (title) => set({ title }),
  setJobs: (jobs) => set({ jobs }),

  setPresence: (users) => set({ presence: users }),

  setLease: (lease, nodeId) => {
    const leases = { ...get().leases };
    if (lease) leases[nodeId] = lease;
    else delete leases[nodeId];
    set({ leases });
  },

  applyEvent: (event) => {
    const state = get();
    if (state.projectId !== event.projectId) return;
    if (event.seq <= state.headSeq) return;
    if (event.seq > state.headSeq + 1) {
      void get().reloadSnapshot();
      return;
    }
    const changes = ((event.payload as { changes?: Change[] } | undefined)?.changes ?? []) as Change[];
    const graph = applyChanges(graphOf(state), changes);
    set({ ...graph, headSeq: event.seq, saveState: state.pending.length ? 'saving' : 'saved' });
    get().recomputeStatuses();
  },

  enqueue: (type, payload, options) => {
    const state = get();

    // 同一节点的连续草稿合并为一条命令
    if (type === 'node.patch') {
      const nodeId = String(payload.nodeId);
      const existing = state.pending.find(
        (c) => c.type === 'node.patch' && String((c.payload as Record<string, unknown>).nodeId) === nodeId && !c.inFlight
      );
      if (existing) {
        set({
          pending: state.pending.map((c) =>
            c.opId === existing.opId
              ? {
                  ...c,
                  payload: { ...(c.payload as Record<string, unknown>), ...payload },
                  expectedRevs: omitKey(c.expectedRevs, nodeId)
                }
              : c
          )
        });
        return existing.promise ?? Promise.reject(new Error('命令已提交'));
      }
    }

    const opId = uuid();
    let resolveFn: (r: CommandResult) => void = () => undefined;
    let rejectFn: (e: unknown) => void = () => undefined;
    const promise = new Promise<CommandResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const cmd: PendingCommand = {
      opId,
      type,
      payload,
      baseSeq: state.headSeq,
      expectedRevs: options?.expectedRevs,
      leaseId: options?.leaseId,
      label: options?.label ?? type,
      createdAt: Date.now(),
      inFlight: false,
      undo: options?.undo,
      localVersion: options?.localVersion,
      resolve: resolveFn,
      reject: rejectFn,
      promise,
      draftToken: options?.draftToken
    } as PendingCommand;

    set({ pending: [...state.pending, cmd], saveState: 'saving' });
    void pump(get, set);
    return promise;
  },

  flushNode: async (nodeId) => {
    const projectId = get().projectId;
    while (get().projectId === projectId) {
      const state = get();
      const node = state.nodes.find((n) => n.id === nodeId && !n.deletedAt);
      if (!node || !state.online || state.saveState === 'offline') return false;
      const draft = state.drafts[nodeId];
      const pending = state.pending.find((cmd) => cmd.type === 'node.patch' && cmd.payload.nodeId === nodeId);
      try {
        if (pending?.promise) {
          await pending.promise;
        } else if (!draft) {
          return true;
        } else if (draft.name === node.name && draft.modelId === node.modelId && isEqualParams(draft.params, node.params)) {
          state.clearDraft(nodeId);
          return true;
        } else {
          await state.enqueue(
            'node.patch',
            { nodeId, name: draft.name, params: draft.params, modelId: draft.modelId },
            { expectedRevs: { [nodeId]: node.contentRev }, label: '保存参数', draftToken: draft.updatedAt }
          );
        }
      } catch {
        return false;
      }
    }
    return false;
  },

  setDraft: (nodeId, patch) => {
    const state = get();
    const node = state.nodes.find((n) => n.id === nodeId);
    const base = state.drafts[nodeId] ?? {
      name: node?.name ?? '',
      params: node?.params ?? {},
      modelId: node?.modelId ?? null,
      baseRev: node?.contentRev ?? 0
    };
    set({
      drafts: {
        ...state.drafts,
        [nodeId]: { ...base, ...patch, updatedAt: Math.max(Date.now(), (state.drafts[nodeId]?.updatedAt ?? 0) + 1) }
      }
    });
    get().recomputeStatuses();
  },

  clearDraft: (nodeId) => {
    const state = get();
    const drafts = { ...state.drafts };
    delete drafts[nodeId];
    const clearedLastError = state.saveState === 'error' && !state.pending.length && !Object.keys(drafts).length;
    set(clearedLastError ? { drafts, saveState: 'saved', saveMessage: null } : { drafts });
    get().recomputeStatuses();
  },

  acquireLease: async (nodeIds) => {
    const state = get();
    if (!state.projectId) return false;
    const need = [...new Set(nodeIds)].filter((id) => !state.myLeaseNodes.includes(id)).sort();
    if (!need.length) return true;
    try {
      const res = await api.post<{ leaseId: string; expiresAt: string; nodes: string[] }>(
        `/projects/${state.projectId}/leases`,
        { nodeIds: need, tabId: tabId() }
      );
      const leases = { ...state.leases };
      for (const nodeId of res.nodes) {
        leases[nodeId] = {
          nodeId,
          userId: state.me?.id ?? '',
          displayName: state.me?.displayName ?? '我',
          tabId: tabId(),
          leaseId: res.leaseId,
          expiresAt: res.expiresAt
        };
      }
      set({
        leases,
        myLeaseId: res.leaseId,
        myLeaseNodes: [...new Set([...state.myLeaseNodes, ...res.nodes])]
      });
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 423) {
        const details = (e.details ?? {}) as { nodeId?: string; holderId?: string; holderName?: string; expiresAt?: string };
        const leases = { ...state.leases };
        if (details.nodeId) {
          leases[details.nodeId] = {
            nodeId: details.nodeId,
            userId: details.holderId ?? '',
            displayName: details.holderName ?? '其他成员',
            tabId: '',
            leaseId: '',
            expiresAt: details.expiresAt ?? ''
          };
        }
        set({ leases, saveMessage: e.message });
      } else if (e instanceof ApiError) {
        set({ saveMessage: e.message });
      }
      return false;
    }
  },

  renewLeases: async () => {
    const state = get();
    if (!state.myLeaseId || !state.projectId) return;
    try {
      const res = await api.patch<{ expiresAt: string }>(`/projects/${state.projectId}/leases/${state.myLeaseId}`);
      const leases = { ...state.leases };
      for (const nodeId of state.myLeaseNodes) {
        const lease = leases[nodeId];
        if (lease) leases[nodeId] = { ...lease, expiresAt: res.expiresAt };
      }
      set({ leases });
    } catch (e) {
      if (e instanceof ApiError && e.status === 423) {
        set({ myLeaseId: null, myLeaseNodes: [], saveMessage: '编辑锁已失效，请重新编辑以获取锁' });
      }
    }
  },

  releaseLease: async () => {
    const state = get();
    if (!state.myLeaseId || !state.projectId) {
      set({ myLeaseId: null, myLeaseNodes: [] });
      return;
    }
    try {
      await api.del(`/projects/${state.projectId}/leases/${state.myLeaseId}`);
    } catch {
      /* 释放失败不影响本地状态 */
    }
    const fresh = get();
    if (fresh.projectId !== state.projectId || fresh.myLeaseId !== state.myLeaseId) return;
    const leases = { ...fresh.leases };
    for (const nodeId of state.myLeaseNodes) delete leases[nodeId];
    set({ leases, myLeaseId: null, myLeaseNodes: [] });
  },

  setSelection: (ids) => {
    const previous = get().selection;
    if (ids.length !== previous.length || ids.some((id, index) => id !== previous[index])) set({ selection: ids });
  },

  setHighlight: (ids) => set({ highlight: ids }),

  setDragPositions: (positions) => set({ dragPositions: positions }),

  clearDragPositions: () => set({ dragPositions: {} }),

  deleteNodes: async (ids) => {
    const state = get();
    for (const nodeId of ids) {
      const node = state.nodes.find((n) => n.id === nodeId);
      if (!node) continue;
      try {
        await get().enqueue('node.delete', { nodeId }, {
          expectedRevs: { [nodeId]: node.contentRev },
          leaseId: state.myLeaseId ?? undefined,
          label: `删除节点 ${node.name}`,
          undo: { opId: '', label: `删除节点 ${node.name}`, inverse: { type: 'node.restore', payload: { nodeId } }, at: Date.now() }
        });
      } catch {
        /* 错误已记录 */
      }
    }
  },

  duplicateNodes: async (ids) => {
    const state = get();
    for (const nodeId of ids) {
      const node = state.nodes.find((n) => n.id === nodeId);
      if (!node) continue;
      const newId = uuid();
      const x = node.x + 48;
      const y = node.y + 48;
      if (node.type === 'generate') {
        const inputs = state.edges
          .filter((e) => e.targetId === nodeId && !e.deletedAt)
          .sort((a, b) => a.position - b.position)
          .map((e) => ({ sourceId: e.sourceId, position: e.position, mode: e.mode, pinnedVersionId: e.pinnedVersionId }));
        try {
          await get().enqueue(
            'node.createWithInputs',
            {
              node: {
                id: newId,
                type: node.type,
                name: `${node.name} 副本`,
                x,
                y,
                params: node.params,
                modelId: node.modelId
              },
              inputs
            },
            {
              label: `复制节点 ${node.name}`,
              undo: { opId: '', label: `复制节点 ${node.name}`, inverse: { type: 'node.delete', payload: { nodeId: newId } }, at: Date.now() }
            }
          );
        } catch {
          /* 错误已记录 */
        }
      } else {
        try {
          await get().enqueue(
            'node.create',
            {
              id: newId,
              type: node.type,
              name: `${node.name} 副本`,
              x,
              y,
              params: node.params,
              modelId: node.modelId
            },
            {
              label: `复制节点 ${node.name}`,
              undo: { opId: '', label: `复制节点 ${node.name}`, inverse: { type: 'node.delete', payload: { nodeId: newId } }, at: Date.now() }
            }
          );
        } catch {
          /* 错误已记录 */
        }
      }
    }
  },

  connectNodes: async (sourceId, targetId) => {
    if (get().drafts[targetId] && !(await get().flushNode(targetId))) {
      return get().saveMessage ?? '请先保存生图节点参数';
    }
    const state = get();
    try {
      const { position } = validateConnect({
        nodes: state.nodes.map((n) => ({ id: n.id, type: n.type, deletedAt: n.deletedAt, currentVersionId: n.currentVersionId })),
        edges: state.edges.map((e) => ({
          id: e.id,
          sourceId: e.sourceId,
          targetId: e.targetId,
          position: e.position,
          mode: e.mode,
          pinnedVersionId: e.pinnedVersionId,
          deletedAt: e.deletedAt
        })),
        sourceId,
        targetId
      });
      const edgeId = uuid();
      await get().enqueue('edge.connect', { id: edgeId, sourceId, targetId, position, mode: 'follow' }, {
        expectedRevs: { [targetId]: state.nodes.find((n) => n.id === targetId)?.contentRev ?? 0 },
        leaseId: state.myLeaseId ?? undefined,
        label: '连接节点',
        undo: { opId: '', label: '连接节点', inverse: { type: 'edge.remove', payload: { edgeId } }, at: Date.now() }
      });
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : '无法连接这两个节点';
    }
  },

  selectVersion: async (nodeId, versionId) => {
    const state = get();
    const node = state.nodes.find((n) => n.id === nodeId);
    if (!node || node.currentVersionId === versionId) return;
    try {
      await get().enqueue('version.select', { nodeId, versionId }, {
        expectedRevs: { [nodeId]: node.contentRev },
        leaseId: state.myLeaseId ?? undefined,
        label: '切换当前版本',
        undo: {
          opId: '',
          label: '切换当前版本',
          inverse: { type: 'version.select', payload: { nodeId, versionId: node.currentVersionId } },
          at: Date.now()
        }
      });
    } catch {
      /* 错误已记录 */
    }
  },

  moveNodes: async (moves) => {
    const state = get();
    if (!moves.length) return;
    const expectedRevs: Record<string, number> = {};
    for (const move of moves) {
      const node = state.nodes.find((n) => n.id === move.nodeId);
      if (node) expectedRevs[move.nodeId] = node.layoutRev;
    }
    const oldPositions = state.nodes
      .filter((n) => moves.some((m) => m.nodeId === n.id))
      .map((n) => ({ nodeId: n.id, x: n.x, y: n.y }));
    try {
      await get().enqueue('node.moveMany', { moves }, {
        expectedRevs,
        leaseId: state.myLeaseId ?? undefined,
        label: '移动节点',
        undo: { opId: '', label: '移动节点', inverse: { type: 'node.moveMany', payload: { moves: oldPositions } }, at: Date.now() }
      });
    } catch {
      /* 错误已记录 */
    }
  },

  renameProject: async (title) => {
    const state = get();
    const oldTitle = state.title;
    if (!title.trim() || title === oldTitle) return;
    try {
      await get().enqueue('project.rename', { title }, {
        label: '重命名项目',
        undo: { opId: '', label: '重命名项目', inverse: { type: 'project.rename', payload: { title: oldTitle } }, at: Date.now() }
      });
    } catch {
      /* 错误已记录 */
    }
  },

  undo: async () => {
    const state = get();
    const entry = state.undoStack[state.undoStack.length - 1];
    if (!entry) return;
    try {
      await get().enqueue(entry.inverse.type, entry.inverse.payload, {
        expectedRevs: entry.revAfter ?? entry.inverse.expectedRevs,
        label: `撤销：${entry.label}`
      });
      set({
        undoStack: state.undoStack.slice(0, -1),
        redoStack: [...state.redoStack, entry].slice(-50)
      });
    } catch {
      /* 撤销被拒绝时保留原状态并提示 */
      set({ saveMessage: '撤销被拒绝：该节点已被他人修改，请先确认最新内容' });
    }
  },

  redo: async () => {
    const state = get();
    const entry = state.redoStack[state.redoStack.length - 1];
    if (!entry) return;
    try {
      await get().enqueue(entry.inverse.type, entry.inverse.payload, {
        expectedRevs: entry.revAfter ?? entry.inverse.expectedRevs,
        label: `重做：${entry.label}`
      });
      set({
        redoStack: state.redoStack.slice(0, -1),
        undoStack: [...state.undoStack, entry].slice(-50)
      });
    } catch {
      set({ saveMessage: '重做被拒绝：该节点已被他人修改，请先确认最新内容' });
    }
  },

  setConflict: (conflict) => set({ conflict, saveState: conflict ? 'conflict' : get().saveState }),

  reloadSnapshot: async () => {
    const projectId = get().projectId;
    if (!projectId) return;
    try {
      const snapshot = await api.get<ProjectSnapshot>(`/projects/${projectId}/snapshot`);
      const state = get();
      if (state.projectId !== projectId || snapshot.headSeq < state.headSeq) return;
      set({
        nodes: snapshot.nodes,
        edges: snapshot.edges,
        versions: snapshot.versions,
        headSeq: snapshot.headSeq,
        role: snapshot.role,
        archived: snapshot.archived,
        title: snapshot.title ?? state.title,
        selection: state.selection.filter((id) => snapshot.nodes.some((n) => n.id === id && !n.deletedAt))
      });
      get().recomputeStatuses();
    } catch {
      /* 重新加载失败时保持当前视图 */
    }
  },

  reset: () => {
    for (const cmd of get().pending) cmd.reject?.(new Error('项目已切换'));
    set({
      projectId: null,
      title: '',
      ownerId: null,
      role: 'viewer',
      archived: false,
      nodes: [],
      edges: [],
      versions: [],
      jobs: [],
      headSeq: 0,
      pending: [],
      drafts: {},
      selection: [],
      highlight: [],
      dragPositions: {},
      saveState: 'idle',
      saveMessage: null,
      conflict: null,
      presence: [],
      leases: {},
      myLeaseId: null,
      myLeaseNodes: [],
      connected: false,
      undoStack: [],
      redoStack: [],
      loaded: false,
      serverStatuses: [],
      statuses: {},
      display: { nodes: [], edges: [], versions: [], title: '' }
    });
  }
}));

function omitKey(source: Record<string, number> | undefined, key: string): Record<string, number> | undefined {
  if (!source) return undefined;
  const next = { ...source };
  delete next[key];
  return Object.keys(next).length ? next : undefined;
}


/** 等待待确认命令全部落地，用于切换项目前的冲刷。 */
export async function waitForPending(timeoutMs = 8000): Promise<boolean> {
  const start = Date.now();
  while (useCanvasStore.getState().pending.length > 0) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }
  return true;
}

/** 冲刷所有本地草稿：先提交草稿，再等待命令确认。 */
export async function flushAllDrafts(): Promise<boolean> {
  const state = useCanvasStore.getState();
  const ids = Object.keys(state.drafts);
  for (const nodeId of ids) {
    if (!(await state.flushNode(nodeId))) return false;
  }
  return waitForPending();
}

