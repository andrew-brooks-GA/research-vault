import { FLOATING } from './fill.ts';
import type { checkResult } from './research-run.ts';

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
