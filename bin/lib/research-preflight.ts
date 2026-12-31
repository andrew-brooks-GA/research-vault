// The Codex host payload includes bin/lib/research-preflight.ts.
import { prepareResearchEntries } from './capture-operation.ts';
import { quoteRefusal, quoteText, storedQuoteFinder } from './quotes.ts';
import { boundReader, candidateEntries, originItems, plainSource, preparationResult, quotesAgree, renderedItems,
  savedTags, sourceIds, sourcesChanged } from './research-candidate.ts';
import type { CandidateRun, ReviewedCandidate } from './research-candidate.ts';
import { ITEM_CODE_TEXTS } from './research-contract.ts';
import type { Refusal } from './research-contract.ts';
import type { Item } from './research-plan-stage.ts';
import { addedSource, buildResearchPlan, planQuotes } from './research-plan.ts';
import { correctedProposal, correctionOrigins } from './research-proposal.ts';
import type { Correction, CorrectionPreflight, Proposal, ProposalEvidence, ProposalPreflight } from './research-proposal.ts';
import type { StoredVerdict } from './research-publication.ts';
import { hasProhibitedFrontmatter } from './research-run.ts';

type CorrectionRound = { first: ReviewedCandidate; verdict: StoredVerdict; correction: Correction };

type Source = NonNullable<ReturnType<typeof plainSource>>;

function readSources(vault: CandidateRun['vault'], ids: readonly string[]): Map<string, Source> | undefined {
  const sources = new Map<string, Source>();
  for (const id of ids) {
    const source = plainSource(vault, id);
    if (!source) return;
    sources.set(id, source);
  }
  return sources;
}

function quoteFaults(added: Proposal['added'], finished: ProposalEvidence['finished'], sources: ReadonlyMap<string, Source>): Item[] {
  const finders = new Map<string, ReturnType<typeof storedQuoteFinder>>();
  return added.flatMap((value, index): Item[] => {
    const id = addedSource(finished, value.page);
    const source = sources.get(id);
    if (!source) throw new Error('missing research quote source');
    if (!finders.has(id)) finders.set(id, storedQuoteFinder(source.body, source.data.captured_via));
    const quote = quoteText(value);
    return quoteRefusal(quote) || !finders.get(id)?.(quote) ? [{ kind: 'added', index, code: 'quote-not-found' }] : [];
  });
}

function faults(ctx: CandidateRun, proposed: Proposal, { finished, read }: ProposalEvidence, round?: CorrectionRound): Item[] {
  if (hasProhibitedFrontmatter(ctx.record.question)) return [];
  try {
    const ids = sourceIds(finished);
    const sources = readSources(ctx.vault, ids);
    if (!sources || !quotesAgree(finished, read) || (round && sourcesChanged(ctx.vault, round.first.sources))) return [];
    const origins = round ? correctionOrigins(round.correction) : [];
    if (round) {
      const items = originItems(origins, round.verdict.decisions);
      if (items.length) return items;
    }
    const proposal = round ? correctedProposal(proposed, round.correction) : proposed;
    const items = quoteFaults(round?.correction.added ?? proposal.added, finished, sources);
    const quotes = planQuotes(proposal, finished, read);
    const sourceTags = round ? savedTags(round.first.sources) : (id: string) => {
      const source = sources.get(id);
      if (!source) throw new Error('missing research source tags');
      return source.data;
    };
    const built = buildResearchPlan({ now: ctx.now, runKey: ctx.runKey, question: ctx.record.question, proposal, quotes, sourceTags });
    items.push(...built.mismatches);
    const specs = built.items.map(item => item.spec);
    const prepared = prepareResearchEntries(ctx.vault, specs, { now: ctx.now });
    if (prepared.errors.length) {
      const result = preparationResult(prepared.errors, specs, ids);
      if (result.status === 'needs-repair') return [];
      items.push(...result.items);
    } else if (round && !items.length) {
      items.push(...renderedItems(candidateEntries(prepared, specs), origins, round.first, round.verdict.findings));
    }
    return items;
  } catch {
    // The plan stage handles faults in the run or its evidence.
    return [];
  }
}

export function distinctItems(items: Item[]): Item[] {
  return [...new Map(items.map(item => [`${item.kind} ${item.index} ${item.code}`, item])).values()];
}

export function proposalFaults(ctx: CandidateRun, proposal: Proposal, evidence: ProposalEvidence): Item[] {
  return distinctItems(faults(ctx, proposal, evidence));
}

export function correctionFaults(ctx: CandidateRun, first: ReviewedCandidate, verdict: StoredVerdict, correction: Correction): Item[] {
  const { read } = boundReader(ctx.run, first.candidate.binding.files);
  const finished = { pages: first.pages, rows: first.rows, finishedRows: first.rows };
  return distinctItems(faults(ctx, first.proposal, { finished, read }, { first, verdict, correction }));
}

export function preflightRefusal(items: Item[]): Refusal | undefined {
  if (!items.length) return;
  const codes = new Set(items.map(({ code }) => code));
  const explanations = [...codes].map(code => ITEM_CODE_TEXTS[code]).filter(text => text !== null);
  const lines = [`items ${JSON.stringify(items)}`, ...explanations];
  return `bad-proposal ${lines.join('\n')}`;
}

export function proposalPreflight(ctx: CandidateRun): ProposalPreflight {
  return (proposal, evidence) => preflightRefusal(proposalFaults(ctx, proposal, evidence));
}

export function correctionPreflight(ctx: CandidateRun, first: ReviewedCandidate, verdict: StoredVerdict): CorrectionPreflight {
  return correction => preflightRefusal(correctionFaults(ctx, first, verdict, correction));
}
