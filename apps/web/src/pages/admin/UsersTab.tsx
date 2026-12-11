import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { AdminUser } from '@aiw/contracts';
import { api } from '../../lib/api';
import { Badge, Button, EmptyState, Select, TextInput, useToast } from '../../components/ui';

export function UsersTab() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<Record<string, string>>({});

  const usersQuery = useQuery<AdminUser[]>({
    queryKey: ['admin', 'users'],
    queryFn: () => api.get<AdminUser[]>('/admin/users'),
    retry: false
  });

  const patchUser = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api.patch(`/admin/users/${id}`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin'] }),
    onError: (e) => toast.push(e instanceof Error ? e.message : '更新失败', 'danger')
  });

  const users = usersQuery.data ?? [];

  return (
    <div>
      <h2 className="mb-3 text-[14px] font-semibold text-ink">成员</h2>
      {usersQuery.isError ? (
        <EmptyState title="接口暂不可用" hint="GET /api/v1/admin/users 尚未实现或返回异常，成员列表无法在此查看。" />
      ) : null}
      {!usersQuery.isError ? (
        <div className="panel overflow-hidden rounded-lg">
          <table className="w-full text-left text-[12px]">
            <thead className="bg-panel-2 text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">成员</th>
                <th className="px-3 py-2 font-medium">账号标识</th>
                <th className="px-3 py-2 font-medium">平台角色</th>
                <th className="px-3 py-2 font-medium">每日张数上限</th>
                <th className="px-3 py-2 font-medium">状态</th>
                <th className="px-3 py-2 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => (
                <tr key={user.id} className="border-t border-line">
                  <td className="px-3 py-2 text-ink">{user.displayName}</td>
                  <td className="px-3 py-2 text-muted">{user.accountTag}</td>
                  <td className="px-3 py-2">
                    <Select
                      value={user.platformRole}
                      className="h-7 w-28 py-0 text-[12px]"
                      onChange={(e) => patchUser.mutate({ id: user.id, body: { platformRole: e.target.value } })}
                    >
                      <option value="member">普通成员</option>
                      <option value="admin">管理员</option>
                    </Select>
                  </td>
                  <td className="px-3 py-2">
                    <TextInput
                      type="number"
                      min={0}
                      className="h-7 w-24 py-0 text-[12px]"
                      value={pending[user.id] ?? (user.dailyImageLimit === null ? '' : String(user.dailyImageLimit))}
                      placeholder="不限"
                      onChange={(e) => setPending({ ...pending, [user.id]: e.target.value })}
                      onBlur={(e) => {
                        const value = e.target.value.trim();
                        patchUser.mutate({ id: user.id, body: { dailyImageLimit: value ? Number(value) : null } });
                      }}
                    />
                  </td>
                  <td className="px-3 py-2">
                    <Badge tone={user.disabledAt ? 'danger' : 'ok'}>{user.disabledAt ? '已停用' : '正常'}</Badge>
                  </td>
                  <td className="px-3 py-2">
                    <Button size="sm" variant="ghost" onClick={() => patchUser.mutate({ id: user.id, body: { disabled: !user.disabledAt } })}>
                      {user.disabledAt ? '恢复' : '停用'}
                    </Button>
                  </td>
                </tr>
              ))}
              {!users.length ? (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-faint">
                    暂无成员数据
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
