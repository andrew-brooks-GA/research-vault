import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema, fieldOrder } from '../lib/schema.ts';
import { walkEntries, readEntry, writeEntry } from '../lib/fsutil.ts';
import { buildManifest, writeManifest, CONFIRMING_RESULTS } from '../lib/manifest.ts';
import { resolveVault, reportFallback } from '../lib/resolve.mjs';
import { assertControlledValues } from '../lib/validate.ts';
import { listStale } from '../lib/stale.mjs';
import { readFileSync } from 'node:fs';
import { checkQuotes } from '../lib/quotes.mjs';
import { networkAllowed } from '../lib/fetchsource.ts';
import { screenText } from '../lib/screen.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function findEntry(vaultPath, id) {
  for (const abs of walkEntries(vaultPath)) if (basename(abs, '.md') === id) return abs;
  throw new Error(`entry not found: ${id}`);
}

export function applyVerification(vaultPath, opts) {
  buildManifest(vaultPath);
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const schema = loadSchema(repoRoot, { vaultPath });
  const now = opts.now || new Date().toISOString().slice(0, 10);
  const abs = findEntry(vaultPath, opts.id);
  const entry = readEntry(abs);

  if (!schema.taxonomy.verification_method.includes(opts.method)) throw new Error(`invalid method: ${opts.method}`);
  if (opts.method === 'captured') throw new Error('captured is a capture-time seed, not a verification method');
  if (opts.method === 'quote-matched') throw new Error('quote-matched is written by verify --quotes, not given as a method');
  if (!schema.taxonomy.verification_result.includes(opts.result))
    throw new Error(`invalid result: ${opts.result}`);
  if (opts.result === 'outdated' && !opts.supersededBy)
    throw new Error('outdated requires --superseded-by <id> (supersede must name its replacement)');
  if (opts.method === 'inferred-stable') {
    const durable = schema.taxonomy.durable_source_types.includes(entry.data.source_type);
    if (entry.data.volatility !== 'stable' || !durable)
      throw new Error('inferred-stable requires volatility=stable AND a durable source type');
  }
  entry.data.verifications = entry.data.verifications || [];
  entry.data.verifications.push({ date: now, by_type: opts.byId ? 'agent' : 'human', by_id: opts.byId || '', method: opts.method, result: opts.result, notes: opts.notes || '' });
  assertControlledValues(entry.data, schema);

  if (opts.succession) {
    // Version succession: entry remains correct for its version → stay active, do NOT supersede.
    // The newer version is captured as a separate sibling entry sharing the same `series`.
    entry.data.updated = now;
    writeEntry(abs, entry.data, entry.body, fieldOrder(schema, entry.data.type));
    writeManifest(vaultPath);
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
  writeManifest(vaultPath);
  if (opts.result === 'outdated') return { action: 'superseded' };
  return { action: CONFIRMING_RESULTS.includes(opts.result) ? 'updated' : 'recorded' };
}

// Close a question: a state change, not a check of its claim, so no verification row is appended.
export function answerQuestion(vaultPath, opts) {
  buildManifest(vaultPath);
  const schema = loadSchema(opts.repoRoot || REPO_ROOT, { vaultPath });
  const now = opts.now || new Date().toISOString().slice(0, 10);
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
  writeManifest(vaultPath);
  return { action: 'answered' };
}

export async function run(args) {
  const resolved = resolveVault({ flag: args.vault ?? null });
  const vaultPath = resolved.path;
  if (args.stale || !args.id) {
    const stale = listStale(vaultPath, {});
    if (args.json) process.stdout.write(JSON.stringify(stale, null, 2) + '\n');
    // A text line's values from entries pass screenText (S-11); --json is data.
    else stale.forEach(s => process.stdout.write(`${screenText(s.id)}  ${screenText(s.volatility)}  ${s.reason || s.ageDays + 'd'}\n`));
    return 0;
  }
  reportFallback(resolved);
  if (args.quotes) {
    const out = await checkQuotes(vaultPath, args.id, JSON.parse(readFileSync(args.quotes, 'utf8')), {
      byId: args['by-id'], runKey: args.run, allowNetwork: networkAllowed(), fetch: typeof args.fetch === 'function' ? args.fetch : undefined,
    });
    process.stdout.write(JSON.stringify(out, null, 1) + '\n');
    return 0;
  }
  if (args['answered-by']) {
    const r = answerQuestion(vaultPath, { id: args.id, answeredBy: args['answered-by'], answerSummary: args['answer-summary'] });
    process.stdout.write(`verify: ${r.action}\n`);
    return 0;
  }
  const r = applyVerification(vaultPath, { id: args.id, method: args.method, result: args.result, byId: args['by-id'], notes: args.notes, supersededBy: args['superseded-by'], succession: !!args.succession });
  process.stdout.write(`verify: ${r.action}\n`);
  if (r.action === 'version-succeeded') process.stdout.write(`Entry kept active. Capture the new version as a sibling: research-vault capture --type source --title "..." --subject-version <new> --series <same-series>\n`);
  return 0;
}
