import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useReactFlow } from '@xyflow/react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ACTIVE_JOB_STATUSES, type CatalogModel, type CatalogResponse, type GenerateParams, type JobDTO } from '@aiw/contracts';
import { downstreamNodes } from '@aiw/domain';
import { api, ApiError } from '../lib/api';
import { uuid } from '../lib/ids';
import { requestUpload } from '../lib/uploadBus';
import { useProjectSync } from '../hooks/useProjectSync';
import { useCanvasStore, waitForPending } from '../state/canvas';
import { useSession } from '../state/session';
import { TopBar } from '../components/TopBar';
import { ProjectSidebar } from '../components/ProjectSidebar';
import { CanvasProvider, CanvasView, type NodePickerPosition } from '../components/canvas/CanvasView';
import type { EdgeStyle } from '../components/canvas/edges';
import { WorkbenchProvider, type WorkbenchActions } from '../components/canvas/context';
import { NodeEditor } from '../components/NodeEditor';
import { ParamPanel } from '../components/ParamPanel';
import { RightDrawer, type DrawerTab } from '../components/RightDrawer';
import { ConflictDialog } from '../components/ConflictDialog';
import { Button, Modal, useToast } from '../components/ui';

const EMPTY_MODELS: CatalogModel[] = [];
const EDGE_STYLE_KEY = 'layerpier.canvas.edgeStyle';

function ProjectWorkbench({ projectId }: { projectId: string }) {
  const store = useCanvasStore;
  const session = useSession();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { fitView } = useReactFlow();

  const [historyId, setHistoryId] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ ids: string[]; affected: string[] } | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.innerWidth < 900);
  useEffect(() => {
    const compact = window.matchMedia('(max-width: 899px)');
    const updateSidebar = () => setSidebarCollapsed(compact.matches);
    compact.addEventListener('change', updateSidebar);
    return () => compact.removeEventListener('change', updateSidebar);
  }, []);
  const [edgeStyle, setEdgeStyle] = useState<EdgeStyle>(() => {
    try {
      return localStorage.getItem(EDGE_STYLE_KEY) === 'curve' ? 'curve' : 'step';
    } catch {
      return 'step';
    }
  });
  const [nodePicker, setNodePicker] = useState<NodePickerPosition | null>(null);
  const submitting = useRef(new Set<string>());
  const [submittingNodes, setSubmittingNodes] = useState<ReadonlySet<string>>(() => new Set());

  const role = useCanvasStore((s) => s.role);
  const archived = useCanvasStore((s) => s.archived);
  const loaded = useCanvasStore((s) => s.loaded && s.projectId === projectId);
  const selection = useCanvasStore((s) => s.selection);
  const displayNodes = useCanvasStore((s) => s.display.nodes);
  const selectedNodes = useMemo(() => displayNodes.filter((n) => selection.includes(n.id) && !n.deletedAt), [displayNodes, selection]);
  const selectedNode = selectedNodes.length === 1 ? selectedNodes[0] : undefined;
  useEffect(() => {
    if (historyId && historyId !== selectedNode?.id) setHistoryId(null);
  }, [historyId, selectedNode?.id]);
  const conflict = useCanvasStore((s) => s.conflict);
  const jobs = useCanvasStore((s) => s.jobs);
  const saveState = useCanvasStore((s) => s.saveState);
  const saveMessage = useCanvasStore((s) => s.saveMessage);
  const online = useCanvasStore((s) => s.online);
  const connected = useCanvasStore((s) => s.connected);

  const canEdit = loaded && !archived && (role === 'editor' || role === 'owner');
  const canChangeGraph = canEdit && online && saveState !== 'offline';
  const catalog = useQuery<CatalogResponse>({
    queryKey: ['catalog'],
    queryFn: () => api.get<CatalogResponse>('/catalog'),
    staleTime: 60_000
  });
  const models = catalog.data?.models ?? EMPTY_MODELS;
  useEffect(() => {
    try {
      localStorage.setItem(EDGE_STYLE_KEY, edgeStyle);
    } catch {
      // 连线偏好仍在当前会话生效。
    }
  }, [edgeStyle]);
  const jobsQuery = useQuery<JobDTO[]>({
    queryKey: ['jobs', projectId],
    queryFn: () => api.get<JobDTO[]>(`/projects/${projectId}/jobs`),
    enabled: loaded && online,
    refetchInterval: (query) => !connected || query.state.data?.some((job) => ACTIVE_JOB_STATUSES.includes(job.status)) ? 2500 : false
  });
  useEffect(() => {
    store.getState().setModels(new Map(models.map((model) => [model.id, {
      id: model.id,
      modelKey: `${model.revisionId}:${model.externalId}`,
      capabilities: model.capabilities,
      enabled: true
    }])));
  }, [models, store]);
  useEffect(() => {
    if (loaded && jobsQuery.data) store.getState().setJobs(jobsQuery.data);
  }, [loaded, jobsQuery.data, store]);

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
      if (state.projectId !== projectId || !state.loaded || state.archived || state.role === 'viewer') return;
      if (!state.online || state.saveState === 'offline') return toast.push('已离线，请恢复连接后生成', 'warn');
      if (!state.nodes.some((n) => n.id === nodeId && n.type === 'generate' && !n.deletedAt)) return;
      if (submitting.current.has(nodeId) || state.jobs.some((job) => job.nodeId === nodeId && ACTIVE_JOB_STATUSES.includes(job.status))) return;

      submitting.current.add(nodeId);
      setSubmittingNodes(new Set(submitting.current));
      try {
        if (!(await waitForPending(5000)) || !(await state.flushNode(nodeId))) {
          if (store.getState().projectId === projectId) toast.push(store.getState().saveMessage ?? '参数尚未保存，请重试', 'warn');
          return;
        }
        const fresh = store.getState();
        if (fresh.projectId !== projectId) return;
        const currentNode = fresh.nodes.find((n) => n.id === nodeId && !n.deletedAt);
        if (!currentNode) return;
        const status = fresh.statuses[nodeId];
        if (status && ['invalidConfig', 'missingInput'].includes(status.kind)) {
          toast.push(status.reasons[0]?.message ?? '当前配置不可运行', 'warn');
          return;
        }
        const params = currentNode.params as GenerateParams;
        if (!params.prompt?.trim()) return toast.push('请输入提示词', 'warn');

        const expectedInputVersionIds = fresh.edges
          .filter((edge) => edge.targetId === nodeId && !edge.deletedAt)
          .sort((a, b) => a.position - b.position)
          .map((edge) => edge.mode === 'pinned'
            ? edge.pinnedVersionId
            : fresh.nodes.find((source) => source.id === edge.sourceId)?.currentVersionId);
        if (expectedInputVersionIds.some((id) => !id)) return toast.push('参考图尚未就绪', 'warn');

        await api.post(`/nodes/${nodeId}/jobs`, {
          requestId: uuid(),
          expectedContentRev: currentNode.contentRev,
          expectedInputVersionIds,
          count: params.count ?? 1
        });
        if (store.getState().projectId === projectId) toast.push('已提交生图任务', 'ok');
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
      } finally {
        submitting.current.delete(nodeId);
        setSubmittingNodes(new Set(submitting.current));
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
      submittingNodes,
      renameNode: (id, name) => {
        const node = store.getState().display.nodes.find((n) => n.id === id);
        if (!node) return;
        store.getState().setDraft(id, { name });
        void store.getState().flushNode(id);
      },
      runNode: (id) => void runNode(id),
      openHistory: (id) => {
        store.getState().setSelection([id]);
        setHistoryId(id);
      },
      deleteNode: (id) => requestDelete([id]),
      deleteNodes: (ids) => requestDelete(ids),
      duplicateNode: (id) => void store.getState().duplicateNodes([id]),
      duplicateNodes: (ids) => void store.getState().duplicateNodes(ids),
      openJobs: () => setDrawerTab('jobs'),
      uploadAsset: (id) => requestUpload(id)
    }),
    [canEdit, requestDelete, runNode, store, submittingNodes]
  );

  const activeJobCount = jobs.filter((job) => ACTIVE_JOB_STATUSES.includes(job.status)).length;

  if (!loaded) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-canvas text-muted">
        {saveState === 'error' ? (
          <>
            <AlertTriangle size={18} className="text-warn" />
            <p>{saveMessage ?? '项目加载失败'}</p>
            <div className="flex gap-2">
              <Button onClick={() => navigate('/projects')}>返回项目列表</Button>
              <Button onClick={() => window.location.reload()}>重试</Button>
            </div>
          </>
        ) : <><Loader2 size={20} className="animate-spin text-accent" /> 正在打开画布…</>}
      </div>
    );
  }

  return (
    <WorkbenchProvider actions={actions}>
      <div className="flex h-full flex-col bg-canvas">
        <TopBar
          onAddNode={() => setNodePicker({})}
          canAddNode={canChangeGraph}
          edgeStyle={edgeStyle}
          onEdgeStyleChange={setEdgeStyle}
          onFitAll={() => void fitView({ padding: 0.2, duration: 200 })}
          onOpenJobs={() => setDrawerTab('jobs')}
          onOpenMembers={() => setDrawerTab('members')}
          onRename={(title) => void store.getState().renameProject(title)}
          activeJobCount={activeJobCount}
        />

        {saveState === 'offline' ? (
          <div className="flex items-center gap-2 border-b border-warn/40 bg-warn/10 px-3 py-1 text-[12px] text-warn">
            <AlertTriangle size={12} /> 已离线，恢复连接后可继续上传、连线和生图。
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1">
          <ProjectSidebar
            collapsed={sidebarCollapsed}
            onToggle={() => setSidebarCollapsed((v) => !v)}
            currentProjectId={projectId}
          />

          <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
            <div className="min-h-0 flex-1">
              <CanvasView
                projectId={projectId}
                canEdit={canChangeGraph}
                models={models}
                defaultModelId={catalog.data?.defaultModelId}
                edgeStyle={edgeStyle}
                nodePicker={nodePicker}
                onNodePickerChange={setNodePicker}
              />
            </div>
            {selectedNodes.length > 0 && (
              <div className="pointer-events-none absolute inset-x-0 bottom-9 top-0 z-20">
                <NodeEditor nodes={selectedNodes} models={models} editable={canChangeGraph}
                  showHistory={Boolean(historyId && historyId === selectedNode?.id)}
                  onHistoryChange={(show) => setHistoryId(show ? selectedNode?.id ?? null : null)}>
                  {selectedNode?.type === 'generate' && <ParamPanel
                    key={selectedNode.id}
                    nodeId={selectedNode.id}
                    canEdit={canEdit}
                    canRun={canChangeGraph}
                    submitting={submittingNodes.has(selectedNode.id)}
                    models={models}
                    catalogPending={catalog.isPending}
                    catalogError={catalog.isError}
                    onRetryCatalog={() => void catalog.refetch()}
                    onRun={(id) => void runNode(id)}
                  />}
                </NodeEditor>
              </div>
            )}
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
    <CanvasProvider key={projectId}>
      <ProjectWorkbench projectId={projectId} />
    </CanvasProvider>
  );
}
