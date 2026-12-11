import { useEffect, useId, useMemo, useState } from 'react';
import { BrainIcon, CheckIcon, CloudUploadIcon, ExternalLinkIcon, FolderGit2Icon, GitPullRequestIcon, GlobeIcon, LoaderIcon, PlugIcon, RefreshCwIcon, RotateCcwIcon, ServerCogIcon, SparklesIcon, XIcon } from 'lucide-react';
import { Button } from '@iffectui/components/ui/button';
import { Input } from '@iffectui/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@iffectui/components/ui/select';
import { Switch } from '@iffectui/components/ui/switch';
import { cn } from '@iffectui/lib/utils';
import type { ConnectionKind, FieldSpec } from '../../server/domain/connections';
import type { ConnectionView, ProviderView, SessionDetail } from '../../server/projections/views';
import { useQuery } from '../api';
import { Panel, PanelHeader, ProviderMark, useCommand, useToast } from '../common';
import { ModelSelect } from '../model-select';
import { ProviderDetails, StatusBadge } from '../provider-details';

type Scope = 'defaults' | 'session';

const SECTIONS: { kind: ConnectionKind[]; title: string; description: string; icon: React.ReactNode }[] = [
  { kind: ['provider'], title: 'Providers', description: 'Model providers, on your own subscriptions. A provider that is off cannot plan or run agents.', icon: <ServerCogIcon /> },
  { kind: ['memory'], title: 'Long-term memory', description: 'Agents get what memory recalls about the request, and each finished run is saved to it. One backend at a time.', icon: <BrainIcon /> },
  { kind: ['github', 'skills'], title: 'GitHub and skills', description: 'GitHub is needed for sessions that work on a repository. The skills repository is optional and shared by every agent.', icon: <FolderGit2Icon /> },
  { kind: ['deploy'], title: 'Publishing', description: 'Put a website online in one step: a finished run\'s working copy, or any folder on this computer.', icon: <GlobeIcon /> },
];

export function ConnectionsTab({ session, providers, onRefreshProviders }: { session?: SessionDetail; providers?: ProviderView[]; onRefreshProviders: () => Promise<void> }) {
  const [scope, setScope] = useState<Scope>('defaults');
  const [tick, setTick] = useState(0);
  const sessionId = scope === 'session' ? session?.id : undefined;
  const url = `/api/connections?t=${tick}${sessionId ? `&sessionId=${sessionId}` : ''}`;
  const { data } = useQuery<ConnectionView[]>(url, (e) => e.streamId === 'settings' || (Boolean(sessionId) && e.streamId === sessionId), 150);
  const toast = useToast();
  const [checking, setChecking] = useState(false);
  // Health checks are not events, so read again a moment after the server starts checking.
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), 20_000); return () => clearInterval(t); }, []);

  const checkAll = async () => {
    setChecking(true);
    try {
      await fetch(`/api/connections?refresh=1${sessionId ? `&sessionId=${sessionId}` : ''}`);
      await onRefreshProviders();
      setTick((n) => n + 1);
      toast({ tone: 'ok', text: 'Connections checked' });
    } finally { setChecking(false); }
  };
  const recheck = async (id: string) => {
    await fetch(`/api/connections/${id}/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId }) });
    if (id === 'claude' || id === 'codex') await onRefreshProviders();
    setTick((n) => n + 1);
  };

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <Panel>
        <PanelHeader
          title="Connections"
          description={scope === 'defaults'
            ? 'Defaults for every session. Turn a connection on or off and set it up here; each session can override them.'
            : <>Only for <span className="text-foreground">{session?.name}</span>. Values you leave empty come from the defaults.</>}
          actions={<>
            <div className="flex rounded-md bg-muted p-0.5 text-[12px]" role="group" aria-label="Scope">
              {(['defaults', 'session'] as const).map((s) => (
                <button key={s} type="button" aria-pressed={scope === s} disabled={s === 'session' && !session} onClick={() => setScope(s)}
                  className={cn('h-6 max-w-[220px] truncate rounded-[5px] px-2', scope === s ? 'bg-card shadow-aui-card' : 'text-muted-foreground')}>
                  {s === 'defaults' ? 'Defaults' : 'This session'}
                </button>
              ))}
            </div>
            <Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" disabled={checking} onClick={() => void checkAll()}><RefreshCwIcon className={cn('size-3.5', checking && 'animate-spin')} />Check all</Button>
          </>}
        />
        {scope === 'session' && session && <SessionRepository session={session} providers={providers} github={data?.find((c) => c.id === 'github')} />}
        <div className="h-1.5" />
      </Panel>

      {SECTIONS.map((sec) => (
        <section key={sec.title} aria-label={sec.title} className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
          <div className="flex items-start gap-2 px-1">
            <span className="mt-0.5 text-muted-foreground [&_svg]:size-3.5">{sec.icon}</span>
            <div><h2 className="text-[13px] font-semibold">{sec.title}</h2><p className="text-[12px] text-muted-foreground">{sec.description}</p></div>
          </div>
          <div className={cn('grid gap-3', sec.kind[0] === 'memory' ? 'lg:grid-cols-3' : 'lg:grid-cols-2')}>
            {(data ?? []).filter((c) => sec.kind.includes(c.kind)).map((c) => (
              <ConnectionCard key={`${c.id}:${scope}`} c={c} scope={scope} sessionId={sessionId} session={session} provider={providers?.find((p) => p.id === c.id)} providers={providers} onCheck={() => recheck(c.id)} />
            ))}
            {!data && [0, 1].map((i) => <div key={i} className="dash-skeleton h-44 rounded-[14px]" />)}
          </div>
        </section>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ one connection */

function ConnectionCard({ c, scope, sessionId, session, provider, providers, onCheck }: {
  c: ConnectionView; scope: Scope; sessionId?: string; session?: SessionDetail; provider?: ProviderView; providers?: ProviderView[]; onCheck: () => Promise<void>;
}) {
  const { run, busy } = useCommand();
  const inSession = scope === 'session' && c.session;
  const enabled = inSession ? c.session!.enabled : c.enabled;
  const shown = inSession ? c.session!.config : c.config;
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [checking, setChecking] = useState(false);
  const dirty = Object.keys(draft).length > 0;
  const values = { ...shown, ...draft };
  const visible = c.fields.filter((f) => !f.showIf || values[f.showIf.key] === f.showIf.equals);

  const setEnabled = (on: boolean | null) => inSession
    ? run('OverrideSessionConnection', { sessionId, connectionId: c.id, enabled: on }, { ok: on === null ? `${c.label} follows the default` : `${c.label} ${on ? 'on' : 'off'} for this session` })
    : run('SetConnectionEnabled', { connectionId: c.id, enabled: on }, { ok: `${c.label} ${on ? 'on' : 'off'}` });

  const save = async () => {
    const changes = Object.fromEntries(Object.entries(draft).filter(([k, v]) => v !== (shown[k] ?? '')));
    // Switching Hindsight to Cloud fills in the cloud URL when the local one is still there.
    if (changes.mode === 'cloud' && !('url' in changes) && /localhost|127\.0\.0\.1/.test(values.url)) changes.url = 'https://api.hindsight.ai';
    if (changes.mode === 'local' && !('url' in changes) && /hindsight\.ai/.test(values.url)) changes.url = 'http://localhost:8888';
    const ack = inSession
      ? await run('OverrideSessionConnection', { sessionId, connectionId: c.id, config: changes }, { ok: 'Saved for this session' })
      : await run('ConfigureConnection', { connectionId: c.id, config: changes }, { ok: `${c.label} saved` });
    if (ack) { setDraft({}); void check(); }
  };
  const check = async () => { setChecking(true); try { await onCheck(); } finally { setChecking(false); } };

  return (
    <Panel data-connection={c.id} className={cn('flex flex-col', !enabled && 'bg-card/70')}>
      <PanelHeader
        title={<span className="flex items-center gap-2">
          <span className="grid size-6 place-items-center rounded-[7px] bg-card shadow-aui-card [&_svg]:size-3.5">{c.kind === 'provider' ? <ProviderMark provider={c.id as 'claude'} /> : ICON[c.kind]}</span>
          {c.label}
          {inSession && c.session!.source === 'session' && <span className="rounded-[4px] bg-info/12 px-1 text-[10px] font-medium text-info">session</span>}
        </span>}
        actions={inSession
          ? <SessionToggle value={c.session!.override?.enabled} inherited={c.enabled} label={c.label} onChange={(v) => void setEnabled(v)} disabled={busy.OverrideSessionConnection} />
          : <Switch checked={c.enabled} aria-label={`${c.label} on`} disabled={busy.SetConnectionEnabled} onCheckedChange={(v) => void setEnabled(v)} />}
      />
      {provider ? (
        <div className="-mt-1"><div className="px-4 pb-1"><StatusBadge p={provider} /></div><ProviderDetails p={provider} models={false} /></div>
      ) : (
        <>
          <p className="px-4 text-[12px] text-subtle-foreground">{c.description}</p>
          <Health status={c.status} />
          {c.id === 'cloudflare' && session && <DeployBox session={session} enabled={enabled} ready={c.status.ok} />}
        </>
      )}

      <form className="mt-auto grid gap-2 px-4 pt-3 pb-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {visible.map((f) => (
          <Field key={f.key} f={f} value={values[f.key] ?? ''} placeholder={inSession ? c.config[f.key] || f.placeholder : f.placeholder} provider={provider} providers={providers}
            onChange={(v) => setDraft((d) => ({ ...d, [f.key]: v }))} />
        ))}
        <div className="flex items-center gap-1.5 pt-1">
          {dirty && <Button type="submit" size="sm" className="h-7 gap-1.5 text-[12px]"><CheckIcon className="size-3.5" />Save</Button>}
          {dirty && <Button type="button" size="sm" variant="ghost" className="h-7 text-[12px]" onClick={() => setDraft({})}>Cancel</Button>}
          {inSession && c.session!.source === 'session' && !dirty && (
            <Button type="button" size="sm" variant="ghost" className="h-7 gap-1.5 text-[12px]" onClick={() => void run('ResetSessionConnection', { sessionId, connectionId: c.id }, { ok: `${c.label} back to the default` })}><RotateCcwIcon className="size-3.5" />Use default</Button>
          )}
          <Button type="button" size="sm" variant="ghost" className="ml-auto h-7 gap-1.5 text-[12px] text-muted-foreground" disabled={checking} onClick={() => void check()}>
            <RefreshCwIcon className={cn('size-3.5', checking && 'animate-spin')} />Check
          </Button>
        </div>
      </form>
    </Panel>
  );
}

const ICON: Record<string, React.ReactNode> = { memory: <BrainIcon />, github: <GitPullRequestIcon />, skills: <SparklesIcon />, provider: <PlugIcon />, deploy: <CloudUploadIcon /> };

/** Deploy now: the session's latest working copy or a folder, and the session's recent deployments. */
function DeployBox({ session, enabled, ready }: { session: SessionDetail; enabled: boolean; ready: boolean }) {
  const { run, busy } = useCommand();
  const [dir, setDir] = useState('');
  const latest = session.runs.find((r) => r.workspace?.path);
  const recent = session.deployments.slice(0, 4);
  const disabled = !enabled || busy.DeploySite || session.status === 'archived';
  const deploy = (payload: Record<string, unknown>) => run('DeploySite', { sessionId: session.id, ...payload }, { ok: 'Deploying to Cloudflare Pages…' });
  return (
    <div className="mt-3 grid grid-cols-[minmax(0,1fr)] gap-2 border-t px-4 pt-3" aria-label="Deploy">
      <p className="text-[11px] text-muted-foreground">
        Deploy in <span className="text-foreground">{session.name}</span>
        {!enabled ? ' — turn Cloudflare Pages on first.' : !ready ? ' — check the connection first (sign in with `npx wrangler login`).' : ''}
      </p>
      {latest && (
        <Button type="button" size="sm" variant="secondary" className="h-7 justify-start gap-1.5 text-[12px]" disabled={disabled} onClick={() => void deploy({ runId: latest.id })}>
          <CloudUploadIcon className="size-3.5" /><span className="truncate">Deploy the latest run's working copy ({latest.workspace!.repo.fullName})</span>
        </Button>
      )}
      <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); if (dir.trim()) void deploy({ dir: dir.trim() }).then((ack) => { if (ack) setDir(''); }); }}>
        <Input value={dir} onChange={(e) => setDir(e.target.value)} placeholder="~/sites/my-site" aria-label="Folder to deploy" spellCheck={false} className="h-7 min-w-0 flex-1 font-mono text-[11.5px] md:text-[11.5px] shadow-none" />
        <Button type="submit" size="sm" className="h-7 gap-1.5 text-[12px]" disabled={disabled || !dir.trim()}><CloudUploadIcon className="size-3.5" />Deploy folder</Button>
      </form>
      {recent.length > 0 && (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1" aria-label="Deployments">
          {recent.map((d) => (
            <li key={d.id} className="flex items-center gap-2 text-[12px]" title={d.error ?? d.dir}>
              {d.status === 'deploying' ? <LoaderIcon className="size-3 shrink-0 animate-spin text-muted-foreground" /> : d.status === 'live' ? <CheckIcon className="size-3 shrink-0 text-success" /> : <XIcon className="size-3 shrink-0 text-destructive" />}
              {d.url
                ? <a href={d.url} target="_blank" rel="noreferrer" className="flex min-w-0 items-center gap-1 truncate text-foreground hover:underline">{d.url.replace(/^https:\/\//, '')}<ExternalLinkIcon className="size-3 shrink-0" /></a>
                : <span className="min-w-0 truncate text-muted-foreground">{d.status === 'deploying' ? `Deploying ${d.project} (${d.branch})…` : d.error}</span>}
              <span className="ml-auto shrink-0 text-[11px] text-subtle-foreground">{d.auto ? 'auto' : d.runId ? 'run' : 'folder'}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Health({ status }: { status: ConnectionView['status'] }) {
  const base = 'inline-flex h-5 items-center gap-1 rounded-[5px] px-1.5 text-[11px] font-medium';
  return (
    <div className="grid gap-1.5 px-4 pt-2">
      <div className="flex items-start gap-2">
        {status.checking ? <span className={cn(base, 'bg-muted text-muted-foreground')}><LoaderIcon className="size-3 animate-spin" />Checking</span>
          : status.ok ? <span className={cn(base, 'bg-success/12 text-success')}><CheckIcon className="size-3" />Ready</span>
          : <span className={cn(base, 'bg-muted text-muted-foreground')}>Not ready</span>}
        <p className="min-w-0 flex-1 text-[12px] text-muted-foreground">{status.detail}</p>
      </div>
      {status.checks.length > 0 && (
        <ul className="grid grid-cols-[minmax(0,1fr)] gap-1" aria-label="Checks">
          {status.checks.map((ch) => (
            <li key={ch.label} className="flex items-center gap-2 text-[12px]">
              {ch.ok ? <CheckIcon className="size-3 text-success" /> : <XIcon className="size-3 text-muted-foreground" />}
              <span>{ch.label}</span><span className="ml-auto truncate text-subtle-foreground">{ch.value}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Default / On / Off for one session. */
function SessionToggle({ value, inherited, label, onChange, disabled }: { value?: boolean; inherited: boolean; label: string; onChange: (v: boolean | null) => void; disabled?: boolean }) {
  const opts: { v: boolean | null; text: string }[] = [{ v: null, text: `Default (${inherited ? 'on' : 'off'})` }, { v: true, text: 'On' }, { v: false, text: 'Off' }];
  const current = value === undefined ? null : value;
  return (
    <div className="flex rounded-md bg-muted p-0.5 text-[11px]" role="group" aria-label={`${label} in this session`}>
      {opts.map((o) => (
        <button key={String(o.v)} type="button" disabled={disabled} aria-pressed={current === o.v} onClick={() => onChange(o.v)}
          className={cn('h-5 rounded-[4px] px-1.5', current === o.v ? 'bg-card shadow-aui-card' : 'text-muted-foreground hover:text-foreground')}>{o.text}</button>
      ))}
    </div>
  );
}

function Field({ f, value, placeholder, onChange, provider }: { f: FieldSpec; value: string; placeholder?: string; onChange: (v: string) => void; provider?: ProviderView; providers?: ProviderView[] }) {
  const id = useId();
  const label = <label htmlFor={id} className="text-[11px] text-muted-foreground">{f.label}{f.required ? '' : ' (optional)'}</label>;
  let control: React.ReactNode;
  if (f.type === 'select' || (f.type === 'model' && provider)) {
    const options = f.type === 'select' ? f.options! : provider!.models.map((m) => ({ value: m.id, label: m.label }));
    control = (
      <Select value={value || (f.type === 'model' ? provider!.defaultModel : '')} onValueChange={onChange}>
        <SelectTrigger id={id} size="sm" aria-label={f.label} className="h-7 w-full rounded-md border-0 bg-muted px-2 text-[12px] shadow-none"><SelectValue /></SelectTrigger>
        <SelectContent className="aui">{options.map((o) => <SelectItem key={o.value} value={o.value} className="text-[12px]">{o.label}</SelectItem>)}</SelectContent>
      </Select>
    );
  } else {
    control = <Input id={id} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} aria-label={f.label} spellCheck={false}
      className={cn('h-7 text-[12px] md:text-[12px] shadow-none', (f.type === 'env' || f.type === 'path' || f.type === 'repo') && 'font-mono text-[11.5px] md:text-[11.5px]')} />;
  }
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-1">{label}{control}{f.help && <p className="text-[11px] text-muted-foreground">{f.help}</p>}</div>;
}

/* ------------------------------------------------------------------ the session's repository */

function SessionRepository({ session, providers, github }: { session: SessionDetail; providers?: ProviderView[]; github?: ConnectionView }) {
  const { run, busy } = useCommand();
  const [repo, setRepo] = useState(session.repo?.fullName ?? '');
  const [base, setBase] = useState(session.repo?.baseBranch ?? '');
  useEffect(() => { setRepo(session.repo?.fullName ?? ''); setBase(session.repo?.baseBranch ?? ''); }, [session.repo?.fullName, session.repo?.baseBranch]);
  const changed = repo.trim() !== (session.repo?.fullName ?? '') || (base.trim() && base.trim() !== session.repo?.baseBranch);
  const githubOff = github?.session && !github.session.enabled;
  const ready = useMemo(() => github?.status.ok, [github]);
  return (
    <div className="grid gap-3 border-t px-4 py-3">
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <span className="w-[120px] text-muted-foreground">Planner</span>
        <ModelSelect providers={providers} provider={session.plannerProvider} model={session.plannerModel} label="Planner model" disabled={session.status === 'archived'}
          onChange={(p, m) => void run('ChangePlanner', { sessionId: session.id, plannerProvider: p, plannerModel: m }, { ok: 'Planner updated' })} />
      </div>
      <form className="flex flex-wrap items-center gap-2 text-[12px]" onSubmit={(e) => { e.preventDefault(); void run('SetSessionRepository', { sessionId: session.id, repo: repo.trim() || null, baseBranch: base.trim() || undefined }, { ok: repo.trim() ? 'Repository set' : 'Repository removed' }); }}>
        <span className="w-[120px] text-muted-foreground">GitHub repository</span>
        <Input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/name (optional)" aria-label="Repository" spellCheck={false} className="h-7 w-[240px] font-mono text-[11.5px] md:text-[11.5px]" />
        <Input value={base} onChange={(e) => setBase(e.target.value)} placeholder={github?.session?.config.defaultBase ?? 'main'} aria-label="Base branch" spellCheck={false} className="h-7 w-[120px] font-mono text-[11.5px] md:text-[11.5px]" />
        {changed && <Button type="submit" size="sm" className="h-7 text-[12px]" disabled={busy.SetSessionRepository}>Save</Button>}
        {session.repo && !changed && <Button type="button" size="sm" variant="ghost" className="h-7 text-[12px]" onClick={() => { setRepo(''); void run('SetSessionRepository', { sessionId: session.id, repo: null }, { ok: 'Repository removed' }); }}>Remove</Button>}
        <span className="text-muted-foreground">
          {session.repo
            ? githubOff ? 'GitHub is off for this session, so runs cannot start.' : ready === false ? 'Check the GitHub connection below before running.' : 'Each run works in its own local copy, updated from the base branch before work starts.'
            : 'Without a repository, agents only write answers.'}
        </span>
      </form>
      {session.repo && (
        <label className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className="w-[120px] text-muted-foreground">Automatic PRs</span>
          <Switch checked={session.autoPr} aria-label="Automatic PRs" disabled={busy.SetAutoPr} onCheckedChange={(v) => void run('SetAutoPr', { sessionId: session.id, autoPr: v }, { ok: v ? 'Automatic PRs on' : 'Automatic PRs off: you approve each one' })} />
          <span className="text-muted-foreground">{session.autoPr ? 'On: a pull request opens as soon as a run finishes with changes.' : 'Off: you review each pull request in the Pull requests tab and approve it before it opens.'}</span>
        </label>
      )}
    </div>
  );
}
