import * as Dialog from '@radix-ui/react-dialog';
import * as Tooltip from '@radix-ui/react-tooltip';
import { X } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes
} from 'react';

type Variant = 'primary' | 'default' | 'ghost' | 'danger';
type Size = 'sm' | 'md';

const VARIANT_CLASS: Record<Variant, string> = {
  primary: 'bg-accent text-canvas hover:bg-accent/90 border border-accent',
  default: 'bg-panel-2 text-ink hover:bg-panel-3 border border-line',
  ghost: 'bg-transparent text-muted hover:text-ink hover:bg-panel-2 border border-transparent',
  danger: 'bg-danger/15 text-danger hover:bg-danger/25 border border-danger/40'
};

const SIZE_CLASS: Record<Size, string> = {
  sm: 'h-7 px-2 text-[12px] gap-1',
  md: 'h-8 px-3 text-[13px] gap-1.5'
};

export function Button({
  variant = 'default',
  size = 'md',
  className = '',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size }) {
  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex items-center justify-center rounded-md font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${VARIANT_CLASS[variant]} ${SIZE_CLASS[size]} ${className}`}
    >
      {children}
    </button>
  );
}

export function IconButton({
  className = '',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <Tooltip.Provider delayDuration={300}>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <button
            type="button"
            {...rest}
            aria-label={rest['aria-label'] ?? (rest as { label?: string }).label}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-panel-2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 ${className}`}
          >
            {children}
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content className="z-50 rounded border border-line bg-panel-3 px-2 py-1 text-[12px] text-ink shadow-lg" sideOffset={4}>
            {(rest as { label?: string }).label}
            <Tooltip.Arrow className="fill-panel-3" />
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
  className = ''
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={`flex flex-col gap-1 ${className}`}>
      <span className="text-[12px] font-medium text-muted">{label}</span>
      {children}
      {hint && !error ? <span className="text-[11px] text-faint">{hint}</span> : null}
      {error ? <span className="text-[11px] text-danger">{error}</span> : null}
    </label>
  );
}

const CONTROL_CLASS =
  'w-full rounded-md border border-line bg-canvas-2 px-2 py-1.5 text-[13px] text-ink outline-none transition-colors placeholder:text-faint focus:border-accent-dim disabled:opacity-50';

export function TextInput({ className = '', ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...rest} className={`${CONTROL_CLASS} ${className}`} />;
}

export function TextArea({ className = '', ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...rest} className={`${CONTROL_CLASS} resize-y leading-5 ${className}`} />;
}

export function Select({ className = '', children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select {...rest} className={`${CONTROL_CLASS} [color-scheme:dark] ${className}`}>
      {children}
    </select>
  );
}

type Tone = 'neutral' | 'accent' | 'warn' | 'danger' | 'ok';
const TONE_CLASS: Record<Tone, string> = {
  neutral: 'border-line bg-panel-2 text-muted',
  accent: 'border-accent-dim bg-accent/10 text-accent',
  warn: 'border-warn/40 bg-warn/10 text-warn',
  danger: 'border-danger/40 bg-danger/10 text-danger',
  ok: 'border-ok/40 bg-ok/10 text-ok'
};

export function Badge({ tone = 'neutral', children, className = '' }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] leading-4 ${TONE_CLASS[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  wide = false
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/60" />
        <Dialog.Content
          className={`fixed left-1/2 top-1/2 z-50 max-h-[85vh] w-[92vw] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-lg border border-line bg-panel p-4 shadow-2xl ${wide ? 'max-w-3xl' : 'max-w-lg'}`}
        >
          <div className="mb-3 flex items-start justify-between gap-4">
            <div>
              <Dialog.Title className="text-[15px] font-semibold text-ink">{title}</Dialog.Title>
              {description ? <Dialog.Description className="mt-1 text-[12px] text-muted">{description}</Dialog.Description> : null}
            </div>
            <Dialog.Close asChild>
              <button type="button" aria-label="关闭" className="rounded p-1 text-faint hover:bg-panel-2 hover:text-ink">
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>
          {children}
          {footer ? <div className="mt-4 flex justify-end gap-2">{footer}</div> : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function Spinner({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-block h-3 w-3 animate-spin rounded-full border-2 border-line-2 border-t-accent ${className}`}
      aria-hidden
    />
  );
}

export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center">
      <p className="text-[13px] text-muted">{title}</p>
      {hint ? <p className="max-w-sm text-[12px] text-faint">{hint}</p> : null}
      {action}
    </div>
  );
}

/* ---------------- 轻量提示 ---------------- */

export interface ToastItem {
  id: number;
  tone: Tone;
  message: string;
}

const ToastContext = createContext<{ push: (message: string, tone?: Tone) => void }>({ push: () => undefined });

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const push = useCallback((message: string, tone: Tone = 'neutral') => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setItems((prev) => [...prev, { id, tone, message }]);
    window.setTimeout(() => {
      setItems((prev) => prev.filter((item) => item.id !== id));
    }, 6000);
  }, []);

  const value = useMemo(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed right-4 top-15 z-50 flex max-w-[calc(100vw_-_2rem)] flex-col items-end gap-2">
        {items.map((item) => (
          <div
            key={item.id}
            className={`max-w-sm rounded-md border px-3 py-2 text-[12px] shadow-xl backdrop-blur ${TONE_CLASS[item.tone]}`}
          >
            {item.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}
