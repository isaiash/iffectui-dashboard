/** What the dashboard knows about one connection's health on this computer. */
export type Check = { label: string; ok: boolean; value: string };
export type ConnectionStatus = { ok: boolean; checking?: boolean; detail: string; checks: Check[] };

export const notChecked = (detail = 'Not checked yet.'): ConnectionStatus => ({ ok: false, detail, checks: [] });
