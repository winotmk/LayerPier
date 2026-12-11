import type { PlatformRole, ProjectRole } from '@aiw/contracts';
import { PROJECT_ROLE_RANK } from '@aiw/contracts';

/** 计划书 3.2 权限矩阵。服务端按资源实际所属项目校验，不信任客户端提交的角色。 */
export const Permission = {
  canView: (role: ProjectRole | null) => role !== null,
  canEdit: (role: ProjectRole | null) => role === 'editor' || role === 'owner',
  canManage: (role: ProjectRole | null) => role === 'owner',
  canCancelJob: (role: ProjectRole | null, isOwnJob: boolean) => role === 'owner' || (role === 'editor' && isOwnJob),
  canAdmin: (platformRole: PlatformRole) => platformRole === 'admin'
} as const;

export function atLeast(role: ProjectRole | null, min: ProjectRole): boolean {
  return role !== null && PROJECT_ROLE_RANK[role] >= PROJECT_ROLE_RANK[min];
}
