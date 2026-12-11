import { Box, Clipboard, ImagePlus, ScanLine, Search, Sparkles, StickyNote, Video, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import type { NodeType } from '@aiw/contracts';
import { Button, Modal, TextInput } from '../ui';

const entries: Array<{ name: string; hint: string; icon: LucideIcon; type?: NodeType }> = [
  { type: 'generate', name: '生图', hint: '用提示词生成图片，也可接入参考图', icon: Sparkles },
  { type: 'asset', name: '图片素材', hint: '上传或粘贴图片，作为画布中的参考', icon: ImagePlus },
  { type: 'note', name: '便签', hint: '记录画布里的说明和想法', icon: StickyNote },
  { name: '图像处理', hint: '放大、裁剪、去背景', icon: ScanLine },
  { name: '视频生成', hint: '从图片生成视频', icon: Video },
  { name: '3D 模型', hint: '创建 3D 素材', icon: Box }
];

export function NodePicker({ onClose, onCreate, onUpload, onPaste }: {
  onClose: () => void;
  onCreate: (type: NodeType) => void;
  onUpload: () => void;
  onPaste: () => void;
}) {
  const [search, setSearch] = useState('');
  const keyword = search.trim().toLowerCase();
  const matches = entries.filter((entry) => `${entry.name} ${entry.hint}`.toLowerCase().includes(keyword));
  const first = matches.find((entry) => entry.type)?.type;

  return (
    <Modal open onOpenChange={(open) => { if (!open) onClose(); }} title="添加节点" description="选择要放到画布上的节点。">
      <div className="relative mb-3">
        <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
        <TextInput
          autoFocus
          value={search}
          aria-label="搜索节点"
          placeholder="搜索生图、图片素材或便签"
          className="h-9 pl-9"
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && first && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onCreate(first);
            }
          }}
        />
      </div>
      <div className="scroll-thin grid max-h-[46vh] gap-1 overflow-y-auto">
        {matches.length ? matches.map(({ name, hint, type, icon: Icon }) => (
          <button
            key={name}
            type="button"
            disabled={!type}
            onClick={() => { if (type) onCreate(type); }}
            className="flex w-full items-center gap-3 rounded-lg border border-transparent px-2.5 py-2 text-left enabled:hover:border-line enabled:hover:bg-panel-2 focus-visible:border-accent-dim focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-55"
          >
            <span className={`grid size-9 shrink-0 place-items-center rounded-lg ${type ? 'bg-accent/10 text-accent' : 'bg-panel-3 text-muted'}`}><Icon size={16} /></span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium text-ink">{name}</span>
              <span className="block truncate text-[11px] text-muted">{hint}</span>
            </span>
            {type ? null : <span className="shrink-0 text-[11px] text-muted">待开放</span>}
          </button>
        )) : <p className="py-5 text-center text-muted">没有匹配的节点</p>}
      </div>
      <div className="mt-3 flex gap-2 border-t border-line pt-3">
        <Button size="sm" onClick={onUpload}><ImagePlus size={13} /> 上传图片</Button>
        <Button size="sm" variant="ghost" onClick={onPaste}><Clipboard size={13} /> 粘贴图片</Button>
      </div>
    </Modal>
  );
}
