import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ID_RE } from './citations.ts';
import { evidenceFileProblems } from './evidence-files.ts';
import { evidenceSize } from './evidence-size.ts';
import { CLAIMS_EVENT, CLAIMS_PROVISIONAL, CLAIMS_UNUSABLE, CLAIM_VERDICTS, FAIL_AS_SENT, FINDING_ID_DIGITS, FINDING_ID_SOURCE, MERIT, PASS, QUOTE_RESULTS, ROW_FORMAT, UNRECORDED_PART_REPLIES } from './gate-contract.ts';
import { contentHash } from './gate-format.ts';
import { installedReviewerHashes, ledgerTransaction } from './gate-ledger.ts';
import type { LedgerRow } from './gate-ledger.ts';
import { atxHeading } from './gate-markdown.ts';
import { REPLAY_LIMIT_REASON } from './gate-work.ts';
import { checkQuotes, claimsTable, claimTotals, readReply, readReplyFile, REPLY_MAX_BYTES, replyRoundCode } from './gate-reply.ts';
import type { ValidatedReply } from './gate-reply.ts';
import { findingLine } from './gate-state.ts';
import { acceptsParts, changedRoundCandidates, planRound, prepareRound, roundAttempts } from './gate-round.ts';
import type { PlannedRound } from './gate-round.ts';
import { cutParts, matchPartRound, joinReplies, PART_REPLY_NAME, partPromptCodes, partReplyName } from './gate-parts.ts';
import { pluginVersion } from './manifest-stamp.ts';
import { RUN_KEY } from './research-run.ts';
import { isPlainName, renderGateLine, screenName, screenText } from './screen.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';

const FINDING_ID = new RegExp(`\\b${FINDING_ID_SOURCE}\\b`, 'g');
const HASH_DISPLAY_DIGITS = 12;
export const REVIEW_DETAIL = /^[a-zA-Z0-9._-]{1,64}\/[a-zA-Z0-9._-]{1,64}$/;
const WITHHELD = 'words not kept, see the reply';
export const OPEN_COMPARISON = 'open-comparison';
const [SUPPORTED, EXCEEDS_EVIDENCE, UNSUPPORTED, CONTRADICTED] = CLAIM_VERDICTS;

type Gate = Parameters<typeof prepareRound>[0] & {
  recordContext: (root: string, file: string) => {
    logFolder: string | null;
    code: () => ReturnType<Parameters<typeof prepareRound>[0]['workingCodeContext']>;
  };
};
type Prepared = ReturnType<typeof prepareRound>;
type RecordRequest = {
  extra: readonly string[];
  expect?: string | undefined;
  note?: string | undefined;
  reply?: Buffer | undefined;
  replies?: string | undefined;
  final?: boolean;
  requested?: string | undefined;
  observed?: string | undefined;
  host?: string | undefined;
  manual?: boolean;
  ackScripts?: boolean;
};
type Decision = { status: 0 | 1; text: string; row?: LedgerRow; supported?: readonly string[] };

function headings(text: string) {
  let fence: string | undefined;
  return text.split(/\r?\n/).flatMap((line, index) => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) { fence = marker; return []; }
    if (marker && fence && marker.startsWith(fence)) { fence = undefined; return []; }
    if (fence) return [];
    const mark = atxHeading(line, true);
    return mark ? [{ ...mark, index }] : [];
  });
}

function meritSection(folder: string, note: string) {
  let text;
  try { text = readFileSync(join(folder, 'GATE-LOG.md'), 'utf8'); }
  catch (error) { if (errorCode(error) === 'ENOENT') return undefined; throw error; }
  const marks = headings(text);
  const heading = marks.findLast(mark => mark.title === note);
  if (!heading) return undefined;
  const next = marks.find(mark => mark.index > heading.index && mark.level <= heading.level);
  return text.split(/\r?\n/).slice(heading.index + 1, next?.index).join('\n');
}

function reviewDetail(value: string | undefined) {
  const [model, effort] = value?.split('/') ?? [];
  return { model: model || 'unknown', effort: effort || 'unknown' };
}

function replyDetail(first: unknown, second: unknown): string | undefined {
  if (typeof first !== 'string' || typeof second !== 'string') return undefined;
  const detail = `${first}/${second}`;
  return REVIEW_DETAIL.test(detail) ? detail : undefined;
}

export function decodeReply(bytes: Buffer) {
  const text = bytes.toString('utf8');
  let body;
  try { body = parseJson(text); } catch { body = undefined; }
  if (!isRecord(body) || body.host !== 'codex' || typeof body.response !== 'string') {
    return { text, requested: undefined, host: undefined, report: false };
  }
  return {
    text: body.response,
    requested: replyDetail(body.configuredModel, body.configuredEffort),
    host: replyDetail(body.host, body.mechanism),
    report: true,
  };
}

function contradictoryFlag(flag: string, value: string | undefined, reported: string | undefined): string | undefined {
  if (value !== undefined && reported !== undefined && value !== reported) {
    return `--${flag} ${value} contradicts the report (${reported})`;
  }
  return undefined;
}

function roundOutcome(round: PlannedRound, reply: ValidatedReply, ackScripts: boolean) {
  if (reply.outside.length || reply.units.some(unit => unit.state === 'failing')) return FAIL_AS_SENT;
  if (round.mode === 'packet') return 'packet';
  if (reply.units.some(unit => unit.state === 'unanswered') || round.final) return 'provisional';
  if ([...round.pending].some(unit => !round.asked.includes(unit) && !round.kept.has(unit) &&
    !(ackScripts && round.scripts.includes(unit)))) return 'provisional';
  return PASS;
}

function provisionalLines(round: PlannedRound, reply: ValidatedReply): string[] {
  const reasons = [
    ...(round.final ? ['a final round is never recorded as a PASS'] : []),
    ...(round.deferred.length ? [`${round.deferred.length === 1 ? '1 unit was' : `${round.deferred.length} units were`} left out and still ${round.deferred.length === 1 ? 'needs' : 'need'} a round`] : []),
    ...reply.units.flatMap(unit => unit.state === 'unanswered'
      ? [`${screenName(unit.unit)} has no usable answer: ${unit.reason}`] : []),
    ...(round.mode === 'packet' ? ['a packet round only settles open findings. The draft still needs a review against the vault'] : []),
  ];
  return reasons.map(reason => renderGateLine('provisional', reason));
}

function baseRow(prepared: Prepared) {
  const { review: { state, snapshot }, now } = prepared;
  return { format: ROW_FORMAT, ts: now.toISOString(), file: snapshot.file, sha256: state.sha256, plugin: pluginVersion() };
}

function replyRow(prepared: Prepared, round: PlannedRound, reply: string, parts?: number) {
  return {
    ...baseRow(prepared), round: round.reviewHash, reply, final: round.final,
    bytes: evidenceSize(round.evidence, round.asked).bytes, ...(parts !== undefined && { parts }),
  };
}

function refusal(prepared: Prepared, problem: string): Decision {
  return { status: 1, text: `gate: ${screenName(prepared.review.snapshot.file)}: ${problem}; nothing recorded` };
}

function unreadRefusal(prepared: Prepared, unread: readonly string[]): Decision {
  return refusal(prepared, `the reviewer could not read ${unread.join(', ')}`);
}

function changed(prepared: Prepared, expect: string, round: PlannedRound): Decision {
  return refusal(prepared, `--expect is the review hash of no round of this draft as it is now. It may be that the draft or a file beside it, the evidence, the ledger or the evidence of a pin changed since gate evidence (review hash ${expect.slice(0, HASH_DISPLAY_DIGITS)}, now ${round.reviewHash})`);
}

function recordCoverage(prepared: Prepared, round: PlannedRound, covers: readonly string[], whole: boolean) {
  const excerpts: Record<string, Record<string, string>> = {};
  const pins: Record<string, object[]> = {};
  for (const unit of covers) {
    const judged = round.kept.get(unit)?.evidence ?? round.unitEvidence.get(unit) ?? prepared.review.evidenceForUnit(unit, round.extra);
    const excerptIds = new Set([
      ...judged.entries.map(({ id }) => id),
      ...(!whole && round.asked.includes(unit) ? round.evidence.entries.flatMap(entry => entry.excerptOf ? [entry.id] : []) : []),
    ]);
    const held: [string, string][] = [];
    for (const id of excerptIds) {
      if (!prepared.review.evidence.isExcerpt(id)) continue;
      const print = prepared.review.evidence.printExcerpt(id);
      if (print === null) return { problem: `the excerpt ${screenName(id)} does not stand: cut it again from the present text and cite the new entry` };
      held.push([id, print]);
    }
    if (held.length) Object.defineProperty(excerpts, unit, { value: Object.fromEntries(held), enumerable: true });
    const verified = (round.kept.get(unit)?.evidence.pins ?? round.pins.get(unit) ?? []).filter(pin => pin.evidence !== null);
    if (verified.length) Object.defineProperty(pins, unit, { value: verified, enumerable: true });
  }
  return { ...(Object.keys(excerpts).length && { excerpts }), ...(Object.keys(pins).length && { pins }) };
}

function passingCoverage(prepared: Prepared, round: PlannedRound, covers: string[], whole: boolean) {
  const screened = [...round.pending].filter(unit => !isPlainName(unit));
  if (screened.length) return { problem: `has a changed unit whose name cannot be printed as it is (${screened.map(screenName).join(', ')}); give it a plain name` };
  return recordCoverage(prepared, round, covers, whole);
}

function recorded(prepared: Prepared, row: LedgerRow, verdict: string, suffix: readonly string[] = []): Decision {
  return { status: 0, row, text: [
    `recorded claims ${verdict} for ${screenName(prepared.review.snapshot.file)} @ ${prepared.review.state.sha256.slice(0, HASH_DISPLAY_DIGITS)}`,
    ...suffix,
  ].join('\n') };
}

function decideMerit(prepared: Prepared, round: PlannedRound, folder: string, request: RecordRequest, waiting: boolean): Decision {
  const { note = '', manual, ackScripts, expect } = request;
  if (expect && expect !== round.reviewHash) return changed(prepared, expect, round);
  const section = meritSection(folder, note);
  if (section === undefined) return refusal(prepared, 'GATE-LOG.md has no such heading');
  const covers = manual ? Object.keys(prepared.review.state.units) : [...round.pending];
  const scripts = ackScripts ? round.scripts : [];
  const findings = new Set([...prepared.review.reduced.units.values()].flatMap(unit => unit.findings.map(({ id }) => id)));
  if (!manual) {
    const logged = new Set(section.match(FINDING_ID) ?? []);
    const missing = [...findings].filter(id => !logged.has(id));
    if (missing.length) return refusal(prepared, `GATE-LOG.md needs the finding ids ${missing.join(', ')}`);
    const open = covers.filter(unit => !round.kept.has(unit) && !scripts.includes(unit) &&
      (round.scripts.includes(unit) || !prepared.review.reduced.units.get(unit)?.mayDecide));
    if (open.length) return refusal(prepared, `these units still have a round: ${open.map(screenName).join(', ')}`);
  }
  const coverage = passingCoverage(prepared, round, covers, Boolean(manual));
  if (coverage.problem) return refusal(prepared, coverage.problem);
  const superseded = [...new Set(covers.flatMap(unit => prepared.review.evidence.supersededBasis(unit)))].sort();
  const unreviewed = manual ? [] : covers.filter(unit => prepared.review.reduced.units.get(unit)?.unreviewed);
  return recorded(prepared, {
    ...baseRow(prepared), event: CLAIMS_EVENT, verdict: MERIT, reviewer: round.reviewer,
    units: prepared.review.state.units, covers, note, ...coverage,
    ...(manual ? { manual: true } : { merit: [...findings], scripts, asked: [], extra: round.extra }),
    ...(unreviewed.length && { unreviewed }), ...(superseded.length && { superseded }),
  }, MERIT, [
    ...(waiting ? [UNRECORDED_PART_REPLIES] : []),
    ...(unreviewed.length ? [renderGateLine('unreviewed', unreviewed.map(screenName).join(', '))] : []),
  ]);
}

function findingsOf(reply: ValidatedReply, round: PlannedRound, compare: boolean) {
  const finding = (unit: string, claim: string, fix: string, verdict: string) => ({
    id: `F-${contentHash(JSON.stringify([round.reviewHash, unit, claim])).slice(0, FINDING_ID_DIGITS)}`,
    unit, claim: screenText(claim), fix: screenText(fix), verdict,
  });
  return {
    claims: reply.units.flatMap(unit => unit.claims.filter(claim => claim.verdict !== SUPPORTED)
      .map(claim => {
        const item = finding(unit.unit, claim.claim, claim.fix ?? '', claim.verdict);
        if (!compare || claim.verdict !== CONTRADICTED || round.compare?.get(unit.unit)?.some(({ id }) => id === claim.pin)) return item;
        const entries = [...new Set(claim.evidence.map(({ id }) => id))];
        const prefix = entries.length ? `Contradicted by ${entries.join(', ')}: ` : '';
        return { ...finding(unit.unit, `${prefix}"${claim.claim}". ${claim.fix ?? ''}`, '', claim.verdict), compare: true };
      })),
    outside: reply.outside.map(item => ({
      ...finding(item.unit, item.finding, '', CONTRADICTED), ...(compare && { compare: true }),
    })),
  };
}

function printedFindings({ claims, outside }: ReturnType<typeof findingsOf>): string[] {
  return [
    ...claims.filter(({ verdict }) => verdict === CONTRADICTED),
    ...outside,
    ...claims.filter(({ verdict }) => verdict === UNSUPPORTED),
    ...claims.filter(({ verdict }) => verdict === EXCEEDS_EVIDENCE),
  ].map(item => renderGateLine('finding', findingLine(item)));
}

// A reviewer can quote a repository file. Keep the places and entries that a finding names, for the next comparison.
function withoutWords<Finding extends { claim: string }>(item: Finding, { review }: Prepared, { reply }: PlannedRound) {
  const lastLine = reply.markdown ? reply.lineCount : 0;
  const lines = [...item.claim.matchAll(/\blines? (\d+)(?:(?:,| and|-) ?(\d+))?/gi)].flatMap(([, first, second]) => [first, second])
    .filter(line => line !== undefined && Number(line) >= 1 && Number(line) <= lastLine);
  const ids = (item.claim.match(new RegExp(`${ID_RE.source}|repository-file-\\d+`, 'g')) ?? []).filter(id => review.cut.evidenceFiles?.files.some(file => file.id === id) || review.evidence.text(id) !== undefined);
  const places = [...new Set(lines.map(line => `line ${line}`)), ...new Set(ids)];
  return { ...item, claim: WITHHELD + (places.length ? `; it names ${places.join(', ')}` : ''), fix: '' };
}

function quotesOf(prepared: Prepared, round: PlannedRound, reply: ValidatedReply) {
  const texts = new Map(round.evidence.entries.map(({ id }): [string, { text: string } | { image: true }] =>
    [id, { text: prepared.review.evidence.text(id) ?? '' }]));
  for (const image of round.evidence.images ?? []) texts.set(image.path, { image: true });
  const checked = checkQuotes(reply, texts);
  const counts: Record<string, number> = Object.fromEntries(QUOTE_RESULTS.map(value => [value, 0]));
  const warnings = [];
  for (const unit of checked.units) {
    for (const claim of unit.claims) {
      for (const item of claim.evidence) {
        if (!item.result) continue;
        counts[item.result] = (counts[item.result] ?? 0) + 1;
        if (item.result === 'other-entry' || item.result === 'missing') {
          warnings.push(`quote ${item.result}: ${screenName(unit.unit)} ${screenName(item.id)} ${screenText(item.quote)}`);
        }
      }
    }
  }
  return { counts, lines: [`quotes: ${Object.entries(counts).map(([key, value]) => `${key} ${value}`).join(', ')}`, ...warnings] };
}

function decideReply(prepared: Prepared, round: PlannedRound, request: RecordRequest, payload: ReturnType<typeof decodeReply>, replyHash: string): Decision {
  const answer = readReply(payload.text, round.reply);
  if ('unread' in answer) return unreadRefusal(prepared, answer.unread);
  const header = replyRow(prepared, round, replyHash);
  if ('problem' in answer) {
    return {
      status: 1, text: `unusable claims reply: ${screenText(answer.problem)}`,
      row: { ...header, event: CLAIMS_UNUSABLE, reason: screenText(answer.problem), reviewHash: prepared.review.state.reviewHash },
    };
  }
  return decideAnswer(prepared, round, { ...request, requested: payload.requested ?? request.requested, host: payload.host ?? request.host }, answer, header);
}

function decideAnswer(prepared: Prepared, round: PlannedRound, request: RecordRequest, answer: ValidatedReply,
  header: ReturnType<typeof replyRow>): Decision {
  const outcome = roundOutcome(round, answer, Boolean(request.ackScripts));
  // A clean packet can only settle an explicit comparison. Packet replay keeps no support.
  if (outcome === 'packet' && !answer.units.some(unit => unit.state === 'answered' && round.compare?.has(unit.unit))) {
    return refusal(prepared, 'a packet round cannot pass a draft');
  }
  const decision = outcome === 'packet' ? 'provisional' : outcome;
  const scripts = request.ackScripts ? round.scripts : [];
  const covers = [...new Set([...round.asked, ...round.kept.keys(), ...scripts])];
  const coverage = decision === PASS ? passingCoverage(prepared, round, covers, false) : {};
  if (coverage.problem) return refusal(prepared, coverage.problem);
  const findingGroups = findingsOf(answer, round, header.parts !== undefined);
  const findings = [...findingGroups.claims, ...findingGroups.outside];
  const storedFindings = prepared.review.cut.evidenceFiles ? findings.map(item => withoutWords(item, prepared, round)) : findings;
  const quotes = quotesOf(prepared, round, answer);
  const answers = new Map(answer.units.map(item => [item.unit, item]));
  const listed = new Set(round.evidence.entries.map(({ id }) => id));
  const judged = Object.fromEntries([...new Set([...round.asked, ...answer.outside.map(item => item.unit)])].map(unit => {
    const evidence = round.unitEvidence.get(unit) ?? prepared.review.evidenceForUnit(unit, round.extra);
    const result = answers.get(unit);
    const named = result?.claims.flatMap(claim => claim.evidence.map(({ id }) => id)) ?? [];
    const used = new Set(result?.claims.filter(claim => claim.verdict === 'supported')
      .flatMap(claim => claim.evidence.map(({ id }) => id)).filter(id => listed.has(id)));
    for (const id of [...used]) for (const source of prepared.review.evidence.noteSources(id, listed)) used.add(source);
    const ids = [...new Set([...evidence.entries.map(({ id }) => id), ...named.filter(id => listed.has(id)), ...used])].sort();
    const entries = ids.flatMap(id => {
      const print = prepared.review.evidence.fingerprint(id);
      return print === null ? [] : [{ id, print }];
    });
    return [unit, {
      ...evidence, entries, hash: prepared.review.state.units[unit],
      state: result?.state ?? 'outside',
      ...(result?.state === 'answered' && { used: entries.filter(({ id }) => used.has(id)).map(({ id }) => id) }),
      ...(result?.state === 'unanswered' && { reason: result.reason }),
    }];
  }));
  const kept = round.mode === 'packet' ? [] : [...round.kept.keys()];
  const supported = round.mode === 'vault'
    ? answer.units.filter(unit => unit.state === 'answered').map(unit => unit.unit) : [];
  const [host, mechanism] = request.host?.split('/') ?? [];
  const row = {
    ...header, event: decision === 'provisional' ? CLAIMS_PROVISIONAL : CLAIMS_EVENT,
    ...(decision !== 'provisional' && { verdict: decision }),
    ...(decision === PASS && { covers }), ...coverage,
    reviewer: round.reviewer, units: prepared.review.state.units,
    asked: round.asked, judged, findings: storedFindings, kept, scripts, extra: round.extra, mode: round.mode,
    reviewedBy: { requested: reviewDetail(request.requested), observed: reviewDetail(request.observed), ...(host && mechanism && { host, mechanism }) },
    quotes: quotes.counts,
  };
  const result = recorded(prepared, row, decision, [
    claimTotals(answer),
    ...(decision === 'provisional' ? provisionalLines(round, answer) : []),
    ...printedFindings(findingGroups),
    claimsTable(answer, round.reply),
    ...quotes.lines,
  ]);
  return decision === PASS ? result : { ...result, supported: [...kept, ...supported] };
}

function partFiles(folder: string) {
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error('must be a real directory');
  return readdirSync(folder).flatMap(name => {
    const match = PART_REPLY_NAME.exec(name);
    return match ? [{ name, number: Number(match[1]) }] : [];
  }).sort((left, right) => left.number - right.number);
}

function summarizeUnusableParts(unusable: readonly string[]): string {
  let details = '';
  let summary = `${unusable.length} more to replace`;
  for (const [index, problem] of unusable.entries()) {
    const next = details ? `${details}; ${problem}` : problem;
    const remaining = unusable.length - index - 1;
    const candidate = remaining ? `${next}; ${remaining} more to replace` : next;
    if (screenText(candidate) !== candidate) break;
    details = next;
    summary = candidate;
  }
  return summary;
}

function waitingForParts(prepared: Prepared, round: PlannedRound) {
  const flag = round.final ? ' --final' : '';
  return refusal(prepared, `this round has part replies; use --replies${flag} to submit the corrected files`);
}

function decideParts(prepared: Prepared, candidates: readonly PlannedRound[], request: RecordRequest, file: string, folder: string, waiting: PlannedRound | undefined): Decision {
  if (!acceptsParts(file, prepared)) return refusal(prepared, 'only a Markdown draft with headings is reviewed in parts');
  let files;
  try { files = partFiles(folder); }
  catch (error) { return refusal(prepared, `--replies: ${screenText(error instanceof Error ? error.message : error)}`); }

  const ordinary = candidates[0];
  if (!ordinary) throw new Error('expected a parts round');
  let matched;
  try {
    const directory = realpathSync(folder);
    const codes = partPromptCodes(directory);
    if (!codes.size) {
      try {
        const code = replyRoundCode(readReplyFile(join(directory, partReplyName(1)), REPLY_MAX_BYTES).toString('utf8'));
        if (typeof code === 'string') codes.set(1, code);
      } catch { /* An unreadable first reply can still be recorded as unusable. */ }
    }
    matched = codes.size ? matchPartRound(prepared, codes, candidates) : { round: ordinary, parts: cutParts(prepared, ordinary) };
  }
  catch { /* Keep the ordinary round's refusal or an idempotent retry. */ }
  const round = matched?.round ?? ordinary;
  if (waiting && waiting.reviewHash !== round.reviewHash) return waitingForParts(prepared, waiting);
  const parts = matched?.parts ?? cutParts(prepared, round);
  const complete = files.length > 0 && files.every(({ name, number }, index) =>
    number === index + 1 && name === partReplyName(number));
  const records = complete ? prepared.rows.filter(({ row }) =>
    row.format === ROW_FORMAT && row.parts === files.length && typeof row.reply === 'string' &&
    (row.event === CLAIMS_UNUSABLE ? row.round === round.reviewHash : Boolean(row.final) === round.final)) : [];
  const badFiles: string[] = [];
  const hashes = new Map<number, string>();
  const replies = new Map<number, Buffer>();
  for (const { name, number } of files) {
    const expected = number >= 1 && number <= parts.length && name === partReplyName(number);
    if (!expected) badFiles.push(`${screenName(name)}: unexpected part`);
    if (!expected && !records.length) continue;
    try {
      const bytes = readReplyFile(join(folder, name), REPLY_MAX_BYTES);
      hashes.set(number, contentHash(bytes));
      if (expected) replies.set(number, bytes);
    } catch (error) {
      if (expected) badFiles.push(`${name}: ${screenText(error instanceof Error ? error.message : error)}`);
    }
  }
  const replyHash = contentHash(JSON.stringify([...hashes]));
  const previous = hashes.size === files.length && records.find(({ row }) => row.reply === replyHash)?.row;
  if (previous) return { status: previous.event === CLAIMS_UNUSABLE ? 1 : 0, text: 'already recorded' };
  if (round.finalProblem) return refusal(prepared, round.finalProblem);
  if (!parts.length) return refusal(prepared, badFiles.length ? badFiles.join('; ') : 'no unit to review in parts');

  const present = new Set(files.map(({ name }) => name));
  const unusable: string[] = [];
  const usable: Record<string, string> = {};
  const answers: ValidatedReply[] = [];
  const earlier = prepared.rows.findLast(({ row }) =>
    row.format === ROW_FORMAT && row.event === CLAIMS_UNUSABLE && row.round === round.reviewHash && isRecord(row.usable))?.row.usable;
  for (const { number, round: part } of parts) {
    const name = partReplyName(number);
    const bytes = replies.get(number);
    if (!bytes) {
      if (!present.has(name)) badFiles.push(`${name}: missing`);
      continue;
    }
    const key = String(number);
    const hash = hashes.get(number);
    if (!hash) throw new Error('expected a reply hash');
    const held = isRecord(earlier) && Object.hasOwn(earlier, key) ? earlier[key] : undefined;
    if (typeof held === 'string' && held !== hash) {
      badFiles.push(`${name}: a usable reply from this round changed`);
      continue;
    }
    const answer = readReply(bytes.toString('utf8'), part.reply);
    if ('unread' in answer) return unreadRefusal(prepared, answer.unread);
    if ('problem' in answer) {
      if (answer.code) badFiles.push(`${name}: the reply names a different part or round`);
      else unusable.push(`${name}: ${answer.problem}`);
    } else {
      usable[key] = hash;
      answers.push(answer);
    }
  }
  if (badFiles.length) return refusal(prepared, badFiles.join('; '));
  if (!matched) return refusal(prepared, 'the folder names a different part or round');
  const header = replyRow(prepared, round, replyHash, parts.length);
  if (unusable.length) {
    const reason = summarizeUnusableParts(unusable);
    return {
      status: 1, text: `unusable claims replies: ${reason}`,
      row: { ...header, event: CLAIMS_UNUSABLE, reason: screenText(reason), reviewHash: prepared.review.state.reviewHash, usable },
    };
  }
  const joined = joinReplies(round, parts, answers);
  return decideAnswer(prepared, joined.round, request, joined.answer, header);
}

export function pendingParts(row: Readonly<Record<string, unknown>>, rounds: readonly PlannedRound[]) {
  if (row.format !== ROW_FORMAT || row.event !== CLAIMS_UNUSABLE || typeof row.parts !== 'number') return undefined;
  return rounds.find(round => !round.finalProblem && row.round === round.reviewHash);
}

export function createGateRecorder(gate: Gate) {
  function record(root: string, path: string, vaultPath: string, request: RecordRequest, now = new Date()): Decision {
    const payload = request.reply && decodeReply(request.reply);
    const contradiction = contradictoryFlag('requested', request.requested, payload?.requested) ??
      contradictoryFlag('host', request.host, payload?.host);
    if (contradiction) return { status: 1, text: contradiction };
    const file = resolve(root, path);
    const context = gate.recordContext(root, file);
    const expect = request.expect?.toLowerCase();
    const replyHash = request.reply && contentHash(request.reply);
    let result: Decision | undefined;
    ledgerTransaction(root, ledger => {
      if (replyHash) {
        const replies = ledger.byFile.get(gate.ledgerKey(root, file))?.filter(({ row }) =>
          row.format === ROW_FORMAT && row.round === expect && typeof row.reply === 'string') ?? [];
        const previous = replies.find(({ row }) => row.reply === replyHash)?.row;
        if (previous) {
          result = { status: previous.event === CLAIMS_UNUSABLE ? 1 : 0, text: 'already recorded' };
          return null;
        }
        if (replies.some(({ row }) => row.event !== CLAIMS_UNUSABLE)) {
          result = { status: 1, text: 'a different reply was already recorded for this round; nothing recorded' };
          return null;
        }
      }
      const prepared = prepareRound(gate, root, file, vaultPath, now, { ledger: () => ledger, code: context.code() });
      if (prepared.review.replayLimited) {
        result = refusal(prepared, REPLAY_LIMIT_REASON);
        return null;
      }
      const problems = evidenceFileProblems(prepared.review, request.extra);
      if (problems.length) {
        result = refusal(prepared, problems.join('; '));
        return null;
      }
      const attempt = 1 + roundAttempts(prepared.rows);
      const current = planRound(prepared, { attempt, changed: true, extra: request.extra });
      const unusableParts = prepared.rows.filter(({ row }) => row.event === CLAIMS_UNUSABLE && typeof row.parts === 'number');
      const final = request.final || unusableParts.length
        ? planRound(prepared, { attempt, changed: true, final: true, extra: request.extra }) : undefined;
      const parts = request.replies || unusableParts.length ? [...changedRoundCandidates(prepared, current)] : [];
      const pending = final ? [...parts, final] : parts;
      const waiting = unusableParts.map(({ row }) => pendingParts(row, pending)).findLast(round => round !== undefined);
      if (waiting && request.reply) {
        result = waitingForParts(prepared, waiting);
      } else if (request.replies) {
        result = decideParts(prepared, request.final && final ? [final] : parts, request, file, request.replies, waiting);
      } else if (!payload || !replyHash) {
        result = decideMerit(prepared, current, context.logFolder ?? root, { ...request, expect }, Boolean(waiting));
      } else {
        const candidates = [
          { changed: false }, { changed: true, mode: 'packet' }, { changed: false, mode: 'packet' },
          { changed: true, final: true }, { changed: true, final: true, mode: 'packet' },
        ] satisfies Omit<Parameters<typeof planRound>[1], 'attempt'>[];
        let round;
        for (const candidate of changedRoundCandidates(prepared, current)) {
          if (candidate.reviewHash !== expect) continue;
          round = candidate;
          break;
        }
        for (const candidate of candidates) {
          if (round) break;
          const next = final && candidate.final && !candidate.mode ? final
            : planRound(prepared, { attempt, ...candidate, extra: request.extra });
          if (!next.finalProblem && next.reviewHash === expect) round = next;
        }
        result = round ? decideReply(prepared, round, request, payload, replyHash) : changed(prepared, expect ?? '', current);
      }
      return result.row ?? null;
    }, { now });
    if (!result) throw new Error('no ledger decision');
    return result;
  }

  function recordRunPass(root: string, path: string, { sha256, run, reviewer, note }: {
    sha256: string; run: string; reviewer: string; note: string;
  }, vaultPath = root): void {
    if (!RUN_KEY.test(run)) throw new Error('invalid research run key');
    const file = resolve(root, path);
    const context = gate.recordContext(root, file);
    const now = new Date();
    ledgerTransaction(root, ledger => {
      if (!installedReviewerHashes().includes(reviewer)) throw new Error('reviewer is not installed');
      const prepared = prepareRound(gate, root, file, vaultPath, now, { ledger: () => ledger, code: context.code() });
      if (prepared.review.replayLimited) throw new Error(REPLAY_LIMIT_REASON);
      if (prepared.review.state.sha256 !== sha256) throw Object.assign(new Error('draft changed since review'), { code: 'DRAFT_CHANGED' });
      const { snapshot, state } = prepared.review;
      if (ledger.byFile.get(snapshot.file)?.some(({ row }) =>
        row.event === CLAIMS_EVENT && row.verdict === PASS && row.run === run && row.reviewer === reviewer && row.sha256 === sha256)) return null;
      if ([...prepared.review.reduced.units.values()].some(unit => unit.findings.length)) {
        throw Object.assign(new Error('a claims review must address the open findings before recording a run PASS'), { code: OPEN_COMPARISON });
      }
      const covers = Object.keys(state.units);
      const round = planRound(prepared, { attempt: 1 + roundAttempts(prepared.rows) });
      const coverage = passingCoverage(prepared, round, covers, true);
      if (coverage.problem) throw new Error(coverage.problem);
      return { ...baseRow(prepared), event: CLAIMS_EVENT, verdict: PASS, reviewer, run, note, units: state.units, covers, ...coverage };
    }, { now });
  }

  return { record, recordRunPass };
}
