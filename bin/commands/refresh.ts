import { resolveVault } from '../lib/resolve.ts';
import { buildManifest } from '../lib/manifest.ts';
import { listStale } from '../lib/stale.ts';
import { fetchSource, networkAllowed } from '../lib/fetchsource.ts';
import { HTTP_ERROR_MIN } from '../lib/http-status.ts';
import { loadBlocklist, sourceBlockCheck, SOURCE_BLOCKED } from '../lib/blocklist.ts';
import { join } from 'node:path';
import { readEntry, sameWords, TYPE_FOLDER } from '../lib/fsutil.ts';
import { isStubBody } from '../lib/advise.ts';
import { mcpSourceNotice } from '../lib/stored-body.ts';
import { screenText } from '../lib/screen.ts';
import { textFlag } from '../lib/args.ts';
import { errorCode, isRecord } from '../lib/unknowns.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL } from '../lib/exit-codes.ts';
import { ISO_DAY_LENGTH } from '../lib/time.ts';
import { JSON_INDENT } from '../lib/units.ts';

type ManifestEntry = ReturnType<typeof buildManifest>['entries'][number];
type SourceEntry = ManifestEntry & { source_url: string };
type RefreshTarget = Pick<SourceEntry, 'id' | 'source_url' | 'content_hash'>;
type RefreshOptions = {
  id?: string | undefined;
  now?: string | Date | undefined;
  commandNow?: Date | undefined;
  fetch?: typeof fetchSource | undefined;
  targets?: readonly RefreshTarget[] | undefined;
};
type RefreshResult = { id: string } & (
  | { result: 'confirmed'; detail?: never; storedBody?: never }
  | { result: 'changed'; detail: 'run verify'; storedBody: boolean }
  | { result: 'unreachable'; detail: unknown; storedBody?: never }
);

// Keep source URLs and result details readable at their usual lengths.
const DISPLAY_MAX = 4096;

// Only http(s) source_urls are fetchable. Probe sources (authority_basis: tool-output,
// e.g. source_url: cli://...) are re-derived locally via the tool-probe verification
// method and must never be handed to fetchSource.
function isWebFetchable(sourceUrl: string): boolean {
  try {
    const scheme = new URL(sourceUrl).protocol;
    return scheme === 'http:' || scheme === 'https:';
  } catch {
    return false;
  }
}

function hasSourceUrl(entry: ManifestEntry): entry is SourceEntry {
  return typeof entry.source_url === 'string' && entry.source_url !== '';
}

const targetPath = (vaultPath: string, id: string): string => join(vaultPath, TYPE_FOLDER.source, `${id}.md`);

function gather(vaultPath: string, opts: RefreshOptions): SourceEntry[] {
  const manifest = buildManifest(vaultPath, opts.commandNow);
  const byId = new Map(manifest.entries.map((entry: ManifestEntry): [string, ManifestEntry] => [entry.id, entry]));
  if (opts.id) {
    const selectedEntry = byId.get(opts.id);
    if (!selectedEntry) throw new Error(`entry not found: ${opts.id}${sameWords(vaultPath, opts.id, 'source')}`);
    if (selectedEntry.type !== 'source' || !hasSourceUrl(selectedEntry)) throw new Error(`not a fetchable source: ${opts.id}`);
    return [selectedEntry];
  }
  const staleIds = new Set(listStale(vaultPath, { now: opts.commandNow?.toISOString().slice(0, ISO_DAY_LENGTH) ?? opts.now, manifest }).map(({ id }) => id));
  return manifest.entries.filter((entry: ManifestEntry): entry is SourceEntry => entry.type === 'source' && hasSourceUrl(entry) && staleIds.has(entry.id)
    && (isWebFetchable(entry.source_url) || mcpSourceNotice(readEntry(targetPath(vaultPath, entry.id), { vaultPath }).data.captured_via) !== null));
}

export async function refreshVault(vaultPath: string, opts: RefreshOptions = {}): Promise<RefreshResult[]> {
  const fetch = opts.fetch || fetchSource;
  const targets = opts.targets || gather(vaultPath, opts);
  const checkUrl = sourceBlockCheck(loadBlocklist(vaultPath));
  const results: RefreshResult[] = [];
  for (const target of targets) {
    let outcome: RefreshResult;
    try {
      const entry = readEntry(targetPath(vaultPath, target.id), { vaultPath });
      const mcpNotice = mcpSourceNotice(entry.data.captured_via);
      if (mcpNotice !== null) {
        results.push({ id: target.id, result: 'unreachable', detail: mcpNotice });
        continue;
      }
      if (!opts.targets) {
        // The manifest has already normalized this URL for indexing.
        const declared = entry.data.source_url;
        if (declared !== target.source_url) checkUrl(declared);
      }
      const { status, hash } = await fetch(target.source_url, { checkUrl });
      if (status !== undefined && status >= HTTP_ERROR_MIN) outcome = { id: target.id, result: 'unreachable', detail: `http ${status}` };
      else if (hash === target.content_hash) outcome = { id: target.id, result: 'confirmed' };
      // storedBody: whether the entry now holds text to diff against (spec 27).
      else outcome = { id: target.id, result: 'changed', detail: 'run verify', storedBody: !isStubBody(readEntry(targetPath(vaultPath, target.id)).body) };
    } catch (err) {
      if (err === null || err === undefined) throw new Error('refreshVault: expected a thrown value');
      const code = errorCode(err);
      const message = isRecord(err) ? err.message : undefined;
      const detail = code === SOURCE_BLOCKED ? screenText(message) : message;
      outcome = { id: target.id, result: 'unreachable', detail };
    }
    results.push(outcome);
  }
  return results;
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  if (!networkAllowed()) {
    process.stderr.write('refresh: refused. Network access is off by default.\n');
    process.stderr.write('Set RESEARCH_VAULT_ALLOW_NETWORK=1 to enable the double-gated web refresh.\n');
    return EXIT_FAIL;
  }
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const id = textFlag(args, 'id');
  if (args['dry-run']) {
    const targets = gather(vaultPath, { id, commandNow: now });
    if (targets.length === 0) process.stdout.write('refresh: no targets\n');
    for (const target of targets) {
      const notice = mcpSourceNotice(readEntry(targetPath(vaultPath, target.id), { vaultPath }).data.captured_via);
      process.stdout.write(notice === null ? `would-fetch  ${screenText(target.id)}  ${screenText(target.source_url, DISPLAY_MAX)}\n`
        : `unreachable  ${screenText(target.id)}  (${screenText(notice, DISPLAY_MAX)})\n`);
    }
    return EXIT_OK;
  }
  const results = await refreshVault(vaultPath, { id, commandNow: now, fetch: typeof args.fetch === 'function' ? args.fetch : undefined });
  if (args.json) { process.stdout.write(JSON.stringify(results, null, JSON_INDENT) + '\n'); return EXIT_OK; }
  for (const outcome of results) process.stdout.write(`${outcome.result}  ${screenText(outcome.id)}${outcome.detail ? '  (' + screenText(outcome.detail, DISPLAY_MAX) + ')' : ''}\n`);
  return EXIT_OK;
}
