import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Eye, EyeOff, Plus, Settings2, Star } from 'lucide-react';
import { useState } from 'react';
import { AIHUBMIX_GEMINI_BASE_URL, NANO_BANANA_3, type Protocol, type SaveStudioModel, type StudioModel, type StudioSettings } from '@aiw/contracts';
import { api } from '../lib/api';
import { uuid } from '../lib/ids';
import { preferredModel } from '../lib/model';
import { Badge, Button, Field, Modal, Select, Spinner, TextInput, useToast } from './ui';

type Preset = Protocol | 'aihubmix';
const protocols: Record<Preset, { label: string; url: string; model: string }> = {
  aihubmix: { label: 'AiHubMix · Nano Banana 3', url: AIHUBMIX_GEMINI_BASE_URL, model: NANO_BANANA_3 },
  'minimax-h3-image': { label: 'MiniMax H3', url: 'https://api.minimax.cn/v1', model: 'MiniMax-H3-Image' },
  'openai-images': { label: 'OpenAI Images 兼容', url: 'https://api.openai.com/v1', model: '' },
  gemini: { label: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta', model: '' },
  mock: { label: '本地模拟', url: 'http://127.0.0.1:8790', model: 'mock-image-1' }
};

function settingsFor(model?: StudioModel, key: Preset = 'aihubmix'): SaveStudioModel {
  const preset = protocols[key];
  return {
    id: model?.id ?? uuid(),
    revisionId: model?.revisionId,
    channelRevision: model?.channelRevision,
    protocol: model?.protocol ?? (key === 'aihubmix' ? 'gemini' : key),
    baseUrl: model?.baseUrl ?? preset.url,
    alias: model?.alias ?? (key === 'aihubmix' ? 'Nano Banana 3' : ''),
    externalId: model?.externalId ?? preset.model
  };
}

function SettingsForm({ settings, model, onSaved }: {
  settings: StudioSettings; model?: StudioModel; onSaved: (id: string) => void;
}) {
  const [preset, setPreset] = useState<Preset>(!model || (model.protocol === 'gemini' && model.baseUrl === AIHUBMIX_GEMINI_BASE_URL) ? 'aihubmix' : model.protocol);
  const [form, setForm] = useState(() => settingsFor(model));
  const [secret, setSecret] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState<'save' | 'check' | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const addressChanged = model?.baseUrl.replace(/\/+$/, '') !== form.baseUrl.trim().replace(/\/+$/, '');
  const needsKey = form.protocol !== 'mock' && (!model?.secretConfigured || addressChanged);
  const dirty = !model || addressChanged || form.alias !== model.alias || form.externalId !== model.externalId || Boolean(secret.trim());
  const shared = settings.models.filter((item) => item.channelId === model?.channelId && item.id !== model?.id);
  const change = (patch: Partial<SaveStudioModel>) => {
    setForm((current) => ({ ...current, ...patch }));
    setFeedback(null);
  };

  const submit = async (action: 'save' | 'check') => {
    setBusy(action);
    setFeedback(null);
    try {
      if (action === 'check') {
        const result = await api.post<{ ok: boolean; message: string }>('/settings/models/' + form.id + '/check');
        setFeedback(result);
      } else {
        await api.put('/settings/models', {
          ...form, alias: form.alias.trim() || form.externalId.trim().slice(0, 80), secret: secret.trim() || undefined
        });
        setSecret('');
        setVisible(false);
        onSaved(form.id);
      }
    } catch (error) {
      setFeedback({ ok: false, message: error instanceof Error ? error.message : '操作失败，请重试' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <form className="min-w-0 flex-1" onSubmit={(event) => {
      event.preventDefault();
      if (!busy && dirty && settings.canConfigure) void submit('save');
    }}>
      <fieldset className="flex flex-col gap-3" disabled={!settings.canConfigure || !!busy}>
        <div className="grid grid-cols-2 gap-2">
          <Field label="接口协议">
            <Select aria-label="接口协议" disabled={!!model} value={preset} onChange={(event) => {
              const key = event.target.value as Preset;
              setPreset(key);
              setForm(settingsFor(undefined, key));
              setSecret('');
              setFeedback(null);
            }}>
              {Object.entries(protocols).filter(([key]) => key !== 'mock' || settings.allowMock).map(([key, preset]) => (
                <option key={key} value={key}>{preset.label}</option>
              ))}
            </Select>
          </Field>
          <Field label="显示名称">
            <TextInput aria-label="显示名称" maxLength={80} placeholder="默认使用模型 ID" value={form.alias} onChange={(e) => change({ alias: e.target.value })} />
          </Field>
        </div>
        <Field label="模型 ID">
          {form.protocol === 'minimax-h3-image' ? (
            <Select aria-label="模型 ID" value={form.externalId} onChange={(e) => {
              const externalId = e.target.value;
              change({ externalId, alias: form.alias === form.externalId ? externalId : form.alias });
            }}>
              <option>MiniMax-H3-Image</option>
              <option>MiniMax-H3-Image-Highspeed</option>
            </Select>
          ) : (
            <TextInput required aria-label="模型 ID" maxLength={160} value={form.externalId}
              placeholder="服务商提供的模型名称" onChange={(e) => change({ externalId: e.target.value })} />
          )}
        </Field>
        <Field label="API 基础地址" hint="地址包含 API 版本前缀，程序会自动拼接请求路径。">
          <TextInput required type="url" aria-label="API 基础地址" maxLength={300} value={form.baseUrl} onChange={(e) => change({ baseUrl: e.target.value })} />
        </Field>
        {form.protocol !== 'mock' && (
          <div>
            <div className="mb-1 flex items-center gap-2 text-xs text-muted">
              <label htmlFor="studio-api-key">API 密钥</label>
              {model?.secretConfigured && !addressChanged && <Badge tone="ok"><Check size={11} /> 已配置</Badge>}
              {model?.secretUpdatedAt && !addressChanged && <span className="text-[11px] text-faint">更新于 {new Date(model.secretUpdatedAt).toLocaleDateString()}</span>}
            </div>
            <div className="relative">
              <TextInput id="studio-api-key" required={needsKey} type={visible ? 'text' : 'password'} value={secret} maxLength={2000} autoComplete="new-password"
                placeholder={needsKey ? '粘贴 API 密钥' : '粘贴新密钥即可更换，留空沿用已配置的密钥'} className="pr-9"
                onChange={(event) => { setSecret(event.target.value); setFeedback(null); }} />
              <button type="button" className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted hover:text-ink"
                aria-label={visible ? '隐藏输入的密钥' : '显示输入的密钥'} onClick={() => setVisible(!visible)}>
                {visible ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          </div>
        )}
        {shared.length > 0 && <p className="text-xs text-warn">以下模型共用这个地址和密钥，修改后会一起生效。{shared.map((item) => item.alias).join('、')}</p>}
        {feedback && <p role="status" className={feedback.ok ? 'text-xs text-ok' : 'text-xs text-danger'}>{feedback.message}</p>}
        {settings.canConfigure && <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
          {model && <Button disabled={dirty} title="检查已保存的配置" onClick={() => void submit('check')}>
            {busy === 'check' && <Spinner />} 检查配置
          </Button>}
          <Button variant="primary" type="submit" disabled={!dirty || !form.externalId.trim() || (needsKey && !secret.trim())}>
            {busy === 'save' && <Spinner />} {model ? '保存更改' : '添加并启用'}
          </Button>
        </div>}
      </fieldset>
      {!settings.canConfigure && <p className="mt-3 text-xs text-muted">管理员可更改工作室共享的接口配置。</p>}
    </form>
  );
}

export function ModelSettings({ compact = false }: { compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [savingDefault, setSavingDefault] = useState(false);
  const toast = useToast();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['studio-models'],
    queryFn: () => api.get<StudioSettings>('/settings/models'),
    enabled: open,
    staleTime: 0
  });
  const settings = query.data;
  const models = settings?.models ?? [];
  const defaultId = preferredModel(models, settings?.defaultModelId)?.id;
  const active = activeId === 'new' ? undefined : models.find((model) => model.id === (activeId ?? defaultId)) ?? models[0];
  const makeDefault = async (id: string) => {
    setSavingDefault(true);
    try {
      await api.put('/settings/models/default', { id });
      await Promise.all([queryClient.invalidateQueries({ queryKey: ['studio-models'] }), queryClient.invalidateQueries({ queryKey: ['catalog'] })]);
      toast.push('已保存到当前账号，其他设备重新打开画布后生效', 'ok');
    } catch {
      toast.push('未能保存默认模型，请重试', 'warn');
    } finally {
      setSavingDefault(false);
    }
  };
  const onSaved = async (id: string) => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['studio-models'] }),
      queryClient.invalidateQueries({ queryKey: ['catalog'] })
    ]);
    setActiveId(id);
    toast.push('模型配置已保存', 'ok');
  };

  return (
    <>
      <Button size="sm" variant="ghost" aria-label="模型与 API" title="模型与 API" onClick={() => {
        setActiveId(null);
        setOpen(true);
      }}>
        <Settings2 size={15} /> <span className={compact ? 'hidden md:inline' : ''}>模型与 API</span>
      </Button>
      <Modal open={open} onOpenChange={setOpen} title="模型与 API" description="工作室共享接口配置。默认模型跟随你的账号，现有节点保持原来的模型。" wide>
        {query.isPending ? <Spinner /> : !settings ? <Button onClick={() => void query.refetch()}>重试加载</Button> : (
          <div className="flex flex-col gap-4 sm:flex-row">
            <div className="flex shrink-0 flex-col gap-1 border-line sm:w-52 sm:border-r sm:pr-3">
              <div className="scroll-thin max-h-44 overflow-y-auto sm:max-h-80">
                {models.map((model) => (
                  <button type="button" key={model.id} onClick={() => setActiveId(model.id)}
                    className={'mb-1 flex w-full items-center gap-2 rounded-lg border px-2.5 py-2 text-left ' +
                      (model.id === active?.id ? 'border-accent-dim bg-accent/5' : 'border-transparent hover:bg-panel-2')}>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[12px] font-medium text-ink">{model.alias}</span>
                      <span className="truncate text-[11px] text-muted">{model.channelName}</span>
                    </span>
                    {defaultId === model.id && <Star size={13} fill="currentColor" className="text-accent" />}
                  </button>
                ))}
              </div>
              {settings.canConfigure && <Button size="sm" onClick={() => setActiveId('new')}><Plus size={13} /> 添加模型</Button>}
              {active && <Button size="sm" variant="ghost" disabled={savingDefault || active.id === defaultId} onClick={() => void makeDefault(active.id)}>
                <Star size={13} /> {active.id === defaultId ? '已设为默认模型' : '设为默认模型'}
              </Button>}
            </div>
            {active || settings.canConfigure
              ? <SettingsForm key={active?.revisionId ?? 'new'} model={active} settings={settings} onSaved={(id) => void onSaved(id)} />
              : <p className="text-muted">暂无可用模型</p>}
          </div>
        )}
      </Modal>
    </>
  );
}
