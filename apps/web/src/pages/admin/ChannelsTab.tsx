import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound } from 'lucide-react';
import { useState } from 'react';
import type { AdminChannel } from '@aiw/contracts';
import { api } from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { Badge, Button, EmptyState, Field, Modal, Select, TextInput, useToast } from '../../components/ui';

export function ChannelsTab() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ name: '', protocol: 'openai-images', baseUrl: '' });
  const [secretFor, setSecretFor] = useState<AdminChannel | null>(null);
  const [secretValue, setSecretValue] = useState('');

  const channelsQuery = useQuery<AdminChannel[]>({
    queryKey: ['admin', 'channels'],
    queryFn: () => api.get<AdminChannel[]>('/admin/channels'),
    retry: false
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['admin'] });

  const createChannel = useMutation({
    mutationFn: (body: unknown) => api.post<AdminChannel>('/admin/channels', body),
    onSuccess: async () => {
      setCreating(false);
      setForm({ name: '', protocol: 'openai-images', baseUrl: '' });
      await invalidate();
    },
    onError: (e) => toast.push(e instanceof Error ? e.message : '创建失败', 'danger')
  });

  const patchChannel = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) => api.patch(`/admin/channels/${id}`, body),
    onSuccess: invalidate,
    onError: (e) => toast.push(e instanceof Error ? e.message : '更新失败', 'danger')
  });

  const setSecret = useMutation({
    mutationFn: ({ id, secret }: { id: string; secret: string }) => api.post(`/admin/channels/${id}/secret`, { secret }),
    onSuccess: async () => {
      setSecretFor(null);
      setSecretValue('');
      await invalidate();
    },
    onError: (e) => toast.push(e instanceof Error ? e.message : '密钥更新失败', 'danger')
  });

  const checkChannel = useMutation({
    mutationFn: (id: string) => api.post(`/admin/channels/${id}/check`),
    onSuccess: async () => {
      toast.push('已发起连接检查', 'ok');
      await invalidate();
    },
    onError: (e) => toast.push(e instanceof Error ? e.message : '检查失败', 'danger')
  });

  const channels = channelsQuery.data ?? [];

  return (
    <div>
      <div className="mb-3 flex items-center gap-3">
        <h2 className="text-[14px] font-semibold text-ink">渠道</h2>
        <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
          新建渠道
        </Button>
      </div>

      {channelsQuery.isError ? (
        <EmptyState title="接口暂不可用" hint="GET /api/v1/admin/channels 尚未实现或返回异常，渠道配置无法在此查看。" />
      ) : null}

      {!channelsQuery.isError ? (
        <div className="panel overflow-hidden rounded-lg">
          <table className="w-full text-left text-[12px]">
            <thead className="bg-panel-2 text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">名称</th>
                <th className="px-3 py-2 font-medium">协议</th>
                <th className="px-3 py-2 font-medium">服务地址</th>
                <th className="px-3 py-2 font-medium">状态</th>
                <th className="px-3 py-2 font-medium">最近检查</th>
                <th className="px-3 py-2 font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {channels.map((channel) => (
                <tr key={channel.id} className="border-t border-line">
                  <td className="px-3 py-2 text-ink">{channel.name}</td>
                  <td className="px-3 py-2 text-muted">{channel.protocol}</td>
                  <td className="px-3 py-2 text-muted">{channel.baseUrl}</td>
                  <td className="px-3 py-2">
                    <Badge tone={channel.enabled ? 'ok' : 'neutral'}>{channel.enabled ? '启用' : '停用'}</Badge>
                    <span className="ml-1 text-[11px] text-faint">{channel.secretConfigured ? '密钥已配置' : '未配置密钥'}</span>
                  </td>
                  <td className="px-3 py-2 text-faint">
                    {channel.lastCheckAt ? formatRelative(channel.lastCheckAt) : '未检查'}
                    {channel.lastCheckOk === false ? <span className="ml-1 text-danger">失败</span> : null}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1">
                      <Button size="sm" variant="ghost" onClick={() => patchChannel.mutate({ id: channel.id, body: { enabled: !channel.enabled } })}>
                        {channel.enabled ? '停用' : '启用'}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setSecretFor(channel)}>
                        <KeyRound size={11} /> 密钥
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => checkChannel.mutate(channel.id)}>
                        测试连接
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {!channels.length ? (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-faint">
                    还没有渠道。新建渠道后才能添加模型。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}

      <Modal
        open={creating}
        onOpenChange={setCreating}
        title="新建渠道"
        footer={
          <>
            <Button onClick={() => setCreating(false)}>取消</Button>
            <Button
              variant="primary"
              disabled={!form.name.trim() || !form.baseUrl.trim() || createChannel.isPending}
              onClick={() => createChannel.mutate({ name: form.name.trim(), protocol: form.protocol, baseUrl: form.baseUrl.trim() })}
            >
              创建
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          <Field label="名称">
            <TextInput value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="协议">
            <Select value={form.protocol} onChange={(e) => setForm({ ...form, protocol: e.target.value })}>
              <option value="openai-images">OpenAI Images 兼容</option>
              <option value="gemini">Google Gemini 原生</option>
              <option value="minimax-h3-image">MiniMax H3 图像</option>
              <option value="mock">Mock（仅开发测试）</option>
            </Select>
          </Field>
          <Field label="服务地址" hint="仅支持 HTTPS，切换地址后需要重新授权并试生成">
            <TextInput value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} placeholder="https://api.example.com/v1" />
          </Field>
        </div>
      </Modal>

      <Modal
        open={secretFor !== null}
        onOpenChange={(open) => {
          if (!open) setSecretFor(null);
        }}
        title="更新渠道密钥"
        description="密钥只写，浏览器不会回显历史密钥。留空表示不修改。"
        footer={
          <>
            <Button onClick={() => setSecretFor(null)}>取消</Button>
            <Button
              variant="primary"
              disabled={!secretValue.trim() || setSecret.isPending}
              onClick={() => secretFor && setSecret.mutate({ id: secretFor.id, secret: secretValue.trim() })}
            >
              保存
            </Button>
          </>
        }
      >
        <TextInput type="password" value={secretValue} onChange={(e) => setSecretValue(e.target.value)} placeholder="新的密钥" />
      </Modal>
    </div>
  );
}
