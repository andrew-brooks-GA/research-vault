import { screenText } from './screen.ts';
import { secretSafe, secretWarning } from './secrets.ts';
import { compareText } from './ordering.ts';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { textValue } from './escape.ts';
import { walkEntries, readEntry } from './fsutil.ts';
import { entryEdges, lastVerified } from './manifest.ts';
import type { ManifestEdge } from './manifest.ts';
import { PRIVATE_RELS, privateEntryIds } from './graph.ts';
import { loadSchema } from './schema.ts';
import { staleness } from './stale.ts';
import { isoDay } from './time.ts';

type ExportOptions = {
  scope?: readonly string[] | null | undefined;
  includeBodies?: boolean;
  includePrivate?: boolean;
  activeOnly?: boolean;
  onPrivateSkipped?: (count: number) => void;
  onSecrets?: (ids: readonly string[]) => void;
  ackDataEgress?: boolean;
  chunk?: string | number | null | undefined;
  overlap?: string | number | null | undefined;
  freshOnly?: boolean;
  minAuthority?: string | undefined;
  now?: string | undefined;
  pluginRoot?: string;
};

type TextWindow = { start: number; end: number; text: string };
type ExportMeta = {
  id: string;
  type: unknown;
  last_verified: unknown;
  topics: readonly unknown[];
  authority_tier: unknown;
  volatility: unknown;
  source_url: string | null;
  chunk?: { index: number; start: number; end: number; total: number };
};
type ExportRecord = { input: unknown; output: string; meta: ExportMeta };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const int = (flagValue: unknown, name: string): number => { const parsedSize = Number(flagValue); if (!Number.isInteger(parsedSize)) throw new Error(`--${name} must be an integer`); return parsedSize; };

// Spec 33: one window per `chunk` characters stepping by `chunk - overlap`; a reader reassembles the
// text by appending each later window from offset `overlap`. An empty text is one empty window.
function windows(text: string, chunk: number, overlap: number): TextWindow[] {
  const out = [];
  for (let start = 0; start === 0 || start < text.length; start += chunk - overlap) {
    const piece = text.slice(start, start + chunk);
    out.push({ start, end: start + piece.length, text: piece });
  }
  return out;
}

export function buildExport(vaultPath: string, opts: ExportOptions = {}): ExportRecord[] {
  const scope: readonly unknown[] = opts.scope && opts.scope.length ? opts.scope : ['question'];
  const includeBodies = !!opts.includeBodies;
  if (includeBodies && !opts.ackDataEgress)
    throw new Error('--include-bodies requires --ack-data-egress (exporting entry bodies is a data-egress / copyright surface)');
  const chunk = opts.chunk == null ? null : int(opts.chunk, 'chunk');
  const overlap = opts.overlap == null ? 0 : int(opts.overlap, 'overlap');
  if (chunk !== null && (chunk < 1 || overlap < 0 || overlap >= chunk)) throw new Error('--chunk must be at least 1 and --overlap at least 0 and below --chunk');
  const schema = opts.freshOnly || opts.minAuthority ? loadSchema(opts.pluginRoot || PLUGIN_ROOT, { vaultPath }) : null;
  const tiers: readonly unknown[] = schema?.taxonomy.authority_tier ?? [];
  const maxTierRank = opts.minAuthority ? tiers.indexOf(opts.minAuthority) : undefined;
  if (maxTierRank === -1) throw new Error(`--min-authority must be one of ${tiers.join(', ')}`);
  const now = new Date(opts.now || isoDay(new Date()));
  let records: ExportRecord[] = [];
  const entries: { id: string; private?: boolean | undefined }[] = [];
  const edges: ManifestEdge[] = [];
  for (const abs of walkEntries(vaultPath)) {
    const { id, data, body } = readEntry(abs);
    if (!opts.includePrivate) {
      entries.push({ id, private: data.private });
      for (const edge of entryEdges({ id, data }, PRIVATE_RELS)) edges.push(edge);
    }
    if (!scope.includes(data.type) || data.excerpt_of || (opts.activeOnly && data.status === 'superseded')) continue;
    const last = lastVerified(data.verifications);
    if (opts.freshOnly) {
      if (schema === null) throw new Error('buildExport: expected a schema for --fresh-only');
      if (data.status === 'superseded' || staleness({ volatility: data.volatility, last_verified: last }, schema, now)) continue;
    }
    if (maxTierRank !== undefined && data.type === 'source' && data.authority_tier !== undefined) {
      const rank = tiers.indexOf(data.authority_tier);
      if (rank === -1 || rank > maxTierRank) continue;
    }
    const meta = { id, type: data.type, last_verified: last, topics: data.topics || [], authority_tier: data.authority_tier ?? null, volatility: data.volatility ?? null, source_url: data.source_url ?? null };
    if (data.type === 'question') {
      if (data.state !== 'answered' || !data.answer_summary) continue;
      const output = textValue(data.answer_summary);
      if (output.trim()) records.push({ input: data.question, output, meta });
      continue;
    }
    records.push({ input: data.title || id, output: includeBodies ? body : (data.summary != null ? textValue(data.summary) : ''), meta });
  }
  if (!opts.includePrivate) {
    const excluded = privateEntryIds({ entries, edges });
    const before = records.length;
    records = records.filter(record => !excluded.has(record.meta.id));
    if (records.length !== before) opts.onPrivateSkipped?.(before - records.length);
  }
  records.sort((left: ExportRecord, right: ExportRecord) => compareText(left.meta.id, right.meta.id));
  if (opts.onSecrets) {
    const secrets = records.filter(({ input, output }) => secretWarning(`${textValue(input)}\n${output}`) !== null).map(({ meta }) => meta.id);
    if (secrets.length) opts.onSecrets(secrets);
  }
  if (chunk === null) return records;
  return records.flatMap((record: ExportRecord) => {
    const ws = windows(record.output, chunk, overlap);
    return ws.map((window: TextWindow, index: number) => ({ input: record.input, output: window.text, meta: { ...record.meta, chunk: { index, start: window.start, end: window.end, total: ws.length } } }));
  });
}

export function privateExportCount(command: string, count: number): string {
  return `${command}: skipped ${count} private ${count === 1 ? 'entry' : 'entries'}\n`;
}

const NAMED_ENTRIES_MAX = 5;
export function secretExportNotice(command: string, ids: readonly string[]): string {
  const more = ids.length - NAMED_ENTRIES_MAX;
  return `${command}: ${ids.length === 1 ? 'an entry looks' : `${ids.length} entries look`} as if a secret stands in it: ${ids.slice(0, NAMED_ENTRIES_MAX).map(id => screenText(secretSafe(id))).join(', ')}${more > 0 ? ` and ${more} more` : ''}; research-vault lint --check names the line\n`;
}

export function toJsonl(records: readonly unknown[]): string { return records.map((record: unknown) => JSON.stringify(record)).join('\n') + (records.length ? '\n' : ''); }
