/** Projection: the global connection defaults, folded from the "settings" stream. */
import type { Projection, StoredEvent } from '../cqrs/core';
import { defaultSettings, evolveSettings, SETTINGS_STREAM, type GlobalSettings } from '../domain/connections';
import type { DomainEvent } from '../domain/types';

export class SettingsProjection implements Projection {
  name = 'settings';
  private state: GlobalSettings = defaultSettings();
  get() { return this.state; }
  apply(e: StoredEvent) {
    if (e.streamId === SETTINGS_STREAM) this.state = evolveSettings(this.state, e as unknown as DomainEvent);
  }
}
