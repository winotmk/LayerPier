import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, Loader2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { NodeDTO, VersionDTO } from '@aiw/contracts';
import { api } from '../lib/api';
import { useCanvasStore } from '../state/canvas';
import { Button, Modal, useToast } from './ui';

export function useVersions(nodeId: string | null) {
  const nextVersion = useCanvasStore((s) => s.nodes.find((node) => node.id === nodeId)?.nextVersion);
  const query = useInfiniteQuery({
    queryKey: ['versions', nodeId, nextVersion],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => api.page<VersionDTO>('/nodes/' + nodeId + '/versions', { limit: 24, cursor: pageParam }, signal),
    getNextPageParam: (page) => page.nextCursor,
    enabled: Boolean(nodeId),
    staleTime: 0
  });
  return { ...query, versions: query.data?.pages.flatMap((page) => page.data) ?? [] };
}

export function DeleteVersion({ version, current }: { version: VersionDTO; current: boolean }) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const pinned = useCanvasStore((state) => state.display.edges.some((edge) => !edge.deletedAt && edge.pinnedVersionId === version.id));
  const queryClient = useQueryClient();
  const toast = useToast();

  const remove = async () => {
    setSaving(true);
    try {
      await useCanvasStore.getState().enqueue('version.delete', {
        nodeId: version.nodeId, versionId: version.id
      }, { label: '删除版本' });
      setOpen(false);
      await queryClient.invalidateQueries({ queryKey: ['versions', version.nodeId] });
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '删除版本失败', 'danger');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Button size="sm" variant="ghost" aria-label={'删除版本 v' + version.number} title="删除版本" onClick={() => setOpen(true)}>
        <Trash2 size={13} className="text-danger" />
      </Button>
      <Modal open={open} onOpenChange={setOpen} title={'删除版本 v' + version.number + '？'}
        description={pinned ? '有下游参考图固定了此版本，请先取消固定。'
          : current ? '将切换到剩余的最新版本，跟随输出的节点也会更新。删除最后一张后，此节点会清空输出。'
          : '这张图片将从节点的版本列表中移除。'}
        footer={<>
          <Button onClick={() => setOpen(false)}>{pinned ? '知道了' : '取消'}</Button>
          {!pinned && <Button variant="danger" disabled={saving} onClick={() => void remove()}>确认删除版本</Button>}
        </>}>
        <img src={version.thumbUrl} className="mx-auto h-32 rounded-lg object-contain" alt={'v' + version.number} />
      </Modal>
    </>
  );
}

export function VersionStrip({ node, editable }: { node: NodeDTO; editable: boolean }) {
  const query = useVersions(node.id);
  const toast = useToast();
  const choose = async (version: VersionDTO) => {
    try {
      await useCanvasStore.getState().selectVersion(version);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '版本切换失败', 'danger');
      void query.refetch();
    }
  };
  if (query.isError) return <Button size="sm" onClick={() => void query.refetch()}>重新读取版本</Button>;
  if (query.isPending) return <Loader2 className="animate-spin text-muted" size={14} />;
  if (!query.versions.length) return null;

  return (
    <div className="mb-2 flex items-center gap-2">
      <span className="shrink-0 text-xs text-muted">输出版本</span>
      <div className="scroll-thin flex min-w-0 items-center gap-1.5 overflow-x-auto py-1" aria-label="输出版本">
        {query.versions.map((version) => {
          const active = node.currentVersionId === version.id;
          return (
            <button key={version.id} type="button" disabled={!editable} aria-pressed={active}
              aria-label={'切换到 v' + version.number} title={'v' + version.number + ' · ' + (version.configSnapshot?.prompt ?? node.name)}
              className={'relative h-12 w-16 shrink-0 overflow-hidden rounded-md border bg-canvas ' +
                (active ? 'border-accent ring-1 ring-inset ring-accent' : 'border-line-2 hover:border-muted')}
              onClick={() => void choose(version)}>
              <img alt="" src={version.thumbUrl} className="size-full object-contain" loading="lazy" />
              <span className="absolute bottom-0 left-0 rounded-tr bg-black/80 px-1 text-[10px] text-white">v{version.number}</span>
              {active && <Check size={14} className="absolute right-0 top-0 rounded-bl bg-accent p-0.5 text-canvas" />}
            </button>
          );
        })}
        {query.hasNextPage && <Button variant="ghost" size="sm" className="shrink-0" disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}>更多 <ChevronRight size={12} /></Button>}
      </div>
    </div>
  );
}
