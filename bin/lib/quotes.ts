import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { readEntry, writeEntry, TYPE_FOLDER } from './fsutil.ts';
import { loadSchema, fieldOrder } from './schema.ts';
import { buildManifest, writeManifest } from './manifest.ts';
import { loadBlocklist, matchBlock, sourceBlockCheck, SOURCE_BLOCKED } from './blocklist.ts';
import { fetchSource, rawFileUrl } from './fetchsource.ts';
import { HTTP_ERROR_MIN } from './http-status.ts';
import { extractText } from './extract.ts';
import { bodyText, MIN_BODY_CHARS } from './gate.ts';
import { RUN_KEY, BODY_HASH_HEX_DIGITS } from './packet.ts';
import { screenText } from './screen.ts';
import { sha256Hex } from './hash.ts';
import { errorCode, isRecord } from './unknowns.ts';
import type { VaultRoot } from './resolve.ts';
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
};
type Page = { lines: string[]; soft: string[] } | { error: string };
type Verification = Exclude<ShapedFields['verifications'], '' | undefined>[number];
type QuoteResult = { n?: unknown } & (
  | { found: false; refused?: true; reason: string }
  | { found: true; foundIn: 'body' | 'page'; lines: number[]; occurrences: number; rowAdded: boolean; context: string }
);

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const QUOTE_CONTEXT_LINES = 2;
const QUOTE_CONTEXT_START_OFFSET = QUOTE_CONTEXT_LINES + 1;
const QUOTE_CONTEXT_CHARS_MAX = 900;
const QUOTE_HASH_HEX_DIGITS = 8;
const STORED_MISS_SEPARATOR = '; ';
const QUOTE_WORDS_MIN = 4;
const QUOTE_CHARS_MIN = 20;
// Caps the quoted excerpt in the note at 300 UTF-16 code units, excluding the prefix.
const QUOTE_NOTE_EXCERPT_MAX = 300;
// The only differences a match ignores: white space, quote marks, dash forms and code marks. A lane
// that read a raw Markdown file quotes `flag` with its backticks; the text stored for that file has
// none (spec 52 stores Markdown as a reader sees it), and a rendered page has none either.
const soft = (text: unknown) => String(text).replace(/`/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim();
// A quote may run over adjacent lines with no blank line between them, joined by one space, so a
// sentence that a hard-wrapped file breaks over lines is found (issue 77). A hit is [first line, last line].
// Each line is tried with only as many of the next lines as the quote needs.
const hitsIn = (lines: readonly string[], quote: string) => lines.flatMap((line: string, startIndex: number): [number, number][] => {
  let joinedText = line, joinIndex = startIndex;
  for (let next; line && (next = lines[joinIndex + 1]) && joinedText.length < line.length + quote.length; joinIndex++) joinedText += ' ' + next;
  const offset = joinedText.indexOf(quote);
  if (offset < 0 || offset >= line.length) return [];
  let end = line.length, endIndex = startIndex;
  while (end < offset + quote.length) {
    const next = lines[++endIndex];
    if (next === undefined) throw new Error('hitsIn: expected the next matched line');
    end += 1 + next.length;
  }
  return [[startIndex + 1, endIndex + 1]];
});
// Page text reaches the agent here: screenText makes it one line with no hidden characters (S-11).
const around = (lines: readonly string[], at: number, to: number = at) => screenText(lines.slice(Math.max(0, at - QUOTE_CONTEXT_START_OFFSET), to + QUOTE_CONTEXT_LINES).filter((line: string) => line.trim()).join(' / '), QUOTE_CONTEXT_CHARS_MAX);

// Is each quote on one line of a source's text, or over adjacent lines with no blank line between
// them (spec 53 point 3; issue 77)? A quote found adds one
// `quote-matched` row. Note form, stated once: `<quote hash 8> L<body line>@<body hash 8>[ <run key>]: <quote>`
// for a quote found in the stored body (the line counts lines of the entry's body), and
// `<quote hash 8>: <quote>` for one found on the fetched page (spec 54 item 5). The body and
// `content_hash` are never changed.
export async function checkQuotes(vaultPath: VaultRoot, id: unknown, quotes: unknown, opts: QuoteOptions = {}): Promise<QuoteResult[]> {
  const clock = new Date();
  buildManifest(vaultPath, clock);
  const path = join(vaultPath, TYPE_FOLDER.source, `${id}.md`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(id)) || !existsSync(path)) throw new Error(`not a source entry of this vault: ${id}`);
  const entry = readEntry(path);
  if (entry.data.type !== 'source') throw new Error(`not a source entry of this vault: ${id}`);
  if (!Array.isArray(quotes)) throw new Error('--quotes takes a file holding a JSON array of quotes');
  // A run's key in a body row lets `gate evidence --packet` tell this run's quotes from another's.
  if (opts.runKey != null && !RUN_KEY.test(String(opts.runKey))) throw new Error('--run takes a run key: run- and six or more letters or digits');
  const now = opts.now || isoDay(clock);
  const stored = bodyText(entry.body).length >= MIN_BODY_CHARS;
  const bodyLines = entry.body.split('\n');
  const softBody = bodyLines.map(soft);
  const bodyHash = sha256Hex(entry.body).slice(0, BODY_HASH_HEX_DIGITS);
  const fetch = opts.fetch || (opts.allowNetwork ? fetchSource : null);
  if (!stored && !fetch) throw new Error('network access is off: this source holds no stored text, so set RESEARCH_VAULT_ALLOW_NETWORK=1 to check quotes against its page');

  let page: Page | undefined; // fetched at most once: { lines, soft } or { error }
  const blocked = (hit: Readonly<Record<string, unknown>>) => ({ error: `blocked source: ${screenText(hit.pattern)}` });
  const readPage = async (fetch: QuoteFetch): Promise<Page> => {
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
      return (page = { error: `page unreachable: ${screenText(message)}` });
    }
    const status = response.status;
    if (status !== undefined && status >= HTTP_ERROR_MIN) return (page = { error: `page unreachable: http ${status}` });
    const body = response.body;
    if (body == null) throw new Error('checkQuotes: expected a successful fetch body');
    const text = extractText(body, new URL(response.url || sourceUrl).pathname);
    if (text == null) return (page = { error: 'the page gave no text' });
    const lines = text.split('\n');
    return (page = { lines, soft: lines.map(soft) });
  };

  const rows = entry.data.verifications || [];
  const have = new Set(rows.filter((verification: Verification) => verification.method === 'quote-matched').map((verification: Verification) => /^[0-9a-f]{8}/.exec(`${verification.notes || ''}`)?.[0]));
  const added: Verification[] = [];
  const out: QuoteResult[] = [];
  const items: readonly unknown[] = quotes;
  for (const item of items) {
    const quote = soft(item && typeof item === 'object' ? ('quote' in item ? item.quote : undefined) : item);
    const base = item && typeof item === 'object' && 'n' in item ? { n: item.n } : {};
    const words = quote ? quote.split(' ').length : 0;
    if (words < QUOTE_WORDS_MIN || quote.length < QUOTE_CHARS_MIN) { out.push({ ...base, found: false, refused: true, reason: `a quote is one whole sentence of four words and twenty characters or more; this one has ${words} words and ${quote.length} characters` }); continue; }
    let hits = stored ? hitsIn(softBody, quote) : [];
    let foundIn: 'body' | 'page' = 'body', src = bodyLines, reason = 'not on one line or over adjacent lines of the stored text';
    if (!hits.length && fetch) {
      const fetchedPage = await readPage(fetch);
      if ('error' in fetchedPage) reason = stored ? `${reason}${STORED_MISS_SEPARATOR}${fetchedPage.error}` : fetchedPage.error;
      else { hits = hitsIn(fetchedPage.soft, quote); foundIn = 'page'; src = fetchedPage.lines; reason = stored ? 'not on one line or over adjacent lines of the stored text or of the fetched page' : 'not on one line or over adjacent lines of the fetched page'; }
    }
    const first = hits[0];
    if (!first) { out.push({ ...base, found: false, reason }); continue; }
    const lines = hits.map((hit: [number, number]) => hit[0]);
    const qh = sha256Hex(quote).slice(0, QUOTE_HASH_HEX_DIGITS);
    const rowAdded = !have.has(qh);
    if (rowAdded) {
      have.add(qh);
      added.push({ date: now, by_type: opts.byId ? 'agent' : 'human', by_id: opts.byId || '', method: 'quote-matched',
        result: foundIn === 'body' ? 'inconclusive' : 'confirmed',
        notes: `${qh}${foundIn === 'body' ? ` L${first[0]}@${bodyHash}${opts.runKey ? ` ${opts.runKey}` : ''}` : ''}: ${quote.slice(0, QUOTE_NOTE_EXCERPT_MAX)}` });
    }
    out.push({ ...base, found: true, foundIn, lines, occurrences: lines.length, rowAdded, context: around(src, first[0], first[1]) });
  }
  if (added.length) {
    entry.data.verifications = [...rows, ...added];
    // Only a quote found on the page as fetched now says the page still reads so.
    if (added.some((addedRow: Verification) => addedRow.result === 'confirmed')) entry.data.updated = now;
    writeEntry(path, entry.data, entry.body, fieldOrder(loadSchema(opts.pluginRoot || PLUGIN_ROOT, { vaultPath }), 'source'));
    writeManifest(vaultPath, buildManifest(vaultPath, clock));
  }
  return out;
}
