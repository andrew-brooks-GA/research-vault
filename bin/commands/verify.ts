import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema, fieldOrder } from '../lib/schema.ts';
import { readEntry, writeEntry } from '../lib/fsutil.ts';
import { buildManifest } from '../lib/manifest.ts';
import { rebuildManifest } from '../lib/manifest-stamp.ts';
import { resolveVault, reportFallback } from '../lib/resolve.ts';
import { assertControlledValues } from '../lib/validate.ts';
import { listStale } from '../lib/stale.ts';
import { readFileSync } from 'node:fs';
import { findQuotes, recordQuotes } from '../lib/quotes.ts';
import { networkAllowed } from '../lib/fetchsource.ts';
import { screenText } from '../lib/screen.ts';
import { applyVerification, findEntry } from '../lib/verification.ts';
import { textFlag } from '../lib/args.ts';
import { parseJson } from '../lib/unknowns.ts';
import type { parseArgs } from '../lib/args.ts';
import { reportWriteRefusal, writeToVault } from '../lib/writer-lock.ts';
import type { HeldVault } from '../lib/writer-lock.ts';
import { EXIT_OK } from '../lib/exit-codes.ts';
import { isoDay, ISO_DAY_LENGTH } from '../lib/time.ts';
import { JSON_INDENT } from '../lib/units.ts';

type AnswerOptions = {
  id: string;
  answeredBy: string;
  answerSummary?: string | undefined;
  now?: string | undefined;
  clock?: Date | undefined;
  pluginRoot?: string | undefined;
};

export { applyVerification } from '../lib/verification.ts';

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Close a question: a state change, not a check of its claim, so no verification row is appended.
export function answerQuestion(vaultPath: HeldVault, opts: AnswerOptions): { action: 'answered' } {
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
  rebuildManifest(vaultPath, clock);
  return { action: 'answered' };
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const resolved = resolveVault({ flag: textFlag(args, 'vault') ?? null });
  const vaultPath = resolved.path;
  const id = textFlag(args, 'id');
  if (args.stale || !id) {
    const now = new Date().toISOString().slice(0, ISO_DAY_LENGTH);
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
    const search = await findQuotes(vaultPath, id, parseJson(readFileSync(quotes, 'utf8')), {
      byId: textFlag(args, 'by-id'), runKey: textFlag(args, 'run'), allowNetwork: networkAllowed(), fetch: typeof fetch === 'function' ? fetch : undefined,
    });
    let out;
    if (search.found.some(item => item.row)) {
      const outcome = await writeToVault(vaultPath, 'verify-quotes', held => recordQuotes(held, search), { now: search.clock });
      if (outcome.refused) return reportWriteRefusal('verify', outcome.refused);
      out = outcome.result;
    } else out = search.found.map(item => item.result);
    process.stdout.write(JSON.stringify(out, null, 1) + '\n');
    return EXIT_OK;
  }
  const clock = new Date();
  const answeredBy = textFlag(args, 'answered-by');
  const result = textFlag(args, 'result');
  const supersededBy = textFlag(args, 'superseded-by');
  if (supersededBy !== undefined && !supersededBy.trim()) throw new Error('--superseded-by needs an entry id');
  if (!answeredBy && result === 'outdated' && args.succession && !supersededBy)
    throw new Error('--succession keeps an entry active and cannot go with outdated');
  const outcome = await writeToVault(vaultPath, 'verify', held => answeredBy
    ? answerQuestion(held, { id, answeredBy, answerSummary: textFlag(args, 'answer-summary'), clock })
    : applyVerification(held, { id, method: textFlag(args, 'method'), result, byId: textFlag(args, 'by-id'), notes: textFlag(args, 'notes'), supersededBy, succession: !!args.succession, clock }),
  { now: clock });
  if (outcome.refused) return reportWriteRefusal('verify', outcome.refused);
  const verification = outcome.result;
  process.stdout.write(`verify: ${verification.action}\n`);
  if (verification.action === 'version-succeeded') process.stdout.write(`Entry kept active. Capture the new version as a sibling: research-vault capture --type source --title "<a title giving an unused id>" --url <address> --subject-name <same-name> --subject-version <new> --series <same-series>\n`);
  return EXIT_OK;
}
