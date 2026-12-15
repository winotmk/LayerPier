import { useQuery } from '@tanstack/react-query';
import { Check, Layers, Loader2, LogIn, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { AuthStatus } from '@aiw/contracts';
import { api, ApiError } from '../lib/api';
import { useSession } from '../state/session';
import { Button, Field, TextInput } from '../components/ui';

export function LoginPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const session = useSession();
  const [openId, setOpenId] = useState('dev-user');
  const [loginCode, setLoginCode] = useState('');
  const [displayName, setDisplayName] = useState('模拟用户');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(params.get('message'));

  const query = useQuery<AuthStatus>({
    queryKey: ['auth-status'], queryFn: () => api.get<AuthStatus>('/auth/status'),
    retry: false, staleTime: 0
  });
  const status = query.data;
  const accounts = status?.localAccounts ?? [];
  const selected = accounts.find(a => a.openId === openId) ?? accounts[0];
  const target = params.get('return') ?? '';
  const returnTo = /^\/(projects|admin|p\/[a-fA-F0-9-]{36})(\?[^#]*)?$/.test(target) ? target : '/projects';
  useEffect(() => {
    if (session.status === 'authenticated') navigate(returnTo, { replace: true });
  }, [session.status, navigate, returnTo]);

  const devLogin = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await api.post('/auth/dev/login', selected
        ? { openId: selected.openId, loginCode: loginCode.trim() }
        : { openId: openId.trim(), displayName: displayName.trim() || undefined });
      setLoginCode('');
      await session.refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '模拟登录失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="canvas-dots flex min-h-full items-center justify-center px-4 py-10">
      <div className="w-full max-w-[440px]">
        <header className="mb-6 flex items-center gap-3 px-1">
          <div className="flex size-11 items-center justify-center rounded-xl border border-accent-dim bg-accent/10 text-accent"><Layers size={24} /></div>
          <div><h1 className="text-xl font-semibold tracking-tight">LayerPier</h1>
            <p className="mt-0.5 text-xs text-muted">AI 图像工作台</p></div>
        </header>
        <section className="panel overflow-hidden rounded-2xl shadow-xl">
          <div className="p-5 sm:p-6">
            <h2 className="mb-4 text-base font-semibold">登录工作台</h2>
            {error && <p role="alert" className="mb-3 rounded-md border border-danger/40 bg-danger/10 p-3 text-xs text-danger">{error}</p>}
            {query.isError ? <Button onClick={() => void query.refetch()}>无法读取配置，点击重试</Button> :
              <Button className="h-10 w-full" variant={status?.feishuConfigured ? 'primary' : 'default'}
                disabled={!status?.feishuConfigured} onClick={() => {
                  if (status) window.location.assign(status.feishuOrigin + '/api/v1/auth/feishu/start?return=' + encodeURIComponent(returnTo));
                }}>
                {query.isPending ? <Loader2 size={15} className="animate-spin" /> : <LogIn size={15} />}
                使用飞书授权登录
              </Button>}
            {status && <p className="mt-2 text-xs text-muted">{status.feishuConfigured
              ? status.tenantHint : '飞书登录未启用。管理员可在管理后台的「飞书登录」中配置。'}</p>}
          </div>
          {status?.devMockEnabled && <form className="border-t border-line bg-canvas-2/60 p-5 sm:p-6"
            onSubmit={e => { e.preventDefault(); if (!submitting) void devLogin(); }}>
            <div className="mb-2 flex items-center gap-2 font-medium"><Users size={16} className="text-accent" />本地模拟账号</div>
            <p className="mb-4 text-xs leading-relaxed text-muted">同一账号可以在不同设备上打开已保存的画布。</p>
            {selected ? <>
              <div className="mb-4 grid grid-cols-3 gap-2">
                {accounts.map(account => {
                  const active = selected.openId === account.openId;
                  return <button type="button" key={account.openId} aria-pressed={active}
                    onClick={() => { if (!active) { setOpenId(account.openId); setLoginCode(''); setError(null); } }}
                    className={'relative rounded-lg border px-2 py-3 text-left ' + (active
                      ? 'border-accent-dim bg-accent/10 text-accent' : 'border-line bg-panel-2 hover:border-line-2')}>
                    {active && <Check className="absolute right-1.5 top-1.5" size={12} />}
                    <span className="block truncate text-xs font-medium">{account.label}</span>
                    <span className="mt-1 block truncate font-mono text-[11px] text-muted">{account.openId}</span>
                  </button>;
                })}
              </div>
              <input type="hidden" autoComplete="username" name="username" value={selected.openId} />
              <Field label="登录码">
                <TextInput type="password" name="password" autoComplete="current-password" required
                  value={loginCode} onChange={e => setLoginCode(e.target.value)} placeholder="输入所选账号的登录码" />
              </Field>
            </> : <div className="grid grid-cols-2 gap-2">
              <Field label="openId"><TextInput value={openId} onChange={e => setOpenId(e.target.value)} required /></Field>
              <Field label="显示名"><TextInput value={displayName} onChange={e => setDisplayName(e.target.value)} /></Field>
            </div>}
            <Button type="submit" variant={status.feishuConfigured ? 'default' : 'primary'} className="mt-4 h-10 w-full"
              disabled={submitting || (selected ? !loginCode.trim() : !openId.trim())}>
              {submitting && <Loader2 size={14} className="animate-spin" />} 模拟登录
            </Button>
          </form>}
        </section>
      </div>
    </main>
  );
}
