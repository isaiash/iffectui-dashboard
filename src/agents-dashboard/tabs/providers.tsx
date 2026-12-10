import { useState } from 'react';
import { CheckIcon, CircleDashedIcon, LoaderIcon, RefreshCwIcon, TerminalSquareIcon, XIcon } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { cn } from '../../lib/utils';
import type { ProviderView, SessionDetail } from '../../../server/projections/views';
import { Panel, PanelHeader, ProviderMark, useCommand, useToast } from '../common';
import { fmtTokens } from '../format';
import { ModelSelect } from '../model-select';

const SIGN_IN: Record<string, { steps: string[]; plan: string }> = {
  claude: { plan: 'Claude Pro or Max', steps: ['claude auth login', 'claude auth status'] },
  codex: { plan: 'ChatGPT Plus, Pro, Business or Enterprise', steps: ['npx codex login   # choose "Sign in with ChatGPT"', 'npx codex login status'] },
};

export function ProvidersTab({ providers, session, onRefresh }: { providers?: ProviderView[]; session?: SessionDetail; onRefresh: () => Promise<void> }) {
  const { run } = useCommand();
  const toast = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try { await onRefresh(); toast({ tone: 'ok', text: 'Sign-in status checked' }); } finally { setRefreshing(false); }
  };
  return (
    <div className="grid gap-4">
      <Panel>
        <PanelHeader
          title="Subscriptions, not API keys"
          description="Agents run through the Claude Code and Codex CLIs on this computer, signed in to your own plans. Usage counts against those subscriptions. The dashboard never reads API keys and removes them from the CLIs' environment."
          actions={<Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" disabled={refreshing} onClick={() => void refresh()}><RefreshCwIcon className={cn('size-3.5', refreshing && 'animate-spin')} />Check sign-in</Button>}
        />
        {session && (
          <div className="flex flex-wrap items-center gap-2 border-t px-4 py-3 text-[12px]">
            <span className="text-muted-foreground">Planner for this session</span>
            <ModelSelect providers={providers} provider={session.plannerProvider} model={session.plannerModel} label="Planner model" disabled={session.status === 'archived'}
              onChange={(p, m) => void run('ChangePlanner', { sessionId: session.id, plannerProvider: p, plannerModel: m }, { ok: 'Planner updated' })} />
            <span className="text-muted-foreground">It reads your request and proposes the crew. You choose each agent's provider and model in the proposal.</span>
          </div>
        )}
      </Panel>
      <div className="grid gap-3 lg:grid-cols-3">
        {(providers ?? []).map((p) => (
          <Panel key={p.id} data-provider={p.id} className="flex flex-col">
            <PanelHeader
              title={<span className="flex items-center gap-2"><span className="grid size-6 place-items-center rounded-[7px] bg-card shadow-aui-card"><ProviderMark provider={p.id} /></span>{p.label}</span>}
              actions={<StatusBadge p={p} />}
            />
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
                <p className="mt-1.5 text-muted-foreground">Then press Check sign-in. The server also re-checks every minute.</p>
              </div>
            )}
            <table className="mx-4 mt-3 mb-4 text-[12px]">
              <thead><tr className="text-left text-[11px] text-muted-foreground"><th className="py-1 font-normal">Model</th><th className="py-1 text-right font-normal">Context</th></tr></thead>
              <tbody>
                {p.models.map((m) => (
                  <tr key={m.id} className="border-t">
                    <td className="py-1.5">{m.label}{m.id === p.defaultModel && <span className="ml-1.5 text-[11px] text-muted-foreground">default</span>}</td>
                    <td className="py-1.5 text-right tabular-nums">{fmtTokens(m.contextLimit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        ))}
      </div>
      <Panel>
        <PanelHeader title="Adding a provider" description="Providers sit behind one interface (server/providers/types.ts): check the sign-in, plan a crew, and run one agent as a stream. Implement it, register it in server/providers/registry.ts, and it shows up here and in every model picker." />
        <div className="h-2" />
      </Panel>
    </div>
  );
}

function StatusBadge({ p }: { p: ProviderView }) {
  const base = 'inline-flex h-5 items-center gap-1 rounded-[5px] px-1.5 text-[11px] font-medium';
  if (p.checking) return <span className={cn(base, 'bg-muted text-muted-foreground')}><LoaderIcon className="size-3 animate-spin" />Checking</span>;
  if (p.configured) return <span className={cn(base, 'bg-success/12 text-success')}><CheckIcon className="size-3" />{p.id === 'mock' ? 'Built in' : 'Subscription active'}</span>;
  if (p.simulated) return <span className={cn(base, 'bg-warning/15 text-[color-mix(in_srgb,var(--warning)_75%,var(--foreground))]')}><CircleDashedIcon className="size-3" />Simulated</span>;
  return <span className={cn(base, 'bg-muted text-muted-foreground')}>Not signed in</span>;
}
