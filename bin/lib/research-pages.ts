import { FLOATING } from './fill.ts';
import { entryIdOrNull } from './ids.ts';
import { readSlot, runJsonReader } from './research-run.ts';
import type { checkResult, RunJsonReader } from './research-run.ts';
import { FETCH_CAUSES } from './research-contract.ts';
import type { FetchCause } from './research-contract.ts';
import { isRecord } from './unknowns.ts';

type HandIn = NonNullable<ReturnType<typeof checkResult>['result']>;
type ReaderPage = HandIn['pages'][number];
type Page = ReaderPage & { maybeSameAs?: number };
const MERGED_CLAIMS_MAX = 16;
// The workflow's expression uses ASCII case folding (i without u).
const FLOATING_PATH = new RegExp(`/(${[...FLOATING].join('|')})(/|$)`, 'i');

const pathOf = (url: string) => url.replace(/[?#].*$/, '').replace(/^[a-z]+:\/\/[^/]*/i, '');
function stem(url: string): string {
  const path = pathOf(url);
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end--;
  if (end === 0) return '';
  const start = path.lastIndexOf('/', end - 1) + 1;
  return path.slice(start, end).replace(/\.[a-z0-9]+$/i, '').toLowerCase();
}
const host = (url: string) => /^(?:[a-z]+:\/\/)?([^/?#]*)/i.exec(url)?.[1]?.toLowerCase();

export function repairResearchPage(page: ReaderPage): ReaderPage {
  const url = page.url.replace(/^http:\/\/(?=[^/?#:]*([/?#]|$))/i, 'https://');
  const { subjectVersion, ...fields } = page;
  const path = url.replace(/[?#].*$/, '').replace(/^https:\/\/[^/]*/i, '');
  const floating = FLOATING_PATH.test(path);
  return { ...fields, url, ...(subjectVersion !== undefined && !floating ? { subjectVersion } : {}) };
}

export function researchPages(handIns: readonly HandIn[]) {
  const byUrl = new Map<string, Page>();
  for (const handIn of handIns) for (const original of handIn.pages) {
    const page = repairResearchPage(original);
    const seen = byUrl.get(page.url);
    if (seen) seen.claims.push(...page.claims.slice(0, MERGED_CLAIMS_MAX - seen.claims.length));
    else byUrl.set(page.url, { ...page, claims: page.claims.slice(0, MERGED_CLAIMS_MAX) });
  }
  type Candidate = { i: number; host: string | undefined };
  // Only unmarked pages can be candidates. The first two distinct hosts suffice
  // to find the earliest candidate on a host other than the current page's.
  const candidates = new Map<string, [Candidate, Candidate?]>();
  let nextClaim = 0;
  return [...byUrl.values()].map((page, i) => {
    const name = stem(page.url);
    const hostname = host(page.url);
    if (name && name !== 'index' && name !== 'readme') {
      const key = JSON.stringify([name, page.subjectVersion || '']);
      const earlier = candidates.get(key);
      if (!earlier) candidates.set(key, [{ i, host: hostname }]);
      else {
        const different = earlier[0].host === hostname ? earlier[1] : earlier[0];
        if (page.claims.length && different) page.maybeSameAs = different.i;
        else if (different && !earlier[1]) earlier[1] = { i, host: hostname };
      }
    }
    return { ...page, i, claims: page.claims.map(claim => ({ ...claim, n: nextClaim++ })) };
  });
}

export type ResearchPage = ReturnType<typeof researchPages>[number];

export const FAILURES = Object.freeze({
  'policy-refused': true, 'invalid-address': true, blocked: true, 'invalid-value': true,
  'id-taken': true, ambiguous: true, 'error': true,
});
export const FILLS = Object.freeze({
  filled: true, 'kept': true, 'not-stored': true, 'other-address': true, refused: true, 'version-floating': true,
  unreachable: true, 'no-text': true, 'too-large': true, 'policy-refused': true, budget: true,
});
export type FailureCode = keyof typeof FAILURES;
export type FillCode = keyof typeof FILLS;
export const SOURCE_STATUSES: readonly ['captured', 'reused'] = ['captured', 'reused'];
export const PAGE_STATUSES = [...SOURCE_STATUSES, 'same-document', 'failed', 'pending'];
export type Source = { status: typeof SOURCE_STATUSES[number]; sourceId: string };
export type QuoteCounts = { quotesChecked: number; quotesFound: number };
export type FinalRow = { i: number } & QuoteCounts & (
  | { status: 'failed'; code: FailureCode }
  | (({ status: 'same-document'; sameAs: number; sourceId: string } | (Source & { fill: FillCode })) & { cause?: FetchCause })
);
const id = (input: unknown): input is string => entryIdOrNull(input) !== null;
const count = (input: unknown): input is number => typeof input === 'number' && Number.isSafeInteger(input) && input >= 0;
export const sourceStatus = (input: unknown): input is Source['status'] => SOURCE_STATUSES.some(status => status === input);
export const fillCode = (input: unknown): input is FillCode => typeof input === 'string' && Object.hasOwn(FILLS, input);
export const isFetchCause = (input: unknown): input is FetchCause => FETCH_CAUSES.some(cause => cause === input);
const failureCode = (input: unknown): input is FailureCode => typeof input === 'string' && Object.hasOwn(FAILURES, input);
export const pageFile = (i: number) => `page-${i}.json`; // page-<i>.json
export const quotesFile = (i: number) => `quotes-${i}.json`; // quotes-<i>.json

export function readPageRow(run: string, i: number, read: RunJsonReader = runJsonReader(run)): FinalRow | undefined {
  const row = read(pageFile(i));
  if (row === undefined) return;
  if (isRecord(row) && row.i === i && count(row.quotesChecked) && count(row.quotesFound)) {
    const base = { i, quotesChecked: row.quotesChecked, quotesFound: row.quotesFound };
    const { status, sourceId, fill, code, sameAs, cause } = row;
    if (status === 'failed' && failureCode(code)) return { ...base, status, code };
    const source = { ...base, ...(isFetchCause(cause) ? { cause } : {}) };
    if (status === 'same-document' && count(sameAs) && sameAs < i && id(sourceId)) return { ...source, status, sameAs, sourceId };
    if (sourceStatus(status) && id(sourceId) && fillCode(fill)) return { ...source, status, sourceId, fill };
  }
  throw new Error('invalid research page row');
}

export function readResearchSlots(run: string, record: { slots: readonly unknown[] }, read?: RunJsonReader) {
  return record.slots.map((_, i) => readSlot(run, i + 1, read));
}

export function pagesFor(slots: ReturnType<typeof readResearchSlots>) {
  return researchPages(slots.flatMap(slot => slot?.result ? [slot.result] : []));
}

export function rowsFor(run: string, pages: ResearchPage[], read?: RunJsonReader) {
  return pages.map(({ i }) => readPageRow(run, i, read));
}

export function finished(rows: (FinalRow | undefined)[]): rows is FinalRow[] {
  return rows.every(row => row !== undefined);
}

export function readFinishedResearch(run: string, slots: ReturnType<typeof readResearchSlots>, read?: RunJsonReader) {
  if (slots.some(slot => !slot)) return;
  const pages = pagesFor(slots);
  const rows = rowsFor(run, pages, read);
  return { pages, rows, finishedRows: finished(rows) ? rows : undefined };
}
