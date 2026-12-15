import type { ProjectSummary } from '@aiw/contracts';
import type { AppContext } from '../context.js';
import { err } from '@aiw/domain';
import { ACTIVE_JOB_STATUSES, getProjectAccess, requireOwner } from './access.js';

interface ListFilter {
  scope: 'recent' | 'mine' | 'shared' | 'trash' | 'all';
  q?: string;
  limit: number;
  cursor?: string;
}

function decodeCursor(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: number };
    return Math.max(0, parsed.o ?? 0);
  } catch {
    return 0;
  }
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

export async function listProjects(
  ctx: AppContext,
  userId: string,
  filter: ListFilter
): Promise<{ items: ProjectSummary[]; nextCursor: string | null }> {
  const offset = decodeCursor(filter.cursor);
  const conditions: string[] = [];
  const params: unknown[] = [userId];

  if (filter.scope === 'trash') {
    conditions.push('p.deleted_at is not null', 'p.owner_id = $1');
  } else {
    conditions.push('p.deleted_at is null');
    conditions.push('(p.owner_id = $1 or pm.role is not null)');
  }
  if (filter.scope === 'mine') conditions.push('p.owner_id = $1');
  if (filter.scope === 'shared') conditions.push('p.owner_id <> $1 and pm.role is not null');
  if (filter.q) {
    params.push(`%${filter.q}%`);
    conditions.push(`p.title ilike $${params.length}`);
  }

  const order =
    filter.scope === 'recent'
      ? 'coalesce(pp.last_opened_at, p.updated_at) desc'
      : filter.scope === 'trash'
        ? 'p.deleted_at desc'
        : 'p.updated_at desc';

  params.push(filter.limit + 1, offset);
  const limitIdx = params.length - 1;
  const offsetIdx = params.length;

  const res = await ctx.pool.query<Record<string, unknown>>(
    `select p.*, pm.role as member_role, pp.favorite, pp.last_opened_at,
            (select count(*) from project_members m where m.project_id = p.id)::int as member_count,
            (select count(*) from nodes n where n.project_id = p.id and n.deleted_at is null)::int as node_count,
            cv.file_id as cover_file_id
       from projects p
       left join project_members pm on pm.project_id = p.id and pm.user_id = $1
       left join user_project_prefs pp on pp.project_id = p.id and pp.user_id = $1
       left join versions cv on cv.id = p.cover_version_id
      where ${conditions.join(' and ')}
      order by ${order}
      limit $${limitIdx} offset $${offsetIdx}`,
    params
  );

  const rows = res.rows.slice(0, filter.limit);
  const items: ProjectSummary[] = rows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    ownerId: String(r.owner_id),
    role: r.owner_id === userId ? 'owner' : (String(r.member_role) as ProjectSummary['role']),
    headSeq: Number(r.head_seq),
    coverVersionId: (r.cover_version_id as string | null) ?? null,
    coverThumbUrl: r.cover_file_id ? `/api/v1/files/${r.cover_file_id}?variant=thumb` : null,
    archivedAt: r.archived_at ? new Date(r.archived_at as string).toISOString() : null,
    deletedAt: r.deleted_at ? new Date(r.deleted_at as string).toISOString() : null,
    favorite: Boolean(r.favorite),
    lastOpenedAt: r.last_opened_at ? new Date(r.last_opened_at as string).toISOString() : null,
    memberCount: Number(r.member_count ?? 0),
    nodeCount: Number(r.node_count ?? 0),
    createdAt: new Date(r.created_at as string).toISOString(),
    updatedAt: new Date(r.updated_at as string).toISOString()
  }));

  return { items, nextCursor: res.rows.length > filter.limit ? encodeCursor(offset + filter.limit) : null };
}

export async function createProject(ctx: AppContext, userId: string, title: string): Promise<{ id: string }> {
  const res = await ctx.pool.query<{ id: string }>(
    'insert into projects (owner_id, title) values ($1,$2) returning id',
    [userId, title]
  );
  return { id: res.rows[0]!.id };
}

export async function patchProject(
  ctx: AppContext,
  userId: string,
  projectId: string,
  patch: { title?: string; coverVersionId?: string | null; archived?: boolean; favorite?: boolean }
): Promise<{ headSeq: number }> {
  const { project, role } = await getProjectAccess(ctx, userId, projectId, { allowDeleted: true });
  const needsOwner = patch.title !== undefined || patch.coverVersionId !== undefined || patch.archived !== undefined;
  if (needsOwner && role !== 'owner') throw err.forbidden('仅项目所有者可修改项目设置');

  let headSeq = Number(project.head_seq);

  if (patch.coverVersionId !== undefined && patch.coverVersionId !== null) {
    const v = await ctx.pool.query('select id from versions where id = $1 and project_id = $2 and deleted_at is null', [patch.coverVersionId, projectId]);
    if (!v.rows[0]) throw err.unprocessable('封面必须选择本项目的版本');
  }

  const client = await ctx.pool.connect();
  try {
    await client.query('begin');
    if (patch.title !== undefined || patch.coverVersionId !== undefined || patch.archived !== undefined) {
      await client.query(
        `update projects
            set title = coalesce($2, title),
                cover_version_id = case when $3::boolean then $4::uuid else cover_version_id end,
                archived_at = case when $5::boolean is null then archived_at
                                   when $5 then coalesce(archived_at, now()) else null end,
                updated_at = now()
          where id = $1`,
        [projectId, patch.title ?? null, patch.coverVersionId !== undefined, patch.coverVersionId ?? null, patch.archived ?? null]
      );
      // 项目改名进入事件序列
      if (patch.title !== undefined || patch.archived !== undefined) {
        const seqRes = await client.query<{ head_seq: string }>(
          'update projects set head_seq = head_seq + 1 where id = $1 returning head_seq',
          [projectId]
        );
        headSeq = Number(seqRes.rows[0]!.head_seq);
        await client.query(
          `insert into project_events (project_id, seq, actor_id, kind, payload)
           values ($1,$2,$3,$4,$5)`,
          [
            projectId,
            headSeq,
            userId,
            patch.title !== undefined ? 'project.renamed' : 'project.metaChanged',
            JSON.stringify(patch.title !== undefined ? { title: patch.title } : { archived: Boolean(patch.archived) })
          ]
        );
      }
    }
    if (patch.favorite !== undefined) {
      await client.query(
        `insert into user_project_prefs (user_id, project_id, favorite) values ($1,$2,$3)
         on conflict (user_id, project_id) do update set favorite = excluded.favorite`,
        [userId, projectId, patch.favorite]
      );
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }

  if (patch.title !== undefined || patch.archived !== undefined) {
    ctx.hub.broadcastRaw(projectId, {
      projectId,
      seq: headSeq,
      opId: null,
      actorId: userId,
      kind: patch.title !== undefined ? 'project.renamed' : 'project.metaChanged',
      payload: patch.title !== undefined ? { title: patch.title } : { archived: Boolean(patch.archived) },
      createdAt: new Date().toISOString()
    });
  }
  return { headSeq };
}

export async function softDeleteProject(ctx: AppContext, userId: string, projectId: string): Promise<void> {
  await requireOwner(ctx, userId, projectId);
  const active = await ctx.pool.query(
    `select count(*)::int as c from jobs where project_id = $1 and status = any($2::text[])`,
    [projectId, ACTIVE_JOB_STATUSES]
  );
  if (Number(active.rows[0]?.c ?? 0) > 0) {
    throw err.conflict('项目仍有进行中的任务，请先处理任务再删除');
  }
  await ctx.pool.query('update projects set deleted_at = now(), archived_at = null, updated_at = now() where id = $1', [projectId]);
}

export async function restoreProject(ctx: AppContext, userId: string, projectId: string): Promise<void> {
  await requireOwner(ctx, userId, projectId);
  await ctx.pool.query('update projects set deleted_at = null, updated_at = now() where id = $1', [projectId]);
}

/** 转移所有权：单事务完成，始终恰有一位所有者。 */
export async function transferProject(ctx: AppContext, userId: string, projectId: string, newOwnerId: string): Promise<void> {
  await requireOwner(ctx, userId, projectId);
  if (newOwnerId === userId) throw err.unprocessable('新所有者不能与当前所有者相同');
  const client = await ctx.pool.connect();
  try {
    await client.query('begin');
    const target = await client.query<{ id: string; disabled_at: Date | null }>('select id, disabled_at from users where id = $1', [newOwnerId]);
    if (!target.rows[0]) throw err.unprocessable('目标用户不存在');
    if (target.rows[0].disabled_at) throw err.unprocessable('不能把项目转给已停用的账号');
    await client.query('update projects set owner_id = $2, updated_at = now() where id = $1', [projectId, newOwnerId]);
    await client.query('delete from project_members where project_id = $1 and user_id = $2', [projectId, newOwnerId]);
    await client.query('insert into project_members (project_id, user_id, role) values ($1,$2,$3) on conflict do nothing', [
      projectId,
      userId,
      'editor'
    ]);
    const seqRes = await client.query<{ head_seq: string }>('update projects set head_seq = head_seq + 1 where id = $1 returning head_seq', [projectId]);
    await client.query(
      `insert into project_events (project_id, seq, actor_id, kind, payload) values ($1,$2,$3,'member.changed',$4)`,
      [projectId, Number(seqRes.rows[0]!.head_seq), userId, JSON.stringify({ ownerId: newOwnerId })]
    );
    await client.query('commit');
  } catch (e) {
    await client.query('rollback');
    throw e;
  } finally {
    client.release();
  }
  ctx.hub.revokeProject(projectId, '项目所有权已转移');
}

export async function listMembers(ctx: AppContext, userId: string, projectId: string) {
  await getProjectAccess(ctx, userId, projectId);
  const res = await ctx.pool.query<Record<string, unknown>>(
    `select u.id, u.display_name, u.avatar_url, u.account_tag, u.disabled_at, pm.role, p.owner_id
       from projects p
       join users u on u.id = p.owner_id or exists (select 1 from project_members m where m.project_id = p.id and m.user_id = u.id)
       left join project_members pm on pm.project_id = p.id and pm.user_id = u.id
      where p.id = $1
      order by (u.id = p.owner_id) desc, u.display_name`,
    [projectId]
  );
  return res.rows.map((r) => ({
    userId: String(r.id),
    displayName: String(r.display_name),
    avatarUrl: (r.avatar_url as string | null) ?? null,
    accountTag: String(r.account_tag),
    role: r.id === r.owner_id ? 'owner' : (String(r.role) as 'viewer' | 'editor'),
    disabled: Boolean(r.disabled_at)
  }));
}

export async function putMember(
  ctx: AppContext,
  actorId: string,
  projectId: string,
  targetUserId: string,
  role: 'viewer' | 'editor'
): Promise<void> {
  const { project } = await requireOwner(ctx, actorId, projectId);
  if (targetUserId === project.owner_id) throw err.unprocessable('所有者不能降级为成员');
  const user = await ctx.pool.query('select id, disabled_at from users where id = $1', [targetUserId]);
  if (!user.rows[0]) throw err.unprocessable('只能邀请本企业已登录过的成员');
  if (user.rows[0].disabled_at) throw err.unprocessable('该账号已停用');
  await ctx.pool.query(
    `insert into project_members (project_id, user_id, role) values ($1,$2,$3)
     on conflict (project_id, user_id) do update set role = excluded.role`,
    [projectId, targetUserId, role]
  );
  await appendMemberEvent(ctx, actorId, projectId, { userId: targetUserId, role });
}

export async function removeMember(ctx: AppContext, actorId: string, projectId: string, targetUserId: string): Promise<void> {
  const { project } = await requireOwner(ctx, actorId, projectId);
  if (targetUserId === project.owner_id) throw err.unprocessable('不能移除项目所有者，请先转移所有权');
  await ctx.pool.query('delete from project_members where project_id = $1 and user_id = $2', [projectId, targetUserId]);
  await ctx.pool.query('delete from node_leases where project_id = $1 and user_id = $2', [projectId, targetUserId]);
  await appendMemberEvent(ctx, actorId, projectId, { userId: targetUserId, removed: true });
  ctx.hub.revokeProjectForUser(projectId, targetUserId, '你已被移出该项目');
}

async function appendMemberEvent(ctx: AppContext, actorId: string, projectId: string, payload: Record<string, unknown>): Promise<void> {
  const res = await ctx.pool.query<{ head_seq: string }>(
    'update projects set head_seq = head_seq + 1, updated_at = now() where id = $1 returning head_seq',
    [projectId]
  );
  const seq = Number(res.rows[0]!.head_seq);
  await ctx.pool.query(
    `insert into project_events (project_id, seq, actor_id, kind, payload) values ($1,$2,$3,'member.changed',$4)`,
    [projectId, seq, actorId, JSON.stringify(payload)]
  );
  ctx.hub.broadcastRaw(projectId, {
    projectId,
    seq,
    opId: null,
    actorId,
    kind: 'member.changed',
    payload,
    createdAt: new Date().toISOString()
  });
}

/** 检索本企业已登录过的成员，返回最少身份字段。 */
export async function searchDirectory(ctx: AppContext, userId: string, q: string) {
  const res = await ctx.pool.query<Record<string, unknown>>(
    `select id, display_name, avatar_url, account_tag, tenant_key
       from users
      where disabled_at is null
        and (display_name ilike $1 or account_tag ilike $1)
      order by display_name
      limit 30`,
    [`%${q}%`]
  );
  const me = await ctx.pool.query<{ tenant_key: string }>('select tenant_key from users where id = $1', [userId]);
  const tenant = me.rows[0]?.tenant_key;
  return res.rows
    .filter((r) => r.tenant_key === tenant && r.id !== userId)
    .map((r) => ({
      userId: String(r.id),
      displayName: String(r.display_name),
      avatarUrl: (r.avatar_url as string | null) ?? null,
      accountTag: String(r.account_tag)
    }));
}

export async function touchProjectOpened(ctx: AppContext, userId: string, projectId: string): Promise<void> {
  await ctx.pool.query(
    `insert into user_project_prefs (user_id, project_id, last_opened_at) values ($1,$2, now())
     on conflict (user_id, project_id) do update set last_opened_at = now()`,
    [userId, projectId]
  );
}
