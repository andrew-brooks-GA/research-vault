import { join } from 'node:path';
import { assertInsideWorkspaceFolder, VAULT_PATH_OUTSIDE } from './containment.ts';
import { readEntry, TYPE_FOLDER } from './fsutil.ts';
import { bodyText, MIN_BODY_CHARS } from './gate.ts';
import { cleanHiddenCharacters } from './hidden-characters.ts';
import { checkRunTicket, readRunJson, replaceRunJson } from './research-run.ts';
import type { TicketOptions } from './research-run.ts';
import { QUOTE_LINES_MAX, quotesFile, readFinishedResearch, readResearchSlots } from './research-step.ts';
import type { ResearchPage } from './research-pages.ts';
import { errorCode, isIntegerInRange, isRecord } from './unknowns.ts';

const EVIDENCE_COUNT_FILE = 'evidence-count.json';
const CALL_LIMIT = 300; // 300 evidence calls
const ANSWER_BYTES_MAX = 48000; // 48000 UTF-8 bytes
const TEXT_LINE_MAX = 2000; // 2000 code points per line
const TEXT_LINES_DEFAULT = 100; // default 100 lines
const TEXT_LINES_MAX = 200; // 1 to 200 lines
const SEARCH_LINE_MAX = 500; // 500 code points per line
const SEARCH_HITS_MAX = 50; // 50 hits
const SEARCH_WORDS_MAX = 8; // 1 to 8 single-line strings
const WORD_LENGTH_MAX = 64; // 1 to 64 code points
const NO_READABLE_ENTRY = new Set(['ENOENT', 'EACCES', 'EPERM', VAULT_PATH_OUTSIDE]);
const SINGLE_LINE_FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]/u;

export type EvidenceOptions = TicketOptions & { evidenceCallLimit?: number; expectedRunKey?: string };

type Finished = NonNullable<ReturnType<typeof readFinishedResearch>>;
type FinalRow = NonNullable<Finished['finishedRows']>[number];
type Item = Record<string, unknown>;
type EvidenceInput =
  | { view: 'list'; from: number; page?: undefined }
  | { view: 'page'; page: number; from: number }
  | { view: 'text'; page: number; from: number; lines: number }
  | { view: 'search'; words: string[]; page: number | undefined };

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const index = (value: unknown, min: number) => isIntegerInRange(value, min, Number.MAX_SAFE_INTEGER);
const JSON_STRING_QUOTES = bytes('');

function clipped(text: string, max: number): string {
  let end = 0;
  let remaining = max;
  for (const point of text) {
    if (remaining-- === 0) return cleanHiddenCharacters(text.slice(0, end));
    end += point.length;
  }
  return text;
}

function readArguments(args: Record<string, unknown>): EvidenceInput | undefined {
  const { view, page, from, lines, words } = args;
  if (lines === undefined && words === undefined && (from === undefined || index(from, 0))) {
    if (view === 'list' && page === undefined) return { view, from: from ?? 0 };
    if (view === 'page' && index(page, 0)) return { view, page, from: from ?? 0 };
  }
  if (view === 'text' && index(page, 0) && words === undefined && (from === undefined || index(from, 1))
      && (lines === undefined || isIntegerInRange(lines, 1, TEXT_LINES_MAX))) {
    return { view, page, from: from ?? 1, lines: lines ?? TEXT_LINES_DEFAULT };
  }
  if (view === 'search' && from === undefined && lines === undefined && (page === undefined || index(page, 0))
      && Array.isArray(words) && isIntegerInRange(words.length, 1, SEARCH_WORDS_MAX)) {
    const terms: unknown[] = Array.from(words);
    if (terms.every((word): word is string => typeof word === 'string' && word.isWellFormed() && !SINGLE_LINE_FORBIDDEN.test(word)
        && isIntegerInRange([...word].length, 1, WORD_LENGTH_MAX))) {
      return { view, page, words: terms };
    }
  }
  return undefined;
}

function usedCalls(run: string): number {
  const saved = readRunJson(run, EVIDENCE_COUNT_FILE);
  const used = saved === undefined ? 0 : saved;
  if (!index(used, 0)) throw new Error('invalid research evidence count');
  return used;
}

function storedBody(vault: string, row: FinalRow): string | undefined {
  if (row.status === 'failed') return;
  const folder = join(vault, TYPE_FOLDER.source);
  const path = join(folder, row.sourceId + '.md');
  try {
    assertInsideWorkspaceFolder(vault, folder, path, { regular: true });
    const entry = readEntry(path, { vaultPath: vault });
    if (entry.data.type === 'source' && bodyText(entry.body).length >= MIN_BODY_CHARS) return entry.body;
  } catch (error) {
    if (!(isRecord(error) && error.entryCode === 'ENTRY_PARSE') && !NO_READABLE_ENTRY.has(errorCode(error) ?? '')) throw error;
  }
  return undefined;
}

function listItem(vault: string, page: ResearchPage, row: FinalRow) {
  const base = {
    i: page.i, title: cleanHiddenCharacters(page.title), url: cleanHiddenCharacters(page.url),
    status: row.status, claims: page.claims.length, quotesFound: row.quotesFound, text: storedBody(vault, row) !== undefined,
  };
  if (row.status === 'failed') return { ...base, code: row.code };
  if (row.status === 'same-document') return { ...base, sameAs: row.sameAs };
  return { ...base, fill: row.fill };
}

const STORED_MISS = 'not on one line or over adjacent lines of the stored text';

const STORED_MISS_SEPARATOR = '; ';

// The page view lists `'not-found'`, `'too-short'` and its last two reasons as `'blocked'` or `'other'`.
function evidenceReason(saved: string): string {
  const afterStoredMiss = STORED_MISS + STORED_MISS_SEPARATOR;
  const reason = saved.startsWith(afterStoredMiss) ? saved.slice(afterStoredMiss.length) : saved;
  if (reason.startsWith('blocked source: ')) return 'blocked';
  if (reason.startsWith('page unreachable: ') || reason.startsWith('no fetchable source_url')
      || reason.startsWith('source_url is not https') || reason.startsWith('the page gave no text')) return 'page-unreachable';
  if (reason.startsWith(STORED_MISS)
      || reason.startsWith('not on one line or over adjacent lines of the fetched page')) return 'not-found';
  if (reason.startsWith('a quote is one whole sentence of four words and twenty characters or more')) return 'too-short';
  if (reason.startsWith('source holds no stored text')) return 'no-stored-text';
  return 'other';
}

function readPageQuotes(run: string, page: ResearchPage, row: FinalRow): readonly unknown[] | undefined {
  const saved = row.status === 'failed' ? undefined : readRunJson(run, quotesFile(page.i));
  if (saved === undefined) return;
  if (!Array.isArray(saved) || saved.length !== page.claims.length) throw new Error('invalid research quotes');
  const results: readonly unknown[] = saved;
  return results;
}

function pageClaim(page: ResearchPage, results: readonly unknown[] | undefined, i: number): Item {
  const item = page.claims[i];
  if (!item) throw new Error('missing research evidence claim');
  const { n, claim, quote } = item;
  const base = { n, claim: cleanHiddenCharacters(claim), quote: cleanHiddenCharacters(quote) };
  if (!results) return { ...base, found: false };
  const result = results[i];
  if (isRecord(result) && result.n === n) {
    if (result.found === false && typeof result.reason === 'string') {
      return { ...base, found: false, reason: evidenceReason(result.reason) };
    }
    const { foundIn, lines, occurrences, context } = result;
    if (result.found === true && (foundIn === 'body' || foundIn === 'page') && Array.isArray(lines)
        && index(occurrences, lines.length) && typeof context === 'string') {
      const kept: readonly unknown[] = lines.slice(0, QUOTE_LINES_MAX);
      if (kept.length === Math.min(occurrences, QUOTE_LINES_MAX) && kept.every(line => index(line, 1))) {
        return { ...base, found: true, foundIn, lines: kept, occurrences, context: cleanHiddenCharacters(context) };
      }
    }
  }
  throw new Error('invalid research quotes');
}

function cutItem(item: Item, budget: number): Item {
  const cut: Item = { ...item, cut: true };
  const fields = ['title', 'url', 'claim', 'quote', 'context', 'text']
    .map((key): [string, unknown] => [key, item[key]])
    .filter((field): field is [string, string] => typeof field[1] === 'string')
    .map(([key, value]) => ({ key, value, size: bytes(value) - JSON_STRING_QUOTES }))
    .sort((left, right) => right.size - left.size);
  let excess = bytes(cut) - budget;
  for (const { key, value, size } of fields) {
    let remaining = size - excess;
    if (remaining < 0) {
      cut[key] = '';
      excess -= size;
      continue;
    }
    let end = 0;
    if (remaining > 0) for (const point of value) {
      remaining -= bytes(point) - JSON_STRING_QUOTES;
      if (remaining < 0) break;
      end += point.length;
    }
    cut[key] = cleanHiddenCharacters(value.slice(0, end));
    return cut;
  }
  throw new Error('research evidence item exceeds answer budget');
}

function paginate(from: number, end: number, totalEnd: number, itemAt: (i: number) => Item,
  packet: (items: Item[], next?: number) => Item): string {
  const items: Item[] = [];
  let itemsBytes = 0;
  for (let i = from; i < end; i++) {
    const item = itemAt(i);
    const next = i + 1 < totalEnd ? i + 1 : undefined;
    const itemBytes = bytes(item);
    const comma = items.length ? 1 : 0;
    const budget = ANSWER_BYTES_MAX - bytes(packet([], next));
    if (itemsBytes + comma + itemBytes > budget) {
      if (items.length) return JSON.stringify(packet(items, i));
      return JSON.stringify(packet([cutItem(item, budget)], next));
    }
    items.push(item);
    itemsBytes += comma + itemBytes;
  }
  return JSON.stringify(packet(items, end < totalEnd ? end : undefined));
}

function search(vault: string, rows: FinalRow[], page: number | undefined, words: string[]): string {
  const hits: Item[] = [];
  const seen = new Set<string>();
  const terms = words.map(word => new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu'));
  for (const row of page === undefined ? rows : rows.slice(page, page + 1)) {
    if (row.status === 'failed' || seen.has(row.sourceId)) continue;
    seen.add(row.sourceId);
    const lines = storedBody(vault, row)?.split('\n') ?? [];
    for (const [i, line] of lines.entries()) {
      const clean = cleanHiddenCharacters(line);
      if (!terms.every(term => term.test(clean))) continue;
      const hit = { i: row.i, n: i + 1, text: clipped(clean, SEARCH_LINE_MAX) };
      // Reserve space for the longer boolean spelling as long as a complete answer is possible.
      if (hits.length === SEARCH_HITS_MAX || bytes({ view: 'search', hits: [...hits, hit], more: false }) > ANSWER_BYTES_MAX) {
        return JSON.stringify({ view: 'search', hits, more: true });
      }
      hits.push(hit);
    }
  }
  return JSON.stringify({ view: 'search', hits, more: false });
}

export function readEvidence(ticket: string, args: Record<string, unknown>, options: EvidenceOptions = {}) {
  const input = readArguments(args);
  if (!input) return { refusal: 'bad-arguments' };
  const checked = checkRunTicket(ticket, 'read_evidence', options);
  if (checked.reason !== undefined) return { refusal: checked.reason };
  const { run, record, vault } = checked;
  const requestedLimit = options.evidenceCallLimit;
  const limit = isIntegerInRange(requestedLimit, 0, CALL_LIMIT) ? requestedLimit : CALL_LIMIT;
  const used = usedCalls(run);
  if (used >= limit) return { refusal: 'call-limit' };
  const finished = readFinishedResearch(run, readResearchSlots(run, record));
  // The evidence refusals include `expired`, `not-ready`, `call-limit`.
  if (!finished?.finishedRows) return { refusal: 'not-ready' };
  const { pages, finishedRows: rows } = finished;
  if (input.page !== undefined && input.page >= pages.length) return { refusal: 'bad-arguments' };
  // Overlapping calls can lose counts. No writer lock or run lease is taken.
  replaceRunJson(run, EVIDENCE_COUNT_FILE, used + 1);

  const { view } = input;
  if (view === 'list') {
    return { text: paginate(input.from, pages.length, pages.length, i => {
      const page = pages[i];
      const row = rows[i];
      if (!page || !row) throw new Error('missing research evidence page');
      return listItem(vault, page, row);
    },
      (items, next) => ({ view, pages: items, total: pages.length, next })) };
  }
  if (view === 'search') return { text: search(vault, rows, input.page, input.words) };

  const i = input.page;
  const { from } = input;
  const row = rows[i];
  const page = pages[i];
  if (!row || !page) throw new Error('missing research evidence page');
  if (view === 'page') {
    const total = page.claims.length;
    const saved = from < total ? readPageQuotes(run, page, row) : undefined;
    return { text: paginate(from, total, total, i => pageClaim(page, saved, i),
      (items, next) => ({ view, i, claims: items, total, next })) };
  }
  if (row.status === 'failed') return { refusal: 'no-source' };
  const body = storedBody(vault, row);
  if (body === undefined) return { refusal: 'no-text' };
  const lines = body.split('\n');
  const end = Math.min(from + input.lines, lines.length + 1);
  return { text: paginate(from, end, lines.length + 1, line => ({ n: line, text: clipped(cleanHiddenCharacters(lines[line - 1] ?? ''), TEXT_LINE_MAX) }),
    (items, next) => ({ view, i, from, lines: items, total: lines.length, next })) };
}
