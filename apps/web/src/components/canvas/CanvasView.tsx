import {
  Background,
  BackgroundVariant,
  ConnectionLineType,
  ConnectionMode,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  getViewportForBounds,
  getNodesBounds as boundsOfNodes,
  useReactFlow,
  useViewport,
  ViewportPortal,
  type Connection,
  type Edge,
  type OnConnectEnd,
  type OnNodeDrag,
  type Node as FlowNode,
  type NodeChange,
  type Viewport,
  type OnSelectionChangeParams
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { ImagePlus, Maximize, Minus, Plus, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CatalogModel, FileDTO, NodeType } from '@aiw/contracts';
import { api } from '../../lib/api';
import { uuid } from '../../lib/ids';
import { preferredModel } from '../../lib/model';
import { useCanvasStore } from '../../state/canvas';
import { emitDragPreview, emitPresence } from '../../hooks/useProjectSync';
import { onUploadRequest } from '../../lib/uploadBus';
import { AssetNode, GenerateNode, NoteNode } from './nodes';
import { NodePicker } from './NodePicker';
import { WorkbenchEdge, type EdgeStyle } from './edges';
import { Button, useToast } from '../ui';
import { useWorkbench } from './context';

const EMPTY_DATA: Record<string, unknown> = {};
const NODE_NAMES: Record<NodeType, string> = { asset: '图片素材', generate: '生图', note: '便签' };
const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp';
const IMAGE_GAP_X = 294;
const IMAGE_GAP_Y = 240;

type Point = { x: number; y: number };
export interface NodePickerPosition { point?: Point }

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
  models: CatalogModel[];
  defaultModelId?: string | null;
  edgeStyle: EdgeStyle;
  nodePicker: NodePickerPosition | null;
  onNodePickerChange: (position: NodePickerPosition | null) => void;
  onSelectionChange?: (ids: string[]) => void;
}

function readViewport(key: string): Viewport | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) &&
      Number.isFinite(saved.zoom) && saved.zoom >= 0.15 && saved.zoom <= 3) return saved;
  } catch {
    // 存储不可用时适配当前项目。
  }
}

function findNodeIdAt(x: number, y: number): string | null {
  const element = document.elementFromPoint(x, y);
  const holder = element?.closest('[data-node-id]') as HTMLElement | null;
  return holder?.dataset.nodeId ?? null;
}

function isImageFile(file: File) {
  return file.type.startsWith('image/') || (!file.type && /\.(png|jpe?g|webp)$/i.test(file.name));
}

function isEditingText(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || Boolean(target.closest('input, textarea, select, [role="dialog"]')));
}

function ZoomControls() {
  const { zoom } = useViewport();
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  return (
    <div className="ml-auto flex h-8 items-center gap-1">
      <Button size="sm" variant="ghost" aria-label="缩小" onClick={() => void zoomOut({ duration: 150 })}><Minus size={13} /></Button>
      <span className="w-11 text-center text-[11px] font-medium tabular-nums text-muted">{Math.round(zoom * 100)}%</span>
      <Button size="sm" variant="ghost" aria-label="放大" onClick={() => void zoomIn({ duration: 150 })}><Plus size={13} /></Button>
      <span className="mx-0.5 h-4 w-px bg-line" />
      <Button size="sm" variant="ghost" aria-label="适配画布" onClick={() => void fitView({ padding: 0.2, duration: 200 })}><Maximize size={13} /></Button>
    </div>
  );
}

export function CanvasView({ projectId, canEdit, models, defaultModelId, edgeStyle, nodePicker, onNodePickerChange, onSelectionChange }: CanvasViewProps) {
  const store = useCanvasStore;
  const toast = useToast();
  const workbench = useWorkbench();
  const { screenToFlowPosition, fitView, getNodesBounds, getViewport, setViewport, viewportInitialized } = useReactFlow();

  const display = useCanvasStore((s) => s.display);
  const selection = useCanvasStore((s) => s.selection);
  const presence = useCanvasStore((s) => s.presence);
  const myId = useCanvasStore((s) => s.me?.id ?? '');
  const dragPositions = useCanvasStore((s) => s.dragPositions);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewportKey = 'layerpier.viewport.' + myId + '.' + projectId;
  const [initialViewport] = useState(() => readViewport(viewportKey));
  const fitInitially = useRef(!initialViewport && display.nodes.some((node) => !node.deletedAt));
  const [measurements, setMeasurements] = useState<Record<string, { width: number; height: number }>>({});
  const pointerRef = useRef<Point | null>(null);
  const dragRef = useRef<{ dragId: string; ids: string[]; start: Map<string, Point> } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetRef = useRef<{ nodeId: string | null; point?: Point }>({ nodeId: null });
  const dragDepth = useRef(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [importing, setImporting] = useState(0);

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
          position: dragPositions[n.id] ?? { x: n.x, y: n.y },
          data: EMPTY_DATA,
          measured: measurements[n.id],
          selected: selection.includes(n.id),
          draggable: canEdit
        })),
    [display.nodes, selection, canEdit, dragPositions, measurements]
  );

  // 受控节点必须保留测量值，否则重新选择或远端更新时会丢失节点范围。
  useLayoutEffect(() => {
    const canvas = containerRef.current;
    if (!fitInitially.current || !canvas || !viewportInitialized || !flowNodes.length) return;
    if (flowNodes.some((node) => !node.measured?.width || !node.measured.height)) return;
    const bounds = boundsOfNodes(flowNodes);
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    fitInitially.current = false;
    const viewport = getViewportForBounds(bounds, canvas.clientWidth, canvas.clientHeight, 0.15, 1.15, 0.2);
    const free = Math.max(0, canvas.clientHeight - bounds.height * viewport.zoom);
    viewport.y -= Math.min(182, free * 0.32);
    void setViewport(viewport);
  }, [viewportInitialized, setViewport, flowNodes]);

  const flowEdges: Edge[] = useMemo(
    () =>
      display.edges
        .filter((e) => !e.deletedAt)
        .map((e) => ({
          id: e.id,
          source: e.sourceId,
          target: e.targetId,
          sourceHandle: 'out',
          targetHandle: `in-${e.id}`,
          type: 'workbench',
          data: { lineStyle: edgeStyle },
          selected: related.edgeIds.has(e.id)
        })),
    [display.edges, related, edgeStyle]
  );

  useEffect(() => {
    const canvas = containerRef.current;
    if (!canvas) return;
    let width = canvas.clientWidth;
    let height = canvas.clientHeight;
    let frame = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const next = entry.contentRect;
      const shrank = next.width < width - 1 || next.height < height - 1;
      width = next.width;
      height = next.height;
      if (!shrank || width < 100 || height < 100) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const state = store.getState();
        if (!state.selection.length) return;
        const selected = new Set(state.selection);
        const nearby = new Set(selected);
        for (const edge of state.display.edges) {
          if (!edge.deletedAt && (selected.has(edge.sourceId) || selected.has(edge.targetId))) {
            nearby.add(edge.sourceId);
            nearby.add(edge.targetId);
          }
        }
        const bounds = getNodesBounds([...nearby]);
        const viewport = getViewport();
        const left = bounds.x * viewport.zoom + viewport.x;
        const top = bounds.y * viewport.zoom + viewport.y;
        const margin = 18;
        if (left >= margin && top >= margin &&
          left + bounds.width * viewport.zoom <= width - margin &&
          top + bounds.height * viewport.zoom <= height - margin) return;
        void fitView({ nodes: [...nearby].map((id) => ({ id })), padding: 0.16, maxZoom: viewport.zoom, duration: 160 });
      });
    });
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [fitView, getNodesBounds, getViewport, store]);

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
    const dimensions = changes.filter((change) => change.type === 'dimensions');
    if (dimensions.length) {
      setMeasurements((previous) => {
        let next = previous;
        for (const { id, dimensions: size } of dimensions) {
          if (!size || (size.width === previous[id]?.width && size.height === previous[id]?.height)) continue;
          if (next === previous) next = { ...previous };
          next[id] = size;
        }
        return next;
      });
    }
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

  const insertionPoint = useCallback((point?: Point): Point => {
    if (point) return screenToFlowPosition(point);
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    const center = screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
    return { x: center.x - 128, y: center.y - 95 };
  }, [screenToFlowPosition]);

  const createNode = useCallback(async (type: NodeType, point?: Point, sourceId?: string) => {
    if (!canEdit || store.getState().projectId !== projectId) return;
    const origin = insertionPoint(point);
    const composerOffset = type === 'generate' && !point ? 65 : 0;
    const compatible = type === 'generate' ? models.filter((model) =>
      sourceId ? model.capabilities.imageToImage : model.capabilities.textToImage) : [];
    const model = preferredModel(compatible, defaultModelId);
    const id = uuid();
    const node = {
      id,
      type,
      name: NODE_NAMES[type],
      x: Math.round(origin.x),
      y: Math.round(origin.y - composerOffset),
      params: type === 'generate' ? { count: 1, ...model?.defaults, prompt: '' } : type === 'note' ? { text: '' } : {},
      modelId: model?.id
    };
    const options = { label: `新建${node.name}节点` };
    try {
      if (sourceId) {
        await store.getState().enqueue('node.createWithInputs', { node, inputs: [{ sourceId, mode: 'follow' }] }, options);
      } else {
        await store.getState().enqueue('node.create', node, options);
      }
      if (store.getState().projectId === projectId) store.getState().setSelection([id]);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '无法添加节点', 'danger');
    }
  }, [canEdit, insertionPoint, models, defaultModelId, projectId, store, toast]);

  /* ---------- 拖线到空白处：快捷创建已连接的生图节点 ---------- */
  const onConnectEnd = useCallback<OnConnectEnd>(
    (event, connectionState) => {
      if (connectionState.toNode || connectionState.isValid || connectionState.fromHandle?.type !== 'source') return;
      const sourceId = connectionState.fromNode?.id;
      if (!sourceId) return;
      const pointer = 'clientX' in event ? event : event.changedTouches[0];
      if (!pointer) return;
      const point = { x: pointer.clientX, y: pointer.clientY };
      const target = document.elementFromPoint(point.x, point.y);
      if (target?.classList.contains('react-flow__pane') && containerRef.current?.contains(target)) {
        void createNode('generate', point, sourceId);
      }
    },
    [createNode]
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
    (_event, node, dragged) => {
      if (!canEdit) return;
      const ids = dragged.length ? dragged.map((item) => item.id) : [node.id];
      const start = new Map<string, { x: number; y: number }>();
      for (const id of ids) {
        const target = display.nodes.find((n) => n.id === id);
        if (target) start.set(id, { x: target.x, y: target.y });
      }
      dragRef.current = {
        dragId: uuid(),
        ids,
        start
      };
    },
    [canEdit, display.nodes]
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
      // 命令入队即接管预览，避免上一次请求返回时清掉下一次拖动。
      if (moves.length && (dx || dy)) void store.getState().moveNodes(moves);
      store.getState().clearDragPositions();
    },
    [projectId, store]
  );

  const importImages = useCallback(async (files: File[], point?: Point, targetId?: string | null, pasted = false) => {
    const initial = store.getState();
    if (!canEdit || initial.projectId !== projectId) return;
    const images = files.filter(isImageFile);
    if (!images.length) {
      if (files.length) toast.push('请选择 PNG、JPEG 或 WebP 图片', 'warn');
      return;
    }
    const target = initial.nodes.find((node) => node.id === targetId && !node.deletedAt);
    const attach = target?.type === 'asset' && images.length === 1;
    const reference = target?.type === 'generate';
    const origin = reference ? { x: target.x - IMAGE_GAP_X, y: target.y } : insertionPoint(point);
    const created: string[] = [];
    setImporting((count) => count + images.length);
    try {
      for (const [index, file] of images.entries()) {
        if (store.getState().projectId !== projectId) return;
        const name = pasted ? (images.length === 1 ? '粘贴图片' : `粘贴图片 ${index + 1}`) : file.name.replace(/\.[^.]+$/, '').trim().slice(0, 80) || '图片素材';
        try {
          const form = new FormData();
          form.append('file', file);
          const uploaded = await api.upload<FileDTO>(`/projects/${projectId}/files`, form);
          const current = store.getState();
          if (current.projectId !== projectId) return;
          if (attach) {
            await current.enqueue('asset.attach', { nodeId: target.id, fileId: uploaded.id }, { label: '更新素材图片' });
            created.push(target.id);
            continue;
          }

          const id = uuid();
          const x = Math.round(origin.x + (reference ? 0 : index % 3) * IMAGE_GAP_X);
          let y = Math.round(origin.y + (reference ? index : Math.floor(index / 3)) * IMAGE_GAP_Y);
          while (current.nodes.some((node) => !node.deletedAt && Math.abs(node.x - x) < 256 && Math.abs(node.y - y) < 220)) {
            y += IMAGE_GAP_Y;
          }
          await current.enqueue('node.create', { id, type: 'asset', name, x, y, fileId: uploaded.id }, { label: '导入图片' });
          created.push(id);
          if (reference && store.getState().projectId === projectId) {
            const message = await store.getState().connectNodes(id, target.id);
            if (message) toast.push(`已导入「${name}」，连接失败：${message}`, 'warn');
          }
        } catch (error) {
          if (store.getState().projectId !== projectId) return;
          const message = error instanceof Error ? error.message : '请稍后重试';
          toast.push(`「${name}」导入失败：${message}`, 'danger');
        }
      }
      if (created.length && store.getState().projectId === projectId) {
        store.getState().setSelection(reference ? [target.id] : created);
      }
    } finally {
      setImporting((count) => count - images.length);
    }
  }, [canEdit, insertionPoint, projectId, store, toast]);

  const onDrop = (event: React.DragEvent) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    dragDepth.current = 0;
    setIsDraggingFiles(false);
    const point = { x: event.clientX, y: event.clientY };
    void importImages(Array.from(event.dataTransfer.files), point, findNodeIdAt(point.x, point.y));
  };

  const pasteImages = useCallback((files: File[], point?: Point) => {
    const state = store.getState();
    const selectedAsset = state.selection.length === 1 ? state.nodes.find((node) =>
      node.id === state.selection[0] && node.type === 'asset' && !node.deletedAt && !node.currentVersionId
    ) : undefined;
    void importImages(files, point, selectedAsset?.id, true);
  }, [importImages, store]);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (!canEdit || event.defaultPrevented || !event.clipboardData) return;
      const referenceId = event.target instanceof HTMLTextAreaElement ? event.target.dataset.referenceNode : undefined;
      if (isEditingText(event.target) && (!referenceId || event.clipboardData.getData('text/plain'))) return;
      const files = Array.from(event.clipboardData.files).filter(isImageFile);
      if (!files.length) {
        for (const item of Array.from(event.clipboardData.items)) {
          const file = item.kind === 'file' ? item.getAsFile() : null;
          if (file && isImageFile(file)) files.push(file);
        }
      }
      if (!files.length) return;
      event.preventDefault();
      if (referenceId) void importImages(files, undefined, referenceId, true);
      else pasteImages(files, pointerRef.current ?? undefined);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [canEdit, importImages, pasteImages]);

  const readClipboard = async (point?: Point) => {
    try {
      const items = await navigator.clipboard.read();
      const files: File[] = [];
      for (const item of items) {
        const type = item.types.find((mime) => mime.startsWith('image/'));
        if (type) files.push(new File([await item.getType(type)], 'clipboard-image', { type }));
      }
      if (files.length) pasteImages(files, point);
      else toast.push('剪贴板里没有图片', 'warn');
    } catch {
      toast.push('请在画布上按 Ctrl+V 或 ⌘V 粘贴图片', 'warn');
    }
  };

  const openUpload = useCallback((nodeId: string | null, point?: Point) => {
    if (!canEdit || !fileInputRef.current) return;
    uploadTargetRef.current = { nodeId, point };
    fileInputRef.current.multiple = !nodeId;
    fileInputRef.current.click();
  }, [canEdit]);
  useEffect(() => onUploadRequest(openUpload), [openUpload]);

  /* ---------- 快捷键 ---------- */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const composing = event.isComposing || event.keyCode === 229;
      if (composing) return;
      if (event.defaultPrevented || isEditingText(event.target)) return;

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
        const id = state.selection.length === 1 ? state.selection[0] : undefined;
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
    <div className="flex h-full w-full flex-col">
    <div
      ref={containerRef}
      className="canvas-dots relative min-h-0 w-full flex-1 overflow-hidden"
      data-canvas-viewport
      onPointerMove={(event) => { pointerRef.current = { x: event.clientX, y: event.clientY }; }}
      onPointerLeave={() => { pointerRef.current = null; }}
      onDrop={onDrop}
      onDragEnter={(event) => {
        if (!canEdit || !event.dataTransfer.types.includes('Files')) return;
        dragDepth.current += 1;
        setIsDraggingFiles(true);
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setIsDraggingFiles(false);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = canEdit ? 'copy' : 'none';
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
        onPaneContextMenu={(event) => {
          if (!canEdit) return;
          event.preventDefault();
          onNodePickerChange({ point: { x: event.clientX, y: event.clientY } });
        }}
        onNodeDragStart={onNodeDragStart}
        onNodeDrag={onNodeDrag}
        onNodeDragStop={onNodeDragStop}
        nodesDraggable={canEdit}
        nodesConnectable={canEdit}
        elementsSelectable
        selectionOnDrag
        panOnDrag={[1]}
        panActivationKeyCode="Space"
        multiSelectionKeyCode={['Shift', 'Control', 'Meta']}
        deleteKeyCode={null}
        defaultViewport={initialViewport}
        onMoveEnd={(_event, viewport) => {
          try {
            localStorage.setItem(viewportKey, JSON.stringify(viewport));
          } catch {
            // 平移和缩放始终只影响本机视角。
          }
        }}
        selectionMode={SelectionMode.Partial}
        zoomOnScroll
        zoomOnDoubleClick={false}
        minZoom={0.15}
        maxZoom={3}
        connectionMode={ConnectionMode.Strict}
        connectionLineType={edgeStyle === 'curve' ? ConnectionLineType.Bezier : ConnectionLineType.SmoothStep}
        connectionRadius={18}
        defaultEdgeOptions={{ type: 'workbench' }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--color-line-2)" />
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
        <div className="pointer-events-none absolute inset-0 grid place-items-center p-4">
          <div className="pointer-events-auto w-full max-w-sm rounded-2xl border border-line-2 bg-panel/95 px-5 py-6 text-center shadow-2xl">
            <div className="mx-auto mb-3 grid size-12 place-items-center rounded-xl border border-accent/25 bg-accent/10 text-accent">
              <ImagePlus size={22} strokeWidth={1.6} />
            </div>
            <h2 className="text-lg font-semibold text-ink">{canEdit ? '从一张图开始' : '画布还没有节点'}</h2>
            {canEdit ? (
              <>
                <p className="mt-1.5 text-[12px] leading-6 text-muted">粘贴或拖入图片作为素材，也可以直接新建生图节点。</p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  <Button variant="primary" onClick={() => void createNode('generate')}><Sparkles size={14} /> 新建生图节点</Button>
                  <Button onClick={() => openUpload(null)}><ImagePlus size={14} /> 上传图片</Button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {canEdit && isDraggingFiles ? (
        <div className="pointer-events-none absolute inset-3 z-20 rounded-xl border-2 border-dashed border-accent/65 bg-accent/5" />
      ) : null}
      {importing > 0 ? (
        <p role="status" className="absolute left-4 top-4 z-20 rounded-lg border border-accent-dim bg-panel px-3 py-2 text-[12px] text-accent">正在导入 {importing} 张图片…</p>
      ) : null}

      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        aria-label="选择图片文件"
        className="hidden"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          const { nodeId, point } = uploadTargetRef.current;
          void importImages(files, point, nodeId);
        }}
      />
      {canEdit && nodePicker ? (
        <NodePicker
          onClose={() => onNodePickerChange(null)}
          onCreate={(type) => {
            onNodePickerChange(null);
            void createNode(type, nodePicker.point);
          }}
          onUpload={() => {
            onNodePickerChange(null);
            openUpload(null, nodePicker.point);
          }}
          onPaste={() => {
            onNodePickerChange(null);
            void readClipboard(nodePicker.point);
          }}
        />
      ) : null}
    </div>
    <div className="flex h-9 shrink-0 items-center gap-2 border-t border-line bg-canvas px-3">
      {canEdit ? <span className="truncate text-[11px] text-muted">拖入或粘贴图片 · Shift 多选 · 空格拖动画布</span> : null}
      <ZoomControls />
    </div>
    </div>
  );
}

export function CanvasProvider({ children }: { children: React.ReactNode }) {
  return <ReactFlowProvider>{children}</ReactFlowProvider>;
}
