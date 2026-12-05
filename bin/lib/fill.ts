import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { readEntry, writeEntry, TYPE_FOLDER } from './fsutil.ts';
import { loadSchema, fieldOrder } from './schema.ts';
import { buildManifest, writeManifest } from './manifest.ts';
import { blockedSourceMessage, loadBlocklist, matchBlock, sourceBlockCheck, SOURCE_BLOCKED } from './blocklist.ts';
import { fetchSource, rawFileUrl } from './fetchsource.ts';
import { HTTP_ERROR_MIN } from './http-status.ts';
import { extractText } from './extract.ts';
import { bodyText, MIN_BODY_CHARS } from './gate.ts';
import { fencedBlock, sourceHeading, withoutCarriageReturns } from './stored-body.ts';
import { sha256Tagged } from './hash.ts';
import { errorCode, isRecord } from './unknowns.ts';
import type { VaultRoot } from './resolve.ts';
import type { ShapedFields } from './validate.ts';
import { isoDay } from './time.ts';

type FillFetchResult = Pick<Awaited<ReturnType<typeof fetchSource>>, 'body' | 'hash'> & {
  status?: number | undefined;
  url?: string;
};
type FillOptions = {
  now?: string;
  cleanText?: (text: string) => string;
  preparedText?: ReturnType<typeof prepareFillText>;
  byId?: string | undefined;
  pluginRoot?: string;
  discard?: boolean;
  contentFile?: string | undefined;
  replace?: boolean;
  ackDataEgress?: boolean;
  allowNetwork?: boolean;
  fetch?: ((url: string, opts: { checkUrl: ReturnType<typeof sourceBlockCheck> }) => Promise<FillFetchResult>) | undefined;
};
type FillResult = { id: unknown } & (
  { result: 'refused' | 'unreachable'; reason: unknown } |
  { result: 'discarded' | 'kept' | 'version-floating' | 'no-text' } |
  { result: 'too-large'; textBytes: number } |
  { result: 'filled'; textBytes: number; fetchedFrom?: string }
);

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FILL_MAX_BYTES: number = 300000;
export const FLOATING: Set<string> = new Set(['latest', 'master', 'main', 'stable', 'current', 'head', 'nightly', 'dev', 'trunk']);
const FILE_TYPES = /\.(html?|txt|md)$/i;
const isFill = (row: Readonly<Record<string, unknown>>) => /^filled(-from-file)?:/.test(`${row.notes || ''}`);

// The hash an entry carried before the fill that `row` records; a saved-file fill never touched it.
function hashBefore(data: ShapedFields, row: Readonly<Record<string, unknown>>) {
  const was = /^filled: [^,]*, \d+ bytes of text, content_hash was ([^,\s]+)/.exec(`${row.notes}`)?.[1];
  if (was === 'none') delete data.content_hash;
  else if (was) data.content_hash = was;
}

export function prepareFillText(body: Buffer, path: string, cleanText?: FillOptions['cleanText']) {
  const extracted = extractText(body, path);
  const text = withoutCarriageReturns((extracted === null ? '' : cleanText ? cleanText(extracted) : extracted).trim());
  return { text, textBytes: Buffer.byteLength(text) };
}

// Page text for a source that holds none (spec 52 points 2, 3, 6 and 7). One result per call;
// only `filled` and `discarded` change the entry.
export async function fillSource(vaultPath: VaultRoot, id: unknown, opts: FillOptions = {}): Promise<FillResult> {
  const clock = new Date();
  buildManifest(vaultPath, clock);
  const path = join(vaultPath, TYPE_FOLDER.source, `${id}.md`);
  const refused = (reason: unknown): { id: unknown; result: 'refused'; reason: unknown } => ({ id, result: 'refused', reason });
  // The id comes from the command line and is joined into a path: an entry id and nothing else.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(id)) || !existsSync(path)) return refused('not a source entry of this vault');
  const entry = readEntry(path);
  if (entry.data.type !== 'source') return refused('not a source entry of this vault');
  if (entry.data.status !== 'active') return refused('not active');
  const now = opts.now || isoDay(clock);
  const rows = entry.data.verifications || [];
  const lastFill = rows.findLast(verification => isFill(verification) || (typeof verification.notes === 'string' && verification.notes.startsWith('discarded:')));
  const row = (method: 'human-spot-check' | 'refetched-source', notes: string) => ({ date: now, by_type: opts.byId ? 'agent' : 'human', by_id: opts.byId || '', method, result: 'inconclusive', notes });
  const write = (body: string, added: ReturnType<typeof row>) => {
    entry.data.verifications = [...rows, added];
    writeEntry(path, entry.data, sourceHeading(`${entry.data.title}`) + body, fieldOrder(loadSchema(opts.pluginRoot || PLUGIN_ROOT, { vaultPath }), 'source'));
    writeManifest(vaultPath, buildManifest(vaultPath, clock));
  };

  if (opts.discard) {
    if (!lastFill || !isFill(lastFill)) return refused('no fill wrote this body');
    hashBefore(entry.data, lastFill);
    write('', row('human-spot-check', `discarded: ${now}, the text of the fill of ${lastFill.date}`));
    return { id, result: 'discarded' };
  }
  const contentFile = opts.contentFile;
  if (bodyText(entry.body).length >= MIN_BODY_CHARS) {
    if (!opts.replace) return { id, result: 'kept' };
    const newest = rows.at(-1);
    if (!newest || !isFill(newest)) return refused('--replace: the newest verification row is not a fill\'s');
    if (!contentFile) hashBefore(entry.data, newest); // a saved-file fill leaves content_hash as it is
  }
  if (!opts.ackDataEgress) throw new Error('--fill requires --ack-data-egress (storing source text is a data-egress / copyright surface)');

  const blocklist = loadBlocklist(vaultPath);
  const blocked = (url: unknown) => { const hit = matchBlock(blocklist, url); return hit && refused(blockedSourceMessage(hit)); };
  const sourceUrl = entry.data.source_url;
  const block = blocked(sourceUrl) || blocked(rawFileUrl(sourceUrl));
  if (block) return block;

  let text, added, fetchedFrom: string | undefined;
  if (contentFile) {
    if (!FILE_TYPES.test(contentFile)) return refused('--content-file takes a .html, .htm, .txt or .md file');
    const bytes = readFileSync(contentFile);
    text = prepareFillText(bytes, contentFile);
    added = (byteCount: number) => row('human-spot-check', `filled-from-file: ${basename(contentFile)}, ${sha256Tagged(bytes)}, ${byteCount} bytes of text`);
  } else {
    if (sourceUrl === undefined) return refused('no fetchable source_url');
    let parsedUrl;
    try { parsedUrl = new URL(sourceUrl); } catch { return refused('no fetchable source_url'); }
    if (parsedUrl.protocol !== 'https:') return refused('source_url is not https');
    const subject = entry.data.subject;
    if (subject && 'version' in subject && subject.version && parsedUrl.pathname.toLowerCase().split('/').some(seg => FLOATING.has(seg)))
      return { id, result: 'version-floating' };
    const fetch = opts.fetch || (opts.allowNetwork ? fetchSource : null);
    if (!fetch) throw new Error('network access is off: set RESEARCH_VAULT_ALLOW_NETWORK=1 to fill a source');
    let response;
    try { response = await fetch(sourceUrl, { checkUrl: sourceBlockCheck(blocklist) }); }
    catch (err) {
      if (err == null) throw new Error('fillSource: expected a non-null fetch rejection');
      const message = err instanceof Error || isRecord(err) ? err.message : undefined;
      if (errorCode(err) === SOURCE_BLOCKED) return refused(message);
      return { id, result: 'unreachable', reason: message };
    }
    const status = response.status;
    if (status !== undefined && status >= HTTP_ERROR_MIN) return { id, result: 'unreachable', reason: `http ${status}` };
    const read = response.url || sourceUrl;
    if (read !== sourceUrl) {
      fetchedFrom = read;
      const finalBlock = blocked(read);
      if (finalBlock) return finalBlock;
    }
    text = opts.preparedText ?? prepareFillText(response.body, new URL(read).pathname, opts.cleanText);
    const was = entry.data.content_hash || 'none';
    added = (byteCount: number) => { entry.data.content_hash = response.hash; return row('refetched-source', `filled: ${now}, ${byteCount} bytes of text, content_hash was ${was}${fetchedFrom ? `, read from ${fetchedFrom}` : ''}`); };
  }
  if (text.text.length < MIN_BODY_CHARS) return { id, result: 'no-text' };
  const { textBytes } = text;
  if (textBytes > FILL_MAX_BYTES) return { id, result: 'too-large', textBytes };
  const newRow = added(textBytes);
  entry.data.updated = now;
  write(`${fencedBlock(text.text)}\n`, newRow);
  return { id, result: 'filled', textBytes, ...(fetchedFrom ? { fetchedFrom } : {}) };
}
