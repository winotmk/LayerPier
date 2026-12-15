import type { Server as SocketServer, Socket } from 'socket.io';
import { ClientEvents, PROTOCOL_VERSION, ProjectJoinSchema, PresenceUpdateSchema, DragPreviewSchema, ServerEvents } from '@aiw/contracts';
import type { AppContext } from '../context.js';
import { resolveSession } from '../auth/session.js';
import { parse } from '../http.js';
import { err } from '@aiw/domain';

export interface RealtimeHub {
  attach(io: SocketServer): void;
  broadcastRaw(projectId: string, event: Record<string, unknown>): void;
  broadcastLease(projectId: string, nodeId: string, lease: Record<string, unknown> | null): void;
  broadcastPresence(projectId: string): void;
  revokeProject(projectId: string, reason: string): void;
  revokeProjectForUser(projectId: string, userId: string, reason: string): void;
  kickSession(sessionId: string): void;
  catalogChanged(revision: string): void;
  stop(): void;
}

interface PresenceEntry {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  tabId: string;
  selection: string[];
  cursor: { x: number; y: number } | null;
  dragging: { nodeIds: string[]; dx: number; dy: number; dragId: string } | null;
  socketId: string;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

/**
 * 实时层：房间、在线状态、拖拽预览、租约与事件广播。
 * 持久事件由 API 直接广播；Worker 写入的事件经数据库轮询补发。
 */
export function createHub(ctx: AppContext): RealtimeHub {
  let io: SocketServer | null = null;
  const presence = new Map<string, Map<string, PresenceEntry>>();
  const joined = new Map<string, { projectId: string; userId: string; sessionToken: string }>();
  const recent = new Set<string>();
  let lastEventId = 0;
  let pollTimer: NodeJS.Timeout | null = null;
  let headTimer: NodeJS.Timeout | null = null;
  let verifyTimer: NodeJS.Timeout | null = null;

  const room = (projectId: string) => `project:${projectId}`;

  function broadcastPresence(projectId: string): void {
    if (!io) return;
    const entries = [...(presence.get(projectId)?.values() ?? [])];
    io.to(room(projectId)).emit(ServerEvents.presenceChanged, {
      projectId,
      users: entries.map((e) => ({
        userId: e.userId,
        displayName: e.displayName,
        avatarUrl: e.avatarUrl,
        tabId: e.tabId,
        selection: e.selection,
        cursor: e.cursor,
        dragging: e.dragging
      }))
    });
  }

  async function canAccess(userId: string, projectId: string): Promise<{ ok: boolean; headSeq: number }> {
    const res = await ctx.pool.query<{ head_seq: string; owner_id: string; member_role: string | null }>(
      `select p.head_seq, p.owner_id, pm.role as member_role
         from projects p left join project_members pm on pm.project_id = p.id and pm.user_id = $2
        where p.id = $1 and p.deleted_at is null`,
      [projectId, userId]
    );
    const row = res.rows[0];
    if (!row) return { ok: false, headSeq: 0 };
    return { ok: row.owner_id === userId || Boolean(row.member_role), headSeq: Number(row.head_seq) };
  }

  const hub: RealtimeHub = {
    attach(server: SocketServer) {
      io = server;

      server.use(async (socket, next) => {
        try {
          const origin = socket.handshake.headers.origin;
          if (origin && !ctx.cfg.allowedOrigins.includes(origin)) return next(new Error('FORBIDDEN_ORIGIN'));
          const cookies = parseCookies(socket.handshake.headers.cookie);
          const auth = await resolveSession(ctx, cookies.aiw_session);
          if (!auth) return next(new Error('UNAUTHORIZED'));
          socket.data.auth = auth;
          socket.data.sessionToken = cookies.aiw_session;
          next();
        } catch (e) {
          next(e as Error);
        }
      });

      server.on('connection', (socket: Socket) => {
        const auth = socket.data.auth as { userId: string; displayName: string };

        socket.on(ClientEvents.projectJoin, async (raw: unknown, ack?: (res: unknown) => void) => {
          try {
            const data = parse(ProjectJoinSchema, raw);
            const access = await canAccess(auth.userId, data.projectId);
            if (!access.ok) throw err.forbidden('没有该项目的访问权限');
            await socket.join(room(data.projectId));
            joined.set(socket.id, { projectId: data.projectId, userId: auth.userId, sessionToken: socket.data.sessionToken as string });
            const map = presence.get(data.projectId) ?? new Map<string, PresenceEntry>();
            map.set(socket.id, {
              userId: auth.userId,
              displayName: auth.displayName,
              avatarUrl: null,
              tabId: socket.id,
              selection: [],
              cursor: null,
              dragging: null,
              socketId: socket.id
            });
            presence.set(data.projectId, map);
            socket.emit(ServerEvents.projectJoined, { projectId: data.projectId, headSeq: access.headSeq, protocolVersion: PROTOCOL_VERSION });
            broadcastPresence(data.projectId);
            ack?.({ ok: true, headSeq: access.headSeq });
          } catch (e) {
            ack?.({ ok: false, message: (e as Error).message });
          }
        });

        socket.on(ClientEvents.projectLeave, (raw: unknown) => {
          const projectId = (raw as { projectId?: string })?.projectId;
          if (projectId) void leave(socket, projectId);
        });

        socket.on(ClientEvents.presenceUpdate, (raw: unknown) => {
          try {
            const data = parse(PresenceUpdateSchema, raw);
            const entry = presence.get(data.projectId)?.get(socket.id);
            if (!entry) return;
            entry.selection = data.selection;
            entry.cursor = data.cursor ?? null;
            broadcastPresence(data.projectId);
          } catch {
            /* 忽略非法在线状态 */
          }
        });

        socket.on(ClientEvents.dragPreview, (raw: unknown) => {
          try {
            const data = parse(DragPreviewSchema, raw);
            const entry = presence.get(data.projectId)?.get(socket.id);
            if (!entry) return;
            entry.dragging = data.ended ? null : { nodeIds: data.nodeIds, dx: data.dx, dy: data.dy, dragId: data.dragId };
            server.to(room(data.projectId)).volatile.emit(ServerEvents.presenceChanged, {
              projectId: data.projectId,
              users: [...(presence.get(data.projectId)?.values() ?? [])].map((e) => ({
                userId: e.userId,
                displayName: e.displayName,
                avatarUrl: e.avatarUrl,
                tabId: e.tabId,
                selection: e.selection,
                cursor: e.cursor,
                dragging: e.dragging
              }))
            });
          } catch {
            /* 忽略非法预览 */
          }
        });

        socket.on('disconnect', () => {
          const info = joined.get(socket.id);
          if (info) void leave(socket, info.projectId);
        });
      });

      async function leave(socket: Socket, projectId: string): Promise<void> {
        await socket.leave(room(projectId));
        joined.delete(socket.id);
        const map = presence.get(projectId);
        if (map) {
          map.delete(socket.id);
          if (map.size === 0) presence.delete(projectId);
        }
        broadcastPresence(projectId);
      }

      // 轮询兜底：补发 Worker 等其他进程写入的事件
      pollTimer = setInterval(() => {
        void (async () => {
          try {
            const res = await ctx.pool.query<any>(
              `select id, project_id, seq, op_id, actor_id, kind, payload, created_at
                 from project_events where id > $1 order by id limit 500`,
              [lastEventId]
            );
            for (const r of res.rows) {
              lastEventId = Math.max(lastEventId, Number(r.id));
              const key = `${r.project_id}:${r.seq}`;
              if (recent.has(key)) continue;
              recent.add(key);
              if (recent.size > 5000) recent.clear();
              io?.to(room(r.project_id)).emit(ServerEvents.projectEvent, {
                projectId: r.project_id,
                seq: Number(r.seq),
                opId: r.op_id ?? null,
                actorId: r.actor_id ?? null,
                kind: r.kind,
                payload: r.payload ?? {},
                createdAt: new Date(r.created_at).toISOString()
              });
            }
          } catch {
            /* 数据库暂不可用时跳过本轮 */
          }
        })();
      }, 700);

      // 每 15 秒对照 headSeq，避免最后一条事件丢失后永久不更新
      headTimer = setInterval(() => {
        void (async () => {
          for (const projectId of presence.keys()) {
            const res = await ctx.pool.query<{ head_seq: string }>('select head_seq from projects where id = $1', [projectId]).catch(() => null);
            if (res?.rows[0]) io?.to(room(projectId)).emit(ServerEvents.syncHead, { projectId, headSeq: Number(res.rows[0].head_seq) });
          }
        })();
      }, 15_000);

      // 定时复核会话与项目权限
      verifyTimer = setInterval(() => {
        void (async () => {
          for (const [socketId, info] of joined.entries()) {
            const socket = server.sockets.sockets.get(socketId);
            if (!socket) {
              joined.delete(socketId);
              continue;
            }
            const auth = await resolveSession(ctx, info.sessionToken).catch(() => null);
            const access = auth ? await canAccess(auth.userId, info.projectId) : { ok: false, headSeq: 0 };
            if (!auth || !access.ok) {
              socket.emit(ServerEvents.projectRevoked, { projectId: info.projectId, reason: auth ? '权限已变更' : '登录已失效' });
              await leave(socket, info.projectId);
            }
          }
        })();
      }, 30_000);
    },

    broadcastRaw(projectId, event) {
      if (!io) return;
      recent.add(`${projectId}:${event.seq}`);
      if (recent.size > 5000) recent.clear();
      io.to(room(projectId)).emit(ServerEvents.projectEvent, event);
    },

    broadcastLease(projectId, nodeId, lease) {
      io?.to(room(projectId)).emit(ServerEvents.leaseChanged, { projectId, nodeId, lease });
    },

    broadcastPresence,

    revokeProject(projectId, reason) {
      io?.to(room(projectId)).emit(ServerEvents.projectRevoked, { projectId, reason });
      for (const socket of io?.sockets.sockets.values() ?? []) {
        if (joined.get(socket.id)?.projectId === projectId) void socket.leave(room(projectId));
      }
      presence.delete(projectId);
    },

    revokeProjectForUser(projectId, userId, reason) {
      if (!io) return;
      for (const socket of io.sockets.sockets.values()) {
        const info = joined.get(socket.id);
        if (info?.projectId === projectId && info.userId === userId) {
          socket.emit(ServerEvents.projectRevoked, { projectId, reason });
          void socket.leave(room(projectId));
          joined.delete(socket.id);
          presence.get(projectId)?.delete(socket.id);
        }
      }
      broadcastPresence(projectId);
    },

    kickSession(sessionId) {
      if (!io) return;
      for (const socket of io.sockets.sockets.values()) {
        const auth = socket.data.auth as { sessionId?: string } | undefined;
        if (auth?.sessionId === sessionId) socket.disconnect(true);
      }
    },

    catalogChanged(revision) {
      io?.emit(ServerEvents.catalogChanged, { revision });
    },

    stop() {
      if (pollTimer) clearInterval(pollTimer);
      if (headTimer) clearInterval(headTimer);
      if (verifyTimer) clearInterval(verifyTimer);
      io = null;
    }
  };

  return hub;
}

/** 测试用：记录广播内容而不建立真实连接。 */
export function createRecordingHub(): RealtimeHub & { events: Array<{ projectId: string; event: Record<string, unknown> }> } {
  const events: Array<{ projectId: string; event: Record<string, unknown> }> = [];
  return {
    events,
    attach() {},
    broadcastRaw(projectId, event) {
      events.push({ projectId, event });
    },
    broadcastLease() {},
    broadcastPresence() {},
    revokeProject() {},
    revokeProjectForUser() {},
    kickSession() {},
    catalogChanged() {},
    stop() {}
  };
}
