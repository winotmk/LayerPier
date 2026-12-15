import { mergeParams } from '@aiw/domain';
import type { EdgeDTO, NodeDTO, NodeEdit, VersionDTO } from '@aiw/contracts';
import type { PendingCommand } from './types';

export interface GraphState {
  nodes: NodeDTO[];
  edges: EdgeDTO[];
  versions: VersionDTO[];
  title: string;
}

export interface Change {
  op: string;
  [key: string]: unknown;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * 把服务端返回的规范变更合并到已确认图上。
 * 服务端命令响应与项目事件使用同一份 changes 结构。
 */
export function applyChanges(state: GraphState, changes: Change[]): GraphState {
  if (!changes.length) return state;
  const nodes = [...state.nodes];
  const edges = [...state.edges];
  const versions = [...state.versions];
  let title = state.title;

  const upsertNode = (node: NodeDTO) => {
    const idx = nodes.findIndex((n) => n.id === node.id);
    if (idx >= 0) nodes[idx] = node;
    else nodes.push(node);
  };
  const upsertEdge = (edge: EdgeDTO) => {
    const idx = edges.findIndex((e) => e.id === edge.id);
    if (idx >= 0) edges[idx] = edge;
    else edges.push(edge);
  };

  const upsertVersion = (version: VersionDTO) => {
    const idx = versions.findIndex((v) => v.id === version.id);
    if (idx >= 0) versions[idx] = version;
    else versions.push(version);
  };

  for (const change of changes) {
    switch (change.op) {
      case 'node.upsert': {
        const node = change.node as NodeDTO;
        if (node) upsertNode(node);
        break;
      }
      case 'node.moved': {
        const id = change.id as string;
        const idx = nodes.findIndex((n) => n.id === id);
        if (idx >= 0) {
          const node = nodes[idx]!;
          nodes[idx] = { ...node, x: Number(change.x), y: Number(change.y), layoutRev: Number(change.layoutRev ?? node.layoutRev) };
        }
        break;
      }
      case 'node.delete': {
        const id = change.id as string;
        const idx = nodes.findIndex((n) => n.id === id);
        if (idx >= 0) {
          const node = nodes[idx]!;
          nodes[idx] = { ...node, deletedAt: nowIso() };
        }
        for (let i = edges.length - 1; i >= 0; i -= 1) {
          const edge = edges[i]!;
          if (edge.sourceId === id || edge.targetId === id) edges.splice(i, 1);
        }
        break;
      }
      case 'edge.upsert': {
        const edge = change.edge as EdgeDTO;
        if (edge) upsertEdge(edge);
        break;
      }
      case 'edge.delete': {
        const id = change.id as string;
        const idx = edges.findIndex((e) => e.id === id);
        if (idx >= 0) edges.splice(idx, 1);
        break;
      }
      case 'version.created': {
        const version = change.version as VersionDTO;
        if (version) upsertVersion(version);
        break;
      }
      case 'version.deleted': {
        const idx = versions.findIndex((v) => v.id === change.versionId);
        if (idx >= 0) versions.splice(idx, 1);
        break;
      }
      case 'version.selected': {
        if (change.version) upsertVersion(change.version as VersionDTO);
        const nodeId = change.nodeId as string;
        const versionId = change.versionId as string | null;
        const idx = nodes.findIndex((n) => n.id === nodeId);
        if (idx >= 0) nodes[idx] = { ...nodes[idx]!, currentVersionId: versionId };
        break;
      }
      case 'project.renamed': {
        title = String(change.title ?? title);
        break;
      }
      default:
        break;
    }
  }

  return { nodes, edges, versions, title };
}

export function editedNode(node: NodeDTO, edit: Omit<NodeEdit, 'nodeId'>): NodeDTO {
  return {
    ...node,
    name: edit.name ?? node.name,
    modelId: edit.modelId === undefined ? node.modelId : edit.modelId,
    params: mergeParams(node.params, edit.params)
  };
}

function cloneNode<T extends object>(node: T, patch: Partial<T>): T {
  return { ...node, ...patch } as T;
}

/**
 * 把待确认命令叠加到已确认图上，形成显示图。
 * 规则与服务端一致：创建、移动、删除、连线、版本指针等。
 */
export function applyOverlay(state: GraphState, pending: PendingCommand[]): GraphState {
  if (!pending.length) return state;
  let nodes: NodeDTO[] = state.nodes;
  let edges: EdgeDTO[] = state.edges;
  let versions: VersionDTO[] = state.versions;
  let title = state.title;

  for (const cmd of pending) {
    const payload = cmd.payload as Record<string, any>;
    switch (cmd.type) {
      case 'node.create': {
        const id = String(payload.id);
        if (nodes.some((n) => n.id === id)) break;
        nodes = [
          ...nodes,
          {
            id,
            projectId: String(payload.projectId ?? ''),
            type: payload.type,
            name: payload.name ?? (payload.type === 'asset' ? '素材' : payload.type === 'generate' ? '生图' : '便签'),
            x: Number(payload.x),
            y: Number(payload.y),
            params: payload.params ?? {},
            modelId: payload.modelId ?? null,
            currentVersionId: null,
            contentRev: 0,
            layoutRev: 0,
            outputRev: 0,
            nextVersion: 1,
            deletedAt: null,
            createdAt: nowIso(),
            updatedAt: nowIso()
          }
        ];
        break;
      }
      case 'node.createWithInputs': {
        const node = payload.node as Record<string, any>;
        const id = String(node.id);
        if (nodes.some((node) => node.id === id)) break;
        nodes = [
          ...nodes,
          {
            id,
            projectId: String(node.projectId ?? ''),
            type: node.type,
            name: node.name ?? '生图',
            x: Number(node.x),
            y: Number(node.y),
            params: node.params ?? {},
            modelId: node.modelId ?? null,
            currentVersionId: null,
            contentRev: 0,
            layoutRev: 0,
            outputRev: 0,
            nextVersion: 1,
            deletedAt: null,
            createdAt: nowIso(),
            updatedAt: nowIso()
          }
        ];
        const inputs = (payload.inputs as Array<Record<string, any>>) ?? [];
        inputs.forEach((input, index) => {
          const edgeId = `pending-${cmd.opId}-${index}`;
          if (edges.some((e) => e.id === edgeId)) return;
          edges = [
            ...edges,
            {
              id: edgeId,
              projectId: String(node.projectId ?? ''),
              sourceId: String(input.sourceId),
              targetId: id,
              position: Number(input.position ?? index),
              mode: input.mode ?? 'follow',
              pinnedVersionId: input.pinnedVersionId ?? null,
              rev: 0,
              deletedAt: null
            }
          ];
        });
        break;
      }
      case 'node.edit': {
        const edits = new Map((payload.edits as NodeEdit[]).map((edit) => [edit.nodeId, edit]));
        nodes = nodes.map((node) => {
          const edit = edits.get(node.id);
          return edit ? editedNode(node, edit) : node;
        });
        break;
      }
      case 'node.patch': {
        const nodeId = String(payload.nodeId);
        nodes = nodes.map((n) =>
          n.id === nodeId
            ? cloneNode(n, {
                ...(payload.name !== undefined ? { name: String(payload.name) } : {}),
                ...(payload.params !== undefined ? { params: payload.params as Record<string, unknown> } : {}),
                ...(payload.modelId !== undefined ? { modelId: payload.modelId as string | null } : {})
              })
            : n
        );
        break;
      }
      case 'node.moveMany': {
        const moves = (payload.moves as Array<{ nodeId: string; x: number; y: number }>) ?? [];
        nodes = nodes.map((n) => {
          const move = moves.find((m) => m.nodeId === n.id);
          return move ? cloneNode(n, { x: move.x, y: move.y }) : n;
        });
        break;
      }
      case 'node.delete': {
        const nodeId = String(payload.nodeId);
        nodes = nodes.map((n) => (n.id === nodeId ? cloneNode(n, { deletedAt: nowIso() }) : n));
        edges = edges.filter((e) => e.sourceId !== nodeId && e.targetId !== nodeId);
        break;
      }
      case 'node.restore': {
        const nodeId = String(payload.nodeId);
        nodes = nodes.map((n) => (n.id === nodeId ? cloneNode(n, { deletedAt: null }) : n));
        break;
      }
      case 'edge.connect': {
        const edgeId = String(payload.id ?? `pending-${cmd.opId}`);
        if (edges.some((e) => e.id === edgeId)) break;
        edges = [
          ...edges,
          {
            id: edgeId,
            projectId: String(payload.projectId ?? ''),
            sourceId: String(payload.sourceId),
            targetId: String(payload.targetId),
            position: Number(payload.position ?? edges.filter((e) => e.targetId === payload.targetId && !e.deletedAt).length),
            mode: payload.mode ?? 'follow',
            pinnedVersionId: payload.pinnedVersionId ?? null,
            rev: 0,
            deletedAt: null
          }
        ];
        break;
      }
      case 'edge.remove': {
        const edgeId = String(payload.edgeId);
        edges = edges.filter((e) => e.id !== edgeId);
        break;
      }
      case 'edge.reorder': {
        const edgeIds = (payload.edgeIds as string[]) ?? [];
        edges = edges.map((e) => {
          const pos = edgeIds.indexOf(e.id);
          return pos >= 0 ? cloneNode(e, { position: pos }) : e;
        });
        break;
      }
      case 'edge.setMode': {
        const edgeId = String(payload.edgeId);
        edges = edges.map((e) =>
          e.id === edgeId
            ? cloneNode(e, {
                mode: payload.mode,
                ...(payload.pinnedVersionId !== undefined ? { pinnedVersionId: payload.pinnedVersionId as string | null } : {})
              })
            : e
        );
        break;
      }
      case 'version.select': {
        const nodeId = String(payload.nodeId);
        if (cmd.localVersion && !versions.some((version) => version.id === cmd.localVersion!.id)) {
          versions = [...versions, cmd.localVersion];
        }
        nodes = nodes.map((n) => (n.id === nodeId ? cloneNode(n, { currentVersionId: String(payload.versionId) }) : n));
        break;
      }
      case 'asset.attach': {
        const nodeId = String(payload.nodeId);
        if (cmd.localVersion) {
          versions = versions.some((v) => v.id === cmd.localVersion!.id)
            ? versions
            : [...versions, cmd.localVersion];
          nodes = nodes.map((n) =>
            n.id === nodeId ? cloneNode(n, { currentVersionId: cmd.localVersion!.id, nextVersion: n.nextVersion + 1 }) : n
          );
        }
        break;
      }
      case 'project.rename': {
        title = String(payload.title ?? title);
        break;
      }
      default:
        break;
    }
  }

  return { nodes, edges, versions, title };
}

/** 显示图 = 已确认图叠加待确认命令。 */
export function mergeGraph(state: GraphState, pending: PendingCommand[]): GraphState {
  return applyOverlay(state, pending);
}
