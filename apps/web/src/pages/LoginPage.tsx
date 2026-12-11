import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Loader2, LogIn, ShieldCheck } from 'lucide-react';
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
  const [displayName, setDisplayName] = useState('模拟用户');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const statusQuery = useQuery<AuthStatus>({
    queryKey: ['auth-status'],
    queryFn: () => api.get<AuthStatus>('/auth/status'),
    retry: false
  });

  useEffect(() => {
    if (session.status === 'authenticated') navigate('/projects', { replace: true });
  }, [session.status, navigate]);

  const returnTo = params.get('return') ?? '/projects';
  const errorMessage = params.get('message');
  const errorCode = params.get('error');
  const traceId = params.get('traceId');

  const devLogin = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await api.post('/auth/dev/login', { openId: openId.trim(), displayName: displayName.trim() || undefined });
      navigate(returnTo, { replace: true });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '模拟登录失败');
    } finally {
      setSubmitting(false);
    }
  };

  const status = statusQuery.data;

  return (
    <div className="flex min-h-full items-center justify-center bg-canvas px-4 py-10">
      <div className="w-full max-w-[420px]">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-accent-dim bg-accent/10 text-accent">
            <ShieldCheck size={20} />
          </div>
          <h1 className="text-[18px] font-semibold text-ink">AI 图像工作台</h1>
          <p className="mt-1 text-[12px] text-muted">使用企业飞书账号登录，协作编辑图像依赖与版本</p>
        </div>

        {errorMessage ? (
          <div className="mb-4 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">
            登录失败{errorCode ? `（${errorCode}）` : ''}：{errorMessage}
            {traceId ? <span className="ml-1 text-faint">追踪号 {traceId}</span> : null}
          </div>
        ) : null}
        {error ? (
          <div className="mb-4 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</div>
        ) : null}

        <div className="panel rounded-lg p-4">
          <Button
            variant="primary"
            className="w-full"
            disabled={statusQuery.isPending || !status?.feishuConfigured}
            onClick={() => {
              window.location.href = `/api/v1/auth/feishu/start?return=${encodeURIComponent(returnTo)}`;
            }}
          >
            <LogIn size={14} /> 使用飞书授权登录
          </Button>

          {status?.tenantHint ? (
            <p className="mt-2 text-[12px] text-muted">{status.tenantHint}</p>
          ) : (
            <p className="mt-2 text-[12px] text-muted">仅限已加入本企业的成员登录</p>
          )}

          {!status?.feishuConfigured ? (
            <div className="mt-3 rounded-md border border-warn/40 bg-warn/10 px-3 py-2">
              <p className="flex items-center gap-1 text-[12px] text-warn">
                <AlertTriangle size={12} /> 飞书登录尚未配置完成
              </p>
              <ul className="mt-1 flex flex-col gap-0.5">
                {(status?.missing ?? ['正在读取部署检查项…']).map((item) => (
                  <li key={item} className="text-[11px] text-muted">
                    · {item}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="mt-2 flex items-center gap-1 text-[11px] text-faint">
              <CheckCircle2 size={11} /> 部署检查项已通过
            </p>
          )}
        </div>

        {status?.devMockEnabled ? (
          <div className="panel mt-4 rounded-lg p-4">
            <p className="mb-2 text-[12px] font-medium text-muted">开发用模拟登录</p>
            <div className="grid grid-cols-2 gap-2">
              <Field label="openId">
                <TextInput value={openId} onChange={(e) => setOpenId(e.target.value)} />
              </Field>
              <Field label="显示名">
                <TextInput value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
              </Field>
            </div>
            <Button className="mt-2 w-full" disabled={submitting || !openId.trim()} onClick={() => void devLogin()}>
              {submitting ? <Loader2 size={13} className="animate-spin" /> : null} 模拟登录
            </Button>
            <p className="mt-2 text-[11px] text-faint">该开关仅在开发与 CI 环境可用，生产模式服务端会拒绝启动。</p>
          </div>
        ) : null}

        {statusQuery.isError ? (
          <p className="mt-3 text-center text-[12px] text-danger">无法读取登录状态，请检查服务是否可用</p>
        ) : null}
      </div>
    </div>
  );
}
