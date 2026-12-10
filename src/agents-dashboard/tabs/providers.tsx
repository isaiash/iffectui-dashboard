import { CheckIcon, CircleDashedIcon, KeyRoundIcon } from 'lucide-react';
import type { ProviderView, SessionDetail } from '../../../server/projections/views';
import { Panel, PanelHeader, ProviderMark, useCommand } from '../common';
import { fmtTokens } from '../format';
import { ModelSelect } from '../model-select';

export function ProvidersTab({ providers, session }: { providers?: ProviderView[]; session?: SessionDetail }) {
  const { run } = useCommand();
  return (
    <div className="grid gap-4">
      {session && (
        <Panel>
          <PanelHeader title="Planner for this session" description="This model reads your request and proposes the crew. Each agent's own provider and model are chosen in the proposal, and you can change them before you confirm." actions={
            <ModelSelect providers={providers} provider={session.plannerProvider} model={session.plannerModel} label="Planner model" disabled={session.status === 'archived'}
              onChange={(p, m) => void run('ChangePlanner', { sessionId: session.id, plannerProvider: p, plannerModel: m }, { ok: 'Planner updated' })} />
          } />
          <div className="h-2" />
        </Panel>
      )}
      <div className="grid gap-3 lg:grid-cols-3">
        {(providers ?? []).map((p) => (
          <Panel key={p.id} data-provider={p.id} className="flex flex-col">
            <PanelHeader
              title={<span className="flex items-center gap-2"><span className="grid size-6 place-items-center rounded-[7px] bg-card shadow-aui-card"><ProviderMark provider={p.id} /></span>{p.label}</span>}
              actions={p.configured
                ? <span className="inline-flex h-5 items-center gap-1 rounded-[5px] bg-success/12 px-1.5 text-[11px] font-medium text-success"><CheckIcon className="size-3" />{p.id === 'mock' ? 'Built in' : 'Configured'}</span>
                : p.simulated
                  ? <span className="inline-flex h-5 items-center gap-1 rounded-[5px] bg-warning/15 px-1.5 text-[11px] font-medium text-[color-mix(in_srgb,var(--warning)_75%,var(--foreground))]"><CircleDashedIcon className="size-3" />Simulated</span>
                  : <span className="inline-flex h-5 items-center gap-1 rounded-[5px] bg-muted px-1.5 text-[11px] font-medium text-muted-foreground">Not configured</span>}
            />
            <p className="px-4 text-[12px] text-subtle-foreground">{p.description}</p>
            <p className="px-4 pt-2 text-[12px] text-muted-foreground">{p.detail}</p>
            {p.env.length > 0 && (
              <ul className="grid gap-1 px-4 pt-3" aria-label="Environment variables">
                {p.env.map((e) => (
                  <li key={e.name} className="flex items-center gap-2 text-[12px]">
                    <KeyRoundIcon className="size-3 text-muted-foreground" />
                    <code className="font-mono text-[11.5px]">{e.name}</code>
                    <span className={e.set ? 'ml-auto text-success' : 'ml-auto text-muted-foreground'}>{e.set ? 'set' : 'not set'}</span>
                  </li>
                ))}
              </ul>
            )}
            <table className="mx-4 mt-3 mb-4 text-[12px]">
              <thead><tr className="text-left text-[11px] text-muted-foreground"><th className="py-1 font-normal">Model</th><th className="py-1 font-normal">Context</th><th className="py-1 text-right font-normal">$ / M in · out</th></tr></thead>
              <tbody>
                {p.models.map((m) => (
                  <tr key={m.id} className="border-t">
                    <td className="py-1.5">{m.label}{m.id === p.defaultModel && <span className="ml-1.5 text-[11px] text-muted-foreground">default</span>}</td>
                    <td className="py-1.5 tabular-nums">{fmtTokens(m.contextLimit)}</td>
                    <td className="py-1.5 text-right tabular-nums">{m.price ? `${m.price.input} · ${m.price.output}` : '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        ))}
      </div>
      <Panel>
        <PanelHeader title="Adding a provider" description="Providers sit behind one interface (server/providers/types.ts): plan a crew, and run one agent as a stream. Implement it, register it in server/providers/registry.ts, and it shows up here and in every model picker." />
        <div className="h-2" />
      </Panel>
    </div>
  );
}
