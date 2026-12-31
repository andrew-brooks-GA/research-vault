import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema } from './schema.ts';
import { buildManifest } from './manifest.ts';
import { tryTextValue } from './escape.ts';
import { screenName, screenText } from './screen.ts';
import { isoDay, MS_PER_DAY } from './time.ts';

type StalenessEntry = { volatility?: unknown; last_verified?: unknown; excerpt_problem?: string | undefined };
type StalenessSchema = { taxonomy: { volatility: Readonly<Record<string, { refresh_after_days: number }>> } };
type StaleResult = { reason: string } | { ageDays: number };
type StaleRow = { id: string; volatility: unknown } & StaleResult;
type StaleOptions = {
  pluginRoot?: string | undefined;
  now?: string | Date | undefined;
  manifest?: { entries: readonly (StalenessEntry & { id: string })[] } | undefined;
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function supersededReason({ superseded_by: replacement }: { superseded_by?: unknown }): string {
  return replacement ? `superseded by ${String(replacement)}` : 'marked outdated, no replacement named';
}

export function supersededCause(entry: { id: string; superseded_by?: unknown }): string {
  return `the entry ${screenName(entry.id)} it rests on is ${screenText(supersededReason(entry))}`;
}

// null = volatility unknown/absent, not assessable; false = fresh; object = stale
// (with `reason` for an excerpt that no longer stands, always-re-check volatility or no confirming verification,
// `ageDays` otherwise).
export function staleness(entry: StalenessEntry, schema: StalenessSchema, now: Date): StaleResult | false | null {
  if (entry.excerpt_problem) return { reason: entry.excerpt_problem };
  const windows = schema.taxonomy.volatility;
  const { volatility } = entry;
  const key = typeof volatility === 'symbol' ? String(volatility) : tryTextValue(volatility);
  if (key === undefined) return null;
  const win = windows[key]?.refresh_after_days;
  if (win === undefined) return null;
  if (win === 0) return { reason: 'always re-check' };
  if (!entry.last_verified) return { reason: 'never verified' };
  // Verification dates are shape-checked only at the row level. Let Date coerce the value.
  const verified: unknown = Reflect.construct(Date, [entry.last_verified]);
  if (!(verified instanceof Date)) throw new Error('staleness: expected a verification Date');
  const ageDays = (now.getTime() - verified.getTime()) / MS_PER_DAY;
  return ageDays > win ? { ageDays: Math.round(ageDays) } : false;
}

export function listStale(vaultPath: string, opts: StaleOptions = {}): StaleRow[] {
  const schema = loadSchema(opts.pluginRoot || PLUGIN_ROOT);
  const now = new Date(opts.now || isoDay(new Date()));
  const out: StaleRow[] = [];
  for (const entry of (opts.manifest || buildManifest(vaultPath, now)).entries) {
    const assessment = staleness(entry, schema, now);
    if (assessment) out.push({ id: entry.id, volatility: entry.volatility, ...assessment });
  }
  return out;
}
