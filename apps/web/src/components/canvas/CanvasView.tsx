import {
  Background,
  BackgroundVariant,
  ConnectionMode,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useReactFlow,
  useViewport,
  ViewportPortal,
  type Connection,
  type Edge,
  type OnConnectEnd,
  type OnNodeDrag,
  type Node as FlowNode,
  type NodeChange,
  type OnSelectionChangeParams
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FileDTO } from '@aiw/contracts';
import { api } from '../../lib/api';
import { uuid } from '../../lib/ids';
import { useCanvasStore } from '../../state/canvas';
import { emitDragPreview, emitPresence } from '../../hooks/useProjectSync';
import { onUploadRequest } from '../../lib/uploadBus';
import { AssetNode, GenerateNode, NoteNode } from './nodes';
import { WorkbenchEdge } from './edges';
import { useToast } from '../ui';
import { useWorkbench } from './context';

const EMPTY_DATA: Record<string, unknown> = {};

const nodeTypes = {
  asset: AssetNode,
  generate: GenerateNode,
  note: NoteNode
};

const edgeTypes = {
  workbench: WorkbenchEdge
};

export interface CanvasViewProps {
  projectId: string;
  canEdit: boolean;
  onSelectionChange?: (ids: string[]) => void;
}

function findNodeIdAt(x: number, y: number): string | null {
  const element = document.elementFromPoint(x, y);
  const holder = element?.closest('[data-node-id]') as HTMLElement | null;
  return holder?.dataset.nodeId ?? null;
}

export function CanvasView({ projectId, canEdit, onSelectionChange }: CanvasViewProps) {
  const store = useCanvasStore;
  const toast = useToast();
  const workbench = useWorkbench();
  const { screenToFlowPosition, setViewport, fitView } = useReactFlow();
  const viewport = useViewport();

  const display = useCanvasStore((s) => s.display);
  const selection = useCanvasStore((s) => s.selection);
  const presence = useCanvasStore((s) => s.presence);
  const myId = useCanvasStore((s) => s.me?.id ?? '');

  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ dragId: string; ids: string[]; start: Map<string, { x: number; y: number }>; origin: { x: number; y: number } } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetRef = useRef<string | null>(null);
  const [emptyHint, setEmptyHint] = useState(false);

  /* ---------- 受控图 ---------- */
  const related = useMemo(() => {
    const selected = new Set(selection);
    const edgeIds = new Set<string>();
    const nodeIds = new Set<string>();
    for (const edge of display.edges) {
      if (edge.deletedAt) continue;
      if (selected.has(edge.sourceId) || selected.has(edge.targetId)) {
        edgeIds.add(edge.id);
        nodeIds.add(edge.sourceId);
        nodeIds.add(edge.targetId);
      }
    }
    return { edgeIds, nodeIds };
  }, [display.edges, selection]);

  const flowNodes: FlowNode[] = useMemo(
    () =>
      display.nodes
        .filter((n) => !n.deletedAt)
        .map((n) => ({
          id: n.id,
          type: n.type,
          position: { x: n.x, y: n.y },
          data: EMPTY_DATA,
          selected: selection.includes(n.id),
          draggable: canEdit
        })),
    [display.nodes, selection, canEdit]
  );

  const flowEdges: Edge[] = useMemo(
    () =>
      display.edges
        .filter((e) => !e.deletedAt)
        .map((e) => ({
          id: e.id,
          source: e.sourceId,
          target: e.targetId,
          sourceHandle: 'out',
          targetHandle: 'in',
          type: 'workbench',
          selected: related.edgeIds.has(e.id)
        })),
    [display.edges, related]
  );

  /* ---------- 滚轮以光标为中心缩放 ---------- */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = container.getBoundingClientRect();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      const nextZoom = Math.min(3, Math.max(0.15, viewport.zoom * factor));
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const x = (px - viewport.x) / viewport.zoom;
      const y = (py - viewport.y) / viewport.zoom;
      setViewport({ x: px - x * nextZoom, y: py - y * nextZoom, zoom: nextZoom });
    };
    container.addEventListener('wheel', onWheel, { passive: false });
    return () => container.removeEventListener('wheel', onWheel);
  }, [viewport, setViewport]);

  /* ---------- 在线状态广播 ---------- */
  useEffect(() => {
    emitPresence(projectId, selection, null);
  }, [projectId, selection]);

  /* ---------- 选择 ---------- */
  const handleSelectionChange = useCallback(
    (params: OnSelectionChangeParams) => {
      const ids = params.nodes.map((n) => n.id);
      store.getState().setSelection(ids);
      onSelectionChange?.(ids);
    },
    [onSelectionChange, store]
  );

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    // 受控模式下由应用维护选中状态与拖动预览；持久位置统一走命令提交
    const selectChanges = changes.filter((c) => c.type === 'select') as Array<{ id: string; selected: boolean }>;
    if (selectChanges.length) {
      const next = new Set(useCanvasStore.getState().selection);
      for (const change of selectChanges) {
        if (change.selected) next.add(change.id);
        else next.delete(change.id);
      }
      useCanvasStore.getState().setSelection([...next]);
    }
    const positionChanges = changes.filter(
      (c) => c.type === 'position' && c.position !== undefined
    ) as Array<{ id: string; position: { x: number; y: number } }>;
    if (positionChanges.length) {
      const positions = { ...useCanvasStore.getState().dragPositions };
      for (const change of positionChanges) {
        positions[change.id] = change.position;
      }
      useCanvasStore.getState().setDragPositions(positions);
    }
  }, []);

  /* ---------- 选中时高亮上下游 ---------- */
  useEffect(() => {
    store.getState().setHighlight([...related.nodeIds]);
  }, [related, store]);

  /* ---------- 拖线到空白处：快捷创建已连接的生图节点 ---------- */
  const onConnectEnd = useCallback<OnConnectEnd>(
    async (event, connectionState) => {
      if (!canEdit) return;
      if (connectionState.toNode || connectionState.isValid) return;
      const sourceId = connectionState.fromNode?.id;
      if (!sourceId) return;
      const point =
        'clientX' in event
          ? { x: event.clientX, y: event.clientY }
          : { x: event.touches[0]?.clientX ?? 0, y: event.touches[0]?.clientY ?? 0 };
      const position = screenToFlowPosition(point);
      const nodeId = uuid();
      try {
        await store.getState().enqueue(
          'node.create',
          {
            id: nodeId,
            type: 'generate',
            name: '生图',
            x: Math.round(position.x),
            y: Math.round(position.y),
            params: { prompt: '', count: 1 }
          },
          { label: '快捷创建生图节点' }
        );
        await store.getState().enqueue(
          'edge.connect',
          { id: uuid(), sourceId, targetId: nodeId, position: 0, mode: 'follow' },
          { label: '连接参考图' }
        );
        toast.push('已创建连接的生图节点', 'ok');
      } catch {
        /* 错误已在顶部提示 */
      }
    },
    [canEdit, screenToFlowPosition, store, toast]
  );

  /* ---------- 连线 ---------- */
  const onConnect = useCallback(
    async (connection: Connection) => {
      if (!canEdit) return;
      if (!connection.source || !connection.target) return;
      const message = await store.getState().connectNodes(connection.source, connection.target);
      if (message) toast.push(message, 'danger');
    },
    [canEdit, store, toast]
  );

  /* ---------- 拖动 ---------- */
  const onNodeDragStart = useCallback<OnNodeDrag>(
    async (_event, node) => {
      if (!canEdit) return;
      const ids = selection.includes(node.id) ? selection : [node.id];
      const start = new Map<string, { x: number; y: number }>();
      for (const id of ids) {
        const target = display.nodes.find((n) => n.id === id);
        if (target) start.set(id, { x: target.x, y: target.y });
      }
      dragRef.current = {
        dragId: uuid(),
        ids,
        start,
        origin: { x: node.position.x, y: node.position.y }
      };
      await store.getState().acquireLease(ids);
    },
    [canEdit, selection, display.nodes, store]
  );

  const onNodeDrag = useCallback<OnNodeDrag>(
    (_event, node) => {
      const drag = dragRef.current;
      if (!drag) return;
      const origin = drag.start.get(node.id);
      if (!origin) return;
      const dx = node.position.x - origin.x;
      const dy = node.position.y - origin.y;
      emitDragPreview(projectId, { dragId: drag.dragId, nodeIds: drag.ids, dx, dy, ended: false });
    },
    [projectId]
  );

  const onNodeDragStop = useCallback<OnNodeDrag>(
    (_event, node) => {
      const drag = dragRef.current;
      dragRef.current = null;
      if (!drag) return;
      const origin = drag.start.get(node.id);
      if (!origin) return;
      const dx = node.position.x - origin.x;
      const dy = node.position.y - origin.y;
      emitDragPreview(projectId, { dragId: drag.dragId, nodeIds: drag.ids, dx, dy, ended: true });
      const moves = drag.ids
        .map((id) => {
          const base = drag.start.get(id);
          if (!base) return null;
          return { nodeId: id, x: Math.round(base.x + dx), y: Math.round(base.y + dy) };
        })
        .filter((m): m is { nodeId: string; x: number; y: number } => m !== null);
      if (moves.length) {
        void store.getState().moveNodes(moves).finally(() => {
          store.getState().clearDragPositions();
        });
      } else {
        store.getState().clearDragPositions();
      }
    },
    [projectId, store]
  );

  /* ---------- 文件拖放 ---------- */
  const uploadFile = useCallback(
    async (file: File): Promise<FileDTO | null> => {
      const form = new FormData();
      form.append('file', file);
      try {
        return await api.upload<FileDTO>(`/projects/${projectId}/files`, form);
      } catch (e) {
        const message = e instanceof Error ? e.message : '上传失败';
        toast.push(`上传失败：${message}`, 'danger');
        return null;
      }
    },
    [projectId, toast]
  );

  const createAssetNode = useCallback(
    async (file: File, x: number, y: number): Promise<string | null> => {
      const uploaded = await uploadFile(file);
      if (!uploaded) return null;
      const nodeId = uuid();
      try {
        await store.getState().enqueue(
          'node.create',
          { id: nodeId, type: 'asset', name: file.name.slice(0, 40) || '素材', x: Math.round(x), y: Math.round(y), params: {} },
          { label: '新建素材节点' }
        );
      } catch {
        return null;
      }
      const fileId = uploaded.id;
      try {
        await store.getState().enqueue('asset.attach', { nodeId, fileId }, { label: '绑定上传图片' });
      } catch {
        return null;
      }
      return nodeId;
    },
    [uploadFile, store]
  );

  const onDrop = useCallback(
    async (event: React.DragEvent) => {
      event.preventDefault();
      if (!canEdit) return;
      const files = Array.from(event.dataTransfer.files ?? []).filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      const position = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      const targetId = findNodeIdAt(event.clientX, event.clientY);
      const target = targetId ? display.nodes.find((n) => n.id === targetId) : undefined;

      if (target && target.type === 'asset' && files.length === 1) {
        const ok = window.confirm(`用「${files[0]!.name}」替换该素材节点？原图片会保留在历史中。`);
        if (!ok) return;
        const uploaded = await uploadFile(files[0]!);
        if (!uploaded) return;
        try {
          await store.getState().enqueue('asset.attach', { nodeId: target.id, fileId: uploaded.id }, { label: '替换素材图片' });
        } catch {
          /* 错误已在顶部提示 */
        }
        return;
      }

      if (target && target.type === 'generate') {
        const created = await createAssetNode(files[0]!, position.x - 120, position.y - 160);
        if (!created) return;
        const used = display.edges.filter((e) => e.targetId === target.id && !e.deletedAt).map((e) => e.position);
        const nextPosition = used.length ? Math.max(...used) + 1 : 0;
        try {
          await store.getState().enqueue(
            'edge.connect',
            { id: uuid(), sourceId: created, targetId: target.id, position: nextPosition, mode: 'follow' },
            { label: '连接参考图' }
          );
        } catch {
          /* 错误已在顶部提示 */
        }
        return;
      }

      // 空白处：按网格逐个创建素材节点
      const columns = 3;
      const gapX = 260;
      const gapY = 220;
      for (let index = 0; index < files.length; index += 1) {
        const col = index % columns;
        const row = Math.floor(index / columns);
        await createAssetNode(files[index]!, position.x + col * gapX - 200, position.y + row * gapY - 80);
      }
    },
    [canEdit, screenToFlowPosition, display.nodes, display.edges, uploadFile, createAssetNode, store]
  );

  /* ---------- 粘贴 ---------- */
  useEffect(() => {
    const onPaste = async (event: ClipboardEvent) => {
      if (!canEdit) return;
      const items = event.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (!file) continue;
          event.preventDefault();
          const center = screenToFlowPosition({
            x: (containerRef.current?.getBoundingClientRect().left ?? 0) + 400,
            y: (containerRef.current?.getBoundingClientRect().top ?? 0) + 300
          });
          await createAssetNode(file, center.x, center.y);
          return;
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [canEdit, screenToFlowPosition, createAssetNode]);

  /* ---------- 上传入口 ---------- */
  const openUpload = useCallback((nodeId: string | null) => {
    uploadTargetRef.current = nodeId;
    fileInputRef.current?.click();
  }, []);

  useEffect(() => onUploadRequest((nodeId) => openUpload(nodeId)), [openUpload]);

  useEffect(() => {
    const input = fileInputRef.current;
    if (!input) return;
    const onChange = async () => {
      const file = input.files?.[0];
      input.value = '';
      if (!file) return;
      const nodeId = uploadTargetRef.current;
      if (nodeId) {
        const uploaded = await uploadFile(file);
        if (uploaded) {
          try {
            await store.getState().enqueue('asset.attach', { nodeId, fileId: uploaded.id }, { label: '替换素材图片' });
          } catch {
            /* 错误已在顶部提示 */
          }
        }
        return;
      }
      const center = screenToFlowPosition({
        x: (containerRef.current?.getBoundingClientRect().left ?? 0) + 320,
        y: (containerRef.current?.getBoundingClientRect().top ?? 0) + 220
      });
      await createAssetNode(file, center.x, center.y);
    };
    input.addEventListener('change', onChange);
    return () => input.removeEventListener('change', onChange);
  }, [uploadFile, createAssetNode, screenToFlowPosition, store]);

  /* ---------- 快捷键 ---------- */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const composing = event.isComposing || event.keyCode === 229;
      if (composing) return;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;

      const state = store.getState();
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (!state.selection.length || !canEdit) return;
        event.preventDefault();
        void workbench.deleteNodes(state.selection);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd') {
        if (!state.selection.length || !canEdit) return;
        event.preventDefault();
        void workbench.duplicateNodes(state.selection);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        const id = state.selection[0];
        if (!id || !canEdit) return;
        event.preventDefault();
        void workbench.runNode(id);
        return;
      }
      if (event.key.toLowerCase() === 'f' && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        void fitView({ padding: 0.2, duration: 200 });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [store, workbench, canEdit, fitView]);

  const empty = flowNodes.length === 0;

  return (
    <div
      ref={containerRef}
      className="canvas-dots relative h-full w-full overflow-hidden"
      onDrop={onDrop}
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
    >
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onSelectionChange={handleSelectionChange}
        onConnect={onConnect}
        onConnectEnd={onConnectEnd}
        onNodeDragStart={onNodeDragStart}
        onNodeDrag={onNodeDrag}
        onNodeDragStop={onNodeDragStop}
        nodesDraggable={canEdit}
        nodesConnectable={canEdit}
        elementsSelectable
        selectionOnDrag
        panOnDrag={[1, 2]}
        panActivationKeyCode="Space"
        multiSelectionKeyCode="Shift"
        selectionMode={SelectionMode.Partial}
        zoomOnScroll={false}
        zoomOnDoubleClick={false}
        minZoom={0.15}
        maxZoom={3}
        connectionMode={ConnectionMode.Strict}
        connectionRadius={18}
        defaultEdgeOptions={{ type: 'workbench' }}
        fitView
        fitViewOptions={{ padding: 0.25 }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#262b33" />
        <ViewportPortal>
          {presence
            .filter((p) => p.userId !== myId && p.dragging)
            .map((p) => (
              <div key={p.tabId}>
                {p.dragging!.nodeIds.map((nodeId) => {
                  const node = display.nodes.find((n) => n.id === nodeId);
                  if (!node) return null;
                  return (
                    <div
                      key={nodeId}
                      style={{
                        position: 'absolute',
                        transform: `translate(${node.x + p.dragging!.dx}px, ${node.y + p.dragging!.dy}px)`,
                        width: 240,
                        height: 180,
                        borderRadius: 8,
                        border: '1px dashed rgba(53,208,216,0.8)',
                        background: 'rgba(53,208,216,0.08)',
                        pointerEvents: 'none'
                      }}
                    />
                  );
                })}
              </div>
            ))}
        </ViewportPortal>
      </ReactFlow>

      {empty ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="pointer-events-auto rounded-lg border border-line bg-panel/90 px-6 py-5 text-center shadow-xl">
            <p className="mb-1 text-[13px] text-ink">画布还是空的</p>
            <p className="mb-3 text-[12px] text-muted">拖入图片、粘贴图片，或直接新建生图节点</p>
            <div className="flex items-center justify-center gap-2">
              <button
                type="button"
                className="rounded-md border border-line bg-panel-2 px-3 py-1.5 text-[12px] text-ink hover:bg-panel-3"
                onClick={() => openUpload(null)}
              >
                上传图片
              </button>
              <button
                type="button"
                className="rounded-md border border-line bg-panel-2 px-3 py-1.5 text-[12px] text-ink hover:bg-panel-3"
                onClick={() => {
                  const center = screenToFlowPosition({
                    x: (containerRef.current?.getBoundingClientRect().left ?? 0) + 320,
                    y: (containerRef.current?.getBoundingClientRect().top ?? 0) + 220
                  });
                  void store.getState().enqueue(
                    'node.create',
                    { id: uuid(), type: 'generate', name: '生图', x: Math.round(center.x), y: Math.round(center.y), params: { prompt: '', count: 1 } },
                    { label: '新建生图节点' }
                  );
                }}
              >
                新建生图节点
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <input ref={fileInputRef} type="file" accept="image/*" className="hidden" />
      {emptyHint ? null : null}
    </div>
  );
}

export function CanvasProvider({ children }: { children: React.ReactNode }) {
  return <ReactFlowProvider>{children}</ReactFlowProvider>;
}
