// Claims-gate CLI: derive a draft's evidence list, record a reviewer verdict keyed to the
// draft's content hash, and report whether the current content carries a passing verdict.
import { resolve, dirname, join } from 'node:path';
import { lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveVault } from '../lib/resolve.ts';
import { loadProjectConfig, PROJECT_CONFIG_FILENAME } from '../lib/projectconfig.ts';
import { loadSchema } from '../lib/schema.ts';
import { csvList, textFlag } from '../lib/args.ts';
import { VERDICTS, draftState, recordVerdict, gateStatus, evidenceFor, renderEvidence, renderChangedUnits, changedUnits, codeLang, ledgerRoot, stagedGates, missingEvidence } from '../lib/gate.ts';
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
// Keep packet refusal messages readable at their usual lengths.
const ERROR_DISPLAY_MAX = 4096;
// `none (reviewer changed)`: the file's passing rows were given by another version of the reviewer.
// Issue 72 item 12: a file with no verdict names each cause the gate can see: another reviewer, cited ids this vault lacks,
// or (gate staged) a file beside it whose staged and working copies differ.
const label = (gateState: Pick<StagedGate, 'verdict' | 'reviewerChanged' | 'missing' | 'differs'>) => {
  if (gateState.verdict) return gateState.verdict;
  const why = [gateState.reviewerChanged && 'reviewer changed', gateState.missing && `${gateState.missing} cited id${gateState.missing === 1 ? '' : 's'} not in this vault`, ...(gateState.differs ?? []).map((differingPath: string) => `${screenName(differingPath)}: staged and working copies differ`)].filter(Boolean);
  return why.length ? `none (${why.join('; ')})` : 'none';
};
const USAGE = `usage: research-vault gate evidence <draft> [--extra ids] [--changed] [--json] [--packet <dir> --run <key>] | changed <draft> | record <file> <${VERDICTS.join('|')}> [note] [--expect <hash>] | status <file> [--check] | staged [--check]`;

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const cwd = textFlag(args, 'cwd') ?? process.cwd();
  const [, sub, file, verdict, note] = args._;
  const usage = (): number => { process.stderr.write(USAGE + '\n'); return EXIT_ERROR; };
  if (!sub || !['evidence', 'changed', 'record', 'status', 'staged'].includes(sub)) return usage();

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
    const rows = stagedGates(dirname(hit.path), vaultPath, hit.config, cwd, now);
    if (!rows.length) process.stdout.write('staged gated files: none\n');
    for (const row of rows) process.stdout.write(`${screenName(row.file)}: ${label(row)}\n`);
    return args.check && rows.some((row: StagedGate) => !row.verdict) ? EXIT_FAIL : EXIT_OK;
  }
  if (!file) return usage();
  const expect = sub === 'record' ? textFlag(args, 'expect') : undefined;
  // --expect (or --expect=<hash>) is refused unless it is a SHA-256 in hex.
  if (sub === 'record' && (!VERDICTS.includes(verdict) || ('expect' in args && !/^[0-9a-f]{64}$/i.test(expect ?? '')))) return usage();
  const abs = resolve(cwd, file);
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: dirname(abs) });
  // A vault entry outside any bound repo (e.g. a synthesis in an OS-default vault) is
  // gated with the vault directory as the ledger root.
  const repoRoot = ledgerRoot(abs, vaultPath);
  if (!repoRoot) {
    process.stderr.write(`gate: ${screenName(file)} is not inside a repo bound with .research-vault.json\n`);
    return EXIT_ERROR;
  }

  if (sub === 'evidence') {
    const extra = csvList(args.extra);
    // What gate record --expect compares: the hash of what a row would store, taken before the list is derived.
    const { reviewHash } = draftState(repoRoot, abs);
    const language = codeLang(repoRoot, abs);
    // With --changed, a Markdown draft's list holds only the citations in the changed units (evidenceFor).
    const changed = args.changed ? changedUnits(repoRoot, abs) : null;
    const evidence = evidenceFor(abs, vaultPath, { extra, changed, code: language && { lang: language.lang, versions: readVersions(language.cfg, repoRoot) }, now });
    // An evidence packet for a run's own synthesis (spec 54 item 5): built before anything is printed, or not at all.
    let packet = null;
    const packetDir = textFlag(args, 'packet');
    if (packetDir) {
      const runKey = textFlag(args, 'run');
      try { packet = buildPacket(vaultPath, evidence.entries, resolve(cwd, packetDir), runKey, PLUGIN_ROOT, now); } catch (err) {
        const message = err instanceof Error || isRecord(err) ? err.message : undefined;
        process.stderr.write(`gate: ${screenText(message, ERROR_DISPLAY_MAX)}\n`);
        return EXIT_FAIL;
      }
    }
    if (args.json) {
      process.stdout.write(JSON.stringify({ ...evidence, ...(changed && { changed }), ...(packet && { packet }), reviewHash }, null, JSON_INDENT) + '\n');
      return EXIT_OK;
    }
    let out = renderEvidence(evidence);
    if (changed) out += renderChangedUnits(repoRoot, abs, changed, evidence.units);
    if (packet) out += `packet: ${screenName(packet.dir)} (${packet.excerpted} of ${packet.entries} entries cut to the lines around this run's quotes; a round on it can fail the draft and cannot pass it)\n`;
    out += `review hash: ${reviewHash}\n`;
    process.stdout.write(out);
    return EXIT_OK;
  }
  if (sub === 'changed') {
    const units = changedUnits(repoRoot, abs);
    process.stdout.write(renderChangedUnits(repoRoot, abs, units));
    return units.length ? EXIT_FAIL : EXIT_OK;
  }
  if (sub === 'record') {
    let row;
    try { row = recordVerdict(repoRoot, abs, verdict, note, expect, now); } catch (err) {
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
    return EXIT_OK;
  }
  const status = gateStatus(repoRoot, abs);
  const statusWithMissing = status.verdict ? status : { ...status, missing: missingEvidence(repoRoot, abs, vaultPath, status.units, {}, null, now) };
  process.stdout.write(`${screenName(statusWithMissing.file)}: ${label(statusWithMissing)} @ ${statusWithMissing.sha256.slice(0, GATE_HASH_DISPLAY_HEX_DIGITS)}${statusWithMissing.units?.length && !(statusWithMissing.units.length === 1 && statusWithMissing.units[0] === 'all') ? ` (changed units: ${statusWithMissing.units.map(screenName).join(', ')})` : ''}\n`);
  return args.check && !statusWithMissing.verdict ? EXIT_FAIL : EXIT_OK;
}
