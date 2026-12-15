import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, ExternalLink, LockKeyhole } from 'lucide-react';
import { useRef, useState } from 'react';
import type { FeishuSettings } from '@aiw/contracts';
import { api } from '../../lib/api';
import { Badge, Button, Field, Spinner, TextInput } from '../../components/ui';

const queryKey = ['admin', 'feishu'];
const consoleUrl = 'https://open.feishu.cn/app';
const explorerUrl = 'https://open.feishu.cn/api-explorer?project=authen&resource=user_info&apiName=get&version=v1';

export function FeishuTab() {
  const query = useQuery({ queryKey, queryFn: () => api.get<FeishuSettings>('/admin/feishu'), staleTime: 0 });
  if (query.isPending) return <Spinner />;
  if (!query.data) return <Button onClick={() => void query.refetch()}>读取失败，点击重试</Button>;
  return <FeishuForm settings={query.data} />;
}

function FeishuForm({ settings }: { settings: FeishuSettings }) {
  const client = useQueryClient();
  const [appId, setAppId] = useState(settings.appId);
  const [secret, setSecret] = useState('');
  const [tenantKey, setTenantKey] = useState(settings.tenantKey);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [copyHint, setCopyHint] = useState('');
  const callback = useRef<HTMLInputElement>(null);
  const needsSecret = !settings.secretConfigured || appId.trim() !== settings.appId;

  const save = async (enabled: boolean) => {
    setSaving(true);
    setFeedback(null);
    try {
      const data = await api.put<FeishuSettings>('/admin/feishu', enabled
        ? { appId: appId.trim(), appSecret: secret.trim() || undefined, tenantKey: tenantKey.trim(), enabled }
        : { appId: settings.appId, tenantKey: settings.tenantKey, enabled });
      setSecret('');
      setAppId(data.appId);
      setTenantKey(data.tenantKey);
      client.setQueryData(queryKey, data);
      await client.invalidateQueries({ queryKey: ['auth-status'] });
      setFeedback({ ok: true, text: enabled
        ? '应用凭证验证通过，设置已生效。请在隐私窗口登录飞书，核对回调地址和企业标识。'
        : '已暂停飞书登录，已保存的凭证和本地账号保持不变。' });
    } catch (e) {
      setFeedback({ ok: false, text: e instanceof Error ? e.message : '保存失败，请稍后重试' });
    } finally {
      setSaving(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(settings.callbackUrl);
      setCopyHint('已复制');
    } catch {
      callback.current?.select();
      setCopyHint('已选中，请手动复制');
    }
  };

  return <section className="mx-auto max-w-2xl space-y-4">
    <div className="flex items-center gap-3">
      <h1 className="text-lg font-semibold">飞书登录</h1>
      <Badge tone={settings.enabled ? 'ok' : 'neutral'}>{settings.enabled ? '已启用' : '未启用'}</Badge>
      {settings.source === 'database' && <span className="text-xs text-muted">已存入数据库</span>}
    </div>
    <div className="panel space-y-3 rounded-xl p-5">
      <h2 className="font-semibold">1　登记重定向 URL</h2>
      <p className="text-xs leading-5 text-muted">在飞书企业自建应用的「开发配置 → 安全设置」中添加下方完整地址。发布应用并将需要登录的成员加入可用范围。</p>
      <div className="flex items-center gap-2">
        <input ref={callback} aria-label="重定向 URL" readOnly value={settings.callbackUrl}
          onFocus={e => e.currentTarget.select()} className="min-w-0 flex-1 rounded-md border border-line bg-canvas px-3 py-2 font-mono text-xs" />
        <Button size="sm" onClick={() => void copy()}><Copy size={13} /> 复制</Button>
      </div>
      {copyHint && <p role="status" className="text-xs text-accent">{copyHint}</p>}
      <a className="inline-flex items-center gap-1 text-xs text-accent hover:underline" href={consoleUrl} target="_blank" rel="noreferrer">打开飞书开发者后台 <ExternalLink size={12} /></a>
    </div>
    <form className="panel space-y-4 rounded-xl p-5" onSubmit={e => { e.preventDefault(); void save(true); }}
      onChange={() => setFeedback(null)}>
      <h2 className="font-semibold">2　连接企业自建应用</h2>
      {!window.isSecureContext && <p className="text-xs leading-5 text-warn">当前使用局域网 HTTP。建议在服务器本机通过 127.0.0.1 或通过 HTTPS 输入密钥。</p>}
      <Field label="App ID"><TextInput required value={appId} placeholder="cli_…" autoComplete="off" onChange={e => setAppId(e.target.value)} /></Field>
      <Field label="App Secret" hint="密钥会加密保存在服务器，保存后无法从网页读回。">
        <TextInput required={needsSecret} value={secret} type="password" autoComplete="new-password"
          placeholder={needsSecret ? '从「凭证与基础信息」复制' : '已配置，留空保留原密钥'} onChange={e => setSecret(e.target.value)} />
      </Field>
      <Field label="Tenant Key" hint="仅允许该企业的成员使用飞书登录。填写用户信息接口返回的 data.tenant_key。">
        <TextInput required value={tenantKey} autoComplete="off" placeholder="企业唯一标识" onChange={e => setTenantKey(e.target.value)} />
      </Field>
      <a href={explorerUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-accent hover:underline">在飞书 API 调试台获取用户信息 <ExternalLink size={12} /></a>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
        <Button variant="primary" type="submit" disabled={saving || !appId.trim() || !tenantKey.trim() || (needsSecret && !secret.trim())}>
          {saving ? <Spinner /> : <Check size={14} />} 验证凭证并启用
        </Button>
        {settings.enabled && <Button disabled={saving} onClick={() => void save(false)}>暂停飞书登录</Button>}
      </div>
      {feedback && <p role="status" className={'text-xs leading-5 ' + (feedback.ok ? 'text-ok' : 'text-danger')}>{feedback.text}</p>}
    </form>
    <p className="flex items-start gap-2 text-xs leading-5 text-muted"><LockKeyhole size={14} className="mt-0.5 shrink-0" />
      飞书账号和模拟账号分别保存项目。开启飞书登录后，本地账号仍可使用。</p>
  </section>;
}
