import { useQueryClient } from '@tanstack/react-query';
import { useReactFlow } from '@xyflow/react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { GenerateParams, NodeType } from '@aiw/contracts';
import { downstreamNodes } from '@aiw/domain';
import { api, ApiError } from '../lib/api';
import { uuid } from '../lib/ids';
import { requestUpload } from '../lib/uploadBus';
import { useProjectSync } from '../hooks/useProjectSync';
import { useCanvasStore } from '../state/canvas';
import { useSession } from '../state/session';
import { TopBar } from '../components/TopBar';
import { ProjectSidebar } from '../components/ProjectSidebar';
import { CanvasProvider, CanvasView } from '../components/canvas/CanvasView';
import { WorkbenchProvider, type WorkbenchActions } from '../components/canvas/context';
import { ParamPanel } from '../components/ParamPanel';
import { RightDrawer, type DrawerTab } from '../components/RightDrawer';
import { ConflictDialog } from '../components/ConflictDialog';
import { Button, Modal, Spinner, useToast } from '../components/ui';

function ProjectWorkbench({ projectId }: { projectId: string }) {
  const store = useCanvasStore;
  const session = useSession();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { screenToFlowPosition, fitView } = useReactFlow();

  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ ids: string[]; affected: string[] } | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const role = useCanvasStore((s) => s.role);
  const archived = useCanvasStore((s) => s.archived);
  const selection = useCanvasStore((s) => s.selection);
  const conflict = useCanvasStore((s) => s.conflict);
  const jobs = useCanvasStore((s) => s.jobs);
  const saveState = useCanvasStore((s) => s.saveState);

  const canEdit = role === 'editor' || role === 'owner';

  useEffect(() => {
    store.getState().setIdentity(session.user);
  }, [session.user, store]);

  useEffect(() => {
    const onRevoked = (event: Event) => {
      const reason = (event as CustomEvent<string>).detail ?? '权限已变更';
      toast.push(`已离开项目：${reason}`, 'warn');
      navigate('/projects');
    };
    window.addEventListener('aiw:project-revoked', onRevoked);
    return () => window.removeEventListener('aiw:project-revoked', onRevoked);
  }, [navigate, toast]);

  const runNode = useCallback(
    async (nodeId: string) => {
      const state = store.getState();
      if (!state.online) {
        toast.push('当前离线，已暂停生成任务', 'warn');
        return;
      }
      if (state.archived) {
        toast.push('项目已归档，处于只读状态，无法生成', 'warn');
        return;
      }
      if (state.role === 'viewer') {
        toast.push('查看者不能运行生成', 'warn');
        return;
      }
      const node = state.nodes.find((n) => n.id === nodeId);
      if (!node) return;

      // 生成前必须等待草稿保存确认
      await state.flushNode(nodeId);

      const fresh = store.getState();
      const status = fresh.statuses[nodeId];
      if (status && (status.kind === 'invalidConfig' || status.kind === 'missingInput')) {
        toast.push(status.reasons[0]?.message ?? '当前配置不可运行', 'warn');
        return;
      }
      const currentNode = fresh.nodes.find((n) => n.id === nodeId);
      if (!currentNode) return;

      const inputs = fresh.display.edges
        .filter((e) => e.targetId === nodeId && !e.deletedAt)
        .sort((a, b) => a.position - b.position);
      const expectedInputVersionIds = inputs
        .map((edge) => {
          if (edge.mode === 'pinned') return edge.pinnedVersionId;
          const source = fresh.display.nodes.find((n) => n.id === edge.sourceId);
          return source?.currentVersionId ?? null;
        })
        .filter((v): v is string => Boolean(v));

      const draft = fresh.drafts[nodeId];
      const params = (draft?.params ?? currentNode.params) as GenerateParams;

      try {
        await api.post(`/nodes/${nodeId}/jobs`, {
          requestId: uuid(),
          expectedContentRev: currentNode.contentRev,
          expectedInputVersionIds,
          count: params.count ?? 1
        });
        toast.push('已提交生成任务，可在任务抽屉查看进度', 'ok');
        setDrawerTab('jobs');
        await queryClient.invalidateQueries({ queryKey: ['jobs', projectId] });
      } catch (e) {
        if (e instanceof ApiError) {
          if (e.status === 409) {
            toast.push(`输入或配置已变化，请确认后重试：${e.message}`, 'warn');
          } else {
            toast.push(e.message, 'danger');
          }
        } else {
          toast.push('提交生成失败', 'danger');
        }
      }
    },
    [projectId, queryClient, store, toast]
  );

  const requestDelete = useCallback(
    (ids: string[]) => {
      if (!ids.length) return;
      const state = store.getState();
      const affected = ids.flatMap((id) =>
        downstreamNodes(
          id,
          state.edges.map((e) => ({
            id: e.id,
            sourceId: e.sourceId,
            targetId: e.targetId,
            position: e.position,
            mode: e.mode,
            pinnedVersionId: e.pinnedVersionId,
            deletedAt: e.deletedAt
          }))
        )
      );
      setPendingDelete({ ids, affected: [...new Set(affected)] });
    },
    [store]
  );

  const actions: WorkbenchActions = useMemo(
    () => ({
      canEdit,
      renameNode: (id, name) => {
        const node = store.getState().display.nodes.find((n) => n.id === id);
        if (!node) return;
        store.getState().setDraft(id, { name });
        void store.getState().flushNode(id);
      },
      runNode: (id) => void runNode(id),
      openHistory: (id) => {
        store.getState().setSelection([id]);
        setDrawerTab('history');
      },
      deleteNode: (id) => requestDelete([id]),
      deleteNodes: (ids) => requestDelete(ids),
      duplicateNode: (id) => void store.getState().duplicateNodes([id]),
      duplicateNodes: (ids) => void store.getState().duplicateNodes(ids),
      openJobs: () => setDrawerTab('jobs'),
      uploadAsset: (id) => requestUpload(id)
    }),
    [canEdit, requestDelete, runNode, store]
  );

  const addNode = useCallback(
    (type: NodeType) => {
      if (!canEdit) {
        toast.push('当前角色没有编辑权限', 'warn');
        return;
      }
      const position = screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
      void store
        .getState()
        .enqueue(
          'node.create',
          {
            id: uuid(),
            type,
            name: type === 'asset' ? '素材' : type === 'generate' ? '生图' : '便签',
            x: Math.round(position.x),
            y: Math.round(position.y),
            params: type === 'generate' ? { prompt: '', count: 1 } : type === 'note' ? { text: '' } : {}
          },
          { label: `新建${type === 'asset' ? '素材' : type === 'generate' ? '生图' : '便签'}节点` }
        )
        .catch(() => undefined);
    },
    [canEdit, screenToFlowPosition, store, toast]
  );

  const selectedNode = selection.length === 1 ? store.getState().display.nodes.find((n) => n.id === selection[0]) : undefined;
  const activeJobCount = jobs.filter((job) =>
    ['queued', 'claimed', 'dispatching', 'running', 'persisting', 'unknown'].includes(job.status)
  ).length;

  return (
    <WorkbenchProvider actions={actions}>
      <div className="flex h-full flex-col bg-canvas">
        <TopBar
          onAddNode={addNode}
          onFitAll={() => void fitView({ padding: 0.2, duration: 200 })}
          onOpenJobs={() => setDrawerTab('jobs')}
          onOpenMembers={() => setDrawerTab('members')}
          onRename={(title) => void store.getState().renameProject(title)}
          activeJobCount={activeJobCount}
        />

        {saveState === 'offline' ? (
          <div className="flex items-center gap-2 border-b border-warn/40 bg-warn/10 px-3 py-1 text-[12px] text-warn">
            <AlertTriangle size={12} /> 离线只读：共享编辑与生成已暂停，未提交的文字会暂存在本地，恢复网络后自动同步。
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1">
          <ProjectSidebar
            collapsed={sidebarCollapsed}
            onToggle={() => setSidebarCollapsed((v) => !v)}
            currentProjectId={projectId}
          />

          <main className="flex min-w-0 flex-1 flex-col">
            <div className="min-h-0 flex-1">
              <CanvasView projectId={projectId} canEdit={canEdit && !archived} />
            </div>
            {selectedNode && selectedNode.type === 'generate' && !archived ? (
              <ParamPanel nodeId={selectedNode.id} canEdit={canEdit} onRun={(id) => void runNode(id)} />
            ) : null}
          </main>

          <RightDrawer
            projectId={projectId}
            tab={drawerTab}
            nodeId={selection[0] ?? null}
            onTabChange={setDrawerTab}
            onClose={() => setDrawerTab(null)}
          />
        </div>
      </div>

      <Modal
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        title="删除节点"
        description="删除会同时移除相邻连线并保留历史引用，下游节点将进入待生成状态。"
        footer={
          <>
            <Button onClick={() => setPendingDelete(null)}>取消</Button>
            <Button
              variant="danger"
              onClick={() => {
                if (pendingDelete) void store.getState().deleteNodes(pendingDelete.ids);
                setPendingDelete(null);
              }}
            >
              确认删除
            </Button>
          </>
        }
      >
        <p className="text-[12px] text-muted">将删除 {pendingDelete?.ids.length ?? 0} 个节点。</p>
        {pendingDelete?.affected.length ? (
          <div className="mt-2 rounded border border-warn/40 bg-warn/10 px-2 py-1.5">
            <p className="text-[12px] text-warn">受影响的下游节点：</p>
            <ul className="mt-1 flex flex-col gap-0.5">
              {pendingDelete.affected.map((id) => {
                const node = store.getState().display.nodes.find((n) => n.id === id);
                return (
                  <li key={id} className="text-[11px] text-muted">
                    · {node?.name ?? id}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </Modal>

      <ConflictDialog conflict={conflict} />
    </WorkbenchProvider>
  );
}

export function ProjectPage() {
  const { projectId = '' } = useParams();
  useProjectSync(projectId);

  if (!projectId) {
    return <div className="flex h-full items-center justify-center text-[13px] text-muted">缺少项目编号</div>;
  }

  return (
    <CanvasProvider>
      <ProjectWorkbench projectId={projectId} />
    </CanvasProvider>
  );
}
