import { FLOATING } from './fill.ts';
import type { checkResult } from './research-run.ts';

type HandIn = NonNullable<ReturnType<typeof checkResult>['result']>;
type ReaderPage = HandIn['pages'][number];
type Page = ReaderPage & { maybeSameAs?: number };
const MERGED_CLAIMS_MAX = 16;
// The workflow's expression uses ASCII case folding (i without u).
const FLOATING_PATH = new RegExp(`/(${[...FLOATING].join('|')})(/|$)`, 'i');

const pathOf = (url: string) => url.replace(/[?#].*$/, '').replace(/^[a-z]+:\/\/[^/]*/i, '');
const stem = (url: string) => (pathOf(url).replace(/\/+$/, '').split('/').at(-1) ?? '').replace(/\.[a-z0-9]+$/i, '').toLowerCase();
const host = (url: string) => url.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0]?.toLowerCase();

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
  const pages = [...byUrl.values()];
  let nextClaim = 0;
  return pages.map((page, i) => {
    const name = stem(page.url);
    if (page.claims.length && name && name !== 'index' && name !== 'readme') {
      const earlier = pages.findIndex((other, j) => j < i && other.maybeSameAs === undefined
        && stem(other.url) === name && host(other.url) !== host(page.url)
        && (other.subjectVersion || '') === (page.subjectVersion || ''));
      if (earlier >= 0) page.maybeSameAs = earlier;
    }
    return { ...page, i, claims: page.claims.map(claim => ({ ...claim, n: nextClaim++ })) };
  });
}

export type ResearchPage = ReturnType<typeof researchPages>[number];
