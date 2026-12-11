import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '@fontsource-variable/inter';
import './dashboard.css';
import { ActivityIcon, CheckIcon, ChevronsUpDownIcon, FolderGit2Icon, GitPullRequestIcon, MoonIcon, PencilIcon, PlugIcon, PlusIcon, ScrollTextIcon, SunIcon, TerminalIcon, UsersIcon, LayersIcon } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@iffectui/components/ui/tabs';
import { Popover, PopoverContent, PopoverTrigger } from '@iffectui/components/ui/popover';
import { TooltipProvider } from '@iffectui/components/ui/tooltip';
import { cn } from '@iffectui/lib/utils';
import type { EventView, ProviderView, SessionDetail, SessionSummary } from '../server/projections/views';
import { send, useConnected, useQuery } from './api';
import { PhasePill, Toaster, useCommand, useToast } from './common';
import { CrewTab } from './tabs/crew';
import { ExecutionTab } from './tabs/execution';
import { SessionsTab } from './tabs/sessions';
import { ConnectionsTab } from './tabs/connections';
import { PullRequestsTab } from './tabs/pull-requests';
import { EventsTab } from './tabs/events';

type Tab = 'crew' | 'execution' | 'sessions' | 'pulls' | 'connections' | 'events';
const TABS: Tab[] = ['crew', 'execution', 'sessions', 'pulls', 'connections', 'events'];
type Theme = 'light' | 'dark';

function readUrl() {
  const q = new URLSearchParams(location.search);
  // "providers" was the old name of the Connections tab.
  const tab = (q.get('tab') === 'providers' ? 'connections' : q.get('tab')) as Tab | null;
  return { session: q.get('session') ?? localStorage.getItem('agents-dashboard.session') ?? undefined, tab: tab && TABS.includes(tab) ? tab : 'crew', agent: q.get('agent') ?? undefined };
}

function readTheme(): Theme {
  const saved = new URLSearchParams(location.search).get('theme') ?? localStorage.getItem('agents-dashboard.theme');
  if (saved === 'light' || saved === 'dark') return saved;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function DashboardApp() {
  return <TooltipProvider delayDuration={300}><Toaster><Dashboard /></Toaster></TooltipProvider>;
}

function Dashboard() {
  const initial = useMemo(readUrl, []);
  const [tab, setTab] = useState<Tab>(initial.tab);
  const [sessionId, setSessionId] = useState<string | undefined>(initial.session);
  const [agentId, setAgentId] = useState<string | undefined>(initial.agent);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const toast = useToast();

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.classList.toggle('dark', theme === 'dark');
    localStorage.setItem('agents-dashboard.theme', theme);
  }, [theme]);

  const sessions = useQuery<SessionSummary[]>('/api/sessions', (e) => e.type !== 'AgentOutputAppended', 250);
  // Sign-in status is checked on the server; re-read it now and then, and after Check sign-in.
  const [providerTick, setProviderTick] = useState(0);
  useEffect(() => { const t = setInterval(() => setProviderTick((n) => n + 1), 30_000); return () => clearInterval(t); }, []);
  const providers = useQuery<ProviderView[]>(`/api/providers?t=${providerTick}`, (e) => e.streamId === 'settings');
  const detail = useQuery<SessionDetail>(sessionId ? `/api/sessions/${sessionId}` : null, (e: EventView) => e.streamId === sessionId, 100);
  const list = sessions.data ?? [];

  // Pick a session: the remembered one, else the most recent active one, else create one.
  // `created` holds sessions made from this tab, which the list may not show yet.
  const created = useRef(new Set<string>());
  const autoCreated = useRef(false);
  useEffect(() => {
    if (!sessions.data) return;
    if (sessionId && (created.current.has(sessionId) || sessions.data.some((s) => s.id === sessionId))) return;
    const next = sessions.data.find((s) => s.status === 'active') ?? sessions.data[0];
    if (next) setSessionId(next.id);
    else if (!autoCreated.current) {
      autoCreated.current = true;
      void send('CreateSession', { name: 'My first session' }).then((ack) => { const id = ack.events[0]?.streamId; if (id) { created.current.add(id); setSessionId(id); } });
    }
  }, [sessions.data, sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    localStorage.setItem('agents-dashboard.session', sessionId);
    const q = new URLSearchParams(location.search);
    q.set('session', sessionId); q.set('tab', tab);
    if (agentId && tab === 'execution') q.set('agent', agentId); else q.delete('agent');
    history.replaceState(null, '', `${location.pathname}?${q}`);
  }, [sessionId, tab, agentId]);

  const createSession = useCallback(async (name?: string) => {
    try {
      const ack = await send('CreateSession', name ? { name } : {});
      const id = ack.events[0]?.streamId;
      if (id) { created.current.add(id); setSessionId(id); }
      setTab('crew');
      toast({ tone: 'ok', text: 'Session created' });
    } catch (err) { toast({ tone: 'error', text: (err as Error).message }); }
  }, [toast]);

  const switchSession = useCallback((id: string) => { setSessionId(id); setAgentId(undefined); }, []);
  const session = detail.data && detail.data.id === sessionId ? detail.data : undefined;
  const connected = useConnected();
  const needs = list.filter((s) => s.status === 'active' && s.needsYou > 0).length;
  const inReview = list.reduce((n, s) => n + (s.prsInReview ?? 0), 0);

  return (
    <div className="aui min-h-screen bg-background text-foreground" data-theme={theme}>
      <header className="sticky top-0 z-20 border-b bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-12 max-w-[1320px] items-center gap-3 px-4 lg:px-6">
          <a href="/" className="flex items-center gap-2 text-[14px] font-semibold tracking-tight">
            <span className="grid size-5 place-items-center rounded-[6px] bg-foreground text-[11px] text-background">✳</span>agents-dashboard
          </a>
          <span className="text-muted-foreground/50">/</span>
          <SessionSwitcher sessions={list} current={session} onSwitch={switchSession} onCreate={() => void createSession()} />
          <div className="ml-auto flex items-center gap-2">
            <span className={cn('flex items-center gap-1.5 text-[12px]', connected ? 'text-muted-foreground' : 'text-destructive')} title={connected ? 'Receiving live events' : 'Reconnecting to the server'}>
              <span className={cn('size-1.5 rounded-full', connected ? 'bg-success dash-pulse' : 'bg-destructive')} />{connected ? 'Live' : 'Offline'}
            </span>
            <button type="button" aria-label={theme === 'dark' ? 'Light theme' : 'Dark theme'} onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
              {theme === 'dark' ? <SunIcon className="size-4" /> : <MoonIcon className="size-4" />}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1320px] px-4 pt-4 pb-16 lg:px-6">
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <TabsList aria-label="Views" className="h-9 max-w-full justify-start overflow-x-auto">
              <TabsTrigger value="crew" className="gap-1.5 px-3 text-[13px]"><UsersIcon className="size-3.5" />Crew{session?.phase === 'proposed' && <Badge tone="warn">1</Badge>}</TabsTrigger>
              <TabsTrigger value="execution" className="gap-1.5 px-3 text-[13px]"><TerminalIcon className="size-3.5" />Execution{session && session.running > 0 && <Badge tone="run">{session.running}</Badge>}</TabsTrigger>
              <TabsTrigger value="sessions" className="gap-1.5 px-3 text-[13px]"><LayersIcon className="size-3.5" />Sessions<Badge tone={needs ? 'warn' : 'rest'}>{list.filter((s) => s.status === 'active').length}</Badge></TabsTrigger>
              <TabsTrigger value="pulls" className="gap-1.5 px-3 text-[13px]"><GitPullRequestIcon className="size-3.5" />Pull requests{inReview > 0 && <Badge tone="warn">{inReview}</Badge>}</TabsTrigger>
              <TabsTrigger value="connections" className="gap-1.5 px-3 text-[13px]"><PlugIcon className="size-3.5" />Connections</TabsTrigger>
              <TabsTrigger value="events" className="gap-1.5 px-3 text-[13px]"><ScrollTextIcon className="size-3.5" />Event log</TabsTrigger>
            </TabsList>
            {session && tab !== 'sessions' && tab !== 'connections' && (
              <div className="flex min-w-0 items-center gap-2 text-[12px] text-muted-foreground">
                <ActivityIcon className="size-3.5" /><span className="truncate">{session.name}</span><PhasePill phase={session.phase} />
                {session.repo && <button type="button" onClick={() => setTab('connections')} className="flex items-center gap-1 rounded-[5px] bg-muted px-1.5 py-0.5 hover:text-foreground" title="Repository for this session"><FolderGit2Icon className="size-3" />{session.repo.fullName}</button>}
              </div>
            )}
          </div>

          <TabsContent value="crew">
            {session ? <CrewTab session={session} sessions={list} providers={providers.data} theme={theme} onSwitch={switchSession} onOpenExecution={(id) => { setAgentId(id); setTab('execution'); }} /> : <Loading />}
          </TabsContent>
          <TabsContent value="execution">
            {session ? <ExecutionTab session={session} providers={providers.data} agentId={agentId} onAgent={setAgentId} /> : <Loading />}
          </TabsContent>
          <TabsContent value="sessions">
            <SessionsTab sessions={list} current={sessionId} providers={providers.data} onOpen={(id) => { switchSession(id); setTab('crew'); }} onCreate={(n) => void createSession(n)} />
          </TabsContent>
          <TabsContent value="pulls"><PullRequestsTab session={session} onOpenConnections={() => setTab('connections')} /></TabsContent>
          <TabsContent value="connections"><ConnectionsTab session={session} providers={providers.data} onRefreshProviders={async () => { await fetch('/api/providers?refresh=1'); setProviderTick((n) => n + 1); }} /></TabsContent>
          <TabsContent value="events"><EventsTab sessionId={sessionId} /></TabsContent>
        </Tabs>
      </main>
    </div>
  );
}

function Badge({ tone, children }: { tone: 'warn' | 'run' | 'rest'; children: React.ReactNode }) {
  return <span className={cn('grid h-4 min-w-4 place-items-center rounded-full px-1 text-[10px] font-semibold tabular-nums', tone === 'warn' ? 'bg-warning text-black' : tone === 'run' ? 'bg-info text-white' : 'bg-muted text-muted-foreground')}>{children}</span>;
}

function Loading() {
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-3">{[0, 1].map((i) => <div key={i} className="dash-skeleton h-28 rounded-[14px]" />)}</div>;
}

function SessionSwitcher({ sessions, current, onSwitch, onCreate }: { sessions: SessionSummary[]; current?: SessionDetail; onSwitch: (id: string) => void; onCreate: () => void }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const { run } = useCommand();
  const active = sessions.filter((s) => s.status === 'active' || s.id === current?.id);
  const startRename = () => { if (!current) return; setName(current.name); setEditing(true); setOpen(false); };
  const saveRename = () => {
    setEditing(false);
    const next = name.trim();
    if (current && next && next !== current.name) void run('RenameSession', { sessionId: current.id, name: next }, { ok: 'Session renamed' });
  };
  if (editing && current) {
    return (
      <form className="flex items-center" onSubmit={(e) => { e.preventDefault(); saveRename(); }}>
        <input autoFocus onFocus={(e) => e.currentTarget.select()} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} onBlur={saveRename} onKeyDown={(e) => { if (e.key === 'Escape') setEditing(false); }}
          aria-label="Session name" className="h-8 w-[min(320px,50vw)] rounded-md border bg-card px-2 text-[13px] font-medium outline-none focus:ring-2 focus:ring-ring/40" />
      </form>
    );
  }
  return (
    <div className="flex min-w-0 items-center">
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label="Switch session" className="flex h-8 max-w-[320px] items-center gap-2 rounded-md px-2 text-[13px] font-medium hover:bg-accent data-[state=open]:bg-accent">
          <span className="truncate" onDoubleClick={(e) => { e.preventDefault(); startRename(); }}>{current?.name ?? 'Loading…'}</span>
          <ChevronsUpDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="aui w-[320px] rounded-[10px] border-0 bg-popover p-1 shadow-aui-pop">
        <div role="listbox" aria-label="Sessions" className="grid max-h-[360px] gap-px overflow-y-auto">
          {active.map((s) => (
            <button key={s.id} role="option" aria-selected={s.id === current?.id} type="button" onClick={() => { onSwitch(s.id); setOpen(false); }}
              className={cn('flex h-9 items-center gap-2 rounded-[6px] px-2 text-left text-[13px] hover:bg-accent', s.id === current?.id && 'bg-accent')}>
              <span className="min-w-0 flex-1 truncate">{s.name}</span>
              <PhasePill phase={s.phase} />
              <span className="grid w-3.5 place-items-center">{s.id === current?.id && <CheckIcon className="size-3.5" />}</span>
            </button>
          ))}
        </div>
        <div className="mt-1 border-t pt-1">
          <button type="button" onClick={() => { onCreate(); setOpen(false); }} className="flex h-8 w-full items-center gap-2 rounded-[6px] px-2 text-[13px] text-subtle-foreground hover:bg-accent hover:text-foreground">
            <PlusIcon className="size-3.5" />New session
          </button>
          {current && (
            <button type="button" onClick={startRename} className="flex h-8 w-full items-center gap-2 rounded-[6px] px-2 text-[13px] text-subtle-foreground hover:bg-accent hover:text-foreground">
              <PencilIcon className="size-3.5" />Rename this session
            </button>
          )}
        </div>
      </PopoverContent>
    </Popover>
    {current && (
      <button type="button" aria-label={`Rename ${current.name}`} title="Rename session" onClick={startRename}
        className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
        <PencilIcon className="size-3.5" />
      </button>
    )}
    </div>
  );
}
