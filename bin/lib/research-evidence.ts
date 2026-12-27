import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { assertInsideVault, assertInsideWorkspaceFolder, VAULT_PATH_OUTSIDE } from './containment.ts';
import { readEntry, TYPE_FOLDER, walkEntries } from './fsutil.ts';
import { parseFrontmatter } from './frontmatter.ts';
import type { EvidenceRefusal } from './research-contract.ts';
import { cleanHiddenCharacters } from './hidden-characters.ts';
import { boundRunFile, boundSource, HANDLE, handleFile, isKept, readHandles, reviewCandidate } from './research-candidate.ts';
import { isoDay } from './time.ts';
import { parseJson } from './unknowns.ts';
import { CORRECTION_ROUND } from './research-proposal.ts';
import type { Round } from './research-proposal.ts';
import { completePlan, isDraftKind } from './research-plan-stage.ts';
import type { EntryKind, PlanEntry } from './research-plan-stage.ts';
import { checkedEntry, draftEntries, fileLines } from './research-review.ts';
import { checkRunTicket, isPlainObject, isReviewFirst, readRunJson, replaceRunJson } from './research-run.ts';
import type { TicketOptions } from './research-run.ts';
import { QUOTE_LINES_MAX, quotesFile, readFinishedResearch, readResearchSlots } from './research-step.ts';
import type { ResearchPage } from './research-pages.ts';
import { storedFinding, storedVerdict } from './research-publication.ts';
import { VERDICT_FILE } from './research-state.ts';
import { loadSchema } from './schema.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { errorCode, isIntegerInRange, isRecord } from './unknowns.ts';

const EVIDENCE_COUNT_FILE = 'evidence-count.json';
const REVIEW_COUNT_FILE = 'review-evidence-count.json';
const SECOND_REVIEW_COUNT_FILE = 'review-evidence-count-2.json'; // of the correction round's reviewer
const CORRECTION_COUNT_FILE = 'correction-evidence-count.json'; // of the correcting judge
const PLUGIN_ROOT = join(import.meta.dirname, '..', '..');
const VAULT_HITS_MAX = 30;
const TITLE_MAX = 300;
const CALL_LIMIT = 300; // 300 evidence calls
const ANSWER_BYTES_MAX = 48000; // 48000 UTF-8 bytes
const TEXT_LINE_MAX = 2000; // 2000 code points per line of stored page text
const FILE_LINE_MAX = 9000; // 9000 code points per draft or entry line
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

type ReviewInput =
  | { view: 'draft'; kind?: undefined }
  | { view: 'draft'; kind: EntryKind; index: number; from: number; lines: number }
  | { view: 'vault'; words: string[] }
  | { view: 'entry'; handle: string; from: number; lines: number };

// The correcting judge's own view: the first round's entries, findings, claim verdicts and added quotes from `from`, or
// one entry's lines.
type CorrectionInput =
  | { view: 'correction'; kind?: undefined; from: number }
  | { view: 'correction'; kind: EntryKind; index: number; from: number; lines: number };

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

function validWords(words: unknown): words is string[] {
  if (!Array.isArray(words) || !isIntegerInRange(words.length, 1, SEARCH_WORDS_MAX)) return false;
  const terms: unknown[] = Array.from(words);
  return terms.every(word => typeof word === 'string' && word.isWellFormed() && !SINGLE_LINE_FORBIDDEN.test(word)
    && isIntegerInRange([...word].length, 1, WORD_LENGTH_MAX));
}

function readArguments(args: Record<string, unknown>): EvidenceInput | ReviewInput | CorrectionInput | undefined {
  const { view, page, from, lines, words, kind, index: ordinal, handle } = args;
  const lineRange = (from === undefined || index(from, 1)) && (lines === undefined || isIntegerInRange(lines, 1, TEXT_LINES_MAX));
  if ((view === 'draft' || view === 'correction') && page === undefined && words === undefined && handle === undefined) {
    if (kind === undefined && ordinal === undefined && lines === undefined) {
      if (view === 'correction') return from === undefined || index(from, 0) ? { view, from: from ?? 0 } : undefined;
      if (from === undefined) return { view };
    }
    if (isDraftKind(kind) && index(ordinal, 1) && lineRange) {
      return { view, kind, index: ordinal, from: from ?? 1, lines: lines ?? TEXT_LINES_DEFAULT };
    }
    return;
  }
  if (view === 'vault' && page === undefined && kind === undefined && ordinal === undefined && handle === undefined
      && from === undefined && lines === undefined && validWords(words)) return { view, words };
  if (view === 'entry' && page === undefined && kind === undefined && ordinal === undefined && words === undefined
      && typeof handle === 'string' && HANDLE.test(handle) && lineRange) {
    return { view, handle, from: from ?? 1, lines: lines ?? TEXT_LINES_DEFAULT };
  }
  if (kind !== undefined || ordinal !== undefined || handle !== undefined) return;
  if (lines === undefined && words === undefined && (from === undefined || index(from, 0))) {
    if (view === 'list' && page === undefined) return { view, from: from ?? 0 };
    if (view === 'page' && index(page, 0)) return { view, page, from: from ?? 0 };
  }
  if (view === 'text' && index(page, 0) && words === undefined && (from === undefined || index(from, 1))
      && (lines === undefined || isIntegerInRange(lines, 1, TEXT_LINES_MAX))) {
    return { view, page, from: from ?? 1, lines: lines ?? TEXT_LINES_DEFAULT };
  }
  if (view === 'search' && from === undefined && lines === undefined && (page === undefined || index(page, 0))
      && validWords(words)) return { view, page, words };
  return undefined;
}

function usedCalls(run: string, file: string): number {
  const saved = readRunJson(run, file);
  const used = saved === undefined ? 0 : saved;
  if (!index(used, 0)) throw new Error('invalid research evidence count');
  return used;
}

const callLimit = ({ evidenceCallLimit }: EvidenceOptions): number =>
  isIntegerInRange(evidenceCallLimit, 0, CALL_LIMIT) ? evidenceCallLimit : CALL_LIMIT;

// A page's source entry: its frontmatter, and its body when that holds enough text to read.
type PageSource = { body: string | undefined; data: Record<string, unknown> };
const pageSource = ({ body, data }: { body: string; data: Record<string, unknown> }): PageSource =>
  ({ body: bodyText(body).length >= MIN_BODY_CHARS ? body : undefined, data });

function storedSource(vault: string, row: FinalRow): PageSource | undefined {
  if (row.status === 'failed') return;
  const folder = join(vault, TYPE_FOLDER.source);
  const path = join(folder, row.sourceId + '.md');
  try {
    assertInsideWorkspaceFolder(vault, folder, path, { regular: true });
    const entry = readEntry(path, { vaultPath: vault });
    if (entry.data.type === 'source') return pageSource(entry);
  } catch (error) {
    if (!(isRecord(error) && error.entryCode === 'ENTRY_PARSE') && !NO_READABLE_ENTRY.has(errorCode(error) ?? '')) throw error;
  }
  return undefined;
}

// Where the views take a page's source entry, its saved quotes and the judge's added quotes from. A version-1 run
// and the judge read the vault and the run folder as they are; the reviewer of a version-2 run reads them through
// the candidate's binding (spec 58 part one, plan step 5).
type Evidence = {
  source: (row: FinalRow) => PageSource | undefined;
  quotes: (page: ResearchPage, row: FinalRow) => readonly unknown[] | undefined;
  added: (page: number) => Item[];
};
const CHANGED = Symbol('bound evidence changed');

function listItem(evidence: Evidence, page: ResearchPage, row: FinalRow, reviewing: boolean, bases: readonly string[]) {
  const entry = evidence.source(row);
  const base = {
    i: page.i, title: cleanHiddenCharacters(page.title), url: cleanHiddenCharacters(page.url),
    status: row.status, claims: page.claims.length, quotesFound: row.quotesFound, text: entry?.body !== undefined,
  };
  if (row.status === 'failed') return { ...base, code: row.code };
  // The source entry's value as it is now: for a reused source the entry's own, for a newly captured page the value its reader handed in.
  // The candidate does not bind it (spec 59 D4).
  const basis = entry?.data.authority_basis;
  const source = { authorityBasis: typeof basis === 'string' && bases.includes(basis) ? basis : 'unknown', ...(reviewing ? { sourceId: row.sourceId } : {}) };
  if (row.status === 'same-document') return { ...base, ...source, sameAs: row.sameAs };
  return { ...base, ...source, fill: row.fill };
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

function searchTerms(words: string[]): RegExp[] {
  return words.map(word => new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu'));
}

function search(evidence: Evidence, rows: FinalRow[], page: number | undefined, words: string[]): string {
  const hits: Item[] = [];
  const seen = new Set<string>();
  const terms = searchTerms(words);
  for (const row of page === undefined ? rows : rows.slice(page, page + 1)) {
    if (row.status === 'failed' || seen.has(row.sourceId)) continue;
    seen.add(row.sourceId);
    const lines = evidence.source(row)?.body?.split('\n') ?? [];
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

function fileView(text: string, from: number, limit: number, header: Item): string {
  const lines = fileLines(text);
  const end = Math.min(from + limit, lines.length + 1);
  return paginate(from, end, lines.length + 1, line => {
    const text = cleanHiddenCharacters(lines[line - 1] ?? '');
    const prefix = clipped(text, FILE_LINE_MAX);
    return prefix === text ? { n: line, text } : { n: line, text: prefix, cut: true };
  },
    (items, next) => ({ ...header, from, lines: items, total: lines.length, next }));
}

function otherEntry(vault: string, path: string) {
  try {
    assertInsideVault(vault, path);
    if (!statSync(path).isFile()) return;
    const entry = readEntry(path, { vaultPath: vault, includeRaw: true });
    if (typeof entry.data.title !== 'string' || typeof entry.data.type !== 'string') return;
    const canonical = realpathSync.native(path);
    return { entry, title: entry.data.title, type: entry.data.type, canonical };
  } catch { return undefined; }
}

function matchingLine(raw: string, body: string, terms: RegExp[]) {
  const lines = fileLines(raw);
  const bodyStart = lines.length - (body === '' ? 0 : fileLines(body).length);
  const candidates: { n: number; line: string }[] = [];
  let titleLine = { n: 1, line: lines[0] ?? '' };
  let inSearchField = false;
  for (const [i, line] of lines.entries()) {
    if (i >= bodyStart) candidates.push({ n: i + 1, line });
    else {
      const field = /^([A-Za-z_][\w]*):/.exec(line)?.[1];
      if (field === 'title') titleLine = { n: i + 1, line };
      if (field !== undefined || line === '---') inSearchField = field === 'title' || field === 'summary';
      if (inSearchField) candidates.push({ n: i + 1, line });
    }
  }
  return candidates.find(({ line }) => terms.every(term => term.test(line)))
    ?? candidates.find(({ line }) => terms.some(term => term.test(line)))
    ?? titleLine;
}

function vaultSearch(run: string, vault: string, words: string[], excluded: Set<string>, round: Round): string {
  const handles = readHandles(run, round);
  const priorCount = handles.length;
  const terms = searchTerms(words);
  const hits: Item[] = [];
  const seen = new Set<string>();
  let more = false;
  for (const path of walkEntries(vault)) {
    const read = otherEntry(vault, path);
    if (!read || seen.has(read.canonical) || excluded.has(read.entry.id) || excluded.has(basename(read.canonical, '.md'))) continue;
    const { entry: { data, body, raw }, title, type } = read;
    const searchable = [title, typeof data.summary === 'string' ? data.summary : '', body].join('\n');
    if (!terms.every(term => term.test(searchable))) continue;
    const match = matchingLine(raw, body, terms);
    const folder = basename(dirname(path));
    const name = basename(path);
    const known = handles.findIndex(row => row.folder === folder && row.name === name);
    const handle = 'e' + (known === -1 ? handles.length + 1 : known + 1);
    const hit = { handle, type, title: clipped(cleanHiddenCharacters(title), TITLE_MAX), n: match.n, text: clipped(cleanHiddenCharacters(match.line), SEARCH_LINE_MAX) };
    if (hits.length === VAULT_HITS_MAX || bytes({ view: 'vault', hits: [...hits, hit], more: false }) > ANSWER_BYTES_MAX) {
      more = true;
      break;
    }
    if (known === -1) handles.push({ folder, name });
    hits.push(hit);
    seen.add(read.canonical);
  }
  if (handles.length > priorCount) replaceRunJson(run, handleFile(round), handles);
  return JSON.stringify({ view: 'vault', hits, more });
}

// The `vault` and `entry` views: entries of the vault other than the run's own, which `excluded` names.
type EvidenceAnswer = { text: string; refusal?: never } | { refusal: EvidenceRefusal; text?: never };

function otherEntries(run: string, vault: string, input: Extract<ReviewInput, { view: 'vault' | 'entry' }>, excluded: Set<string>, round: Round = 1): EvidenceAnswer {
  const { view } = input;
  if (view === 'vault') return { text: vaultSearch(run, vault, input.words, excluded, round) };
  const ordinal = Number(HANDLE.exec(input.handle)?.[1]);
  const handle = readHandles(run, round)[ordinal - 1];
  const read = handle && otherEntry(vault, join(vault, handle.folder, handle.name));
  if (!read || excluded.has(read.entry.id) || excluded.has(basename(read.canonical, '.md'))) return { refusal: 'bad-arguments' };
  return { text: fileView(read.entry.raw, input.from, input.lines, { view, handle: input.handle }) };
}

function reviewEvidence(run: string, vault: string, input: ReviewInput, plan: PlanEntry[], rows: FinalRow[]): EvidenceAnswer {
  const { view } = input;
  const excluded = new Set([...plan.map(entry => entry.id), ...rows.flatMap(row => row.status === 'failed' ? [] : [row.sourceId])]);
  if (input.view === 'vault' || input.view === 'entry') return otherEntries(run, vault, input, excluded);
  const draft = draftEntries(plan);
  if (input.kind === undefined) {
    return { text: paginate(0, draft.length, draft.length, i => {
      const entry = draft[i];
      if (!entry) throw new Error('missing research draft entry');
      const { kind, index } = entry;
      const checked = checkedEntry(vault, entry);
      return checked ? { kind, index, title: cleanHiddenCharacters(checked.title), lines: fileLines(checked.text).length } : { kind, index, code: 'changed' };
    }, (entries, next) => ({ view, entries, next })) };
  }
  const entry = draft.find(row => row.kind === input.kind && row.index === input.index);
  if (!entry) return { refusal: 'bad-arguments' };
  const checked = checkedEntry(vault, entry);
  if (!checked) return { refusal: 'changed' };
  return { text: fileView(checked.text, input.from, input.lines, { view, kind: input.kind, index: input.index }) };
}

type ReviewRead = Exclude<ReturnType<typeof reviewCandidate>, string>;

function candidateTitle(text: string): string {
  const { title } = parseFrontmatter(text).data;
  return cleanHiddenCharacters(typeof title === 'string' ? title : '');
}

// What the correcting judge is shown of the first round (spec 59 D7). The listing gives, in one paging: each entry with
// the first reviewer's decision; each finding with its note; each claim the first judge cut or dropped (any other was
// verified); and the added quotes with the references that name them. The first two are the review; the last two are what
// a correction inherits and may cite. This is the only view that gives the reviewer's note. The calls are counted with
// the correcting judge's others.
function correctionEvidence(checked: Extract<ReturnType<typeof checkRunTicket>, { run: string }>, input: CorrectionInput, options: EvidenceOptions): EvidenceAnswer {
  const { run, vault, runKey, record } = checked;
  const used = usedCalls(run, CORRECTION_COUNT_FILE);
  if (used >= callLimit(options)) return { refusal: 'call-limit' };
  const review = reviewCandidate({ run, vault, runKey, record, now: isoDay(new Date(record.created)) });
  if (typeof review === 'string') return { refusal: review };
  const { candidate, hash, proposal } = review;
  const verdict = storedVerdict(run, candidate, hash);
  if (verdict === undefined) return { refusal: 'not-ready' };
  if (verdict === 'invalid') return { refusal: 'changed' };
  const { view } = input;
  const decisionOf = (kind: EntryKind, index: number) => verdict.decisions.find(row => row.kind === kind && row.index === index)?.decision;
  if (input.kind !== undefined) {
    const { kind, index } = input;
    const entry = candidate.entries.find(row => row.kind === kind && row.index === index);
    if (!entry) return { refusal: 'bad-arguments' };
    replaceRunJson(run, CORRECTION_COUNT_FILE, used + 1);
    return { text: fileView(entry.text, input.from, input.lines, { view, kind, index, decision: decisionOf(kind, index) }) };
  }
  const saved = readRunJson(run, VERDICT_FILE);
  const findings: readonly unknown[] = isPlainObject(saved) && isPlainObject(saved.result) && Array.isArray(saved.result.findings) ? saved.result.findings : [];
  const items: Item[] = [
    ...candidate.entries.map(({ kind, index, text }) => ({ item: 'entry', kind, index, decision: decisionOf(kind, index), title: candidateTitle(text), lines: fileLines(text).length })),
    ...findings.flatMap((row): Item[] => {
      const finding = storedFinding(row);
      if (!finding) return [];
      const { against, ...rest } = finding;
      // An entry of the vault contradicts the line: the judge is told that and is not shown which.
      return [{ item: 'finding', ...rest, ...(against ? { against: 'entry' in against ? 'vault-entry' : against } : {}),
        ...(isPlainObject(row) && typeof row.note === 'string' ? { note: cleanHiddenCharacters(row.note) } : {}) }];
    }),
    ...proposal.claims.filter(claim => claim.verdict !== 'verified').map(claim => ({ item: 'claim', ...claim })),
    ...proposal.added.map(({ page, quote }, i) => ({ item: 'added', ref: `a${i}`, page, quote })),
  ];
  replaceRunJson(run, CORRECTION_COUNT_FILE, used + 1);
  return { text: paginate(input.from, items.length, items.length, i => items[i] ?? {}, (shown, next) => ({ view, items: shown, total: items.length, next })) };
}

// The draft of a version-2 run is its candidate: the entries as they would be written, read from the candidate file
// with no entry in the vault. Every answer carries the candidate's hash, and the listing each entry's planned id. The
// listing of a correction's candidate marks the entries that were kept, which its reviewer reads and does not decide.
function candidateDraft(input: Extract<ReviewInput, { view: 'draft' }>, { candidate, hash }: ReviewRead): EvidenceAnswer & { coverage?: Item } {
  const { view } = input;
  if (input.kind === undefined) {
    const { entries } = candidate;
    return { text: paginate(0, entries.length, entries.length, i => {
      const entry = entries[i];
      if (!entry) throw new Error('missing research candidate entry');
      return { kind: entry.kind, index: entry.index, id: entry.id, title: candidateTitle(entry.text),
        lines: fileLines(entry.text).length, ...(isKept(candidate, entry) ? { kept: true } : {}) };
    }, (items, next) => ({ view, candidate: hash, entries: items, next })) };
  }
  const entry = candidate.entries.find(row => row.kind === input.kind && row.index === input.index);
  if (!entry) return { refusal: 'bad-arguments' };
  const text = fileView(entry.text, input.from, input.lines, { view, kind: input.kind, index: input.index, candidate: hash });
  // What this answer returned whole: the lines that were not shortened, by the line limit or by the answer's size.
  const returned = parseJson(text);
  const lines = isRecord(returned) && Array.isArray(returned.lines) ? Array.from<unknown>(returned.lines) : [];
  const whole = lines.flatMap(line => isRecord(line) && line.cut !== true && typeof line.n === 'number' ? [line.n] : []);
  return { text, coverage: { candidate: hash, kind: input.kind, index: input.index, lines: whole } };
}

// A reviewer's call on a version-2 run. Sources and run files are read through the candidate's binding, and one
// that changed refuses the call. A numbered draft read leaves a coverage record, written after the call is counted;
// when the count or the record cannot be written the call is refused and no answer is returned. The second reviewer
// (spec 59 D7) reads the correction's candidate, with handles and a count of its own, and nothing of the first verdict.
function reviewFirstEvidence(checked: Extract<ReturnType<typeof checkRunTicket>, { run: string }>, input: EvidenceInput | ReviewInput, options: EvidenceOptions): EvidenceAnswer {
  const { run, vault, runKey, record } = checked;
  const round = checked.kind === 'v2' ? CORRECTION_ROUND : 1;
  const counter = round === 1 ? REVIEW_COUNT_FILE : SECOND_REVIEW_COUNT_FILE;
  const review = reviewCandidate({ run, vault, runKey, record, now: isoDay(new Date(record.created)) }, round);
  if (typeof review === 'string') return { refusal: review };
  const used = usedCalls(run, counter);
  if (used >= callLimit(options)) return { refusal: 'call-limit' };
  const { candidate, pages, rows } = review;
  const evidence: Evidence = {
    source(row) {
      if (row.status === 'failed') return undefined;
      const source = boundSource(vault, candidate, row.sourceId);
      if (source === 'changed') throw CHANGED;
      return pageSource(source);
    },
    quotes(page, row) {
      if (row.status === 'failed') return undefined;
      const saved = boundRunFile(run, candidate, quotesFile(page.i));
      if (saved === 'changed' || !Array.isArray(saved.value) || saved.value.length !== page.claims.length) throw CHANGED;
      const results: readonly unknown[] = saved.value;
      return results;
    },
    added: page => review.added.flatMap((quote, index): Item[] => quote.page !== page ? [] : [{
      added: index, quote: cleanHiddenCharacters(quote.quote), found: quote.found,
      ...(quote.found ? { foundIn: quote.foundIn, lines: quote.lines, occurrences: quote.occurrences, context: cleanHiddenCharacters(quote.context ?? '') } : {}),
    }]),
  };
  let answer: EvidenceAnswer & { coverage?: Item };
  try {
    if (input.view === 'draft') answer = candidateDraft(input, review);
    else if (input.view === 'vault' || input.view === 'entry') {
      answer = otherEntries(run, vault, input, new Set([...candidate.entries.map(entry => entry.id), ...candidate.binding.sources.map(source => source.id)]), round);
    } else {
      if (input.page !== undefined && input.page >= pages.length) return { refusal: 'bad-arguments' };
      // The page view gives saved quotes and reads no body: the page's source is checked here, as the other views check it.
      const row = input.view === 'page' ? rows[input.page] : undefined;
      if (row) evidence.source(row);
      answer = oldEvidence(evidence, input, pages, rows, true);
    }
  } catch (error) {
    if (error === CHANGED) return { refusal: 'changed' };
    throw error;
  }
  if (answer.refusal !== undefined || answer.text === undefined) return { refusal: answer.refusal ?? 'error' };
  try {
    replaceRunJson(run, counter, used + 1);
    // The record is renamed into place, so one that can be read is the record of an answer that was built.
    if (answer.coverage) replaceRunJson(run, `coverage-${randomUUID()}.json`, answer.coverage);
  } catch { return { refusal: 'error' }; }
  return { text: answer.text };
}

export function readEvidence(ticket: string, args: Record<string, unknown>, options: EvidenceOptions = {}): EvidenceAnswer {
  const input = readArguments(args);
  if (!input) return { refusal: 'bad-arguments' };
  const checked = checkRunTicket(ticket, 'read_evidence', options);
  if (checked.reason !== undefined) return { refusal: checked.reason };
  const { run, record, vault } = checked;
  const correcting = checked.kind === 'j2';
  if (input.view === 'correction') return correcting ? correctionEvidence(checked, input, options) : { refusal: 'bad-arguments' };
  const reviewing = checked.kind === 'v' || checked.kind === 'v2';
  const newView = input.view === 'draft' || input.view === 'vault' || input.view === 'entry';
  if (newView && !reviewing) return { refusal: 'bad-arguments' };
  if (reviewing && isReviewFirst(record.schemaVersion)) return reviewFirstEvidence(checked, input, options);
  const entries = reviewing ? completePlan(run)?.entries : [];
  if (!entries) return { refusal: 'not-ready' };
  const counter = reviewing ? REVIEW_COUNT_FILE : correcting ? CORRECTION_COUNT_FILE : EVIDENCE_COUNT_FILE;
  const used = usedCalls(run, counter);
  if (used >= callLimit(options)) return { refusal: 'call-limit' };
  const finished = readFinishedResearch(run, readResearchSlots(run, record));
  // The evidence refusals include `expired`, `not-ready`, `call-limit`.
  if (!finished?.finishedRows) return { refusal: 'not-ready' };
  const { pages, finishedRows: rows } = finished;
  if (newView) {
    const answer = reviewEvidence(run, vault, input, entries, rows);
    if (answer.refusal === undefined) replaceRunJson(run, counter, used + 1);
    return answer;
  }
  if (input.page !== undefined && input.page >= pages.length) return { refusal: 'bad-arguments' };
  // Overlapping calls can lose counts. No writer lock or run lease is taken.
  if (!reviewing) replaceRunJson(run, counter, used + 1);

  const evidence: Evidence = { source: row => storedSource(vault, row), quotes: (page, row) => readPageQuotes(run, page, row), added: () => [] };
  const answer = oldEvidence(evidence, input, pages, rows, reviewing);
  if (reviewing && answer.refusal === undefined) replaceRunJson(run, counter, used + 1);
  return answer;
}

function oldEvidence(evidence: Evidence, input: EvidenceInput, pages: ResearchPage[], rows: FinalRow[], reviewing: boolean): EvidenceAnswer {
  const { view } = input;
  if (view === 'list') {
    const bases = loadSchema(PLUGIN_ROOT).taxonomy.authority_basis;
    return { text: paginate(input.from, pages.length, pages.length, i => {
      const page = pages[i];
      const row = rows[i];
      if (!page || !row) throw new Error('missing research evidence page');
      return listItem(evidence, page, row, reviewing, bases);
    },
      (items, next) => ({ view, pages: items, total: pages.length, next })) };
  }
  if (view === 'search') return { text: search(evidence, rows, input.page, input.words) };

  const i = input.page;
  const { from } = input;
  const row = rows[i];
  const page = pages[i];
  if (!row || !page) throw new Error('missing research evidence page');
  if (view === 'page') {
    // The judge's added quotes on the page follow the reader's claims, in the same paging.
    const claims = page.claims.length;
    const added = evidence.added(i);
    const total = claims + added.length;
    const saved = from < claims ? evidence.quotes(page, row) : undefined;
    return { text: paginate(from, total, total, at => at < claims ? pageClaim(page, saved, at) : added[at - claims] ?? {},
      (items, next) => ({ view, i, claims: items, total, next })) };
  }
  if (row.status === 'failed') return { refusal: 'no-source' };
  const body = evidence.source(row)?.body;
  if (body === undefined) return { refusal: 'no-text' };
  const lines = body.split('\n');
  const end = Math.min(from + input.lines, lines.length + 1);
  return { text: paginate(from, end, lines.length + 1, line => ({ n: line, text: clipped(cleanHiddenCharacters(lines[line - 1] ?? ''), TEXT_LINE_MAX) }),
    (items, next) => ({ view, i, from, lines: items, total: lines.length, next })) };
}
