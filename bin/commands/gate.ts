// Claims-gate CLI: derive a draft's evidence list, record a reviewer verdict keyed to the
// draft's content hash, and report whether the current content carries a passing verdict.
import { resolve, dirname, join } from 'node:path';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveVault } from '../lib/resolve.ts';
import { loadProjectConfig, PROJECT_CONFIG_FILENAME } from '../lib/projectconfig.ts';
import { loadSchema } from '../lib/schema.ts';
import { csvList, textFlag } from '../lib/args.ts';
import { VERDICTS, draftState, recordVerdict, gateStatus, evidenceFor, renderEvidence, renderChangedUnits, changedUnits, codeLang, ledgerRoot, stagedGates, missingEvidence, unitEvidence, appendLedgerRow, ledgerKey } from '../lib/gate.ts';
import type { RoundFields } from '../lib/gate.ts';
import { PACKET_EVENT, dispatchHash, roundFields, roundHash, roundOf, verdictExcerpts, worklist } from '../lib/gate-kept.ts';
import { FIT_PATH_LINE_BREAK_RE } from '../lib/fit-store.ts';
import { FIT_HASH_DISPLAY_DIGITS, FIT_UNSUPPORTED_REFERENCE, fitStatus, fitSubject, prepareRubric, recordFit } from '../lib/fit.ts';
import { readVersions } from '../lib/codelinks.ts';
import { buildPacket } from '../lib/packet.ts';
import { screenName, screenText } from '../lib/screen.ts';
import { errorCode, isRecord } from '../lib/unknowns.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';

type StagedGate = ReturnType<typeof stagedGates>[number];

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
const label = (gateState: Pick<StagedGate, 'verdict' | 'reviewerChanged' | 'ended' | 'missing' | 'differs'>) => {
  if (gateState.verdict) return gateState.verdict;
  const why = [gateState.reviewerChanged && 'reviewer changed', ...(gateState.ended ?? []).map((id: string) => `the excerpt ${screenName(id)} it rests on changed or no longer stands`), gateState.missing && `${gateState.missing} cited id${gateState.missing === 1 ? '' : 's'} not in this vault`, ...(gateState.differs ?? []).map((differingPath: string) => `${screenName(differingPath)}: staged and working copies differ`)].filter(Boolean);
  return why.length ? `none (${why.join('; ')})` : 'none';
};
const USAGE = `usage: research-vault gate evidence <draft> [--extra ids] [--changed] [--json] [--packet <dir> --run <key>] | changed <draft> | record <file> <${VERDICTS.join('|')}> [note] [--expect <hash>] | record <file> FAIL-as-sent [note] --reply <file> --dispatch <hash> [--extra ids] | rubric <lesson page> | fit <lesson page> | status <file> [--check] | staged [--check]`;

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const cwd = textFlag(args, 'cwd') ?? process.cwd();
  const [, sub, file, verdict, note] = args._;
  const usage = (): number => { process.stderr.write(USAGE + '\n'); return EXIT_ERROR; };
  if (!sub || !['evidence', 'changed', 'record', 'rubric', 'fit', 'status', 'staged'].includes(sub)) return usage();

  // The pre-commit form: every staged gated file and the verdict for its staged content; --check exits 1 while one has none.
  // A git failure throws (exit 2): a state that could not be inspected is never reported as none.
  if (sub === 'staged') {
    const hit = loadProjectConfig(cwd, { schema: loadSchema(PLUGIN_ROOT) });
    if (!hit) {
      for (let dir = resolve(cwd); ; dir = dirname(dir)) {
        const candidate = join(dir, PROJECT_CONFIG_FILENAME);
        if (lstatSync(candidate, { throwIfNoEntry: false })) {
          process.stderr.write(`gate: ${screenName(candidate)}: binding exists but cannot be read\n`);
          return EXIT_ERROR;
        }
        if (dirname(dir) === dir) break;
      }
      process.stdout.write('staged gated files: none (no .research-vault.json binding here, so nothing is gated)\n'); return EXIT_OK;
    }
    const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd });
    const rows = stagedGates(dirname(hit.path), vaultPath, hit.config, cwd, now, args.vault);
    if (!rows.length) process.stdout.write('staged gated files: none\n');
    for (const row of rows) process.stdout.write(`${screenName(row.file)}: ${label(row)}\n`);
    return args.check && rows.some((row: StagedGate) => !row.verdict) ? EXIT_FAIL : EXIT_OK;
  }
  if (!file) return usage();
  const expect = sub === 'record' ? textFlag(args, 'expect') : undefined;
  // --expect (or --expect=<hash>) is refused unless it is a SHA-256 in hex.
  if (sub === 'record' && (!VERDICTS.includes(verdict) || ('expect' in args && !SHA256_HEX.test(expect ?? '')))) return usage();
  // --reply and --dispatch go together, and only with a failed round.
  const reply = sub === 'record' ? textFlag(args, 'reply') : undefined;
  const dispatched = sub === 'record' ? textFlag(args, 'dispatch') : undefined;
  if (sub === 'record' && ('reply' in args || 'dispatch' in args) && (!reply || verdict !== 'FAIL-as-sent' || !SHA256_HEX.test(dispatched ?? ''))) return usage();
  if ((sub === 'rubric' || sub === 'fit') && verdict !== undefined) return usage();
  const abs = resolve(cwd, file);
  if (sub === 'rubric' && FIT_PATH_LINE_BREAK_RE.test(abs)) {
    process.stderr.write('gate rubric: the lesson page path contains a line break and cannot be used in a reader prompt\n');
    return EXIT_FAIL;
  }
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: dirname(abs) });
  // A vault entry outside any bound repo (e.g. a synthesis in an OS-default vault) is
  // gated with the vault directory as the ledger root.
  const repoRoot = ledgerRoot(abs, vaultPath);
  if (!repoRoot) {
    process.stderr.write(`gate: ${screenName(file)} is not inside a repo bound with .research-vault.json\n`);
    return EXIT_ERROR;
  }

  if (sub === 'rubric' || sub === 'fit') {
    try {
      const subject = fitSubject(abs);
      if (!subject) {
        process.stderr.write(`gate ${sub}: ${screenName(file)} is not a lesson page with a path line\n`);
        return EXIT_FAIL;
      }
      const result = sub === 'rubric' ? prepareRubric(repoRoot, subject) : recordFit(repoRoot, subject, now);
      if ('refusal' in result) {
        process.stderr.write(result.refusal.join('\n') + '\n');
        return EXIT_FAIL;
      }
      process.stdout.write(result.lines.join('\n') + '\n');
      if ('cleanupWarning' in result && result.cleanupWarning) process.stderr.write(result.cleanupWarning + '\n');
      return 'verdict' in result && result.verdict === 'MISFIT' ? EXIT_FAIL : EXIT_OK;
    } catch (err) {
      const message = err instanceof Error ? err.message : undefined;
      // Named references contain only ASCII letters, digits, ampersands and semicolons.
      const diagnostic = errorCode(err) === FIT_UNSUPPORTED_REFERENCE ? message : screenText(message, ERROR_DISPLAY_MAX);
      process.stderr.write(`gate ${sub}: ${diagnostic}\n`);
      return EXIT_FAIL;
    }
  }

  if (sub === 'evidence') {
    const extra = csvList(args.extra);
    // What gate record --expect compares: the hash of what a row would store, taken before the list is derived.
    const { reviewHash, sha256 } = draftState(repoRoot, abs);
    const language = codeLang(repoRoot, abs);
    // With --changed, the list of a Markdown draft or a short page holds only the citations in the changed units
    // (evidenceFor), and a unit whose support a failed round keeps is not among them (gate-kept.ts).
    const round = roundOf(repoRoot, abs, vaultPath, now, Boolean(args.changed));
    const changed = args.changed ? round.asked : null;
    const kept = Object.keys(round.kept);
    const roundReviewHash = roundHash(reviewHash, round);
    const evidence = evidenceFor(abs, vaultPath, { extra, changed, code: language && { lang: language.lang, versions: readVersions(language.cfg, repoRoot) }, now });
    // An evidence packet for a run's own synthesis (spec 54 item 5): built before anything is printed, or not at all.
    let packet = null;
    const packetDir = textFlag(args, 'packet');
    if (packetDir) {
      const runKey = textFlag(args, 'run');
      // A round on a packet keeps no support, and its reply does not say it was one: the ledger does.
      const mark = () => appendLedgerRow(repoRoot, { ts: now.toISOString(), event: PACKET_EVENT, file: ledgerKey(repoRoot, abs), sha256 });
      try { packet = buildPacket(vaultPath, evidence.entries, resolve(cwd, packetDir), runKey, PLUGIN_ROOT, now, mark); } catch (err) {
        const message = err instanceof Error || isRecord(err) ? err.message : undefined;
        process.stderr.write(`gate: ${screenText(message, ERROR_DISPLAY_MAX)}\n`);
        return EXIT_FAIL;
      }
    }
    const dispatch = changed?.length && !packet && !language ? dispatchHash(ledgerKey(repoRoot, abs), reviewHash, changed, extra, unitEvidence(abs, vaultPath, now)) : null;
    if (args.json) {
      process.stdout.write(JSON.stringify({ ...evidence, ...(changed && { changed }), ...(packet && { packet }), ...(kept.length && { kept }), ...(dispatch && { dispatchHash: dispatch }), reviewHash: roundReviewHash }, null, JSON_INDENT) + '\n');
      return EXIT_OK;
    }
    let out = renderEvidence(evidence);
    if (changed) out += renderChangedUnits(repoRoot, abs, changed, evidence.units);
    if (packet) out += `packet: ${screenName(packet.dir)} (${packet.excerpted} of ${packet.entries} entries cut to the lines around this run's quotes; a round on it can fail the draft and cannot pass it)\n`;
    if (dispatch) out += `dispatch hash: ${dispatch}\n`;
    out += `review hash: ${roundReviewHash}\n`;
    process.stdout.write(out);
    if (kept.length) process.stderr.write(`gate: not asked again, supported in a failed round: ${kept.map(screenName).join(', ')}\n`);
    return EXIT_OK;
  }
  if (sub === 'changed') {
    const units = changedUnits(repoRoot, abs, { vaultPath });
    process.stdout.write(renderChangedUnits(repoRoot, abs, units));
    return units.length ? EXIT_FAIL : EXIT_OK;
  }
  if (sub === 'record') {
    const { reviewHash } = draftState(repoRoot, abs);
    let round: RoundFields = {}, expected = expect, problem: string | undefined;
    if (reply !== undefined) {
      const replyFile = resolve(cwd, reply);
      const refusal = codeLang(repoRoot, abs) ? 'a code file keeps nothing of a failed round; record it without --reply'
        : !statSync(replyFile, { throwIfNoEntry: false })?.isFile() || statSync(replyFile).size > REPLY_MAX_BYTES ? `--reply is not a file of at most ${REPLY_MAX_BYTES} bytes` : null;
      if (refusal) {
        process.stderr.write(`gate: ${screenName(file)}: ${refusal}; nothing recorded\n`);
        return EXIT_FAIL;
      }
      const extra = csvList(args.extra);
      const { changed } = worklist(repoRoot, abs, vaultPath, now);
      const vault = unitEvidence(abs, vaultPath, now);
      if (dispatched?.toLowerCase() !== dispatchHash(ledgerKey(repoRoot, abs), reviewHash, changed, extra, vault)) {
        process.stderr.write(`gate: ${screenName(file)}: --dispatch is not the dispatch hash of the draft, its changed units and its evidence as they are now (give the same --extra ids); nothing recorded\n`);
        return EXIT_FAIL;
      }
      ({ problem, ...round } = roundFields(repoRoot, abs, readFileSync(replyFile, 'utf8'), changed, extra, vault));
      expected ??= reviewHash;
    }
    // The hash `gate evidence` printed is that of a round with --changed, or else on the whole draft. It is not the review
    // hash itself when units were left out or excerpts were on the list (roundHash).
    let reviewed = roundOf(repoRoot, abs, vaultPath, now, true);
    const present = roundHash(reviewHash, reviewed);
    let matches = expect === undefined || present === expect.toLowerCase();
    let selects = Object.keys(reviewed.excerpts).length > 0;
    if (!matches) {
      const whole = roundOf(repoRoot, abs, vaultPath, now, false);
      matches = roundHash(reviewHash, whole) === expect?.toLowerCase();
      if (matches) reviewed = whole;
      selects ||= Object.keys(whole.excerpts).length > 0;
    }
    if (verdict !== 'FAIL-as-sent') {
      // Said before the hashes are compared, since a changed excerpt also gives another hash.
      const { problem: fallen, excerpts } = verdictExcerpts(repoRoot, abs, vaultPath, reviewed);
      if (fallen) {
        process.stderr.write(`gate: ${screenName(file)}: ${screenText(fallen, ERROR_DISPLAY_MAX)}; cut it again from the present text and cite the new entry; nothing recorded\n`);
        return EXIT_FAIL;
      }
      if (excerpts) round.excerpts = excerpts;
    }
    if (expect !== undefined && matches) {
      expected = reviewHash;
      if (Object.keys(reviewed.kept).length) round.kept = Object.keys(reviewed.kept);
    } else if (expect !== undefined && selects) {
      process.stderr.write(`gate: ${screenName(file)}, a file beside it or an excerpt it cites changed since gate evidence (review hash ${expect.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS).toLowerCase()}, now ${present.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}); nothing recorded\n`);
      return EXIT_FAIL;
    }
    let row;
    try { row = recordVerdict(repoRoot, abs, verdict, note, expected, now, undefined, round); } catch (err) {
      const code = errorCode(err);
      if (code === 'UNIT_NAME_SCREENED') {
        const units = isRecord(err) ? err.units : undefined;
        if (!isRecord(err) || !Array.isArray(units) || !units.every((unit: unknown) => typeof unit === 'string')) throw err;
        process.stderr.write(`gate: ${screenName(file)} ${err.message} (${units.map(screenName).join(', ')}); give it a plain name; nothing recorded\n`);
        return EXIT_FAIL;
      }
      if (code !== 'DRAFT_CHANGED') throw err;
      const actual = isRecord(err) ? err.actual : undefined;
      if (expect === undefined || typeof actual !== 'string') throw new Error('run: expected both review hashes');
      process.stderr.write(`gate: ${screenName(file)} or a file beside it changed since gate evidence (review hash ${expect.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS).toLowerCase()}, now ${actual.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}); nothing recorded\n`);
      return EXIT_FAIL;
    }
    process.stdout.write(`recorded claims ${verdict} for ${screenName(row.file)} @ ${row.sha256.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}\n`);
    if (reply !== undefined) process.stdout.write(`supported and kept for the next round: ${Object.keys(round.supported ?? {}).map(screenName).join(', ') || `none (${problem})`}\n`);
    return EXIT_OK;
  }
  const status = gateStatus(repoRoot, abs, { vaultPath });
  const statusWithMissing = status.verdict ? status : { ...status, missing: missingEvidence(repoRoot, abs, vaultPath, status.units, {}, null, now) };
  process.stdout.write(`${screenName(statusWithMissing.file)}: ${label(statusWithMissing)} @ ${statusWithMissing.sha256.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}${statusWithMissing.units?.length && !(statusWithMissing.units.length === 1 && statusWithMissing.units[0] === 'all') ? ` (changed units: ${statusWithMissing.units.map(screenName).join(', ')})` : ''}\n`);
  const subject = fitSubject(abs);
  const fit = subject && fitStatus(repoRoot, subject);
  if (fit) process.stdout.write(`fit: ${fit.verdict ? `${fit.verdict} @ ${fit.hash.slice(0, FIT_HASH_DISPLAY_DIGITS)}` : 'none for the current content'}\n`);
  return args.check && (!statusWithMissing.verdict || (fit && fit.verdict !== 'FITS')) ? EXIT_FAIL : EXIT_OK;
}
