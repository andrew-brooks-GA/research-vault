// Claims-gate CLI: derive a draft's evidence list, record a reviewer verdict keyed to the
// draft's content hash, and report whether the current content carries a passing verdict.
import { resolve, dirname, join, relative } from 'node:path';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveVault } from '../lib/resolve.ts';
import { loadProjectConfig, PROJECT_CONFIG_FILENAME } from '../lib/projectconfig.ts';
import { loadSchema } from '../lib/schema.ts';
import { csvList, textFlag } from '../lib/args.ts';
import { CLAIMS_PROVISIONAL, CLAIMS_UNUSABLE, GATE_ACTIONS, LEDGER_BUSY, MERIT, UNUSABLE_LIMIT } from '../lib/gate-contract.ts';
import { decodeReply, pendingParts, REVIEW_DETAIL } from '../lib/gate-record.ts';
import { saveTranscriptReply } from '../lib/reply-transcript.ts';
import { REPLY_MAX_BYTES } from '../lib/gate-reply.ts';
import { renderRound, roundUnits } from '../lib/gate-render.ts';
import { LEDGER_FILENAME, ledgerReader, ledgerRoot } from '../lib/gate-ledger.ts';
import { draftHistory, listLedgers } from '../lib/gate-history.ts';
import { teachGate } from '../lib/teach-gate.ts';
import { REPLAY_LIMIT_REASON } from '../lib/gate-work.ts';
import { evidenceFileProblems, isMarkdownDraft } from '../lib/evidence-files.ts';
import { checkNumbers } from '../lib/gate-numbers.ts';
import { removeReviewCopy, REVIEW_COPY, writeReviewCopy } from '../lib/review-copy.ts';
import { CORRECT_PART_REPLIES, gateInvocation, nextAction, renderNext } from '../lib/gate-next.ts';
import { shellQuote } from '../lib/host-install.ts';
import { renderCheckRow } from '../lib/check-render.ts';
import { acceptsParts, changedRoundCandidates, planRound, prepareRound, roundAttempts } from '../lib/gate-round.ts';
import { runGit } from '../lib/git.ts';
import { buildPacket } from '../lib/packet.ts';
import { cutParts, partPromptName } from '../lib/gate-parts.ts';
import { mayBeInside } from '../lib/containment.ts';
import { evidenceSize, LARGE_EVIDENCE_BYTES, renderEvidenceSize, renderLargestEntries } from '../lib/evidence-size.ts';
import { renderGateLine, screenName, screenText } from '../lib/screen.ts';
import { supersededCause, supersededReason } from '../lib/stale.ts';
import { appendUsage, LEDGER_USAGE_KIND } from '../lib/usagelog.ts';
import { errorCode, isRecord } from '../lib/unknowns.ts';
import type { ParsedArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import type { ExitCode } from '../lib/exit-codes.ts';
import { JSON_INDENT, MIB } from '../lib/units.ts';

type StagedGate = ReturnType<typeof teachGate.stagedGates>[number];

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GATE_HASH_DISPLAY_HEX_DIGITS = 12;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const PRIVATE_FOLDER = 0o700;
const REPORT_MAX_MIB = 16;
const REPORT_MAX_BYTES = REPORT_MAX_MIB * MIB;
// Keep packet refusal messages readable at their usual lengths.
const ERROR_DISPLAY_MAX = 4096;
// `none (reviewer changed)`: the file's passing rows were given by another version of the reviewer.
// Issue 72 item 12: a file with no verdict names each cause the gate can see: another reviewer, cited ids this vault lacks,
// or (gate staged) a file beside it whose staged and working copies differ.
const label = (gateState: Pick<StagedGate, 'verdict' | 'reviewerChanged' | 'ended' | 'superseded' | 'evidenceFiles' | 'missing' | 'differs' | 'content' | 'unfresh' | 'unverified' | 'damaged' | 'replayLimited'>) => {
  if (gateState.verdict) return gateState.verdict;
  const why = [
    gateState.replayLimited && REPLAY_LIMIT_REASON,
    gateState.damaged !== undefined && `ledger line ${gateState.damaged} cannot be read`,
    typeof gateState.content === 'string' && `content ${gateState.content}`,
    gateState.reviewerChanged && 'reviewer changed',
    ...(gateState.ended ?? []).map(id => `the excerpt ${screenName(id)} it rests on changed or no longer stands`),
    ...(gateState.superseded ?? []).map(supersededCause),
    ...(gateState.evidenceFiles ?? []).map(cause => screenText(cause, ERROR_DISPLAY_MAX)),
    gateState.missing && `${gateState.missing} cited id${gateState.missing === 1 ? '' : 's'} not in this vault`,
    ...(gateState.differs ?? []).map(path => `${screenName(path)}: staged and working copies differ`),
    ...(gateState.unfresh ?? []).map(pin => `${screenText(pin.reason, ERROR_DISPLAY_MAX)} in ${screenName(pin.unit)}`),
    ...(gateState.unverified ?? []).map(pin => `verification required: ${screenName(pin.id)}@${screenName(pin.key)}=${screenText(pin.version, ERROR_DISPLAY_MAX)} in ${screenName(pin.unit)}`),
  ].filter(Boolean);
  return why.length ? `none (${why.join('; ')})` : 'none';
};
const USAGE = 'usage: research-vault gate evidence <draft> [--extra ids] [--changed [--final | --defer] [--bare]] [--json] [--parts <new dir> | --packet <dir> --run <key>] | numbers <draft> [--json] | next <draft> [--extra ids] [--json] | changed <draft> | record <file> --reply <file> --expect <hash> [--extra ids] [--requested <model>/<effort>] [--observed <model>/<effort>] [--host <host>/<mechanism>] [--ack-scripts] | record <file> --replies <dir> [--final] [--extra ids] [--requested <model>/<effort>] [--observed <model>/<effort>] [--host <host>/<mechanism>] | record <file> MERIT <heading> (--manual | --expect <hash> [--extra ids] [--ack-scripts]) | status <file> [--check] | history [<draft>] | reply <transcript> (--out <new file> | --replies <folder>) | staged [--check]';

type GateLocation = { cwd: string | undefined; vault: ParsedArgs['vault'] };
type GateFile = GateLocation & { file: string };
type StagedRequest = GateLocation & { subcommand: 'staged'; check: boolean };
type EvidenceRequest = GateFile & {
  subcommand: 'evidence';
  extra: string[];
  changed: boolean;
  defer?: true;
  final: boolean;
  json: boolean;
  bare?: true;
  parts?: string;
  packet: { directory: string; run: string | undefined } | undefined;
};
type NextRequest = GateFile & { subcommand: 'next'; extra: string[]; json: boolean };
type NumbersRequest = GateFile & { subcommand: 'numbers'; json: boolean };
type ChangedRequest = GateFile & { subcommand: 'changed' };
type RecordRequest = GateFile & {
  subcommand: 'record';
  note: string | undefined;
  expect: string | undefined;
  reply: string | undefined;
  replies?: string;
  final?: boolean;
  extra: string[];
  requested: string | undefined;
  observed: string | undefined;
  host?: string;
  manual: boolean;
  ackScripts: boolean;
};
type StatusRequest = GateFile & { subcommand: 'status'; check: boolean };
type HistoryRequest = GateLocation & { subcommand: 'history'; file: string | undefined };
type ReplyRequest = Pick<GateLocation, 'cwd'> & { subcommand: 'reply'; file: string; destination: { out: string } | { replies: string } };
type GateRequest = ReplyRequest | StagedRequest | EvidenceRequest | NextRequest | NumbersRequest | ChangedRequest | RecordRequest | StatusRequest | HistoryRequest;
type UsageRefusal = { subcommand: 'usage' };

export function parseGateRequest(args: ParsedArgs): GateRequest | UsageRefusal {
  const cwd = textFlag(args, 'cwd');
  const [, subcommand, file, verdict, note, ...surplus] = args._;
  const usage: UsageRefusal = { subcommand: 'usage' };
  if (!subcommand || !['evidence', 'numbers', 'next', 'changed', 'record', 'status', 'history', 'staged', 'reply'].includes(subcommand)) return usage;
  const location = { cwd, vault: args.vault };
  if (subcommand === 'reply') {
    const out = textFlag(args, 'out');
    const replies = textFlag(args, 'replies');
    if (!file || verdict !== undefined || Object.keys(args).some(key => !['_', 'cwd', 'out', 'replies'].includes(key)) ||
        ('out' in args ? !out || 'replies' in args : !replies)) return usage;
    if (out) return { subcommand, cwd, file, destination: { out } };
    if (replies) return { subcommand, cwd, file, destination: { replies } };
    return usage;
  }
  if ('out' in args) return usage;
  if ('defer' in args && subcommand !== 'evidence') return usage;
  if (('parts' in args && subcommand !== 'evidence') || ('replies' in args && subcommand !== 'record')) return usage;
  if (subcommand === 'staged') return { subcommand, ...location, check: Boolean(args.check) };
  if (subcommand === 'history') return verdict === undefined ? { subcommand, ...location, file } : usage;
  if (!file) return usage;

  const draft = { ...location, file };
  switch (subcommand) {
    case 'evidence': {
      const directory = textFlag(args, 'packet');
      const packet = directory ? { directory, run: textFlag(args, 'run') } : undefined;
      const parts = textFlag(args, 'parts');
      if (args.final && !args.changed) return usage;
      if (args.defer && (!args.changed || args.final || 'packet' in args)) return usage;
      if (args.bare && (!args.changed || args.json || 'parts' in args || 'packet' in args)) return usage;
      if ('parts' in args && (!parts || 'packet' in args || verdict !== undefined)) return usage;
      return { subcommand, ...draft, extra: csvList(args.extra), changed: Boolean(args.changed), final: Boolean(args.final), json: Boolean(args.json), packet, ...(args.defer && { defer: true }), ...(args.bare && { bare: true }), ...(parts && { parts }) };
    }
    case 'next':
      return verdict === undefined ? { subcommand, ...draft, extra: csvList(args.extra), json: Boolean(args.json) } : usage;
    case 'numbers':
      return verdict === undefined && Object.keys(args).every(key => ['_', 'json', 'vault', 'cwd'].includes(key))
        ? { subcommand, ...draft, json: Boolean(args.json) } : usage;
    case 'changed':
      return { subcommand, ...draft };
    case 'record': {
      const expect = textFlag(args, 'expect');
      const reply = textFlag(args, 'reply');
      const replies = textFlag(args, 'replies');
      const requested = textFlag(args, 'requested');
      const observed = textFlag(args, 'observed');
      const host = textFlag(args, 'host');
      const manual = Boolean(args.manual);
      const ackScripts = Boolean(args['ack-scripts']);
      const extra = csvList(args.extra);
      if (surplus.length || (args.final && !('replies' in args)) || 'dispatch' in args ||
          ('expect' in args && !SHA256_HEX.test(expect ?? '')) ||
          ('requested' in args && !REVIEW_DETAIL.test(requested ?? '')) ||
          ('observed' in args && !REVIEW_DETAIL.test(observed ?? '')) ||
          ('host' in args && !REVIEW_DETAIL.test(host ?? ''))) return usage;
      if ('replies' in args) {
        if (!replies || 'expect' in args || 'reply' in args || manual || ackScripts || verdict !== undefined) return usage;
      } else if ('reply' in args) {
        if (!reply || !expect || verdict !== undefined || manual) return usage;
      } else {
        if (verdict !== MERIT || !note || manual === Boolean(expect) || requested || observed || host ||
            (manual && (extra.length || ackScripts))) return usage;
      }
      return { subcommand, ...draft, note, expect, reply, ...(replies && { replies, final: Boolean(args.final) }), requested, observed, ...(host && { host }), manual, ackScripts, extra };
    }
    case 'status':
      return { subcommand, ...draft, check: Boolean(args.check) };
    default:
      return usage;
  }
}

type GateOutput =
  | { stream: 'stdout' | 'stderr'; text: string }
  | { stream: 'json'; value: unknown };
type GateResult = { exitCode: ExitCode; output: GateOutput[] };

const result = (exitCode: ExitCode, ...output: GateOutput[]): GateResult => ({ exitCode, output });
const stdout = (text: string): GateOutput => ({ stream: 'stdout', text });
const stderr = (text: string): GateOutput => ({ stream: 'stderr', text });
const refusal = (message: string, exitCode: ExitCode = EXIT_FAIL): GateResult => result(exitCode, stderr(message + '\n'));

type DraftContext = { cwd: string; absoluteFile: string; repoRoot: string; vaultPath: string; now: Date };

// The pre-commit form checks staged content. A git failure throws (exit 2).
function stagedPolicy({ vault, check }: StagedRequest, cwd: string, now: Date): GateResult {
  const hit = loadProjectConfig(cwd, { schema: loadSchema(PLUGIN_ROOT) });
  if (!hit) {
    for (let directory = resolve(cwd); ; directory = dirname(directory)) {
      const candidate = join(directory, PROJECT_CONFIG_FILENAME);
      if (lstatSync(candidate, { throwIfNoEntry: false })) {
        return refusal(`gate: ${screenName(candidate)}: binding exists but cannot be read`, EXIT_ERROR);
      }
      if (dirname(directory) === directory) break;
    }
    return result(EXIT_OK, stdout('staged gated files: none (no .research-vault.json binding here, so nothing is gated)\n'));
  }
  const { path: vaultPath } = resolveVault({ flag: vault ?? null, cwd });
  const rows = teachGate.stagedGates(dirname(hit.path), vaultPath, hit.config, cwd, now, vault);
  const output = rows.length ? rows.map((row) => stdout(`${screenName(row.file)}: ${label(row)}\n`)) : [stdout('staged gated files: none\n')];
  const exitCode = check && rows.some((row) => !row.verdict) ? EXIT_FAIL : EXIT_OK;
  return { exitCode, output };
}

function packetRefusal(error: unknown): GateResult {
  const message = error instanceof Error || isRecord(error) ? error.message : undefined;
  return refusal(`gate: ${screenText(message, ERROR_DISPLAY_MAX)}`);
}

function numbersPolicy({ json }: NumbersRequest, { absoluteFile, repoRoot, vaultPath, now }: DraftContext): GateResult {
  const wrongDraft = () => refusal('gate numbers: only a Markdown draft with headings or a declared repository file can be checked', EXIT_ERROR);
  if (!isMarkdownDraft(absoluteFile) || teachGate.codeLang(repoRoot, absoluteFile)) return wrongDraft();
  const { text, cut, evidence } = teachGate.unitEvidence(absoluteFile, vaultPath, now);
  const problems = evidenceFileProblems({ cut, evidence });
  if (problems.length) return refusal(problems.map(problem => `gate: ${problem}`).join('\n'));
  if (!cut.markdown) return wrongDraft();

  const files = cut.evidenceFiles?.files.map(({ id }) => id) ?? [];
  const byUnit = new Map(cut.units.map(({ id: unit }) => [unit,
    [...new Set([...evidence.list([unit]).ids, ...files])].flatMap(id => {
      const text = evidence.text(id);
      return text === undefined ? [] : [{ id, text }];
    }),
  ]));
  const { lines, counts, numbers, withoutEvidence } = checkNumbers(text, cut.ranges, byUnit);
  if (json) return result(EXIT_OK, { stream: 'json', value: {
    file: screenName(teachGate.ledgerKey(repoRoot, absoluteFile)), counts,
    numbers: numbers.map(number => ({ ...number, unit: screenName(number.unit) })),
    withoutEvidence: withoutEvidence.map(item => ({ ...item, unit: screenName(item.unit) })),
  } });

  const uncited = new Set(withoutEvidence.map(({ unit }) => unit));
  const summary = `numbers: ${counts.checked} checked in ${counts.units} ${counts.units === 1 ? 'unit' : 'units'}; ${counts.occurs} occur, ${counts.rounded} rounded, ${counts.scaled} scaled, ${counts.none} in no evidence`;
  const findings = numbers.flatMap(number => {
    const { unit, line, result } = number;
    const start = `${screenName(unit)} line ${line}: ${number.number}`;
    if (result === 'scaled') return [`${start} scaled: the evidence has ${number.evidence.join(', ')}`];
    if (result !== 'none' || uncited.has(unit)) return [];
    return [`${start} in no evidence of this unit: ${JSON.stringify(screenText(lines[line - 1]))}`];
  });
  const noEvidence = withoutEvidence.map(({ unit, count }) => `no evidence: ${screenName(unit)} (${count} ${count === 1 ? 'number' : 'numbers'})`);
  return result(EXIT_OK, stdout([summary, ...findings, ...noEvidence,
    'An occurrence is no support: the number can stand there about something else.', ''].join('\n')));
}

function deferralWarnings(deferred: readonly string[]) {
  return deferred.length ? [stderr(`gate: left out, only the list they inherit grew: ${deferred.map(screenName).join(', ')}. They are asked about in a later round.\n`)] : [];
}

function partsPolicy(directory: string, json: boolean, { cwd, absoluteFile, repoRoot, vaultPath }: DraftContext,
  prepared: ReturnType<typeof prepareRound>, round: ReturnType<typeof planRound>,
): GateResult {
  const fail = (message: string) => refusal(`gate: --parts: ${message}`);
  if (!acceptsParts(absoluteFile, prepared)) return fail('only a Markdown draft with headings is reviewed in parts');
  const folder = resolve(cwd, directory);
  if ([folder, absoluteFile, vaultPath].some(path => screenText(path, Infinity) !== path)) return fail('use paths that print as written');
  if (mayBeInside(vaultPath, folder)) return fail('the directory must be outside the vault');
  const parts = cutParts(prepared, round);
  if (!parts.length) return fail('no unit to review');
  const files = prepared.review.cut.evidenceFiles?.files ?? [];
  if (files.length) {
    let gitTop = '';
    try {
      gitTop = runGit(['rev-parse', '--show-toplevel'], { cwd: dirname(absoluteFile), repositoryFromPath: true }).replace(/\r?\n$/, '');
    } catch { /* A binding can be used outside Git. */ }
    if (mayBeInside(repoRoot, folder) || (gitTop && mayBeInside(gitTop, folder))) {
      return fail('the directory must be outside the repository, since it holds a copy of its files');
    }
  }
  const reviewVault = files.length ? join(folder, REVIEW_COPY) : vaultPath;
  const { reviewHash, extra, deferred } = round;
  const kept = [...round.kept.keys()];
  const size = evidenceSize(round.evidence, round.asked);
  const command = `research-vault gate record ${shellQuote(absoluteFile)} --replies ${shellQuote(folder)} --vault ${shellQuote(vaultPath)}` +
    (extra.length ? ` --extra ${shellQuote(extra.join(','))}` : '') + (round.final ? ' --final' : '');
  if (extra.some(id => screenText(id, Infinity) !== id)) return fail('use evidence ids that print as written');
  const prompts = parts.map(({ number, size, round }) => ({
    path: join(folder, partPromptName(number)),
    text: `Draft: ${absoluteFile}\nVault: ${reviewVault}\nEvidence (read ONLY these vault entries):\n` +
      renderRound(prepared.review.snapshot.file, round),
    number, units: round.asked, entries: size.entries, bytes: size.bytes,
  }));
  try { mkdirSync(folder, files.length ? { mode: PRIVATE_FOLDER } : undefined); }
  catch (error) { return fail(errorCode(error) === 'EEXIST' ? 'the directory already exists' : screenText(error instanceof Error ? error.message : error, ERROR_DISPLAY_MAX)); }
  try {
    if (files.length) writeReviewCopy(vaultPath, reviewVault, files, { list: true });
    for (const { path, text } of prompts) {
      if (mayBeInside(vaultPath, path) || !lstatSync(folder).isDirectory()) throw new Error('the prompt directory changed');
      writeFileSync(path, text, { flag: 'wx' });
    }
  }
  catch (error) {
    if (files.length) rmSync(folder, { recursive: true, force: true });
    return fail(`writing prompts in ${folder} failed: ${screenText(error instanceof Error ? error.message : error, ERROR_DISPLAY_MAX)}`);
  }
  const summary = prompts.map(({ text: _text, ...part }) => part);
  const warnings = [...deferralWarnings(deferred), stderr(renderEvidenceSize(size) + '\n')];
  if (kept.length) warnings.unshift(stderr(`gate: not asked again, supported in a failed round: ${kept.map(screenName).join(', ')}\n`));
  if (round.needsDecision.length && !round.final) warnings.push(stderr(`gate: decision needed: ${round.needsDecision.map(screenName).join(', ')}\n`));
  for (const part of parts) {
    warnings.push(stderr(renderLargestEntries(part.round.evidence, part.number)));
    if (part.size.bytes <= LARGE_EVIDENCE_BYTES) continue;
    const first = part.round.asked[0] ?? '';
    const inherited = part.round.reply.units.filter(({ basis }) => basis === 'section').length;
    const rows = inherited ? ` and ${inherited} ${inherited === 1 ? 'row that uses' : 'rows that use'} its list` : '';
    const advice = inherited ? "name entries in the rows that need them and take them off the section's comment, or to cite excerpts" : 'cite excerpts';
    warnings.push(stderr(`gate: part ${part.number} is over ${LARGE_EVIDENCE_BYTES} bytes: ${screenName(first)}${rows}. It may help to ${advice}.\n`));
  }
  if (json) return result(EXIT_OK, { stream: 'json', value: { reviewHash, size, kept, ...(deferred.length && { deferred }), parts: summary } }, ...warnings);
  return result(EXIT_OK, ...summary.map(({ path, units, entries, bytes }) =>
    stdout(`${path}: ${units.length} units, ${entries} entries, ${bytes} bytes\n`)), stdout(command + '\n'), ...warnings);
}

function evidencePolicy(
  { extra, changed, defer, final, json, bare, packet: packetRequest, parts }: EvidenceRequest,
  context: DraftContext,
): GateResult {
  const { cwd, absoluteFile, repoRoot, vaultPath, now } = context;
  const prepared = prepareRound(teachGate, repoRoot, absoluteFile, vaultPath, now);
  if (prepared.review.replayLimited) return refusal(`gate: ${REPLAY_LIMIT_REASON}; run gate next for the draft`);
  const named = prepared.review.cut.evidenceFiles;
  if (parts && !changed && !named) return refusal(USAGE, EXIT_ERROR);
  const problems = evidenceFileProblems(prepared.review, extra);
  if (problems.length) return refusal(problems.map(problem => `gate: ${problem}`).join('\n'));
  if (named && !parts) return refusal("gate: this draft names files of its repository; add --parts '<new folder>'");
  const round = planRound(prepared, { attempt: 1 + roundAttempts(prepared.rows), changed, defer: defer === true, extra, final, mode: packetRequest ? 'packet' : 'vault' });
  if (round.finalProblem) return refusal(`gate: ${round.finalProblem}`);
  if (parts) return partsPolicy(parts, json, context, prepared, round);
  const { evidence, reviewHash, asked, deferred } = round;
  let packet = null;
  if (packetRequest) {
    try { packet = buildPacket(vaultPath, evidence.entries, resolve(cwd, packetRequest.directory), packetRequest.run, PLUGIN_ROOT, now); }
    catch (error) { return packetRefusal(error); }
  }
  const size = evidenceSize(evidence, asked);
  const largest = size.bytes > LARGE_EVIDENCE_BYTES ? [stderr(renderLargestEntries(evidence))] : [];
  const warnings = deferralWarnings(deferred);
  const kept = [...round.kept.keys()];
  if (json) {
    const { wholeFileUnits: _wholeFileUnits, uncitedUnits: _uncitedUnits, codeAgeExemptIds: _codeAgeExemptIds, ...list } = evidence;
    return result(EXIT_OK, { stream: 'json', value: { ...list, units: roundUnits(round), size,
      ...(changed && { changed: asked }), ...(packet && { packet }), ...(kept.length && { kept }),
      ...(deferred.length && { deferred }), reviewHash } }, ...warnings, ...largest);
  }
  let text = renderRound(prepared.review.snapshot.file, round, bare ? 'bare' : 'fenced');
  if (packet) text += `packet: ${screenName(packet.dir)} (${packet.excerpted} of ${packet.entries} entries cut to the lines around this run's quotes; a round on it can fail the draft and cannot pass it)\n`;
  const output = [stdout(text + `review hash: ${reviewHash}\n`)];
  if (kept.length) output.push(stderr(`gate: not asked again, supported in a failed round: ${kept.map(screenName).join(', ')}\n`));
  if (round.needsDecision.length && !final) output.push(stderr(`gate: decision needed: ${round.needsDecision.map(screenName).join(', ')}\n`));
  output.push(...warnings, stderr(`${renderEvidenceSize(size)}\n`), ...largest);
  return { exitCode: EXIT_OK, output };
}

function nextForDraft({ cwd, repoRoot, absoluteFile, vaultPath, now }: DraftContext, extra: readonly string[]) {
  const ledger = ledgerReader();
  const prepared = prepareRound(teachGate, repoRoot, absoluteFile, vaultPath, now, { ledger });
  const { review: { snapshot, state, decision, reduced, evidence, replayLimited, superseded }, code } = prepared;
  const file = snapshot.file;
  const ledgerState = ledger(repoRoot);
  const rows = replayLimited ? [] : ledgerState.byFile.get(file)?.slice(-UNUSABLE_LIMIT).map(({ row }) => row) ?? [];
  const lines = ledgerState.damaged.filter(item => item.file === null || item.file === file).map(item => item.line);
  const log = join(teachGate.recordContext(repoRoot, absoluteFile).logFolder ?? repoRoot, 'GATE-LOG.md');
  const invocation = (subcommand: string, options: string) =>
    gateInvocation(subcommand, absoluteFile, options, vaultPath, extra);
  const repair = replayLimited || (!decision.verdict && lines.length > 0);
  const citations = repair || decision.verdict ? [] : evidence.citationRows().filter(row => row.status !== 'ok').map(row =>
    renderCheckRow({ file: relative(cwd, absoluteFile), code: Boolean(code) }, row));
  if (!repair && !decision.verdict) {
    citations.push(...evidenceFileProblems(prepared.review, extra).map(problem => screenText(problem, ERROR_DISPLAY_MAX)));
    for (const { entry, note } of evidence.indirectSuperseded(decision.units, extra)) {
      const reason = screenText(supersededReason(entry));
      citations.push(note === undefined ? `--extra names ${screenName(entry.id)}, ${reason}`
        : `the note ${screenName(note)} has the source ${screenName(entry.id)}, ${reason}`);
    }
  }
  const units = decision.units.flatMap(unit => {
    const pending = reduced.units.get(unit);
    return pending ? [{ unit, needs: pending.needs, failedRounds: pending.failedRounds, findings: pending.findings }] : [];
  });
  const named = prepared.review.cut.evidenceFiles;
  let merit = null;
  let review;
  let replies;
  let partRepliesPending = false;
  let deferrable = 0;
  let finalOptions = '--changed --final';
  let options = '--changed';
  if (!repair && !decision.verdict && !citations.length) {
    const deciding = units.some(unit => unit.needs === 'decision' || unit.needs === 'controller');
    const markdown = acceptsParts(absoluteFile, prepared);
    const attempt = 1 + roundAttempts(prepared.rows);
    const round = planRound(prepared, { attempt, changed: true, extra });
    const last = rows.at(-1);
    const final = !reduced.final && deciding ? planRound(prepared, { attempt, changed: true, final: true, extra }) : undefined;
    if (markdown && final && !final.finalProblem && (named || evidenceSize(final.evidence, final.asked).bytes > LARGE_EVIDENCE_BYTES)) {
      finalOptions += " --parts '<new folder>'";
    }
    const unusable = prepared.rows.filter(({ row }) => row.event === CLAIMS_UNUSABLE && typeof row.parts === 'number');
    const candidates = unusable.length ? [...changedRoundCandidates(prepared, round)] : [];
    if (final) candidates.push(final);
    const waiting = last && pendingParts(last, candidates);
    partRepliesPending = Boolean(waiting || unusable.some(({ row }) => pendingParts(row, candidates)));
    if (waiting) {
      replies = invocation('record', "--replies '<same folder>'") + (waiting.final ? ' --final' : '');
    }
    review = { reviewUnits: round.asked, keptUnits: round.kept.size };
    deferrable = round.deferrable.length;
    const toReview = units.filter(unit => unit.needs === 'review');
    const mayDecide = toReview.every(({ unit }) => reduced.units.get(unit)?.mayDecide);
    const unreviewed = toReview.filter(({ unit }) => reduced.units.get(unit)?.unreviewed).map(({ unit }) => unit);
    if (mayDecide && (deciding || toReview.length)) {
      merit = { reviewHash: round.reviewHash, command: invocation('record', `MERIT '<heading>' --expect ${round.reviewHash}`), unreviewed };
    }
    if (markdown && (named || evidenceSize(round.evidence, round.asked).bytes > LARGE_EVIDENCE_BYTES)) options += " --parts '<new folder>'";
  }
  return nextAction({
    file, verdict: typeof decision.verdict === 'string' ? decision.verdict : null, final: reduced.final,
    ...(repair && { ledger: { path: join(repoRoot, LEDGER_FILENAME), lines, ...(replayLimited && { replayLimited }) } }),
    citations, rows, draftReviewHash: state.reviewHash, log, units, partRepliesPending, deferrable,
    ...(!decision.verdict && { superseded }), ...(review && { review }),
    commands: {
      ...(replies && { replies }),
      evidence: invocation('evidence', options),
      final: invocation('evidence', finalOptions),
      merit,
    },
  });
}

function nextPolicy({ extra, json }: NextRequest, context: DraftContext): GateResult {
  const next = nextForDraft(context, extra);
  const exitCode = next.action === 'none' ? EXIT_OK : EXIT_FAIL;
  if (!json) return result(exitCode, stdout(renderNext(next) + '\n'));
  const { file, units, findings, ledger, superseded } = next;
  return result(exitCode, { stream: 'json', value: {
    ...next, file: screenText(file, Infinity),
    units: units.map(item => ({ ...item, unit: screenText(item.unit, Infinity) })),
    ...(next.reviewUnits && { reviewUnits: next.reviewUnits.map(unit => screenText(unit, Infinity)) }),
    ...(next.decisionUnits && { decisionUnits: next.decisionUnits.map(unit => screenText(unit, Infinity)) }),
    ...(next.unreviewed && { unreviewed: next.unreviewed.map(unit => screenText(unit, Infinity)) }),
    findings: findings.map(item => ({ ...item, unit: screenText(item.unit, Infinity) })),
    ...(superseded && { superseded: superseded.map(entry => ({
      id: screenText(entry.id, Infinity),
      superseded_by: entry.superseded_by === null ? null : screenText(entry.superseded_by, Infinity),
      units: entry.units.map(unit => screenText(unit, Infinity)),
    })) }),
    ...(ledger && { ledger: { ...ledger, path: screenText(ledger.path, Infinity) } }),
  } });
}

function changedPolicy({ repoRoot, absoluteFile, vaultPath }: DraftContext): GateResult {
  const { decision: { units }, replayLimited } = teachGate.draftDecision(repoRoot, absoluteFile, { vaultPath });
  const changed = teachGate.renderChangedUnits(repoRoot, absoluteFile, units);
  return replayLimited
    ? result(EXIT_FAIL, stdout(`${changed}reason: ${REPLAY_LIMIT_REASON}; run gate next for the draft\n`))
    : result(units.length ? EXIT_FAIL : EXIT_OK, stdout(changed));
}

function recordPolicy(request: RecordRequest, context: DraftContext): GateResult {
  const { cwd, absoluteFile, repoRoot, vaultPath, now } = context;
  let reply;
  if (request.reply) {
    const file = screenName(request.file);
    const fileSizeRefusal = (limit: number) => refusal(`gate: ${file}: --reply is not a file of at most ${limit} bytes; nothing recorded`);
    const path = resolve(cwd, request.reply);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > REPORT_MAX_BYTES) return fileSizeRefusal(REPORT_MAX_BYTES);
    reply = readFileSync(path);
    if (reply.length > REPORT_MAX_BYTES) return fileSizeRefusal(REPORT_MAX_BYTES);
    const { text, report } = decodeReply(reply);
    if ((report ? Buffer.byteLength(text) : reply.length) > REPLY_MAX_BYTES) {
      return report
        ? refusal(`gate: ${file}: the response in the --reply report is over ${REPLY_MAX_BYTES} bytes; nothing recorded`)
        : fileSizeRefusal(REPLY_MAX_BYTES);
    }
  }
  const replies = request.replies && resolve(cwd, request.replies);
  const recorded = teachGate.record(repoRoot, absoluteFile, vaultPath, { ...request, reply, replies }, now);
  if (recorded.row) {
    try { appendUsage(vaultPath, { kind: LEDGER_USAGE_KIND, folder: realpathSync(repoRoot) }, now); }
    catch { /* The claims row was saved. Usage is advisory. */ }
  }
  const after = recorded.row && nextForDraft(context, request.extra);
  const next = after?.action;
  const lines = [recorded.text];
  if (after && recorded.row?.event === CLAIMS_PROVISIONAL) {
    const names = (need: 'decision' | 'controller') => after.units.filter(unit => unit.needs === need).map(({ unit }) => screenName(unit)).join(', ');
    const deciding = names('decision');
    const scripts = names('controller');
    if (deciding) lines.push(renderGateLine('provisional', `a decision is needed for ${deciding}`));
    if (scripts) lines.push(renderGateLine('provisional', `scripts not acknowledged: ${scripts}. Read them and add --ack-scripts`));
  }
  const { supported } = recorded;
  if (after && supported) {
    const needs = new Map(after.units.map(({ unit, needs }) => [unit, needs]));
    const names = (need: 'nothing' | 'decision') => supported.filter(unit => needs.get(unit) === need).map(screenName).join(', ');
    const kept = names('nothing');
    const deciding = names('decision');
    lines.push(`supported and kept for the next round: ${kept || 'none'}`);
    if (deciding) lines.push(renderGateLine('supported in the final round and need a decision', deciding));
  }
  if (recorded.row?.event === CLAIMS_UNUSABLE) {
    if (next === 'ask-person') lines.push(`reason: ${GATE_ACTIONS[next]}`);
    else lines.push(replies
      ? `reason: ${CORRECT_PART_REPLIES}`
      : 'reason: Resubmit a corrected copy from the reviewer or repair syntax only. Use the same review hash and extra evidence.');
  }
  if (replies && recorded.status === EXIT_OK) {
    const problem = removeReviewCopy(replies);
    if (problem) lines.push(`review copy kept: ${problem}`);
  }
  if (next) lines.push(`next: ${next}`);
  const text = lines.join('\n');
  return recorded.status === EXIT_OK ? result(EXIT_OK, stdout(text + '\n')) : refusal(text);
}

function statusPolicy({ check }: StatusRequest, { absoluteFile, repoRoot, vaultPath, now }: DraftContext): GateResult {
  const ledger = ledgerReader();
  const vaultViews = new Map();
  const options = { vaultPath, ledger, now, vaultViews };
  let status = teachGate.gateStatus(repoRoot, absoluteFile, options);
  if (!status.verdict && !status.replayLimited && status.damaged === undefined && !ledger(repoRoot).byFile.has(status.file)) {
    const run = teachGate.runApproval(absoluteFile, vaultPath, status.sha256, options);
    if (run) status = { ...run, file: status.file };
  }
  const statusWithMissing = status.verdict || status.replayLimited ? status : { ...status, missing: teachGate.missingEvidence(repoRoot, absoluteFile, vaultPath, status.units, {}, null, now, vaultViews) };
  return result(check && !statusWithMissing.verdict ? EXIT_FAIL : EXIT_OK, stdout(`${screenName(statusWithMissing.file)}: ${label(statusWithMissing)} @ ${statusWithMissing.sha256.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}${!statusWithMissing.replayLimited && statusWithMissing.units?.length && !(statusWithMissing.units.length === 1 && statusWithMissing.units[0] === 'all') ? ` (changed units: ${statusWithMissing.units.map(screenName).join(', ')})` : ''}\n`));
}

function gatePolicy(request: GateRequest | UsageRefusal, now: Date): GateResult {
  if (request.subcommand === 'usage') return refusal(USAGE, EXIT_ERROR);
  const cwd = request.cwd ?? process.cwd();
  if (request.subcommand === 'staged') return stagedPolicy(request, cwd, now);
  if (request.subcommand === 'reply') {
    const { destination } = request;
    try {
      const saved = saveTranscriptReply(resolve(cwd, request.file), 'out' in destination
        ? { out: resolve(cwd, destination.out) }
        : { replies: resolve(cwd, destination.replies) });
      return result(EXIT_OK, stdout(`${screenText(saved.path, ERROR_DISPLAY_MAX)}  ${saved.size} bytes\n`));
    } catch (error) {
      return refusal(`gate reply: ${screenText(error instanceof Error ? error.message : error, ERROR_DISPLAY_MAX)}`);
    }
  }

  const { file } = request;
  if (file === undefined) {
    const { path: vaultPath } = resolveVault({ flag: request.vault ?? null, cwd });
    return result(EXIT_OK, stdout(listLedgers(vaultPath)));
  }
  const absoluteFile = resolve(cwd, file);
  const { path: vaultPath } = resolveVault({ flag: request.vault ?? null, cwd: dirname(absoluteFile) });
  // A vault entry outside any bound repo (e.g. a synthesis in an OS-default vault) is
  // gated with the vault directory as the ledger root.
  const repoRoot = ledgerRoot(absoluteFile, vaultPath);
  if (!repoRoot) {
    return refusal(`gate: ${screenName(file)} is not inside a repo bound with .research-vault.json`, EXIT_ERROR);
  }

  const context = { cwd, absoluteFile, repoRoot, vaultPath, now };
  switch (request.subcommand) {
    case 'evidence': return evidencePolicy(request, context);
    case 'numbers': return numbersPolicy(request, context);
    case 'next': return nextPolicy(request, context);
    case 'changed': return changedPolicy(context);
    case 'record': return recordPolicy(request, context);
    case 'status': return statusPolicy(request, context);
    case 'history': return result(EXIT_OK, stderr(`ledger: ${screenName(join(repoRoot, LEDGER_FILENAME))}\n`),
      stdout(draftHistory(repoRoot, teachGate.ledgerKey(repoRoot, absoluteFile))));
  }
}

function renderGateOutput(output: GateOutput): void {
  if (output.stream === 'json') process.stdout.write(JSON.stringify(output.value, null, JSON_INDENT) + '\n');
  else process[output.stream].write(output.text);
}

export function renderGateResult({ exitCode, output }: GateResult): ExitCode {
  for (const write of output) renderGateOutput(write);
  return exitCode;
}

export async function run(args: ParsedArgs): Promise<number> {
  const now = new Date();
  const request = parseGateRequest(args.cwd === undefined ? { ...args, cwd: process.cwd() } : args);
  try {
    return renderGateResult(gatePolicy(request, now));
  } catch (error) {
    if (!(error instanceof Error) || errorCode(error) !== LEDGER_BUSY) throw error;
    return renderGateResult(refusal(`gate: ${error.message}; nothing recorded`));
  }
}
