import { useEffect, useRef } from 'react';
import { io, type Socket } from 'socket.io-client';
import { ClientEvents, ServerEvents, type ProjectEvent } from '@aiw/contracts';
import { api, ApiError } from '../lib/api';
import { useCanvasStore, type ProjectSnapshot } from '../state/canvas';

let activeSocket: Socket | null = null;
let lastDragEmit = 0;

/** 拖动预览：每秒最多 10 次，松手时一定发送。 */
export function emitDragPreview(
  projectId: string,
  payload: { dragId: string; nodeIds: string[]; dx: number; dy: number; ended: boolean }
) {
  if (!activeSocket) return;
  const now = Date.now();
  if (!payload.ended && now - lastDragEmit < 100) return;
  lastDragEmit = now;
  activeSocket.emit(ClientEvents.dragPreview, { projectId, ...payload });
}

/** 在线状态广播：选中节点与光标位置。 */
export function emitPresence(projectId: string, selection: string[], cursor: { x: number; y: number } | null) {
  activeSocket?.emit(ClientEvents.presenceUpdate, { projectId, selection, cursor });
}

export function useProjectSync(projectId: string | undefined) {
  const socketRef = useRef<Socket | null>(null);

  useEffect(() => {
    if (!projectId) return;
    const store = useCanvasStore;
    let disposed = false;
    const buffer: ProjectEvent[] = [];
    let snapshotReady = false;

    const fetchMissing = async () => {
      const state = store.getState();
      if (!state.projectId) return;
      try {
        const res = await api.get<{ events: ProjectEvent[]; headSeq: number; resetRequired: boolean }>(
          `/projects/${state.projectId}/events`,
          { after: state.headSeq }
        );
        if (disposed) return;
        if (res.resetRequired) {
          await store.getState().reloadSnapshot();
          return;
        }
        for (const event of res.events) store.getState().applyEvent(event);
      } catch (e) {
        if (e instanceof ApiError && (e.status === 409 || (e.details as { resetRequired?: boolean } | undefined)?.resetRequired)) {
          await store.getState().reloadSnapshot();
        }
      }
    };

    const loadSnapshot = async () => {
      try {
        const [snapshot, info] = await Promise.all([
          api.get<ProjectSnapshot>(`/projects/${projectId}/snapshot`),
          api.get<{ id: string; title: string; ownerId: string }>(`/projects/${projectId}`).catch(() => null)
        ]);
        if (disposed) return;
        store.getState().loadSnapshot(snapshot, info?.title ?? '', info?.ownerId ?? null);
        snapshotReady = true;
        for (const event of buffer) {
          if (event.seq > store.getState().headSeq) store.getState().applyEvent(event);
        }
        buffer.length = 0;
      } catch (e) {
        if (disposed) return;
        const message = e instanceof ApiError ? e.message : '项目加载失败';
        store.setState({ saveState: 'error', saveMessage: message, loaded: false });
      }
    };

    const socket = io({ path: '/socket.io', withCredentials: true, transports: ['websocket', 'polling'] });
    socketRef.current = socket;
    activeSocket = socket;

    socket.on('connect', () => {
      if (disposed) return;
      store.getState().setConnected(true);
      socket.emit(ClientEvents.projectJoin, { projectId, lastSeq: store.getState().headSeq });
    });

    socket.on('disconnect', () => {
      if (disposed) return;
      store.getState().setConnected(false);
    });

    socket.on(ServerEvents.projectJoined, (payload: { headSeq: number }) => {
      if (disposed) return;
      if (!snapshotReady) return;
      if (payload.headSeq > store.getState().headSeq) void fetchMissing();
    });

    socket.on(ServerEvents.projectEvent, (event: ProjectEvent) => {
      if (disposed) return;
      if (!snapshotReady) {
        buffer.push(event);
        return;
      }
      store.getState().applyEvent(event);
    });

    socket.on(ServerEvents.presenceChanged, (payload: { projectId: string; users: ProjectEvent extends never ? never : any[] }) => {
      if (disposed) return;
      store.getState().setPresence(payload.users ?? []);
    });

    socket.on(ServerEvents.leaseChanged, (payload: { nodeId: string; lease: any }) => {
      if (disposed) return;
      store.getState().setLease(payload.lease ?? null, payload.nodeId);
    });

    socket.on(ServerEvents.projectRevoked, (payload: { reason: string }) => {
      if (disposed) return;
      store.getState().reset();
      window.dispatchEvent(new CustomEvent('aiw:project-revoked', { detail: payload.reason }));
    });

    socket.on(ServerEvents.syncHead, (payload: { headSeq: number }) => {
      if (disposed) return;
      if (payload.headSeq > store.getState().headSeq) void fetchMissing();
    });

    socket.on(ServerEvents.catalogChanged, () => {
      window.dispatchEvent(new CustomEvent('aiw:catalog-changed'));
    });

    void loadSnapshot();

    const renewTimer = window.setInterval(() => {
      const state = store.getState();
      if (state.myLeaseId) void state.renewLeases();
    }, 10_000);

    const onOnline = () => store.getState().setOnline(true);
    const onOffline = () => store.getState().setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      disposed = true;
      window.clearInterval(renewTimer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      try {
        socket.emit(ClientEvents.projectLeave, { projectId });
      } catch {
        /* 忽略离开失败 */
      }
      socket.disconnect();
      socketRef.current = null;
      if (activeSocket === socket) activeSocket = null;
      void store.getState().releaseLease();
    };
  }, [projectId]);
}
