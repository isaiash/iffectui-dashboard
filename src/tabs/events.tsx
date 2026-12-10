import { useEffect, useMemo, useState } from 'react';
import { PauseIcon, PlayIcon, ScrollTextIcon } from 'lucide-react';
import { Button } from '@iffectui/components/ui/button';
import { Switch } from '@iffectui/components/ui/switch';
import { cn } from '@iffectui/lib/utils';
import type { EventView } from '../../server/projections/views';
import { useQuery } from '../api';
import { Empty, Panel, PanelHeader } from '../common';
import { fmtTime } from '../format';

const NOISY = new Set(['AgentOutputAppended', 'AgentUsageReported']);
const TONE: Record<string, string> = {
  Session: 'text-subtle-foreground', Crew: 'text-info', Proposed: 'text-info', Run: 'text-foreground', Agent: 'text-subtle-foreground',
};
const toneOf = (t: string) => (/Failed|NeedsAttention/.test(t) ? 'text-destructive' : /Completed|Confirmed/.test(t) ? 'text-success' : /Stopped|Rejected|Archived/.test(t) ? 'text-muted-foreground' : TONE[Object.keys(TONE).find((k) => t.startsWith(k)) ?? ''] ?? '');

export function EventsTab({ sessionId }: { sessionId?: string }) {
  const [scope, setScope] = useState<'session' | 'all'>('session');
  const [noisy, setNoisy] = useState(false);
  const [paused, setPaused] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const url = `/api/events?limit=400${scope === 'session' && sessionId ? `&sessionId=${sessionId}` : ''}`;
  const { data } = useQuery<{ events: EventView[]; total: number; counts: Record<string, number> }>(paused ? null : url, (e) => scope === 'all' || e.streamId === sessionId, 300);
  const [frozen, setFrozen] = useState(data);
  useEffect(() => { if (!paused && data) setFrozen(data); }, [data, paused]);
  const events = useMemo(() => (frozen?.events ?? []).filter((e) => noisy || !NOISY.has(e.type)), [frozen, noisy]);

  return (
    <Panel className="overflow-hidden">
      <PanelHeader
        title="Event log"
        description={`Every change is an event appended to the log; the read models are built from it. ${frozen?.total ?? 0} events in total.`}
        actions={<>
          <div className="flex rounded-md bg-muted p-0.5 text-[12px]">
            {(['session', 'all'] as const).map((s) => <button key={s} type="button" aria-pressed={scope === s} onClick={() => setScope(s)} className={cn('h-6 rounded-[5px] px-2', scope === s ? 'bg-card shadow-aui-card' : 'text-muted-foreground')}>{s === 'session' ? 'This session' : 'All sessions'}</button>)}
          </div>
          <label className="flex items-center gap-1.5 text-[12px] text-muted-foreground"><Switch checked={noisy} onCheckedChange={setNoisy} aria-label="Show output events" />Output</label>
          <Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" onClick={() => setPaused((p) => !p)}>{paused ? <PlayIcon className="size-3.5" /> : <PauseIcon className="size-3.5" />}{paused ? 'Resume' : 'Pause'}</Button>
        </>}
      />
      {events.length === 0 ? <Empty title="No events yet" icon={<ScrollTextIcon />}>Create a session or send a request to see events appear.</Empty> : (
        <div className="max-h-[640px] overflow-auto">
          <table className="w-full text-[12px]">
            <thead className="sticky top-0 bg-card text-left text-[11px] text-muted-foreground">
              <tr><th className="px-4 py-1.5 font-normal">#</th><th className="py-1.5 pr-4 font-normal">Time</th><th className="py-1.5 font-normal">Event</th><th className="py-1.5 font-normal">Stream</th><th className="py-1.5 font-normal">By</th><th className="px-4 py-1.5 font-normal">Payload</th></tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.seq} data-event={e.type} onClick={() => setOpen(open === e.seq ? null : e.seq)} className="cursor-pointer border-t align-top hover:bg-accent/60">
                  <td className="px-4 py-1.5 tabular-nums text-muted-foreground">{e.seq}</td>
                  <td className="py-1.5 pr-4 whitespace-nowrap tabular-nums text-muted-foreground">{fmtTime(e.at)}</td>
                  <td className={cn('py-1.5 pr-3 font-medium whitespace-nowrap', toneOf(e.type))}>{e.type}</td>
                  <td className="py-1.5 pr-3 font-mono text-[11px] whitespace-nowrap text-muted-foreground">{e.streamId}@{e.version}</td>
                  <td className="py-1.5 pr-3 text-muted-foreground">{e.actor ?? '–'}</td>
                  <td className="px-4 py-1.5 font-mono text-[11px] text-subtle-foreground">
                    {open === e.seq ? <pre className="whitespace-pre-wrap break-all">{JSON.stringify(e.payload, null, 2)}</pre> : <span className="line-clamp-1 break-all">{preview(e.payload)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function preview(payload: unknown) {
  const { sessionId: _s, plan, ...rest } = (payload ?? {}) as Record<string, unknown>;
  const out = plan ? { ...rest, plan: `${((plan as any).agents?.length ?? 0) + 1} agents` } : rest;
  return JSON.stringify(out);
}
