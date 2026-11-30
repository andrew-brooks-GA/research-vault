import { resolveVault } from '../lib/resolve.ts';
import { buildManifest } from '../lib/manifest.ts';
import { listStale } from '../lib/stale.ts';
import { fetchSource, networkAllowed } from '../lib/fetchsource.ts';
import { loadBlocklist, sourceBlockCheck, SOURCE_BLOCKED } from '../lib/blocklist.ts';
import { join } from 'node:path';
import { readEntry, TYPE_FOLDER } from '../lib/fsutil.ts';
import { isStubBody } from '../lib/advise.ts';
import { screenText } from '../lib/screen.ts';

// Keep source URLs and result details readable at their usual lengths.
const DISPLAY_MAX = 4096;

// Only http(s) source_urls are fetchable. Probe sources (authority_basis: tool-output,
// e.g. source_url: cli://...) are re-derived locally via the tool-probe verification
// method and must never be handed to fetchSource.
function isWebFetchable(sourceUrl) {
  try {
    const scheme = new URL(sourceUrl).protocol;
    return scheme === 'http:' || scheme === 'https:';
  } catch {
    return false;
  }
}

function gather(vaultPath, opts) {
  const manifest = buildManifest(vaultPath);
  const byId = new Map(manifest.entries.map(e => [e.id, e]));
  if (opts.id) {
    const e = byId.get(opts.id);
    if (!e) throw new Error(`entry not found: ${opts.id}`);
    if (e.type !== 'source' || !e.source_url) throw new Error(`not a fetchable source: ${opts.id}`);
    return [e];
  }
  const staleIds = new Set(listStale(vaultPath, { now: opts.now }).map(s => s.id));
  return manifest.entries.filter(e => e.type === 'source' && e.source_url && isWebFetchable(e.source_url) && staleIds.has(e.id));
}

export async function refreshVault(vaultPath, opts = {}) {
  const fetch = opts.fetch || fetchSource;
  const targets = opts.targets || gather(vaultPath, opts);
  const checkUrl = sourceBlockCheck(loadBlocklist(vaultPath));
  const results = [];
  for (const e of targets) {
    const path = join(vaultPath, TYPE_FOLDER.source, `${e.id}.md`);
    let outcome;
    try {
      if (!opts.targets) {
        // The manifest has already normalized this URL for indexing.
        const declared = readEntry(path, { vaultPath }).data.source_url;
        if (declared !== e.source_url) checkUrl(declared);
      }
      const { status, hash } = await fetch(e.source_url, { checkUrl });
      if (status >= 400) outcome = { id: e.id, result: 'unreachable', detail: `http ${status}` };
      else if (hash === e.content_hash) outcome = { id: e.id, result: 'confirmed' };
      // storedBody: whether the entry holds text to diff against (spec 27); read for changed results only.
      else outcome = { id: e.id, result: 'changed', detail: 'run verify', storedBody: !isStubBody(readEntry(path).body) };
    } catch (err) {
      const detail = err.code === SOURCE_BLOCKED ? screenText(err.message) : err.message;
      outcome = { id: e.id, result: 'unreachable', detail };
    }
    results.push(outcome);
  }
  return results;
}

export async function run(args) {
  if (!networkAllowed()) {
    process.stderr.write('refresh: refused. Network access is off by default.\n');
    process.stderr.write('Set RESEARCH_VAULT_ALLOW_NETWORK=1 to enable the double-gated web refresh.\n');
    return 1;
  }
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  if (args['dry-run']) {
    const targets = gather(vaultPath, { id: args.id });
    if (targets.length === 0) process.stdout.write('refresh: no targets\n');
    for (const e of targets) process.stdout.write(`would-fetch  ${screenText(e.id)}  ${screenText(e.source_url, DISPLAY_MAX)}\n`);
    return 0;
  }
  const results = await refreshVault(vaultPath, { id: args.id, fetch: typeof args.fetch === 'function' ? args.fetch : undefined });
  if (args.json) { process.stdout.write(JSON.stringify(results, null, 2) + '\n'); return 0; }
  for (const r of results) process.stdout.write(`${r.result}  ${screenText(r.id)}${r.detail ? '  (' + screenText(r.detail, DISPLAY_MAX) + ')' : ''}\n`);
  return 0;
}
