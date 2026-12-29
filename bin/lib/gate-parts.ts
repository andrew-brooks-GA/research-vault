import { extname } from 'node:path';
import { evidenceSize, LARGE_EVIDENCE_BYTES } from './evidence-size.ts';
import { contentHash } from './gate-format.ts';
import type { Evidence } from './gate-evidence.ts';
import type { ValidatedReply } from './gate-reply.ts';
import { ROUND_CODE_DIGITS } from './gate-round.ts';
import type { PlannedRound, prepareRound } from './gate-round.ts';

export const PART_REPLY_NAME = /^part-(\d+)-reply\.md$/;
export const partReplyName = (number: number) => `part-${number}-reply.md`;
export const partPromptName = (number: number) => `part-${number}-prompt.md`;

type Prepared = ReturnType<typeof prepareRound>;

export function acceptsParts(file: string, prepared: Prepared): boolean {
  return !prepared.code && prepared.review.cut.markdown === true &&
    ['.md', '.markdown'].includes(extname(file).toLowerCase());
}

export function cutParts({ review }: Prepared, round: PlannedRound) {
  const sections = new Map(review.cut.units.map(unit => [unit.id, unit.earlier?.section]));
  const blocks: string[][] = [];
  let previous: string | undefined;
  for (const unit of round.asked) {
    const section = sections.get(unit);
    if (section === undefined) throw new Error('only a Markdown draft with headings is reviewed in parts');
    const block = blocks.at(-1);
    if (block && previous === section) block.push(unit);
    else blocks.push([unit]);
    previous = section;
  }

  function render(asked: string[]) {
    const evidence = review.evidence.render({ extra: round.extra, changed: asked, decision: review.decision });
    return { asked, evidence, size: evidenceSize(evidence, asked) };
  }

  const groups: ReturnType<typeof render>[] = [];
  let current: ReturnType<typeof render> | undefined;
  for (const block of blocks) {
    const alone = render(block);
    if (alone.size.bytes > LARGE_EVIDENCE_BYTES) {
      if (current) groups.push(current);
      const pieces: typeof groups = [];
      let piece: typeof current;
      for (const unit of block) {
        const joined = piece && render([...piece.asked, unit]);
        const ids = new Set(piece?.evidence.entries.map(({ id }) => id));
        if (joined && (joined.size.bytes <= LARGE_EVIDENCE_BYTES || joined.evidence.entries.every(({ id }) => ids.has(id)))) {
          piece = joined;
        } else {
          if (piece) pieces.push(piece);
          piece = render([unit]);
        }
      }
      if (piece) pieces.push(piece);
      groups.push(...(pieces.every(({ size }) => size.bytes < alone.size.bytes) ? pieces : [alone]));
      current = undefined;
      continue;
    }
    const candidate = current ? render([...current.asked, ...block]) : alone;
    if (current && candidate.size.bytes > LARGE_EVIDENCE_BYTES) {
      groups.push(current);
      current = alone;
    } else current = candidate;
  }
  if (current) groups.push(current);

  const allEntries = [...new Set(groups.flatMap(({ evidence }) => evidence.entries.map(({ id }) => id)))].sort();
  const identities = groups.map(({ asked, evidence }) => {
    const ids = new Set(evidence.entries.map(({ id }) => id));
    return { asked, ids, prints: [...ids].map(id => [id, review.evidence.fingerprint(id)]),
      uncovered: evidence.uncovered, contradictionOnly: allEntries.filter(id => !ids.has(id)) };
  });
  // Bind the entire cut, including the entry prints that differ from the whole list.
  const cutHash = contentHash(JSON.stringify(identities.map(({ ids: _ids, ...identity }) => identity)));
  const unitsByName = new Map(round.reply.units.map(unit => [unit.unit, unit]));
  return groups.map(({ asked, evidence, size }, index) => {
    const identity = identities[index];
    if (!identity) throw new Error('expected a part identity');
    const { ids, prints, uncovered, contradictionOnly } = identity;
    const number = index + 1;
    const count = groups.length;
    const digest = contentHash(JSON.stringify(['part-1', round.reviewHash, number, count, asked, prints, uncovered, contradictionOnly, cutHash]));
    const bases = new Map(evidence.units?.map(({ unit, basis }) => [unit, basis]));
    const reply = {
      ...round.reply, code: `r-${digest.slice(0, ROUND_CODE_DIGITS)}`,
      units: asked.map((name, index) => {
        const unit = unitsByName.get(name);
        if (!unit) throw new Error('expected a unit of the review round');
        const basis = bases.get(name) ?? unit.basis;
        return { ...unit, basis, handle: `u${index + 1}` };
      }),
      evidence: ids, part: { number, count, contradictionOnly: new Set(contradictionOnly) },
    };
    return { number, size, round: { ...round, asked, evidence, reply, needsDecision: [], scripts: [] } };
  });
}

type Part = ReturnType<typeof cutParts>[number];

export function joinReplies(round: PlannedRound, parts: readonly Part[], replies: readonly ValidatedReply[]) {
  const outside = replies.flatMap(reply => reply.outside);
  const flagged = new Set(outside.map(item => item.unit));
  const units: ValidatedReply['units'] = replies.flatMap(reply => reply.units).map(unit =>
    flagged.has(unit.unit) ? { unit: unit.unit, claims: unit.claims, state: 'failing' } : unit);
  const entries = new Map<string, Evidence['entries'][number]>();
  for (const part of parts) for (const entry of part.round.evidence.entries) entries.set(entry.id, entry);
  const evidence = { ...round.evidence, entries: [...entries.values()] };
  return {
    answer: { round: round.reply.code, units, outside },
    round: { ...round, evidence, reply: { ...round.reply, evidence: new Set(entries.keys()) } },
  };
}
