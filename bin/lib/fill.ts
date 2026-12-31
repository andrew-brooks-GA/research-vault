import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { sourceFile } from './excerpt.ts';
import { readEntry, sameWords, writeEntry } from './fsutil.ts';
import { loadSchema, fieldOrder } from './schema.ts';
import { manifestPerWrite } from './manifest-upkeep.ts';
import type { ManifestUpkeep } from './manifest-upkeep.ts';
import { blockedSourceMessage, loadBlocklist, matchBlock, sourceBlockCheck, SOURCE_BLOCKED } from './blocklist.ts';
import { fetchSource, rawFileUrl } from './fetchsource.ts';
import { assertSafeUrl } from './ssrfguard.ts';
import { HTTP_ERROR_MIN } from './http-status.ts';
import { extractText } from './extract.ts';
import { bodyText, fencedBlock, mcpSourceNotice, MIN_BODY_CHARS, sourceHeading, withoutCarriageReturns } from './stored-body.ts';
import { sha256Tagged } from './hash.ts';
import { errorCode, isRecord } from './unknowns.ts';
import type { VaultRoot } from './resolve.ts';
import { isoDay } from './time.ts';
import { FETCH_ADDRESS_CHANGED, fetchOutcome, fetchProbe, replayFetch } from './deferred-fetch.ts';
import { writeToVault } from './writer-lock.ts';
import type { HeldVault, LockWait, VaultWrite } from './writer-lock.ts';

type FillFetchResult = Pick<Awaited<ReturnType<typeof fetchSource>>, 'body' | 'hash'> & {
  status?: number | undefined;
  url?: string;
};
type FillFetch = ((url: string, opts: { checkUrl: (url: string) => void; storedAddress: string }) => Promise<FillFetchResult>) & {
  acceptsAddress?: (url: string | undefined) => boolean;
};
type FillOptions = {
  now?: string;
  clock?: Date;
  manifest?: ManifestUpkeep;
  cleanText?: (text: string) => string;
  preparedText?: ReturnType<typeof prepareFillText>;
  byId?: string | undefined;
  pluginRoot?: string;
  discard?: boolean;
  contentFile?: string | undefined;
  replace?: boolean;
  large?: boolean;
  readFrom?: URL | undefined;
  expectedSourceUrl?: string | undefined;
  ackDataEgress?: boolean;
  allowNetwork?: boolean;
  fetch?: FillFetch | undefined;
};
type FillResult = { id: unknown } & (
  { result: 'refused'; reason: unknown } |
  { result: 'unreachable'; reason: unknown; reached?: string } |
  { result: 'discarded' | 'kept' | 'version-floating' | 'no-text' } |
  { result: 'too-large'; textBytes: number } |
  { result: 'filled'; textBytes: number; fetchedFrom?: string }
);

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FILL_MAX_BYTES: number = 300000;
export const FILL_LARGE_MAX_BYTES: number = 900000;
export const FLOATING: Set<string> = new Set(['latest', 'master', 'main', 'stable', 'current', 'head', 'nightly', 'dev', 'trunk']);
const FILE_TYPES = /\.(html?|txt|md)$/i;
const REDIRECT_CREDENTIALS = '--read-from redirect must hold no user name or password';
const isFill = (row: Readonly<Record<string, unknown>>) => /^filled(-from-file)?:/.test(`${row.notes || ''}`);

export function prepareFillText(body: Buffer, path: string, cleanText?: FillOptions['cleanText']) {
  const extracted = extractText(body, path);
  const text = withoutCarriageReturns((extracted === null ? '' : cleanText ? cleanText(extracted) : extracted).trim());
  return { text, textBytes: Buffer.byteLength(text) };
}

// Page text for a source that holds none (spec 52 points 2, 3, 6 and 7). One result per call;
// only `filled` and `discarded` change the entry.
export async function fillSource(vaultPath: HeldVault, id: unknown, opts: FillOptions = {}): Promise<FillResult> {
  const clock = opts.clock ?? new Date();
  const manifest = opts.manifest ?? manifestPerWrite(clock);
  manifest.before(vaultPath);
  const refused = (reason: unknown): { id: unknown; result: 'refused'; reason: unknown } => ({ id, result: 'refused', reason });
  // The id comes from the command line and is joined into a path: an entry id and nothing else.
  const path = sourceFile(vaultPath, String(id));
  if (!path) return refused(`not a source entry of this vault${sameWords(vaultPath, String(id), 'source')}`);
  const entry = readEntry(path);
  if (entry.data.type !== 'source') return refused('not a source entry of this vault');
  const mcpNotice = mcpSourceNotice(entry.data.captured_via);
  if (mcpNotice !== null) return refused(mcpNotice);
  const sourceUrl = entry.data.source_url;
  const readFrom = opts.readFrom?.href;
  const requested = readFrom ?? sourceUrl;
  if ((opts.expectedSourceUrl !== undefined && sourceUrl !== opts.expectedSourceUrl) ||
      (opts.fetch?.acceptsAddress && !opts.fetch.acceptsAddress(requested))) {
    return { id, result: 'unreachable', reason: FETCH_ADDRESS_CHANGED };
  }
  if (entry.data.status !== 'active') return refused('not active');
  if (entry.data.excerpt_of) return refused('an excerpt; fill the source it is cut from');
  const now = opts.now || isoDay(clock);
  const rows = entry.data.verifications || [];
  // Legacy saved fills left the hash alone. Only consecutive file rows can lead back to a fetched fill.
  function hashBefore(row: Readonly<Record<string, unknown>>) {
    for (let i = rows.lastIndexOf(row); i >= 0; i--) {
      const notes = String(rows[i]?.notes);
      const file = notes.startsWith('filled-from-file:');
      const marker = file
        ? /, \d+ bytes of text, (?:kept content_hash, )?content_hash (absent|literal none|was [^,\s]+)$/.exec(notes)?.[1]
        : /^filled: [^,]*, \d+ bytes of text, content_hash (absent|literal none|was [^,\s]+)(?:,|$)/.exec(notes)?.[1];
      if (file && !marker) continue;
      if (marker === 'absent' || marker === 'was none') return undefined;
      if (marker === 'literal none') return 'none';
      if (marker) return marker.slice('was '.length);
      break;
    }
    return entry.data.content_hash;
  }

  const lastFill = rows.findLast(verification => isFill(verification) || (typeof verification.notes === 'string' && verification.notes.startsWith('discarded:')));
  const row = (method: 'human-spot-check' | 'refetched-source', notes: string) => ({ date: now, by_type: opts.byId ? 'agent' : 'human', by_id: opts.byId || '', method, result: 'inconclusive', notes });
  const write = (body: string, added: ReturnType<typeof row>) => {
    entry.data.verifications = [...rows, added];
    writeEntry(path, entry.data, sourceHeading(`${entry.data.title}`) + body, fieldOrder(loadSchema(opts.pluginRoot || PLUGIN_ROOT, { vaultPath }), 'source'));
    manifest.wrote(vaultPath, clock);
  };

  if (opts.discard) {
    if (!lastFill || !isFill(lastFill)) return refused('no fill wrote this body');
    const original = hashBefore(lastFill);
    if (original) entry.data.content_hash = original;
    else delete entry.data.content_hash;
    write('', row('human-spot-check', `discarded: ${now}, the text of the fill of ${lastFill.date}`));
    return { id, result: 'discarded' };
  }
  const contentFile = opts.contentFile;
  let original = entry.data.content_hash;
  let fileSetHash = false;
  if (bodyText(entry.body).length >= MIN_BODY_CHARS) {
    if (!opts.replace) return { id, result: 'kept' };
    const newest = rows.at(-1);
    if (!newest || !isFill(newest)) return refused('--replace: the newest verification row is not a fill\'s');
    original = hashBefore(newest);
    const notes = String(newest.notes);
    fileSetHash = notes.startsWith('filled-from-file:') && notes.endsWith(' bytes of text, content_hash absent');
  }
  if (!opts.ackDataEgress) throw new Error('--fill requires --ack-data-egress (storing source text is a data-egress / copyright surface)');

  const blocklist = loadBlocklist(vaultPath);
  const blocked = (url: unknown) => { const hit = matchBlock(blocklist, url); return hit && refused(blockedSourceMessage(hit)); };
  const block = blocked(sourceUrl) || blocked(rawFileUrl(sourceUrl)) ||
    (readFrom !== undefined && (blocked(readFrom) || blocked(rawFileUrl(readFrom))));
  if (block) return block;

  const baseline = !original ? 'content_hash absent' : original === 'none' ? 'content_hash literal none' : `content_hash was ${original}`;
  let text, added, fetchedFrom: string | undefined;
  if (contentFile) {
    if (!FILE_TYPES.test(contentFile)) return refused('--content-file takes a .html, .htm, .txt or .md file');
    const bytes = readFileSync(contentFile);
    text = prepareFillText(bytes, contentFile);
    added = (byteCount: number) => {
      const digest = sha256Tagged(bytes);
      const kept = entry.data.content_hash && !fileSetHash ? 'kept content_hash, ' : '';
      if (!kept) entry.data.content_hash = digest;
      return row('human-spot-check', `filled-from-file: ${basename(contentFile)}, ${digest}, ${byteCount} bytes of text, ${kept}${baseline}`);
    };
  } else {
    if (sourceUrl === undefined || requested === undefined) return refused('no fetchable source_url');
    const subject = entry.data.subject;
    const addresses = opts.readFrom === undefined ? [sourceUrl] : [sourceUrl, opts.readFrom];
    for (const [i, address] of addresses.entries()) {
      const label = i === 0 ? 'source_url' : '--read-from';
      let parsedUrl;
      try { parsedUrl = typeof address === 'string' ? new URL(address) : address; } catch { return refused(`no fetchable ${label}`); }
      if (parsedUrl.protocol !== 'https:') return refused(`${label} is not https`);
      if (opts.readFrom !== undefined) {
        try { assertSafeUrl(parsedUrl); }
        catch (error) { return refused(error instanceof Error ? error.message : error); }
      }
      if (subject && 'version' in subject && subject.version && parsedUrl.pathname.toLowerCase().split('/').some(seg => FLOATING.has(seg))) {
        return { id, result: 'version-floating' };
      }
    }
    const fetch = opts.fetch || (opts.allowNetwork ? fetchSource : null);
    if (!fetch) throw new Error('network access is off: set RESEARCH_VAULT_ALLOW_NETWORK=1 to fill a source');
    const checkBlock = sourceBlockCheck(blocklist);
    const checkUrl = readFrom === undefined ? checkBlock : (address: string) => {
      if (address !== readFrom && hasCredentials(new URL(address))) {
        throw Object.assign(new Error(REDIRECT_CREDENTIALS), { code: SOURCE_BLOCKED });
      }
      checkBlock(address);
    };
    let response;
    try { response = await fetch(requested, { checkUrl, storedAddress: sourceUrl }); }
    catch (err) {
      if (err == null) throw new Error('fillSource: expected a non-null fetch rejection');
      const message = err instanceof Error || isRecord(err) ? err.message : undefined;
      if (errorCode(err) === SOURCE_BLOCKED) return refused(message);
      return { id, result: 'unreachable', reason: message };
    }
    const status = response.status;
    if (status !== undefined && status >= HTTP_ERROR_MIN) {
      const failed = { id, result: 'unreachable', reason: `http ${status}` } satisfies FillResult;
      const destination = response.url ? URL.parse(response.url) : null;
      const origin = opts.readFrom ?? new URL(requested);
      if (destination && (destination.host !== origin.host || destination.pathname !== origin.pathname))
        return { ...failed, reached: destination.host + destination.pathname };
      return failed;
    }
    const read = response.url || requested;
    const finalUrl = read === readFrom ? opts.readFrom : readFrom === undefined ? undefined : new URL(read);
    if (finalUrl && hasCredentials(finalUrl)) return refused(REDIRECT_CREDENTIALS);
    if (readFrom !== undefined || read !== sourceUrl) {
      fetchedFrom = finalUrl?.href ?? read;
      const finalBlock = blocked(fetchedFrom);
      if (finalBlock) return finalBlock;
    }
    text = opts.preparedText ?? prepareFillText(response.body, (finalUrl ?? new URL(read)).pathname, opts.cleanText);
    added = (byteCount: number) => { entry.data.content_hash = response.hash; return row('refetched-source', `filled: ${now}, ${byteCount} bytes of text, ${baseline}${fetchedFrom ? `, read from ${fetchedFrom}` : ''}${readFrom !== undefined ? `, given as ${readFrom}` : ''}`); };
  }
  if (text.text.length < MIN_BODY_CHARS) return { id, result: 'no-text' };
  const { textBytes } = text;
  if (textBytes > (opts.large ? FILL_LARGE_MAX_BYTES : FILL_MAX_BYTES)) return { id, result: 'too-large', textBytes };
  const newRow = added(textBytes);
  entry.data.updated = now;
  write(`${fencedBlock(text.text)}\n`, newRow);
  return { id, result: 'filled', textBytes, ...(fetchedFrom ? { fetchedFrom } : {}) };
}

function hasCredentials(url: URL): boolean {
  return Boolean(url.username || url.password);
}

export async function fillFromPage(vault: VaultRoot, id: unknown, options: Omit<FillOptions, 'readFrom'> & { readFrom?: string | undefined }, wait: LockWait = {}): Promise<VaultWrite<FillResult>> {
  const clock = options.clock ?? wait.now ?? new Date();
  let readFrom;
  if (options.readFrom !== undefined) {
    readFrom = URL.parse(options.readFrom);
    if (!readFrom) return { result: { id, result: 'refused', reason: 'no fetchable --read-from' } };
    if (hasCredentials(readFrom)) return { result: { id, result: 'refused', reason: '--read-from must hold no user name or password' } };
  }
  const opts = { ...options, readFrom: readFrom ?? undefined, clock };
  const fetch = opts.fetch ?? (opts.allowNetwork ? fetchSource : undefined);
  const locked = (fetch: FillOptions['fetch'], expectedSourceUrl?: string) =>
    writeToVault(vault, 'capture-fill', held => fillSource(held, id, { ...opts, fetch, expectedSourceUrl }), { ...wait, now: clock });
  if (!fetch) return locked(undefined);
  const probe = fetchProbe();
  const first = await locked(probe.fetch);
  const request = probe.request();
  if (first.refused || !request) return first;
  const { address, storedAddress, checkUrl } = request;
  if (storedAddress === undefined) throw new Error('fill: the deferred read must have a stored address');
  const reply = await fetchOutcome(() => fetch(address, { checkUrl, storedAddress }));
  return locked(replayFetch(address, reply), storedAddress);
}
