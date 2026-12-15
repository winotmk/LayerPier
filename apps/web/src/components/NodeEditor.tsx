import { ChevronDown, ChevronUp, GripHorizontal, History, ImageIcon, Layers, SlidersHorizontal, Sparkles, StickyNote, Upload, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import type { CatalogModel, NodeDTO } from '@aiw/contracts';
import { useCanvasStore } from '../state/canvas';
import { useWorkbench } from './canvas/context';
import { BatchEditor } from './BatchEditor';
import { HistoryTab } from './RightDrawer';
import { VersionStrip } from './VersionStrip';
import { Button, TextArea } from './ui';

type Rect = { x: number; y: number; width: number; height: number };
type Interaction = { start: Rect; x: number; y: number; mode: 'move' | 'resize' };
const WINDOW_KEY = 'layerpier.nodeEditor';
const MARGIN = 10;
const HEADER = 42;

function readPosition(): Rect | null {
  try {
    const rect = JSON.parse(localStorage.getItem(WINDOW_KEY) ?? 'null');
    if (rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return rect;
  } catch {
    // 无持久存储时在当前会话内定位。
  }
  return null;
}

function maxHeight(area: HTMLElement) {
  const h = area.clientHeight;
  return Math.max(0, Math.min(760, h - MARGIN * 2, Math.max(185, Math.floor(h * 0.64))));
}

function clamp(rect: Rect, area: HTMLElement, collapsed: boolean): Rect {
  const width = Math.min(Math.max(342, rect.width), 1040, Math.max(0, area.clientWidth - MARGIN * 2));
  const height = Math.min(Math.max(185, rect.height), maxHeight(area));
  return {
    x: Math.max(MARGIN, Math.min(rect.x, area.clientWidth - width - MARGIN)),
    y: Math.max(MARGIN, Math.min(rect.y, area.clientHeight - (collapsed ? HEADER : height) - MARGIN)),
    width, height
  };
}

function initialPosition(area: HTMLElement, targetId: string, batch: boolean): Rect {
  const width = Math.min(batch ? 510 : 706, area.clientWidth - MARGIN * 2);
  const height = Math.min(batch ? 322 : 428, maxHeight(area));
  const right = area.clientWidth - width - MARGIN;
  const bottom = area.clientHeight - height - MARGIN;
  const base = { x: right, y: bottom, width, height };
  const target = area.querySelector('[data-node-id="' + targetId + '"]')?.getBoundingClientRect();
  if (!target) return base;
  const bounds = area.getBoundingClientRect();
  const candidates = [base, { ...base, x: MARGIN }, { ...base, y: MARGIN }, { ...base, x: MARGIN, y: MARGIN }];
  const overlap = (rect: Rect) => {
    const x = bounds.left + rect.x;
    const y = bounds.top + rect.y;
    return Math.max(0, Math.min(target.right, x + width) - Math.max(target.left, x)) *
      Math.max(0, Math.min(target.bottom, y + height) - Math.max(target.top, y));
  };
  return candidates.sort((a, b) => overlap(a) - overlap(b))[0]!;
}

function SourceEditor({ node, editable }: { node: NodeDTO; editable: boolean }) {
  const actions = useWorkbench();
  const version = useCanvasStore((state) => state.display.versions.find((item) => item.id === node.currentVersionId));
  const note = node.type === 'note';
  const text = node.params.text;
  useEffect(() => {
    if (!note || !useCanvasStore.getState().drafts[node.id]) return;
    const timer = window.setTimeout(() => void useCanvasStore.getState().flushNode(node.id), 600);
    return () => window.clearTimeout(timer);
  }, [note, node.id, text]);
  if (note) {
    return (
      <div className="h-full p-3">
        <TextArea aria-label="编辑便签" readOnly={!editable} maxLength={4000} className="h-full resize-none" value={String(node.params.text ?? '')}
          onChange={(event) => useCanvasStore.getState().setDraft(node.id, { params: { text: event.target.value } })}
          onBlur={() => void useCanvasStore.getState().flushNode(node.id)} />
      </div>
    );
  }
  return (
    <div className="scroll-thin flex h-full flex-col overflow-y-auto p-3">
      {node.nextVersion > 1 && <VersionStrip node={node} editable={editable} />}
      <div className="grid min-h-24 flex-1 place-items-center overflow-hidden rounded-lg bg-canvas">
        {version ? <img src={version.previewUrl} alt={node.name} className="size-full min-h-0 object-contain" /> : <ImageIcon className="text-muted" />}
      </div>
      <div className="mt-2 flex items-center justify-between">
        <span className="text-xs text-muted">{version ? version.width + ' × ' + version.height : '可直接粘贴图片'}</span>
        <Button disabled={!editable} onClick={() => actions.uploadAsset(node.id)}><Upload size={13} /> {version ? '更新图片' : '上传图片'}</Button>
      </div>
    </div>
  );
}

interface Props {
  nodes: NodeDTO[];
  models: CatalogModel[];
  editable: boolean;
  showHistory: boolean;
  onHistoryChange: (show: boolean) => void;
  children?: ReactNode;
}

export function NodeEditor({ nodes, models, editable, showHistory, onHistoryChange, children }: Props) {
  const panel = useRef<HTMLElement>(null);
  const interaction = useRef<Interaction | null>(null);
  const [saved, setSaved] = useState(readPosition);
  const [rect, setRect] = useState<Rect | null>(saved);
  const [collapsed, setCollapsed] = useState(false);
  const node = nodes[0]!;
  const batch = nodes.length > 1;
  const key = nodes.map((item) => item.id).join(',');
  const Icon = batch ? Layers : node.type === 'generate' ? Sparkles : node.type === 'asset' ? ImageIcon : StickyNote;

  useLayoutEffect(() => {
    const area = panel.current?.parentElement;
    if (!area) return;
    const position = () => setRect(clamp(saved ?? initialPosition(area, node.id, batch), area, collapsed));
    position();
    const observer = new ResizeObserver(position);
    observer.observe(area);
    return () => observer.disconnect();
  }, [saved, collapsed, batch, node.id]);

  useLayoutEffect(() => { setCollapsed(false); }, [key, showHistory]);

  const start = (event: PointerEvent, mode: Interaction['mode']) => {
    if (!rect || event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    interaction.current = { x: event.clientX, y: event.clientY, mode, start: rect };
  };
  const move = (event: PointerEvent) => {
    const drag = interaction.current;
    const area = panel.current?.parentElement;
    if (!drag || !area) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    const next = { ...drag.start };
    if (drag.mode === 'move') {
      next.x += dx;
      next.y += dy;
    } else {
      next.width = Math.min(next.width + dx, area.clientWidth - next.x - MARGIN);
      next.height = Math.min(next.height + dy, area.clientHeight - next.y - MARGIN);
    }
    setRect(clamp(next, area, collapsed));
  };
  const end = () => {
    if (!interaction.current || !rect) return;
    interaction.current = null;
    setSaved(rect);
    try { localStorage.setItem(WINDOW_KEY, JSON.stringify(rect)); } catch { /* 当前会话继续使用 */ }
  };

  return (
    <section ref={panel} aria-label="节点编辑器" className="pointer-events-auto absolute z-20 flex flex-col overflow-hidden rounded-xl border border-line-2 bg-panel shadow-[0_16px_52px_#0007]"
      style={rect ? { left: rect.x, top: rect.y, width: rect.width, height: collapsed ? HEADER : rect.height } : { visibility: 'hidden' }}
      onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}>
      <div className="flex h-10 shrink-0 cursor-move touch-none select-none items-center gap-2 border-b border-line bg-panel-2 px-2"
        title="拖动浮窗，双击标题栏恢复默认位置" data-editor-drag onPointerDown={(event) => start(event, 'move')}
        onDoubleClick={(event) => {
          if ((event.target as HTMLElement).closest('button')) return;
          setSaved(null);
          try { localStorage.removeItem(WINDOW_KEY); } catch { /* 本次恢复默认位置 */ }
        }}>
        <GripHorizontal className="shrink-0 text-faint" size={16} />
        <Icon size={15} className="shrink-0 text-accent" />
        <h2 className="min-w-0 flex-1 truncate font-semibold">{batch ? '已选 ' + nodes.length + ' 个节点' : node.name}</h2>
        {!batch && node.type !== 'note' && <Button size="sm" variant="ghost" className="shrink-0" onClick={() => onHistoryChange(!showHistory)}>
          {showHistory ? <><SlidersHorizontal size={13} /> 返回编辑</> : <><History size={13} /> 版本管理</>}
        </Button>}
        <Button size="sm" variant="ghost" aria-label={collapsed ? '展开参数' : '收起参数'} onClick={() => setCollapsed(!collapsed)}>
          {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </Button>
        <Button size="sm" variant="ghost" aria-label="关闭节点编辑器" onClick={() => useCanvasStore.getState().setSelection([])}><X size={15} /></Button>
      </div>
      <div className="min-h-0 flex-1" hidden={collapsed}>
        {batch ? <BatchEditor key={key} nodes={nodes} models={models} editable={editable} />
          : showHistory ? <HistoryTab key={node.id} nodeId={node.id} editable={editable} />
          : node.type === 'generate' ? children : <SourceEditor key={node.id} node={node} editable={editable} />}
      </div>
      {!collapsed && <div role="separator" aria-label="调整浮窗大小" data-editor-resize
        className="absolute bottom-0 right-0 size-4 cursor-nwse-resize touch-none"
        style={{ background: 'linear-gradient(135deg, transparent 47%, #778292 48% 54%, transparent 55% 67%, #778292 68% 74%, transparent 75%)' }}
        onPointerDown={(event) => start(event, 'resize')} />}
    </section>
  );
}
