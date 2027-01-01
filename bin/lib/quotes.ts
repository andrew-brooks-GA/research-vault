import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceFile } from './excerpt.ts';
import { readEntry, sameWords, writeEntry } from './fsutil.ts';
import { loadSchema, fieldOrder } from './schema.ts';
import { buildManifest } from './manifest.ts';
import { manifestPerWrite } from './manifest-upkeep.ts';
import type { ManifestUpkeep } from './manifest-upkeep.ts';
import { loadBlocklist, matchBlock, sourceBlockCheck, SOURCE_BLOCKED } from './blocklist.ts';
import { fetchSource, rawFileUrl } from './fetchsource.ts';
import { HTTP_ERROR_MIN } from './http-status.ts';
import { extractText } from './extract.ts';
import { hasStoredBody, mcpSourceNotice } from './stored-body.ts';
import { cleanHiddenCharacters } from './hidden-characters.ts';
import { screenText } from './screen.ts';
import { sha256Hex } from './hash.ts';
import { errorCode, isRecord } from './unknowns.ts';
import { subjectVersionKey } from './ids.ts';
import type { HeldVault } from './writer-lock.ts';
import type { ShapedFields } from './validate.ts';
import { isoDay } from './time.ts';

type FetchResult = { status?: number | undefined; body?: Buffer | null | undefined; url?: string | undefined };
type QuoteFetch = (url: string, options: { checkUrl: (url: string) => void }) => FetchResult | PromiseLike<FetchResult>;
type QuoteOptions = {
  allowNetwork?: boolean | undefined;
  byId?: string | undefined;
  fetch?: QuoteFetch | undefined;
  now?: string | undefined;
  pluginRoot?: string | undefined;
  runKey?: unknown;
  preparedPage?: LivePage;
  // The protected run's candidate stage asks for the identity of the source each quote was searched in (spec 58
  // part one, plan step 4). Without it the result is what `verify --quotes` prints.
  withSource?: boolean;
};
type Match = { lines: number[]; end: number; context: string };
type LivePage = { matches: Map<string, Match> } | { error: string };
type Verification = Exclude<ShapedFields['verifications'], '' | undefined>[number];
export type SourceIdentity = { sourceUrl: string | null; subjectVersion: string | null; bodySha256: string };
// What a protected run binds a source by: its address, its subject version and the SHA-256 of its body.
export function sourceIdentity(entry: { data: { source_url?: string | undefined; subject?: object | '' | undefined }; body: string }): SourceIdentity {
  const { source_url: sourceUrl, subject } = entry.data;
  return { sourceUrl: sourceUrl ?? null, subjectVersion: subjectVersionKey(subject), bodySha256: sha256Hex(entry.body) };
}
export const sameSourceIdentity = (left: SourceIdentity, right: SourceIdentity): boolean =>
  left.sourceUrl === right.sourceUrl && left.subjectVersion === right.subjectVersion && left.bodySha256 === right.bodySha256;

type QuoteResult = { n?: unknown; source?: SourceIdentity } & (
  | { found: false; refused?: true; reason: string }
  | { found: true; foundIn: 'body' | 'page'; lines: number[]; occurrences: number; rowAdded: boolean; context: string }
);

export type QuoteSearch = { id: string; source: SourceIdentity; clock: Date; now: string; pluginRoot: string;
  found: { result: QuoteResult; row?: Verification }[] };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const QUOTE_CONTEXT_LINES = 2;
const QUOTE_CONTEXT_START_OFFSET = QUOTE_CONTEXT_LINES + 1;
const QUOTE_CONTEXT_CHARS_MAX = 900;
const QUOTE_HASH_HEX_DIGITS = 8;
export const RUN_KEY: RegExp = /^run-[A-Za-z0-9]{6,}$/;
export const BODY_HASH_HEX_DIGITS = 8;
export const PAGE_UNREACHABLE = 'page unreachable: ';
export const STORED_MISS = 'not on one line or over adjacent lines of the stored text';
export const STORED_MISS_SEPARATOR = '; ';
// Split at most this many live lines before normalizing or matching a page.
const LIVE_LINES_MAX = 20_000;
const QUOTE_WORDS_MIN = 4;
const QUOTE_CHARS_MIN = 20;
// Caps the quoted excerpt in the note at 300 UTF-16 code units, excluding the prefix.
const QUOTE_NOTE_EXCERPT_MAX = 300;
// The only differences a match ignores: white space, quote marks, dash forms and code marks. A lane
// that read a raw Markdown file quotes `flag` with its backticks; the text stored for that file has
// none (spec 52 stores Markdown as a reader sees it), and a rendered page has none either.
const soft = (text: unknown) => String(text).replace(/`/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim();
// A quote can cross adjacent lines, but cannot match the two spaces around a blank line.
// Count only the first occurrence that starts on each line.
// `end` is the last line of the first occurrence.
export function matchText(lines: readonly string[]): (quote: string) => Match | undefined {
  const normalized = lines.map(soft);
  const text = normalized.join(' ');
  return (quote: string): Match | undefined => {
    const hits: number[] = [];
    let firstEnd = 0, start = 0, line = 0;
    for (let offset; (offset = text.indexOf(quote, start)) !== -1;) {
      while (offset >= start + (normalized[line]?.length ?? 0) + 1) start += (normalized[line++]?.length ?? 0) + 1;
      hits.push(line + 1);
      if (hits.length === 1) {
        firstEnd = line + 1;
        let end = start + (normalized[line]?.length ?? 0);
        while (end < offset + quote.length) end += 1 + (normalized[firstEnd++]?.length ?? 0);
      }
      start += (normalized[line++]?.length ?? 0) + 1;
      if (line === lines.length) break;
    }
    const first = hits[0];
    if (first !== undefined) return { lines: hits, end: firstEnd, context: around(lines, first, firstEnd) };
    return undefined;
  };
}

// Page text reaches the agent here: screenText makes it one line with no hidden characters (S-11).
const around = (lines: readonly string[], at: number, to: number = at) => screenText(lines.slice(Math.max(0, at - QUOTE_CONTEXT_START_OFFSET), to + QUOTE_CONTEXT_LINES).filter((line: string) => line.trim()).join(' / '), QUOTE_CONTEXT_CHARS_MAX);

export function storedQuoteFinder(body: string, data?: Parameters<typeof hasStoredBody>[1]): ((quote: string) => Match | undefined) | undefined {
  return hasStoredBody(body, data) ? matchText(body.split('\n')) : undefined;
}

export const quoteText = (item: unknown): string => soft(item && typeof item === 'object' ? ('quote' in item ? item.quote : undefined) : item);
const wordCount = (quote: string) => quote ? quote.split(' ').length : 0;
export function quoteRefusal(quote: string): string | null {
  const words = wordCount(quote);
  return words < QUOTE_WORDS_MIN || quote.length < QUOTE_CHARS_MIN ? `a quote is one whole sentence of four words and twenty characters or more; this one has ${words} words and ${quote.length} characters` : null;
}

export function prepareLiveQuotes(body: Buffer, path: string, items: readonly unknown[]): LivePage {
  const text = extractText(body, path);
  if (text === null) return { error: 'the page gave no text' };
  const lines = cleanHiddenCharacters(text).split('\n', LIVE_LINES_MAX + 1);
  if (lines.length > LIVE_LINES_MAX) return { error: 'not on one line or over adjacent lines of the fetched page' };
  const match = matchText(lines);
  const matches = new Map<string, Match>();
  for (const item of items) {
    const quote = quoteText(item);
    if (quoteRefusal(quote) || matches.has(quote)) continue;
    const hit = match(quote);
    if (hit) matches.set(quote, hit);
  }
  return { matches };
}

// Is each quote on one line of a source's text, or over adjacent lines with no blank line between
// them (spec 53 point 3; issue 77)? A quote found adds one
// `quote-matched` row. Note form, stated once: `<quote hash 8> L<body line>@<body hash 8>[ <run key>]: <quote>`
// for a quote found in the stored body (the line counts lines of the entry's body), and
// `<quote hash 8>: <quote>` for one found on the fetched page (spec 54 item 5). The body and
// `content_hash` are never changed.
export async function findQuotes(vaultPath: string, id: unknown, quotes: unknown, opts: QuoteOptions & { readAll?: (clock: Date) => void } = {}): Promise<QuoteSearch> {
  const clock = new Date();
  if (opts.readAll) opts.readAll(clock);
  else buildManifest(vaultPath, clock);
  const path = sourceFile(vaultPath, String(id));
  if (!path) throw new Error(`not a source entry of this vault: ${id}${sameWords(vaultPath, String(id), 'source')}`);
  const entry = readEntry(path);
  if (entry.data.type !== 'source') throw new Error(`not a source entry of this vault: ${id}`);
  if (entry.data.excerpt_of) throw new Error(`${id} is an excerpt; check quotes against ${screenText(entry.data.excerpt_of)}`);
  if (!Array.isArray(quotes)) throw new Error('--quotes takes a file holding a JSON array of quotes');
  // A run's key in a body row lets `gate evidence --packet` tell this run's quotes from another's.
  if (opts.runKey != null && !RUN_KEY.test(String(opts.runKey))) throw new Error('--run takes a run key: run- and six or more letters or digits');
  const now = opts.now || isoDay(clock);
  const mcpNotice = mcpSourceNotice(entry.data.captured_via);
  const matchBody = storedQuoteFinder(entry.body, entry.data);
  const stored = matchBody !== undefined;
  const identity = sourceIdentity(entry);
  const bodyHash = identity.bodySha256.slice(0, BODY_HASH_HEX_DIGITS);
  const found: QuoteSearch['found'] = [];
  const search = { id: String(id), source: identity, clock, now, pluginRoot: opts.pluginRoot || PLUGIN_ROOT, found };
  const fetch = mcpNotice === null ? opts.fetch || (opts.allowNetwork ? fetchSource : null) : null;
  const source = opts.withSource ? { source: identity } : {};
  // With the identity asked for, a source with no stored text is an answer and not a throw: each quote is not found.
  if (!stored && !fetch && !opts.withSource && mcpNotice === null) throw new Error('network access is off: this source holds no stored text, so set RESEARCH_VAULT_ALLOW_NETWORK=1 to check quotes against its page');

  const items: readonly unknown[] = quotes;
  let page: LivePage | undefined;
  const blocked = (hit: Readonly<Record<string, unknown>>) => ({ error: `blocked source: ${screenText(hit.pattern)}` });
  const readPage = async (fetch: QuoteFetch): Promise<LivePage> => {
    if (page) return page;
    const blocklist = loadBlocklist(vaultPath);
    const sourceUrl = entry.data.source_url;
    const hit = matchBlock(blocklist, sourceUrl) || matchBlock(blocklist, rawFileUrl(sourceUrl));
    if (sourceUrl === undefined) return (page = { error: 'no fetchable source_url' });
    let parsedUrl;
    try { parsedUrl = new URL(sourceUrl); } catch { return (page = { error: 'no fetchable source_url' }); }
    if (hit) return (page = blocked(hit));
    if (parsedUrl.protocol !== 'https:') return (page = { error: 'source_url is not https' });
    let response;
    try { response = await fetch(sourceUrl, { checkUrl: sourceBlockCheck(blocklist) }); }
    catch (err) {
      if (err == null) throw new Error('checkQuotes: expected a non-null fetch rejection');
      if (errorCode(err) === SOURCE_BLOCKED) {
        const block = isRecord(err) ? err.block : undefined;
        if (!isRecord(block)) throw new Error('checkQuotes: expected a block on a blocked-source rejection');
        return (page = blocked(block));
      }
      const message = err instanceof Error || isRecord(err) ? err.message : undefined;
      return (page = { error: `${PAGE_UNREACHABLE}${screenText(message)}` });
    }
    const status = response.status;
    if (status !== undefined && status >= HTTP_ERROR_MIN) return (page = { error: `${PAGE_UNREACHABLE}http ${status}` });
    const body = response.body;
    if (body == null) throw new Error('checkQuotes: expected a successful fetch body');
    return (page = opts.preparedPage ?? prepareLiveQuotes(body, new URL(response.url || sourceUrl).pathname, items));
  };

  const rows = entry.data.verifications || [];
  const have = recordedQuoteHashes(rows);
  for (const item of items) {
    const quote = quoteText(item);
    const base = { ...(item && typeof item === 'object' && 'n' in item ? { n: item.n } : {}), ...source };
    if (!stored && !fetch) {
      found.push({ result: { ...base, found: false, reason: mcpNotice ?? 'this source holds no stored text' } });
      continue;
    }
    const short = quoteRefusal(quote);
    if (short) { found.push({ result: { ...base, found: false, refused: true, reason: short } }); continue; }
    let hit = matchBody?.(quote);
    let foundIn: 'body' | 'page' = 'body', reason = mcpNotice ?? STORED_MISS;
    if (!hit && fetch) {
      const fetchedPage = await readPage(fetch);
      if ('error' in fetchedPage) reason = stored ? `${reason}${STORED_MISS_SEPARATOR}${fetchedPage.error}` : fetchedPage.error;
      else {
        hit = fetchedPage.matches.get(quote);
        foundIn = 'page';
        reason = stored ? 'not on one line or over adjacent lines of the stored text or of the fetched page' : 'not on one line or over adjacent lines of the fetched page';
      }
    }
    if (!hit) { found.push({ result: { ...base, found: false, reason } }); continue; }
    const { lines, context } = hit;
    const qh = sha256Hex(quote).slice(0, QUOTE_HASH_HEX_DIGITS);
    const result: QuoteResult = { ...base, found: true, foundIn, lines, occurrences: lines.length, rowAdded: false, context };
    if (have.has(qh)) { found.push({ result }); continue; }
    have.add(qh);
    const row: Verification = { date: now, by_type: opts.byId ? 'agent' : 'human', by_id: opts.byId || '', method: 'quote-matched',
      result: foundIn === 'body' ? 'inconclusive' : 'confirmed',
      notes: `${qh}${foundIn === 'body' ? ` L${lines[0]}@${bodyHash}${opts.runKey ? ` ${opts.runKey}` : ''}` : ''}: ${quote.slice(0, QUOTE_NOTE_EXCERPT_MAX)}` };
    found.push({ result, row });
  }
  return search;
}

const QUOTE_ROW = /^[0-9a-f]{8}(?: L(?<line>\d+)@(?<bodyHash>[0-9a-f]{8})(?: (?<runKey>run-[A-Za-z0-9]+))?)?: (?<quote>[\s\S]*)$/;

export function readQuoteRow(row: Verification) {
  if (row.method !== 'quote-matched') return null;
  const fields = QUOTE_ROW.exec(String(row.notes || ''))?.groups;
  if (fields?.quote === undefined) return null;
  const { quote, line, bodyHash, runKey } = fields;
  return { quote, line: line === undefined ? undefined : Number(line), bodyHash, runKey };
}

const quoteHash = (row: Verification): string | undefined => /^[0-9a-f]{8}/.exec(`${row.notes || ''}`)?.[0];
const recordedQuoteHashes = (rows: readonly Verification[]) =>
  new Set(rows.filter(row => row.method === 'quote-matched').map(quoteHash));

export function recordQuotes(vault: HeldVault, search: QuoteSearch, manifest = manifestPerWrite(search.clock)): QuoteResult[] {
  const { id, source, now, pluginRoot, found } = search;
  if (!found.some(item => item.row)) return found.map(item => item.result);
  const changed = () => new Error(`${id} changed while its quotes were checked; run the command again`);
  const path = sourceFile(vault, id);
  if (!path) throw changed();
  const entry = readEntry(path);
  if (entry.data.type !== 'source' || entry.data.excerpt_of || !sameSourceIdentity(sourceIdentity(entry), source)) throw changed();

  const rows = entry.data.verifications || [];
  const have = recordedQuoteHashes(rows);
  const added: Verification[] = [];
  const results = found.map(({ result, row }): QuoteResult => {
    if (!row || !result.found) return result;
    const hash = quoteHash(row);
    if (have.has(hash)) return result;
    have.add(hash);
    added.push(row);
    return { ...result, rowAdded: true };
  });
  if (added.length) {
    entry.data.verifications = [...rows, ...added];
    // Only a quote found on the page as fetched now says the page still reads so.
    if (added.some(row => row.result === 'confirmed')) entry.data.updated = now;
    writeEntry(path, entry.data, entry.body, fieldOrder(loadSchema(pluginRoot, { vaultPath: vault }), 'source'));
    manifest.wrote(vault, search.clock);
  }
  return results;
}

export async function checkQuotes(vault: HeldVault, id: unknown, quotes: unknown, opts: QuoteOptions & { manifest?: ManifestUpkeep } = {}): Promise<QuoteResult[]> {
  let manifest = opts.manifest;
  const search = await findQuotes(vault, id, quotes, { ...opts, readAll: clock => {
    manifest ??= manifestPerWrite(clock);
    manifest.before(vault);
  } });
  return recordQuotes(vault, search, manifest);
}
