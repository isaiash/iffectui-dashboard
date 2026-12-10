import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@iffectui/components/ui/select';
import { cn } from '@iffectui/lib/utils';
import type { ProviderId } from '../server/domain/types';
import type { ProviderView } from '../server/projections/views';
import { ProviderMark } from './common';

/** One select for provider + model, grouped by provider. */
export function ModelSelect({ providers, provider, model, onChange, disabled, className, label = 'Model' }: {
  providers: ProviderView[] | undefined; provider: ProviderId; model: string; onChange: (provider: ProviderId, model: string) => void; disabled?: boolean; className?: string; label?: string;
}) {
  const value = `${provider}:${model}`;
  return (
    <Select value={value} disabled={disabled} onValueChange={(v) => { const [p, ...m] = v.split(':'); onChange(p as ProviderId, m.join(':')); }}>
      <SelectTrigger size="sm" aria-label={label} className={cn('h-7 min-w-0 gap-1.5 rounded-md border-0 bg-muted px-2 text-[12px] shadow-none', className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="aui">
        {(providers ?? []).map((p) => (
          <SelectGroup key={p.id}>
            <SelectLabel className="flex items-center gap-1.5 text-[11px]">
              <ProviderMark provider={p.id} className="size-3" />{p.label}
              {!p.enabled && <span className="text-muted-foreground">· off</span>}
              {p.enabled && p.simulated && <span className="text-muted-foreground">· simulated</span>}
              {!p.configured && !p.simulated && p.id !== 'mock' && <span className="text-muted-foreground">· not signed in</span>}
            </SelectLabel>
            {p.models.map((m) => (
              <SelectItem key={m.id} value={`${p.id}:${m.id}`} disabled={!p.enabled || (!p.configured && !p.simulated)} className="text-[12px]">
                <ProviderMark provider={p.id} className="size-3" />{m.label}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}
