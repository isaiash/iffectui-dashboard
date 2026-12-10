import { CheckIcon, CircleDashedIcon, LoaderIcon, TerminalSquareIcon, XIcon } from 'lucide-react';
import { cn } from '@iffectui/lib/utils';
import type { ProviderView } from '../server/projections/views';
import { fmtTokens } from './format';

const SIGN_IN: Record<string, { steps: string[]; plan: string }> = {
  claude: { plan: 'Claude Pro or Max', steps: ['claude auth login', 'claude auth status'] },
  codex: { plan: 'ChatGPT Plus, Pro, Business or Enterprise', steps: ['npx codex login   # choose "Sign in with ChatGPT"', 'npx codex login status'] },
};

/** Sign-in state, checks, sign-in steps and models of one provider. */
export function ProviderDetails({ p, models = true }: { p: ProviderView; models?: boolean }) {
  return (
    <>
      <p className="px-4 text-[12px] text-subtle-foreground">{p.description}</p>
      <p className="px-4 pt-2 text-[12px] text-muted-foreground">{p.detail}</p>
      {p.checks.length > 0 && (
        <ul className="grid gap-1 px-4 pt-3" aria-label={`${p.label} checks`}>
          {p.checks.map((c) => (
            <li key={c.label} className="flex items-center gap-2 text-[12px]">
              {c.ok ? <CheckIcon className="size-3 text-success" /> : <XIcon className="size-3 text-muted-foreground" />}
              <span>{c.label}</span>
              <span className={cn('ml-auto truncate', c.ok ? 'text-subtle-foreground' : 'text-muted-foreground')}>{c.value}</span>
            </li>
          ))}
        </ul>
      )}
      {!p.configured && SIGN_IN[p.id] && (
        <div className="mx-4 mt-3 rounded-[8px] bg-muted p-2.5 text-[12px]">
          <p className="flex items-center gap-1.5 font-medium"><TerminalSquareIcon className="size-3.5" />Sign in with your {SIGN_IN[p.id].plan} plan</p>
          <pre className="mt-1.5 font-mono text-[11.5px] whitespace-pre-wrap text-subtle-foreground">{SIGN_IN[p.id].steps.map((s) => `$ ${s}`).join('\n')}</pre>
          <p className="mt-1.5 text-muted-foreground">Then press Check. The server also re-checks every minute.</p>
        </div>
      )}
      {models && <table className="mx-4 mt-3 mb-4 text-[12px]">
        <thead><tr className="text-left text-[11px] text-muted-foreground"><th className="py-1 font-normal">Model</th><th className="py-1 text-right font-normal">Context</th></tr></thead>
        <tbody>
          {p.models.map((m) => (
            <tr key={m.id} className="border-t">
              <td className="py-1.5">{m.label}{m.id === p.defaultModel && <span className="ml-1.5 text-[11px] text-muted-foreground">default</span>}</td>
              <td className="py-1.5 text-right tabular-nums">{fmtTokens(m.contextLimit)}</td>
            </tr>
          ))}
        </tbody>
      </table>}
    </>
  );
}

export function StatusBadge({ p }: { p: ProviderView }) {
  const base = 'inline-flex h-5 items-center gap-1 rounded-[5px] px-1.5 text-[11px] font-medium';
  if (p.checking) return <span className={cn(base, 'bg-muted text-muted-foreground')}><LoaderIcon className="size-3 animate-spin" />Checking</span>;
  if (p.configured) return <span className={cn(base, 'bg-success/12 text-success')}><CheckIcon className="size-3" />{p.id === 'mock' ? 'Built in' : 'Subscription active'}</span>;
  if (p.simulated) return <span className={cn(base, 'bg-warning/15 text-[color-mix(in_srgb,var(--warning)_75%,var(--foreground))]')}><CircleDashedIcon className="size-3" />Simulated</span>;
  return <span className={cn(base, 'bg-muted text-muted-foreground')}>Not signed in</span>;
}
