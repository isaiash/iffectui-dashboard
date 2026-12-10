import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { CheckIcon, CircleAlertIcon, XIcon } from 'lucide-react';
import { cn } from '@iffectui/lib/utils';
import { send, type ApiError } from './api';
import type { AgentStatus, ProviderId } from '../server/domain/types';
import type { SessionPhase } from '../server/projections/views';

/* ------------------------------------------------------------------ provider marks (drawn for this app) */

export function ProviderMark({ provider, className }: { provider: ProviderId; className?: string }) {
  if (provider === 'claude') return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn('size-3.5', className)}><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4" stroke="#d9774f" strokeWidth="2.6" strokeLinecap="round" /></svg>
  );
  if (provider === 'codex') return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn('size-3.5', className)}><path d="M12 2.8l8 4.6v9.2l-8 4.6-8-4.6V7.4z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" /><path d="M9 10l-2 2 2 2M15 10l2 2-2 2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
  );
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn('size-3.5', className)}><rect x="4" y="4" width="16" height="16" rx="4" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="3 2.5" /></svg>
  );
}

export const PROVIDER_LABEL: Record<ProviderId, string> = { claude: 'Claude', codex: 'Codex', mock: 'Mock' };

/* ------------------------------------------------------------------ status pills */

const TONES = {
  run: 'bg-info/12 text-info',
  done: 'bg-success/12 text-success',
  warn: 'bg-warning/15 text-[color-mix(in_srgb,var(--warning)_75%,var(--foreground))]',
  bad: 'bg-destructive/12 text-destructive',
  rest: 'bg-muted text-subtle-foreground',
};

const AGENT: Record<AgentStatus, [string, keyof typeof TONES]> = {
  pending: ['Waiting', 'rest'], running: ['Working', 'run'], done: ['Done', 'done'], failed: ['Failed', 'bad'], stopped: ['Stopped', 'rest'],
};
const PHASE: Record<SessionPhase, [string, keyof typeof TONES]> = {
  empty: ['New', 'rest'], planning: ['Planning', 'run'], proposed: ['Needs confirmation', 'warn'], running: ['Running', 'run'],
  needs_attention: ['Needs you', 'warn'], done: ['Done', 'done'], stopped: ['Stopped', 'rest'], failed: ['Planning failed', 'bad'], rejected: ['Discarded', 'rest'],
};

function Dot({ tone }: { tone: keyof typeof TONES }) {
  return <span className={cn('size-1.5 rounded-full bg-current', tone === 'run' && 'dash-pulse')} />;
}

export function AgentStatusPill({ status, className }: { status: AgentStatus; className?: string }) {
  const [label, tone] = AGENT[status];
  return <span data-status={status} className={cn('inline-flex h-5 shrink-0 items-center gap-1.5 rounded-[5px] px-1.5 text-[11px] font-medium', TONES[tone], className)}><Dot tone={tone} />{label}</span>;
}
export function PhasePill({ phase, className }: { phase: SessionPhase; className?: string }) {
  const [label, tone] = PHASE[phase];
  return <span data-phase={phase} className={cn('inline-flex h-5 shrink-0 items-center gap-1.5 rounded-[5px] px-1.5 text-[11px] font-medium', TONES[tone], className)}><Dot tone={tone} />{label}</span>;
}

/* ------------------------------------------------------------------ surfaces */

export function Panel({ className, children, ...rest }: React.ComponentProps<'section'>) {
  return <section className={cn('rounded-[14px] bg-card shadow-aui-card', className)} {...rest}>{children}</section>;
}

export function PanelHeader({ title, description, actions, className }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-3 px-4 pt-3.5 pb-2', className)}>
      <div className="min-w-0">
        <h2 className="text-[13px] font-semibold tracking-[-0.005em]">{title}</h2>
        {description && <p className="mt-0.5 text-[12px] text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}

export function Empty({ title, children, icon }: { title: string; children?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="grid place-items-center gap-2 px-6 py-14 text-center">
      {icon && <div className="grid size-9 place-items-center rounded-[10px] bg-card text-muted-foreground shadow-aui-card [&_svg]:size-4">{icon}</div>}
      <p className="text-[13px] font-medium">{title}</p>
      {children && <div className="max-w-[420px] text-[12px] text-muted-foreground">{children}</div>}
    </div>
  );
}

export function Stat({ label, value, className }: { label: string; value: ReactNode; className?: string }) {
  return (
    <div className={cn('grid gap-px', className)}>
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="text-[13px] font-medium tabular-nums">{value}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ toasts + commands */

type Toast = { id: number; tone: 'ok' | 'error'; text: string };
const ToastCtx = createContext<(t: Omit<Toast, 'id'>) => void>(() => {});

export function Toaster({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((t: Omit<Toast, 'id'>) => {
    const id = Date.now() + Math.random();
    setToasts((l) => [...l.slice(-3), { ...t, id }]);
    setTimeout(() => setToasts((l) => l.filter((x) => x.id !== id)), t.tone === 'error' ? 6000 : 2600);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed right-4 bottom-4 z-50 grid w-[340px] max-w-[calc(100vw-32px)] gap-2">
        {toasts.map((t) => (
          <div key={t.id} role={t.tone === 'error' ? 'alert' : 'status'} className="dash-toast pointer-events-auto flex items-start gap-2 rounded-[10px] bg-popover px-3 py-2.5 text-[12px] shadow-aui-pop">
            {t.tone === 'error' ? <CircleAlertIcon className="mt-px size-3.5 shrink-0 text-destructive" /> : <CheckIcon className="mt-px size-3.5 shrink-0 text-success" />}
            <span className="min-w-0 flex-1">{t.text}</span>
            <button type="button" aria-label="Dismiss" className="text-muted-foreground hover:text-foreground" onClick={() => setToasts((l) => l.filter((x) => x.id !== t.id))}><XIcon className="size-3.5" /></button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export const useToast = () => useContext(ToastCtx);

/** Sends a command, tracks which ones are in flight, and reports rejections. */
export function useCommand() {
  const toast = useToast();
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const run = useCallback(async (type: string, payload: Record<string, unknown> = {}, opts: { ok?: string; key?: string } = {}) => {
    const key = opts.key ?? type;
    setBusy((b) => ({ ...b, [key]: true }));
    try {
      const ack = await send(type, payload);
      if (opts.ok) toast({ tone: 'ok', text: opts.ok });
      return ack;
    } catch (err) {
      toast({ tone: 'error', text: (err as ApiError).message });
      return undefined;
    } finally {
      setBusy((b) => ({ ...b, [key]: false }));
    }
  }, [toast]);
  return useMemo(() => ({ run, busy }), [run, busy]);
}
