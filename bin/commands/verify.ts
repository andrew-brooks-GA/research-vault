import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema, fieldOrder } from '../lib/schema.ts';
import { walkEntries, readEntry, writeEntry } from '../lib/fsutil.ts';
import { buildManifest, writeManifest, CONFIRMING_RESULTS } from '../lib/manifest.ts';
import { resolveVault, reportFallback } from '../lib/resolve.ts';
import { assertControlledValues } from '../lib/validate.ts';
import { listStale } from '../lib/stale.ts';
import { readFileSync } from 'node:fs';
import { checkQuotes } from '../lib/quotes.ts';
import { networkAllowed } from '../lib/fetchsource.ts';
import { screenText } from '../lib/screen.ts';
import { textFlag } from '../lib/args.ts';
import { parseJson } from '../lib/unknowns.ts';
import type { parseArgs } from '../lib/args.ts';
import type { VaultRoot } from '../lib/resolve.ts';
import { EXIT_OK } from '../lib/exit-codes.ts';
import { isoDay, ISO_DAY_LENGTH } from '../lib/time.ts';
import { JSON_INDENT } from '../lib/units.ts';

type VerificationOptions = {
  id: string;
  method?: unknown;
  result?: unknown;
  byId?: string | undefined;
  notes?: string | undefined;
  supersededBy?: string | undefined;
  succession?: boolean | undefined;
  now?: string | undefined;
  clock?: Date | undefined;
  pluginRoot?: string | undefined;
};

type AnswerOptions = {
  id: string;
  answeredBy: string;
  answerSummary?: string | undefined;
  now?: string | undefined;
  clock?: Date | undefined;
  pluginRoot?: string | undefined;
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function findEntry(vaultPath: string, id: string): string {
  for (const abs of walkEntries(vaultPath)) if (basename(abs, '.md') === id) return abs;
  throw new Error(`entry not found: ${id}`);
}

export function applyVerification(vaultPath: VaultRoot, opts: VerificationOptions): { action: 'version-succeeded' | 'superseded' | 'updated' | 'recorded' } {
  const clock = opts.clock ?? new Date();
  buildManifest(vaultPath, clock);
  const pluginRoot = opts.pluginRoot || PLUGIN_ROOT;
  const schema = loadSchema(pluginRoot, { vaultPath });
  const now = opts.now || isoDay(clock);
  const abs = findEntry(vaultPath, opts.id);
  const entry = readEntry(abs);

  if (typeof opts.method !== 'string' || !schema.taxonomy.verification_method.includes(opts.method))
    throw new Error(`invalid method: ${opts.method}`);
  if (opts.method === 'captured') throw new Error('captured is a capture-time seed, not a verification method');
  if (opts.method === 'quote-matched') throw new Error('quote-matched is written by verify --quotes, not given as a method');
  if (typeof opts.result !== 'string' || !schema.taxonomy.verification_result.includes(opts.result))
    throw new Error(`invalid result: ${opts.result}`);
  if (opts.result === 'outdated' && !opts.supersededBy)
    throw new Error('outdated requires --superseded-by <id> (supersede must name its replacement)');
  if (opts.method === 'inferred-stable') {
    const sourceType = entry.data.source_type;
    const durable = typeof sourceType === 'string' && schema.taxonomy.durable_source_types.includes(sourceType);
    if (entry.data.volatility !== 'stable' || !durable)
      throw new Error('inferred-stable requires volatility=stable AND a durable source type');
  }
  const verifications = entry.data.verifications || [];
  entry.data.verifications = [...verifications, { date: now, by_type: opts.byId ? 'agent' : 'human', by_id: opts.byId || '', method: opts.method, result: opts.result, notes: opts.notes || '' }];
  assertControlledValues(entry.data, schema);

  if (opts.succession) {
    // Version succession: entry remains correct for its version → stay active, do NOT supersede.
    // The newer version is captured as a separate sibling entry sharing the same `series`.
    entry.data.updated = now;
    writeEntry(abs, entry.data, entry.body, fieldOrder(schema, entry.data.type));
    writeManifest(vaultPath, buildManifest(vaultPath, clock));
    return { action: 'version-succeeded' };
  }

  if (opts.result === 'outdated') {
    entry.data.status = 'superseded';
    if (opts.supersededBy) entry.data.superseded_by = opts.supersededBy;
  } else if (CONFIRMING_RESULTS.includes(opts.result)) {
    entry.data.updated = now;
  }
  // Non-confirming results (unreachable, inconclusive) are recorded for audit but never bump
  // `updated` — a failed or indeterminate check must not reset the freshness clock.
  writeEntry(abs, entry.data, entry.body, fieldOrder(schema, entry.data.type));
  writeManifest(vaultPath, buildManifest(vaultPath, clock));
  if (opts.result === 'outdated') return { action: 'superseded' };
  return { action: CONFIRMING_RESULTS.includes(opts.result) ? 'updated' : 'recorded' };
}

// Close a question: a state change, not a check of its claim, so no verification row is appended.
export function answerQuestion(vaultPath: VaultRoot, opts: AnswerOptions): { action: 'answered' } {
  const clock = opts.clock ?? new Date();
  buildManifest(vaultPath, clock);
  const schema = loadSchema(opts.pluginRoot || PLUGIN_ROOT, { vaultPath });
  const now = opts.now || isoDay(clock);
  const abs = findEntry(vaultPath, opts.id);
  const entry = readEntry(abs);
  if (entry.data.type !== 'question') throw new Error(`not a question: ${opts.id}`);
  const answering = readEntry(findEntry(vaultPath, opts.answeredBy));
  entry.data.state = 'answered';
  const summary = opts.answerSummary || answering.data.summary;
  if (summary && String(summary).trim()) entry.data.answer_summary = summary;
  entry.data.contributing = [...new Set([...(entry.data.contributing || []), opts.answeredBy])];
  entry.data.updated = now;
  assertControlledValues(entry.data, schema);
  writeEntry(abs, entry.data, entry.body, fieldOrder(schema, entry.data.type));
  writeManifest(vaultPath, buildManifest(vaultPath, clock));
  return { action: 'answered' };
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const clock = !args.stale && args.id && args.quotes ? undefined : new Date();
  const now = clock?.toISOString().slice(0, ISO_DAY_LENGTH);
  const resolved = resolveVault({ flag: textFlag(args, 'vault') ?? null });
  const vaultPath = resolved.path;
  const id = textFlag(args, 'id');
  if (args.stale || !id) {
    const stale = listStale(vaultPath, { now });
    if (args.json) process.stdout.write(JSON.stringify(stale, null, JSON_INDENT) + '\n');
    // A text line's values from entries pass screenText (S-11); --json is data.
    else stale.forEach((staleEntry: ReturnType<typeof listStale>[number]) => process.stdout.write(`${screenText(staleEntry.id)}  ${screenText(staleEntry.volatility)}  ${'reason' in staleEntry ? staleEntry.reason : staleEntry.ageDays + 'd'}\n`));
    return EXIT_OK;
  }
  reportFallback(resolved);
  const quotes = textFlag(args, 'quotes');
  if (quotes) {
    const { fetch } = args;
    const out = await checkQuotes(vaultPath, id, parseJson(readFileSync(quotes, 'utf8')), {
      byId: textFlag(args, 'by-id'), runKey: textFlag(args, 'run'), allowNetwork: networkAllowed(), fetch: typeof fetch === 'function' ? fetch : undefined,
    });
    process.stdout.write(JSON.stringify(out, null, 1) + '\n');
    return EXIT_OK;
  }
  const answeredBy = textFlag(args, 'answered-by');
  if (answeredBy) {
    const answer = answerQuestion(vaultPath, { id, answeredBy, answerSummary: textFlag(args, 'answer-summary'), clock });
    process.stdout.write(`verify: ${answer.action}\n`);
    return EXIT_OK;
  }
  const verification = applyVerification(vaultPath, { id, method: textFlag(args, 'method'), result: textFlag(args, 'result'), byId: textFlag(args, 'by-id'), notes: textFlag(args, 'notes'), supersededBy: textFlag(args, 'superseded-by'), succession: !!args.succession, clock });
  process.stdout.write(`verify: ${verification.action}\n`);
  if (verification.action === 'version-succeeded') process.stdout.write(`Entry kept active. Capture the new version as a sibling: research-vault capture --type source --title "..." --subject-version <new> --series <same-series>\n`);
  return EXIT_OK;
}
