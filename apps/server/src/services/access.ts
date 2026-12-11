import type { ProjectRole } from '@aiw/contracts';
import type { AppContext } from '../context.js';
import { err } from '@aiw/domain';

export interface ProjectRow {
  id: string;
  owner_id: string;
  title: string;
  head_seq: string | number;
  cover_version_id: string | null;
  archived_at: Date | null;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export const ACTIVE_JOB_STATUSES = ['queued', 'claimed', 'dispatching', 'running', 'persisting', 'unknown'];

export function roleOf(project: ProjectRow, userId: string, memberRole: string | null | undefined): ProjectRole | null {
  if (project.owner_id === userId) return 'owner';
  if (memberRole === 'viewer' || memberRole === 'editor') return memberRole;
  return null;
}

/** 按资源实际所属项目校验权限，不信任客户端提交的角色。 */
export async function getProjectAccess(
  ctx: AppContext,
  userId: string,
  projectId: string,
  opts: { allowDeleted?: boolean } = {}
): Promise<{ project: ProjectRow; role: ProjectRole }> {
  const res = await ctx.pool.query<ProjectRow & { member_role: string | null }>(
    `select p.*, pm.role as member_role
       from projects p
       left join project_members pm on pm.project_id = p.id and pm.user_id = $2
      where p.id = $1`,
    [projectId, userId]
  );
  const row = res.rows[0];
  if (!row) throw err.notFound('项目不存在或不可见');
  const role = roleOf(row, userId, row.member_role);
  if (!role) throw err.notFound('项目不存在或不可见');
  if (row.deleted_at && !(opts.allowDeleted && role === 'owner')) {
    throw err.notFound('项目已在回收站');
  }
  return { project: row, role };
}

export async function requireEditor(ctx: AppContext, userId: string, projectId: string) {
  const access = await getProjectAccess(ctx, userId, projectId);
  if (access.role !== 'editor' && access.role !== 'owner') throw err.forbidden('查看者不能修改画布');
  if (access.project.archived_at) throw err.conflict('项目已归档，处于只读状态');
  return access;
}

export async function requireOwner(ctx: AppContext, userId: string, projectId: string) {
  const access = await getProjectAccess(ctx, userId, projectId, { allowDeleted: true });
  if (access.role !== 'owner') throw err.forbidden('仅项目所有者可执行该操作');
  return access;
}

export async function hasActiveJobs(ctx: AppContext, projectId: string): Promise<number> {
  const res = await ctx.pool.query<{ c: string }>(
    `select count(*)::text as c from jobs where project_id = $1 and status = any($2::text[])`,
    [projectId, ACTIVE_JOB_STATUSES]
  );
  return Number(res.rows[0]?.c ?? 0);
}
