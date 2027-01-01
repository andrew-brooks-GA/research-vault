// Extract citations from a markdown document so a consumer repo can be checked
// against the vault. Two citation forms: external URLs (bare or inside a markdown
// link) and date-prefixed vault ids (the filename-is-id convention, e.g. in an
// Obsidian [[wikilink]] or inline). URLs and ids inside fenced code blocks and inline
// code spans are examples, not citations.
// Classify citations against the manifest's entries (checkCitations).
// Stdlib-only, no parsing dependency.
import { compareText } from './ordering.ts';
import type { EvidenceFileType } from './gate-contract.ts';
import { isHostWithin } from './blocklist.ts';
import { normalizeUrl, normalizeUrlSafe } from './ids.ts';
import { staleness, supersededReason } from './stale.ts';

type Citation = { type: 'url' | 'id'; value: string };
type CitationEntry = Parameters<typeof staleness>[0] & {
  id: string;
  source_url?: unknown;
  status?: unknown;
  superseded_by?: unknown;
  excerpt_of?: string | undefined;
};
type CoveredRow = Citation & { id: string; volatility: unknown } & (
  { status: 'ok'; unverified?: true } | { status: 'stale'; reason?: string }
);
type CoveredRowWithCandidates = CoveredRow & { candidates: string[] };
type UncoveredRow = Citation & { status: 'uncovered' };
type CitationRow = CoveredRow | CoveredRowWithCandidates | UncoveredRow;

// URLs stop at whitespace, closing paren/bracket/angle, and quotes — so the URL
// inside [label](url) is captured cleanly. Trailing sentence punctuation and a stray
// closing backtick are trimmed.
const URL_RE = /https?:\/\/[^\s)<>\]"']+/g;
// A vault id is `<YYYY-MM-DD>-<slug>` with a lowercase-alnum, hyphen-separated slug.
export const ID_RE: RegExp = /\b\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\b/g;

// An inline code span: a run of backticks, content, and the same run again, on one line.
export const SPAN_RE: RegExp = /(?<!`)(?<ticks>`+)(?!`)([^\n]*?[^`\n])\k<ticks>(?!`)/g;
// Fence lines are delimited only by LF. Capture the marker separately from its info string.
const FENCE_START = / {0,3}(?:(?<backticks>`{3,})(?!`)[^`\n]*|(?<tildes>~{3,})[^\n]*)(?![^\n])/;
const FENCE_END = / {0,3}(?<closing>`{3,}|~{3,})[^\S\n]*(?![^\n])/;
const FENCE_OPEN = new RegExp(`^${FENCE_START.source}`);
const FENCE_CLOSE = new RegExp(`^${FENCE_END.source}`);
const AFTER_LF_OR_START = /(?<![^\n])/;
// HTML code: a lesson's commands and output live in <pre> and <code> elements.
export const HTML_CODE_RE = /<(?<tag>pre|code)\b[^>]*>[\s\S]*?<\/\k<tag>\s*>/gi;
// A markdown image is a picture (a badge, a figure), not a citation of its URL; it is dropped, not skipped.
const IMAGE_RE = /!\[[^\]\n]*\]\([^)\s]+(?:\s+"[^"]*")?\)/g;
const COMMENT_RE = /<!--[\s\S]*?(?:-->|(?![\s\S]))/;

export function openingFence(line: string): string | undefined {
  const marks = FENCE_OPEN.exec(line)?.groups;
  return marks?.backticks ?? marks?.tildes;
}

export function closesFence(line: string, fence: string): boolean {
  return FENCE_CLOSE.exec(line)?.groups?.closing?.startsWith(fence) ?? false;
}

function trimTrailing(url: string) {
  return url.replace(/[.,;:`]+$/, '');
}

// The legacy citation order is HTML code, fenced lines, then spans in the remaining prose.
function splitCode(text: string) {
  const prose: string[] = [];
  const code: string[] = [];
  text = text.replace(HTML_CODE_RE, element => { code.push(element); return ' '; }).replace(IMAGE_RE, ' ');
  let fence: string | undefined;
  for (const line of text.split('\n')) {
    if (fence !== undefined) {
      code.push(line);
      prose.push('');
      if (closesFence(line, fence)) fence = undefined;
    } else {
      fence = openingFence(line);
      if (fence !== undefined) code.push(line);
      prose.push(fence === undefined ? line : '');
    }
  }
  const rest = prose.join('\n').replace(SPAN_RE, span => { code.push(span); return ' '; });
  return { prose: rest, code: code.join('\n') };
}

function fenceEnd(text: string, marks: string, after: number): number {
  const closer = new RegExp(AFTER_LF_OR_START.source + FENCE_END.source, 'g');
  closer.lastIndex = after;
  for (let match = closer.exec(text); match; match = closer.exec(text)) {
    if (match.groups?.closing?.startsWith(marks)) return closer.lastIndex;
  }
  return text.length;
}

export function maskCodeAndComments(text: string): string {
  const inline = [HTML_CODE_RE, SPAN_RE, IMAGE_RE, COMMENT_RE].map(part => part.source);
  const masks = new RegExp([AFTER_LF_OR_START.source + FENCE_START.source, ...inline].join('|'), 'gi');
  const prose: string[] = [];
  let end = 0;
  for (let match = masks.exec(text); match; match = masks.exec(text)) {
    prose.push(text.slice(end, match.index));
    const fence = match.groups?.backticks ?? match.groups?.tildes;
    if (fence !== undefined) masks.lastIndex = fenceEnd(text, fence, masks.lastIndex);
    end = masks.lastIndex;
    prose.push(text.slice(match.index, end).replace(/[^\r\n]+/g, ' '));
  }
  prose.push(text.slice(end));
  return prose.join('');
}

export function hasProseLine(text: string, line: string): boolean {
  return splitCode(text).prose.split('\n').includes(line);
}

type EvidenceFileDeclaration = { type: EvidenceFileType; path: string } | { invalid: string };
// A line outside code that names a file of the repository. The whole line is taken out before the rest is read, since
// the path can hold an id, a code span or an image. What looks like such a line and is none is reported.
const EVIDENCE_FILE_CANDIDATE = /^[ \t]*<!--[ \t]*evidence-file[^\n]*$/gim;
const EVIDENCE_FILE = /^<!--\s*evidence-file:\s*(source|snippet|experiment)\s+(\S[^\n]*)$/;
const EVIDENCE_FILE_END = '-->';
const EVIDENCE_FILE_PLACE = /^\0evidence-file (\d+)\0$/;

function readEvidenceFileLine(line: string): EvidenceFileDeclaration {
  const trimmed = line.trim();
  const end = trimmed.length - EVIDENCE_FILE_END.length;
  if (!trimmed.endsWith(EVIDENCE_FILE_END) || trimmed.indexOf(EVIDENCE_FILE_END) !== end) return { invalid: trimmed };
  const [, word, path] = EVIDENCE_FILE.exec(trimmed.slice(0, end).trimEnd()) ?? [];
  const type = (['source', 'snippet', 'experiment'] satisfies EvidenceFileType[]).find(known => known === word);
  return type && path ? { type, path } : { invalid: trimmed };
}

function splitText(text: string) {
  const candidates: string[] = [];
  const marked = text.replace(EVIDENCE_FILE_CANDIDATE, line => `\0evidence-file ${candidates.push(line) - 1}\0`);
  const { prose, code } = splitCode(marked);
  if (!candidates.length && !/<!--\s*evidence-file/i.test(prose)) return { prose, code, declarations: [] };
  const found = new Map<string, EvidenceFileDeclaration>();
  const kept = prose.split('\n').map(line => {
    const index = EVIDENCE_FILE_PLACE.exec(line)?.[1];
    const candidate = index === undefined ? undefined : candidates[Number(index)];
    if (candidate === undefined && !/<!--\s*evidence-file/i.test(line)) return line;
    const declaration = candidate === undefined ? { invalid: line.trim() } : readEvidenceFileLine(candidate);
    found.set(JSON.stringify(declaration), declaration);
    return candidate === undefined ? line : '';
  });
  return { prose: kept.join('\n'), code: code.replace(/\0evidence-file (\d+)\0/g, (_, index) => candidates[Number(index)] ?? ''), declarations: [...found.values()] };
}

export function evidenceFileDeclarations(text: string): EvidenceFileDeclaration[] {
  return /<!--\s*evidence-file/i.test(text) ? splitText(text).declarations : [];
}

function extractAll(text: string) {
  const seen = new Set<string>();
  const out: Citation[] = [];
  const push = (type: Citation['type'], value: string) => {
    const key = `${type} ${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ type, value });
  };
  for (const urlMatch of text.matchAll(URL_RE)) push('url', trimTrailing(urlMatch[0]));
  for (const idMatch of text.matchAll(ID_RE)) push('id', idMatch[0]);
  return out;
}

// citations: found in prose. skipped: found only inside code, so a caller can surface them.
export function extractCitationsDetailed(text: string): { citations: Citation[]; skipped: Citation[] } {
  const { prose, code } = splitText(text);
  const citations = extractAll(prose);
  const cited = new Set(citations.map((proseCitation: Citation) => `${proseCitation.type} ${proseCitation.value}`));
  const skipped = extractAll(code).filter((codeCitation: Citation) => !cited.has(`${codeCitation.type} ${codeCitation.value}`));
  return { citations, skipped };
}

export function extractCitations(text: string): Citation[] {
  return extractCitationsDetailed(text).citations;
}

// Pure: classify each citation as ok | stale | uncovered against the manifest entries. A superseded
// entry is stale for prose as it is for code (spec 15 D3), with its replacement as the reason.
// An ok row whose source lacks an independent confirmation carries `unverified: true`.
// For an excerpt, the source is its parent.
// A URL is keyed as capture keys it (normalizeUrl; the manifest stores source_url normalized). Its
// candidates are its entries that are not superseded, or all of them when every one is; the row is the
// best candidate's (ok before stale, then the latest id), and two or more active candidates are listed
// in `candidates`: reported, never failed. The exception is explicit: where the draft (`selecting`, its citations when
// `citations` are those of a part of it) names an excerpt of the entry at that URL by id, the URL is the excerpt's.
type CitationWork = (items: number) => void;

export function citationIndex<Entry extends CitationEntry>(entries: readonly Entry[]) {
  const order = new Map(entries.map((entry, index) => [entry, index]));
  const byUrl = new Map<unknown, Entry[]>();
  const byId = new Map<string, Entry>();
  const excerpts = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (entry.source_url) {
      const candidates = byUrl.get(entry.source_url);
      if (candidates) candidates.push(entry);
      else byUrl.set(entry.source_url, [entry]);
    }
    if (entry.excerpt_of) {
      const matches = excerpts.get(entry.id);
      if (matches) matches.push(entry);
      else excerpts.set(entry.id, [entry]);
    }
    byId.set(entry.id, entry);
  }

  // Select excerpts once per draft. Match against the source's URL, which
  // need not be the URL stored on the excerpt itself.
  const excerptUrls = new Map<string, Set<unknown>>();
  if (excerpts.size) for (const [url, candidates] of byUrl) {
    for (const { id } of candidates) {
      const urls = excerptUrls.get(id);
      if (urls) urls.add(url);
      else excerptUrls.set(id, new Set([url]));
    }
  }
  return {
    byId,
    select(citations: readonly Citation[]) {
      const bySourceUrl = new Map<unknown, Entry[]>();
      if (excerpts.size) for (const id of citedIds(citations)) {
        for (const entry of excerpts.get(id) ?? []) {
          for (const url of excerptUrls.get(entry.excerpt_of ?? '') ?? []) {
            const candidates = bySourceUrl.get(url);
            if (candidates) candidates.push(entry);
            else bySourceUrl.set(url, [entry]);
          }
        }
      }
      for (const candidates of bySourceUrl.values()) candidates.sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
      return { byId, byUrl, bySourceUrl };
    },
  };
}

function citedIds(citations: readonly Citation[]) {
  return new Set(citations.flatMap(({ type, value }) => type === 'id' ? [value] : []));
}

export function checkCitations(citations: readonly Citation[], entries: readonly CitationEntry[], schema: Parameters<typeof staleness>[1], now: string | number | Date, unverified: ReadonlySet<string> = new Set<string>()): CitationRow[] {
  return checkIndexedCitations(citations, citationIndex(entries).select(citations), schema, now, unverified);
}

export function checkProse(text: string, entries: readonly CitationEntry[], schema: Parameters<typeof staleness>[1], now: string | number | Date, unverified: ReadonlySet<string>) {
  const { citations, skipped } = extractCitationsDetailed(text);
  return { rows: checkCitations(citations, entries, schema, now, unverified), skipped };
}

export function checkIndexedCitations(citations: readonly Citation[], { byId, byUrl, bySourceUrl }: ReturnType<ReturnType<typeof citationIndex>['select']>,
  schema: Parameters<typeof staleness>[1], now: string | number | Date, unverified: ReadonlySet<string> = new Set<string>(), charge?: CitationWork,
): CitationRow[] {
  charge?.(citations.length);
  const cited = bySourceUrl.size ? citedIds(citations) : new Set<string>();
  const day = new Date(now);
  const rowFor = (citation: Citation, entry: CitationEntry): CoveredRow => {
    const row: CoveredRow = { type: citation.type, value: citation.value, status: 'ok', id: entry.id, volatility: entry.volatility };
    if (entry.status === 'superseded') return { ...row, status: 'stale', reason: supersededReason(entry) };
    if (entry.excerpt_problem) return { ...row, status: 'stale', reason: entry.excerpt_problem };
    if (staleness(entry, schema, day)) return { ...row, status: 'stale' };
    return unverified.has(entry.excerpt_of ?? entry.id) ? { ...row, unverified: true } : row;
  };
  return citations.map((citation: Citation): CitationRow => {
    if (citation.type !== 'url') {
      const entry = byId.get(citation.value);
      return entry ? rowFor(citation, entry) : { type: citation.type, value: citation.value, status: 'uncovered' };
    }
    let norm = null;
    try { norm = normalizeUrl(citation.value); } catch { norm = null; }
    const whole = (norm && byUrl.get(norm)) || [];
    const cut = (norm && bySourceUrl.get(norm)) || [];
    charge?.(whole.length + cut.length);
    // Of several excerpts, those cited with the URL come before one that another part of the draft names.
    const beside = cut.filter((entry: CitationEntry) => cited.has(entry.id));
    const all = beside.length ? beside : cut.length ? cut : whole;
    if (!all.length) return { type: citation.type, value: citation.value, status: 'uncovered' };
    const active = all.filter((candidate: CitationEntry) => candidate.status !== 'superseded');
    const rows = (active.length ? active : all).sort((left: CitationEntry, right: CitationEntry) => {
      charge?.(1);
      return compareText(left.id, right.id);
    }).map((rankedEntry: CitationEntry) => rowFor(citation, rankedEntry));
    const best = rows.reduceRight((best: CoveredRow, row: CoveredRow) => best.status !== 'ok' && row.status === 'ok' ? row : best);
    return active.length > 1 && !cut.length ? { ...best, candidates: rows.map((coveredRow: CoveredRow) => coveredRow.id) } : best;
  });
}

// The page an address names: normalized as capture does, without the part after #.
function pageOf(address: unknown): unknown {
  return typeof address === 'string' ? normalizeUrlSafe(address.replace(/#.*/s, '')) : address;
}

// The addresses in the prose of a text whose host is listed and whose page no source records.
export function unrecordedAddresses(text: string, recorded: Iterable<unknown>, hosts: readonly string[]): string[] {
  const pages = new Set(Array.from(recorded, pageOf));
  return extractCitations(text).flatMap(({ type, value }) => {
    const host = type === 'url' ? URL.parse(value)?.hostname : undefined;
    return host !== undefined && !pages.has(pageOf(value)) && hosts.some(listed => isHostWithin(host, listed)) ? [value] : [];
  });
}
