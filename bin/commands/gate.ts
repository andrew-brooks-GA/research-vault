// Claims-gate CLI: derive a draft's evidence list, record a reviewer verdict keyed to the
// draft's content hash, and report whether the current content carries a passing verdict.
import { resolve, dirname, join } from 'node:path';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveVault } from '../lib/resolve.ts';
import { loadProjectConfig, PROJECT_CONFIG_FILENAME } from '../lib/projectconfig.ts';
import { loadSchema } from '../lib/schema.ts';
import { csvList, textFlag } from '../lib/args.ts';
import { FAIL_AS_SENT, isVerdict, LEDGER_BUSY, VERDICTS } from '../lib/gate-contract.ts';
import { renderEvidence, renderVerification } from '../lib/gate-render.ts';
import { appendLedgerRow, ledgerReader, ledgerRoot, ledgerTransaction, PACKET_EVENT } from '../lib/gate-ledger.ts';
import type { LedgerRow, ReadLedger } from '../lib/gate-ledger.ts';
import { readVersions } from '../lib/codelinks.ts';
import { passing } from '../lib/gate-decision.ts';
import { teachGate } from '../lib/teach-gate.ts';
import type { RoundFields } from '../lib/gate-round.ts';
import { dispatchHash, prepareRound, roundFields, roundHash, verdictExcerpts, verdictPins } from '../lib/gate-round.ts';
import { pinEvidencePrints } from '../lib/pin-evidence.ts';
import { FIT_PATH_LINE_BREAK_RE } from '../lib/fit-store.ts';
import { FIT_HASH_DISPLAY_DIGITS, FIT_UNSUPPORTED_REFERENCE, fitStatus, fitSubject, prepareRubric, recordFit } from '../lib/fit.ts';
import { buildPacket } from '../lib/packet.ts';
import { evidenceSize, renderEvidenceSize } from '../lib/evidence-size.ts';
import { screenName, screenText } from '../lib/screen.ts';
import { errorCode, isRecord } from '../lib/unknowns.ts';
import type { ParsedArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import type { ExitCode } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';

type StagedGate = ReturnType<typeof teachGate.stagedGates>[number];

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GATE_HASH_DISPLAY_HEX_DIGITS = 12;
// A real reply is about ten thousand bytes.
const REPLY_MAX_BYTES = 262_144;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
// Keep packet refusal messages readable at their usual lengths.
const ERROR_DISPLAY_MAX = 4096;
// `none (reviewer changed)`: the file's passing rows were given by another version of the reviewer.
// Issue 72 item 12: a file with no verdict names each cause the gate can see: another reviewer, cited ids this vault lacks,
// or (gate staged) a file beside it whose staged and working copies differ.
const label = (gateState: Pick<StagedGate, 'verdict' | 'reviewerChanged' | 'ended' | 'missing' | 'differs' | 'content' | 'unfresh' | 'unverified' | 'damaged'>) => {
  if (gateState.verdict) return gateState.verdict;
  const why = [
    gateState.damaged !== undefined && `ledger line ${gateState.damaged} cannot be read`,
    typeof gateState.content === 'string' && `content ${gateState.content}`,
    gateState.reviewerChanged && 'reviewer changed',
    ...(gateState.ended ?? []).map(id => `the excerpt ${screenName(id)} it rests on changed or no longer stands`),
    gateState.missing && `${gateState.missing} cited id${gateState.missing === 1 ? '' : 's'} not in this vault`,
    ...(gateState.differs ?? []).map(path => `${screenName(path)}: staged and working copies differ`),
    ...(gateState.unfresh ?? []).map(pin => `${screenText(pin.reason, ERROR_DISPLAY_MAX)} in ${screenName(pin.unit)}`),
    ...(gateState.unverified ?? []).map(pin => `verification required: ${screenName(pin.id)}@${screenName(pin.key)}=${screenText(pin.version, ERROR_DISPLAY_MAX)} in ${screenName(pin.unit)}`),
  ].filter(Boolean);
  return why.length ? `none (${why.join('; ')})` : 'none';
};
const USAGE = `usage: research-vault gate evidence <draft> [--extra ids] [--changed] [--json] [--packet <dir> --run <key>] | changed <draft> | record <file> <${VERDICTS.join('|')}> [note] [--expect <hash>] | record <file> ${FAIL_AS_SENT} [note] --reply <file> --dispatch <hash> [--extra ids] | rubric <lesson page> | fit <lesson page> | status <file> [--check] | staged [--check]`;

type GateLocation = { cwd: string | undefined; vault: ParsedArgs['vault'] };
type GateFile = GateLocation & { file: string };
type StagedRequest = GateLocation & { subcommand: 'staged'; check: boolean };
type EvidenceRequest = GateFile & {
  subcommand: 'evidence';
  extra: string[];
  changed: boolean;
  json: boolean;
  packet: { directory: string; run: string | undefined } | undefined;
};
type ChangedRequest = GateFile & { subcommand: 'changed' };
type RecordRequest = GateFile & {
  subcommand: 'record';
  verdict: string;
  note: string | undefined;
  expect: string | undefined;
  reply: { file: string; dispatch: string; extra: string[] } | undefined;
};
type RubricRequest = GateFile & { subcommand: 'rubric' };
type FitRequest = GateFile & { subcommand: 'fit' };
type StatusRequest = GateFile & { subcommand: 'status'; check: boolean };
type GateRequest = StagedRequest | EvidenceRequest | ChangedRequest | RecordRequest | RubricRequest | FitRequest | StatusRequest;
type UsageRefusal = { subcommand: 'usage' };

export function parseGateRequest(args: ParsedArgs): GateRequest | UsageRefusal {
  const cwd = textFlag(args, 'cwd');
  const [, subcommand, file, verdict, note] = args._;
  const usage: UsageRefusal = { subcommand: 'usage' };
  if (!subcommand || !['evidence', 'changed', 'record', 'rubric', 'fit', 'status', 'staged'].includes(subcommand)) return usage;
  const location = { cwd, vault: args.vault };
  if (subcommand === 'staged') return { subcommand, ...location, check: Boolean(args.check) };
  if (!file) return usage;

  const draft = { ...location, file };
  switch (subcommand) {
    case 'evidence': {
      const directory = textFlag(args, 'packet');
      const packet = directory ? { directory, run: textFlag(args, 'run') } : undefined;
      return { subcommand, ...draft, extra: csvList(args.extra), changed: Boolean(args.changed), json: Boolean(args.json), packet };
    }
    case 'changed':
      return { subcommand, ...draft };
    case 'record': {
      const expect = textFlag(args, 'expect');
      // --expect (or --expect=<hash>) is refused unless it is a SHA-256 in hex.
      if (verdict === undefined || !isVerdict(verdict) || ('expect' in args && !SHA256_HEX.test(expect ?? ''))) return usage;
      const replyFile = textFlag(args, 'reply');
      const dispatch = textFlag(args, 'dispatch');
      let reply;
      // --reply and --dispatch go together, and only with a failed round.
      if ('reply' in args || 'dispatch' in args) {
        if (!replyFile || verdict !== FAIL_AS_SENT || !dispatch || !SHA256_HEX.test(dispatch)) return usage;
        reply = { file: replyFile, dispatch, extra: csvList(args.extra) };
      }
      return { subcommand, ...draft, verdict, note, expect, reply };
    }
    case 'rubric':
    case 'fit':
      return verdict === undefined ? { subcommand, ...draft } : usage;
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
type Emit = (output: GateOutput) => void;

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

function lessonFitPolicy({ subcommand, file }: RubricRequest | FitRequest, { absoluteFile, repoRoot, now }: DraftContext): GateResult {
  try {
    const subject = fitSubject(absoluteFile);
    if (!subject) {
      return refusal(`gate ${subcommand}: ${screenName(file)} is not a lesson page with a path line`);
    }
    const fit = subcommand === 'rubric' ? prepareRubric(repoRoot, subject) : recordFit(repoRoot, subject, now);
    if ('refusal' in fit) return refusal(fit.refusal.join('\n'));
    const output = [stdout(fit.lines.join('\n') + '\n')];
    if ('cleanupWarning' in fit && fit.cleanupWarning) output.push(stderr(fit.cleanupWarning + '\n'));
    const exitCode = 'verdict' in fit && fit.verdict === 'MISFIT' ? EXIT_FAIL : EXIT_OK;
    return { exitCode, output };
  } catch (err) {
    const message = err instanceof Error ? err.message : undefined;
    // Named references contain only ASCII letters, digits, ampersands and semicolons.
    const diagnostic = errorCode(err) === FIT_UNSUPPORTED_REFERENCE ? message : screenText(message, ERROR_DISPLAY_MAX);
    return refusal(`gate ${subcommand}: ${diagnostic}`);
  }
}

function packetRefusal(error: unknown): GateResult {
  const message = error instanceof Error || isRecord(error) ? error.message : undefined;
  return refusal(`gate: ${screenText(message, ERROR_DISPLAY_MAX)}`);
}

function evidencePolicy(
  { extra, changed: changedOnly, json, packet: packetRequest }: EvidenceRequest,
  { cwd, absoluteFile, repoRoot, vaultPath, now }: DraftContext,
): GateResult {
  // What gate record --expect compares: the hash of what a row would store, taken before the list is derived.
  const ledger = ledgerReader();
  if (packetRequest) {
    // Refuse a packet on ledger I/O errors before preparing the round or writing its files.
    try { ledger(repoRoot); }
    catch (error) { return packetRefusal(error); }
  }
  const prepared = prepareRound(teachGate, repoRoot, absoluteFile, vaultPath, now, undefined, { ledger });
  const { reviewHash, sha256 } = prepared.state;
  // With --changed, the list of a Markdown draft or a short page holds only the citations in the changed units
  // (evidenceFor), and a unit whose support a failed round keeps is not among them (gate-round.ts).
  const { round, evidence } = prepared.read(changedOnly, extra);
  const changed = changedOnly ? round.asked : null;
  const kept = Object.keys(round.kept);
  const roundReviewHash = roundHash(reviewHash, round);
  // An evidence packet for a run's own synthesis (spec 54 item 5): built before anything is printed, or not at all.
  let packet = null;
  if (packetRequest) {
    // A round on a packet keeps no support, and its reply does not say it was one: the ledger does.
    const mark = () => appendLedgerRow(repoRoot, { ts: now.toISOString(), event: PACKET_EVENT, file: teachGate.ledgerKey(repoRoot, absoluteFile), sha256 }, { reader: ledger, now });
    try { packet = buildPacket(vaultPath, evidence.entries, resolve(cwd, packetRequest.directory), packetRequest.run, PLUGIN_ROOT, now, mark); }
    catch (error) { return packetRefusal(error); }
  }
  const dispatch = changed?.length && !packet && !prepared.code ? dispatchHash(teachGate.ledgerKey(repoRoot, absoluteFile), reviewHash, changed, extra, teachGate.unitEvidence(absoluteFile, vaultPath, now)) : null;
  const size = evidenceSize(evidence, round.asked);
  if (json) {
    const { wholeFileUnits: _wholeFileUnits, uncitedUnits: _uncitedUnits, ...list } = evidence;
    return result(EXIT_OK, { stream: 'json', value: { ...list, size, ...(changed && { changed }), ...(packet && { packet }), ...(kept.length && { kept }), ...(dispatch && { dispatchHash: dispatch }), reviewHash: roundReviewHash } });
  }
  let text = renderEvidence(evidence);
  text += changed ? teachGate.renderChangedUnits(repoRoot, absoluteFile, changed, evidence.units) : renderVerification(evidence.units);
  if (packet) text += `packet: ${screenName(packet.dir)} (${packet.excerpted} of ${packet.entries} entries cut to the lines around this run's quotes; a round on it can fail the draft and cannot pass it)\n`;
  if (dispatch) text += `dispatch hash: ${dispatch}\n`;
  text += `review hash: ${roundReviewHash}\n`;
  const output = [stdout(text)];
  if (kept.length) output.push(stderr(`gate: not asked again, supported in a failed round: ${kept.map(screenName).join(', ')}\n`));
  output.push(stderr(`${renderEvidenceSize(size)}\n`));
  return { exitCode: EXIT_OK, output };
}

function changedPolicy({ repoRoot, absoluteFile, vaultPath }: DraftContext): GateResult {
  const units = teachGate.changedUnits(repoRoot, absoluteFile, { vaultPath });
  return result(units.length ? EXIT_FAIL : EXIT_OK, stdout(teachGate.renderChangedUnits(repoRoot, absoluteFile, units)));
}

function recordPolicy(request: RecordRequest, context: DraftContext): GateResult {
  const { cwd, absoluteFile, repoRoot, now } = context;
  const { file, reply } = request;
  const language = teachGate.codeLang(repoRoot, absoluteFile);
  let replyText: string | undefined;
  if (reply !== undefined) {
    const replyFile = resolve(cwd, reply.file);
    const stat = statSync(replyFile, { throwIfNoEntry: false });
    const replyRefusal = language ? 'a code file keeps nothing of a failed round; record it without --reply'
      : !stat?.isFile() || stat.size > REPLY_MAX_BYTES ? `--reply is not a file of at most ${REPLY_MAX_BYTES} bytes` : null;
    if (replyRefusal) return refusal(`gate: ${screenName(file)}: ${replyRefusal}; nothing recorded`);
    replyText = readFileSync(replyFile, 'utf8');
    if (Buffer.byteLength(replyText) > REPLY_MAX_BYTES) return refusal(`gate: ${screenName(file)}: --reply is not a file of at most ${REPLY_MAX_BYTES} bytes; nothing recorded`);
  }
  let decision: (GateResult & { row?: LedgerRow }) | undefined;
  ledgerTransaction(repoRoot, state => {
    decision = decideRecord(request, context, language, () => state, replyText);
    return decision.row ?? null;
  }, { now });
  if (!decision) throw new Error('no ledger decision');
  return decision;
}

function decideRecord(
  { file, verdict, note, expect, reply }: RecordRequest,
  { absoluteFile, repoRoot, vaultPath, now }: DraftContext,
  language: ReturnType<typeof teachGate.codeLang>,
  ledger: ReadLedger,
  replyText: string | undefined,
): GateResult & { row?: LedgerRow } {
  const code = language && { lang: language.lang, versions: readVersions(language.cfg, language.codeRoot) };
  const printPin = pinEvidencePrints(vaultPath);
  const prepared = prepareRound(teachGate, repoRoot, absoluteFile, vaultPath, now, printPin, { ledger, code });
  const { reviewHash, units } = prepared.state;
  let round: RoundFields = {}, expected = expect, problem: string | undefined;
  if (reply !== undefined && replyText !== undefined) {
    const { dispatch, extra } = reply;
    const { changed } = prepared.worklist();
    const vault = teachGate.unitEvidence(absoluteFile, vaultPath, now);
    if (dispatch.toLowerCase() !== dispatchHash(teachGate.ledgerKey(repoRoot, absoluteFile), reviewHash, changed, extra, vault)) {
      return refusal(`gate: ${screenName(file)}: --dispatch is not the dispatch hash of the draft, its changed units and its evidence as they are now (give the same --extra ids); nothing recorded`);
    }
    ({ problem, ...round } = roundFields(repoRoot, prepared.state, replyText, changed, extra, vault, ledger));
    expected ??= reviewHash;
  }
  // The hash `gate evidence` printed is that of a round with --changed, or else on the whole draft. It is not the review
  // hash itself when a round carries kept support, excerpts or pinned evidence (roundHash).
  let reviewed = prepared.read(true).round;
  let present = roundHash(reviewHash, reviewed);
  let matches = expect === undefined || present === expect.toLowerCase();
  let hasPins = reviewed.pins.length > 0;
  let selects = hasPins || Object.keys(reviewed.excerpts).length > 0;
  if (!matches) {
    const whole = prepared.read(false).round;
    const wholeHash = roundHash(reviewHash, whole);
    matches = wholeHash === expect?.toLowerCase();
    if (matches) reviewed = whole;
    if (!hasPins && whole.pins.length) present = wholeHash;
    hasPins ||= whole.pins.length > 0;
    selects ||= hasPins || Object.keys(whole.excerpts).length > 0;
  }
  if (verdict !== FAIL_AS_SENT) {
    // Said before the hashes are compared, since a changed excerpt also gives another hash.
    const { problem: fallen, excerpts } = verdictExcerpts(teachGate, repoRoot, absoluteFile, vaultPath, reviewed, units, ledger);
    if (fallen) {
      return refusal(`gate: ${screenName(file)}: ${screenText(fallen, ERROR_DISPLAY_MAX)}; cut it again from the present text and cite the new entry; nothing recorded`);
    }
    if (excerpts) round.excerpts = excerpts;
  }
  if (expect !== undefined && matches) {
    expected = reviewHash;
    if (Object.keys(reviewed.kept).length) round.kept = Object.keys(reviewed.kept);
  } else if (expect !== undefined && selects) {
    const changed = hasPins ? ', a file beside it, an excerpt it cites or the evidence of a pin' : ', a file beside it or an excerpt it cites';
    return refusal(`gate: ${screenName(file)}${changed} changed since gate evidence (review hash ${expect.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS).toLowerCase()}, now ${present.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}); nothing recorded`);
  }
  if (passing(verdict) && language) {
    const pins = verdictPins(teachGate, repoRoot, absoluteFile, vaultPath, {
      reviewed, manual: expect === undefined, printPin, units, cut: prepared.cut, ledger,
    });
    if (pins) round.pins = pins;
  }
  let row;
  try { row = teachGate.verdictRow(repoRoot, absoluteFile, language?.lang, ledger, verdict, note, expected, now, undefined, round); } catch (err) {
    const code = errorCode(err);
    if (code === 'UNIT_NAME_SCREENED') {
      const units = isRecord(err) ? err.units : undefined;
      if (!isRecord(err) || !Array.isArray(units) || !units.every((unit: unknown) => typeof unit === 'string')) throw err;
      return refusal(`gate: ${screenName(file)} ${err.message} (${units.map(screenName).join(', ')}); give it a plain name; nothing recorded`);
    }
    if (code !== 'DRAFT_CHANGED') throw err;
    const actual = isRecord(err) ? err.actual : undefined;
    if (expect === undefined || typeof actual !== 'string') throw new Error('run: expected both review hashes');
    return refusal(`gate: ${screenName(file)} or a file beside it changed since gate evidence (review hash ${expect.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS).toLowerCase()}, now ${actual.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}); nothing recorded`);
  }
  const output = [stdout(`recorded claims ${verdict} for ${screenName(row.file)} @ ${row.sha256.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}\n`)];
  if (reply !== undefined) output.push(stdout(`supported and kept for the next round: ${Object.keys(round.supported ?? {}).map(screenName).join(', ') || `none (${problem})`}\n`));
  return { exitCode: EXIT_OK, output, row };
}

function statusPolicy({ check }: StatusRequest, { absoluteFile, repoRoot, vaultPath, now }: DraftContext, emit: Emit): GateResult {
  const ledger = ledgerReader();
  const status = teachGate.gateStatus(repoRoot, absoluteFile, { vaultPath, ledger });
  const statusWithMissing = status.verdict ? status : { ...status, missing: teachGate.missingEvidence(repoRoot, absoluteFile, vaultPath, status.units, {}, null, now) };
  // The claims line precedes the fit lookup, which can throw while reading the lesson or its evidence.
  emit(stdout(`${screenName(statusWithMissing.file)}: ${label(statusWithMissing)} @ ${statusWithMissing.sha256.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}${statusWithMissing.units?.length && !(statusWithMissing.units.length === 1 && statusWithMissing.units[0] === 'all') ? ` (changed units: ${statusWithMissing.units.map(screenName).join(', ')})` : ''}\n`));
  const subject = fitSubject(absoluteFile);
  const fit = subject && fitStatus(repoRoot, subject, { ledger });
  const output = fit ? [stdout(`fit: ${fit.verdict ? `${fit.verdict} @ ${fit.hash.slice(0, FIT_HASH_DISPLAY_DIGITS)}` : 'none for the current content'}\n`)] : [];
  const exitCode = check && (!statusWithMissing.verdict || (fit && fit.verdict !== 'FITS')) ? EXIT_FAIL : EXIT_OK;
  return { exitCode, output };
}

function gatePolicy(request: GateRequest | UsageRefusal, now: Date, emit: Emit): GateResult {
  if (request.subcommand === 'usage') return refusal(USAGE, EXIT_ERROR);
  const cwd = request.cwd ?? process.cwd();
  if (request.subcommand === 'staged') return stagedPolicy(request, cwd, now);

  const { file } = request;
  const absoluteFile = resolve(cwd, file);
  if (request.subcommand === 'rubric' && FIT_PATH_LINE_BREAK_RE.test(absoluteFile)) {
    return refusal('gate rubric: the lesson page path contains a line break and cannot be used in a reader prompt');
  }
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
    case 'changed': return changedPolicy(context);
    case 'record': return recordPolicy(request, context);
    case 'rubric':
    case 'fit': return lessonFitPolicy(request, context);
    case 'status': return statusPolicy(request, context, emit);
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
    return renderGateResult(gatePolicy(request, now, renderGateOutput));
  } catch (error) {
    if (!(error instanceof Error) || errorCode(error) !== LEDGER_BUSY) throw error;
    return renderGateResult(refusal(`gate: ${error.message}; nothing recorded`));
  }
}
