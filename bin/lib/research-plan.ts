// The Codex host payload includes bin/lib/research-plan.ts.
import { extractCitations } from './citations.ts';
import { makeId } from './ids.ts';
import type { Proposal, ProposalSources } from './research-proposal.ts';
import { isSafeListValue } from './research-run.ts';
import type { RunJsonReader } from './research-run.ts';
import { quotesFile } from './research-pages.ts';
import { isRecord } from './unknowns.ts';
import { fencedBlock as buildFence, literalMarkdown } from './stored-body.ts';

export const PLAN_BY_ID = 'research-orchestrate';
const TOPICS_MAX = 8; // at most 8 topics
export const QUOTE_SOURCE = 'Source: '; // Source: <source ID> (fixture: Source: 2025-12-01-first-source)
const FENCE_ENDINGS = /[\u2028\u2029]/g;

type Block = Proposal['notes'][number]['blocks'][number];
type Quote = { sourceId: string; quote: string; claim?: string };
export type SourceTags = { domain?: readonly unknown[] | '' | undefined; topics?: readonly unknown[] | '' | undefined };
type EntryKind = 'question' | 'note' | 'synthesis';
type Base = { title: string; body: string; domain: string[] | string; topics: string[]; byId: string };
type Spec = Base & (
  { type: 'question'; question: string; state: 'open'; related: string[] } |
  { type: 'note'; summary: string; confidence: string; sources: string[] } |
  { type: 'synthesis'; summary: string; confidence: string; synthesisBasis: string; question: string; contributingIds: string[] }
);
type PlanEntry = { spec: Spec; index: number };
export type BuiltPlan = { items: PlanEntry[]; mismatches: { kind: EntryKind; index: number; code: 'citation-mismatch' }[];
  units: LineUnits };
// For each line of a synthesis's body, from 1, that belongs to a unit: the unit's number. The units are counted from 0
// through the sections in their order: a paragraph, one item of a list, a code block or a quotation is one.
type LineUnits = Map<number, number>;
type BuildInput = {
  now: string; runKey: string; question: string; proposal: Proposal; quotes: ReadonlyMap<string, Quote>;
  sourceTags: (id: string) => SourceTags;
  // Of a synthesis published in part only: its last section, which says what was taken out.
  removed?: string;
};

export function addedSource(finished: ProposalSources, page: number): string {
  const row = finished.finishedRows[page];
  if (!row || row.status === 'failed') throw new Error('missing plan source');
  return row.sourceId;
}

export function planQuotes(proposal: Proposal, finished: ProposalSources, read: RunJsonReader): Map<string, Quote> {
  const quotes = new Map<string, Quote>();
  for (const page of finished.pages) {
    if (page.claims.every(({ n }) => proposal.claims[n]?.verdict === 'dropped')) continue;
    const saved = read(quotesFile(page.i));
    if (!Array.isArray(saved)) throw new Error('missing plan quote evidence');
    const sourceId = addedSource(finished, page.i);
    for (const [index, { n }] of page.claims.entries()) {
      const verdict = proposal.claims[n];
      if (verdict?.verdict === 'dropped') continue;
      const result: unknown = saved[index];
      if (!isRecord(result) || result.found !== true || typeof result.quote !== 'string') throw new Error('missing plan quote');
      const claim = verdict?.verdict === 'cut' && 'claim' in verdict && typeof verdict.claim === 'string' ? verdict.claim : undefined;
      quotes.set(`c${n}`, { sourceId, quote: result.quote, ...(claim === undefined ? {} : { claim }) });
    }
  }
  for (const [index, { page, quote }] of proposal.added.entries()) {
    quotes.set(`a${index}`, { sourceId: addedSource(finished, page), quote });
  }
  return quotes;
}

export { literalMarkdown };

export function fencedBlock(text: string, language: string): string {
  return buildFence(text.replace(FENCE_ENDINGS, '\n'), language);
}

export function citationSetsMatch(scanned: ReadonlySet<string>, written: ReadonlySet<string>): boolean {
  return scanned.size === written.size && [...scanned].every(id => written.has(id));
}

export function planBody(title: string, body: string): string {
  return body ? `# ${title}\n\n${body.trim()}\n` : `# ${title}\n`;
}

function renderBlocks(quotes: BuildInput['quotes']) {
  const sources = new Set<string>();
  function reference(ref: string): Quote {
    const quote = quotes.get(ref);
    if (!quote) throw new Error('missing plan reference');
    sources.add(quote.sourceId);
    return quote;
  }
  function paragraph({ p, refs }: Extract<Block, { p: string }>): string {
    const ids = [...new Set(refs.map(ref => reference(ref).sourceId))];
    return literalMarkdown(p) + (ids.length ? ` (sources: ${ids.join(', ')})` : '');
  }
  // The text of each unit of a block: the items of a list, or the one unit any other block is.
  function block(value: Block): string[] {
    if ('p' in value) return [paragraph(value)];
    if ('list' in value) return value.list.map(item => '- ' + paragraph(item));
    if ('code' in value) return [fencedBlock(value.code, value.language)];
    const { claim, quote, sourceId } = reference(value.quote);
    const wording = claim === undefined ? '' : literalMarkdown(claim) + '\n\n';
    return [`${wording}${fencedBlock(quote, 'text')}\n${QUOTE_SOURCE}${sourceId}`];
  }
  return { sources, block, blocks: (values: Block[]) => values.map(value => block(value).join('\n')).join('\n\n') };
}

// The sections of a synthesis that hold blocks, and the unit each line belongs to, from one walk over the blocks.
function renderSections(sections: readonly (readonly [heading: string, blocks: Block[]])[], block: ReturnType<typeof renderBlocks>['block']) {
  const lines: string[] = [];
  const units: LineUnits = new Map();
  let unit = 0;
  for (const [heading, blocks] of sections) {
    if (lines.length) lines.push('');
    lines.push(heading);
    for (const value of blocks) {
      lines.push('');
      for (const text of block(value)) {
        for (const line of text.split('\n')) units.set(lines.push(line), unit);
        unit++;
      }
    }
  }
  return { text: lines.join('\n'), units };
}

// A synthesis without the units whose numbers are given, counted as `renderSections` counts them. A list with no item left goes whole.
export function withoutUnits(synthesis: Proposal['synthesis'], units: ReadonlySet<number>): Proposal['synthesis'] {
  let unit = 0;
  const stays = () => !units.has(unit++);
  const left = (blocks: Block[]) => blocks.flatMap((value): Block[] => {
    if (!('list' in value)) return stays() ? [value] : [];
    const list = value.list.filter(stays);
    return list.length ? [{ list }] : [];
  });
  return { ...synthesis, answer: left(synthesis.answer), evidence: left(synthesis.evidence), recommendation: left(synthesis.recommendation) };
}

function tags(ids: Iterable<string>, sourceTags: BuildInput['sourceTags']) {
  const domain = new Set<string>();
  const topics = new Set<string>();
  const collect = (field: unknown, into: Set<string>) => {
    if (Array.isArray(field)) for (const item of field) if (typeof item === 'string' && isSafeListValue(item)) into.add(item);
  };
  for (const id of ids) {
    const source = sourceTags(id);
    collect(source.domain, domain);
    collect(source.topics, topics);
  }
  // Capture's CSV reader filters empty tokens. A comma represents an empty list and bypasses its default domain.
  const keptTopics = [...topics].slice(0, TOPICS_MAX);
  return { domain: domain.size ? [...domain] : ',', topics: keptTopics, byId: PLAN_BY_ID };
}

export function buildResearchPlan({ now, runKey, question, proposal, quotes, sourceTags, removed }: BuildInput): BuiltPlan {
  const items: PlanEntry[] = [];
  const mismatches: BuiltPlan['mismatches'] = [];
  function add(spec: Spec, index: number, ids: Iterable<string>): string {
    const { title, type, body } = spec;
    const id = makeId(now, title);
    const stored = planBody(title, body);
    const citations = extractCitations(stored);
    const scanned = new Set(citations.filter(cite => cite.type === 'id').map(cite => cite.value));
    if (stored.includes(runKey) || citations.some(cite => cite.type === 'url') || !citationSetsMatch(scanned, new Set(ids))) {
      mismatches.push({ kind: type, index, code: 'citation-mismatch' });
    }
    items.push({ spec, index });
    return id;
  }
  const questions = proposal.questions.map((entry, index) => {
    const render = renderBlocks(quotes);
    const body = render.blocks(entry.blocks);
    const related = [...render.sources];
    return add({ type: 'question', title: entry.title, question: entry.question, state: 'open', body, related,
      ...tags(related, sourceTags) }, index, related);
  });
  const notes = proposal.notes.map((entry, index) => {
    const render = renderBlocks(quotes);
    const body = render.blocks(entry.blocks);
    const sources = [...render.sources];
    return add({ type: 'note', title: entry.title, summary: entry.summary, confidence: entry.confidence, sources,
      body, ...tags(sources, sourceTags) }, index, sources);
  });
  const entry = proposal.synthesis;
  function entryId(ids: string[], index: number): string {
    const id = ids[index];
    if (id === undefined) throw new Error('missing plan entry position');
    return id;
  }
  const listed = [...entry.notes.map(index => entryId(notes, index)), ...entry.questions.map(index => entryId(questions, index))];
  const render = renderBlocks(quotes);
  const { text, units } = renderSections([
    ['## Answer', entry.answer],
    ...(entry.evidence.length ? [['## What the pages say', entry.evidence] as const] : []),
    ...(entry.recommendation.length ? [['## Recommendation', entry.recommendation] as const] : []),
  ], render.block);
  // A whole synthesis has the list of entries even when it is empty: runs in flight are compared with these bytes.
  const list = removed === undefined || listed.length ? ['## Entries of this run', listed.map(id => '- ' + id).join('\n')] : [];
  const body = [text, ...list, ...(removed === undefined ? [] : [removed])].join('\n\n');
  const sources = [...render.sources];
  const contributingIds = [...new Set([...listed, ...sources])];
  add({ type: 'synthesis', title: entry.title, summary: entry.summary, confidence: entry.confidence, synthesisBasis: entry.basis,
    question, contributingIds, body, ...tags(sources, sourceTags) }, 0, contributingIds);
  return { items, mismatches, units };
}
