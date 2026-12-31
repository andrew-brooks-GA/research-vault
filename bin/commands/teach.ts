// research-teach workspace verbs for short lessons and learning records.
import { accessSync, constants, existsSync, readdirSync, readFileSync, writeFileSync, unlinkSync, realpathSync, statSync, lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import nodePath, { basename, join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OUTSIDE_PROJECT_VAULT, resolveVault, type VaultRoot } from '../lib/resolve.ts';
import { buildManifest } from '../lib/manifest.ts';
import { loadSchema, loadTeachSchema } from '../lib/schema.ts';
import { TYPE_FOLDER, walkEntries } from '../lib/fsutil.ts';
import { loadProjectConfig } from '../lib/projectconfig.ts';
import { csvList, textFlag } from '../lib/args.ts';
import { errorCode, isRecord } from '../lib/unknowns.ts';
import { writeRecord, supersedeRecord, fixRecordFrontmatters, teachIndex, LONG_LESSONS_NOTICE, refusedPath, retiredLessonFolders } from '../lib/teach.ts';
import { ASSET_DIR } from '../lib/serve-file.ts';
import { exportWorkspace, writeExport } from '../lib/teach-export.ts';
import { createServer } from '../lib/teach-server.ts';
import { LESSONS_DIR, lessonNumberOf, readPath, uniq } from '../lib/lesson-format.ts';
import { handsOnPage, MISSION_FILE, shortBlocks, shortRouteFindings, isShortPage, SHORT_COURSE_PAGE, SHORT_DIR } from '../lib/short-lesson.ts';
import { hasLedger, partsAsRead, READER_VERDICTS, recordShort, replayKey, replayLine, shortChecks, shortState, shortSubject } from '../lib/short-checks.ts';
import type { ShortSubject, StoredRun } from '../lib/short-checks.ts';
import { citingPages, writeCourse } from '../lib/short-course.ts';
import { changedParts, keptHashes, readerBrief } from '../lib/short-reader.ts';
import { replayPage, REPLAY_TIMEOUT_MS, spaceText } from '../lib/short-replay.ts';
import type { ReplayRow } from '../lib/short-replay.ts';
import { assertStorable, storeRun } from '../lib/short-run.ts';
import { LEDGER_BUSY } from '../lib/gate-contract.ts';
import type { ReadLedger } from '../lib/gate-ledger.ts';
import { appendLedgerRow, ledgerReader } from '../lib/gate-ledger.ts';
import { sha256Hex } from '../lib/hash.ts';
import { REDACTED } from '../lib/secrets.ts';
import { assertInsideWorkspaceFolder, displayPath, escapePathControls, isInside, mayBeInside, VAULT_PATH_OUTSIDE } from '../lib/containment.ts';
import { retirementSteps } from '../lib/short-advice.ts';
import { screenName, screenText, WORKSPACE_TEXT_MAX } from '../lib/screen.ts';
import { storedTexts, lintWorkspace, pathFringe, pathCandidates, missionFloor, pathEdges } from '../lib/teach-lint.ts';
import type { parseArgs } from '../lib/args.ts';
import type { Finding } from '../lib/teach-lint.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';

type Args = ReturnType<typeof parseArgs>;
type LabConfig = NonNullable<ReturnType<typeof loadProjectConfig>>['config']['lab'];
type PathLine = NonNullable<ReturnType<typeof readPath>>[number];
type IndexedRecord = ReturnType<typeof teachIndex>['records'][number];
type Candidates = ReturnType<typeof pathCandidates>;
type Candidate = Candidates['uncovered'][number]['hits'][number] & { reasons?: Candidates['noLine'][number]['reasons'] };
type ExportResult = ReturnType<typeof exportWorkspace>;

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const USAGE = 'usage: research-vault teach record add|supersede ... | course [workspace] | export [workspace] --out <dir> [--skip-ungated] [--include-private] | learner <workspace> [--confirm] | lint [--fix] [workspace] | next [workspace] | path candidates [--topic a,b] [workspace] | path edges [workspace] | publish <workspace> short/<page> | reader <short page> [GETS THROUGH|STALLS|FIXED] | replay <short page> [--network] [--store] | serve [workspace] | status <short page>';

// The verbs of the long lesson format. An old workspace's ./check wrapper still calls the third.
const REMOVED_VERBS = new Set(['attempt', 'cast', 'check', 'progress', 'readme']);
const usage = () => { process.stderr.write(USAGE + '\n'); return EXIT_ERROR; };
const out = (text: string) => process.stdout.write(text + '\n');
const warningLine = ({ code, file, message }: Finding): string => `warning ${code}  ${screenName(file)}: ${screenText(message, WORKSPACE_TEXT_MAX)}`;

// `teach replay <short page>`: runs the page's commands in a clean container of the image its opening names and
// prints one line a command. Exit 0 when every shown output is what ran, 1 when one differs or has no recorded
// output, 2 when nothing could be compared. The result of a comparison is recorded for a page of a bound workspace.
// With --store, a failure under data-varies also gives exit 1. An interrupted store can leave a partial pair.
const failedUnderVaries = ({ status, exit }: ReplayRow): boolean => status === 'varies' && exit !== 0;
async function replay(page: string, args: Args, now: Date): Promise<number> {
  const network = args.network === true;
  const store = args.store === true;
  let blocks;
  try {
    const source = readFileSync(page, 'utf8');
    const abs = resolve(page);
    const issue = shortRouteFindings(source, isShortPage(abs) ? dirname(dirname(abs)) : undefined)[0];
    if (issue) {
      process.stderr.write(`teach replay: ${issue.code}: ${issue.message}; nothing was run\n`);
      return EXIT_ERROR;
    }
    blocks = shortBlocks(source);
  } catch (caught) {
    process.stderr.write(`teach replay: cannot read ${displayPath(page)} or its ${MISSION_FILE} (${readError(caught)})\n`);
    return EXIT_ERROR;
  }
  const subject = shortSubject(page);
  // Settled before the run: a binding that cannot be used stops the command with nothing run.
  const vaultPath = subject && shortVault(subject, args);
  const recorded = subject && vaultPath && hasLedger(subject, vaultPath) ? { subject, vaultPath } : null;
  if (store) {
    let refusal = 'it needs a short/NNNN-slug.html page of a workspace in a bound repo';
    try {
      if (recorded) { assertStorable(recorded.subject, recorded.vaultPath); refusal = ''; }
    } catch (caught) { refusal = caught instanceof Error ? caught.message : String(caught); }
    if (refusal) {
      process.stderr.write(`teach replay: --store: ${screenProblem(refusal)}; nothing was run\n`);
      return EXIT_ERROR;
    }
  }
  const runId = randomUUID();
  const { route, rows, problem, imageId } = replayPage(blocks, `replay-${runId}`, { network, timeoutMs: REPLAY_TIMEOUT_MS });
  if (problem) {
    process.stderr.write(`teach replay: ${screenProblem(problem)}\n`);
    return EXIT_ERROR;
  }
  out(`replay: ${route?.image ?? ''}, ${network ? 'with' : 'no'} network`);
  for (const row of rows) {
    out(`${row.status} ${row.index + 1}: ${screenProblem(row.command.split('\n')[0] ?? '')}`);
    if (failedUnderVaries(row)) out(`  it ended with exit status ${row.exit}, and data-varies keeps that from being compared. It printed:\n${printed(row)}`);
    if (row.status === 'differs') out(`  the page shows:\n${indent(row.expected)}\n  it printed:\n${printed(row)}`);
    if (row.status === 'unrecorded') out(`  it printed:\n${printed(row)}`);
  }
  const failed = rows.filter((row: ReplayRow) => row.status === 'differs' || row.status === 'unrecorded').length;
  out(`replay: ${rows.length} commands, ${failed} not as the page shows`);
  if (recorded) {
    const verdict = failed ? 'FAIL' : 'PASS';
    const hiddenFailures = rows.filter(failedUnderVaries).map(({ index }) => index + 1);
    let written = false;
    const record = (stored?: StoredRun) => {
      recordShort(recorded.subject, recorded.vaultPath, { event: 'replay', verdict, blocks: replayKey(blocks), network, ...stored }, now);
      if (!written) out(`recorded replay ${verdict} for ${recorded.subject.file}`);
      written = true;
    };
    if (store && !failed && !hiddenFailures.length) {
      try {
        if (!route || !imageId) throw new Error('docker did not give the id of the image');
        const stored = await storeRun(recorded.subject, recorded.vaultPath, { opening: blocks[0]?.command ?? '', route, imageId, network, rows }, runId, now, record, out);
        out(`data-cite: ${stored.snippet} ${stored.experiment}`);
      } catch (caught) {
        // The comparison stands whatever became of the entries.
        if (!written) record();
        process.stderr.write(`teach replay: --store did not finish: ${screenProblem(caught instanceof Error ? caught.message : String(caught))}\n`);
        return EXIT_ERROR;
      }
    } else record();
    if (store && failed) process.stderr.write('teach replay: the run was not stored: not every command printed what the page shows\n');
    else if (store && hiddenFailures.length) {
      process.stderr.write(`teach replay: the run was not stored: command ${hiddenFailures.join(', ')} failed under data-varies. Fix it, or, where the failure is meant, show its real output without data-varies\n`);
      return EXIT_FAIL;
    }
  } else out('replay: not recorded (not a short/NNNN-slug.html page of a workspace in a bound repo)');
  return failed ? EXIT_FAIL : EXIT_OK;
}
const shortVault = ({ workspace: ws }: ShortSubject, args: Args) => resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws }).path;

// The recorded checks of a short page against its present bytes, with teach lint's findings for it. A finding whose file
// name lint redacted could be this page's, so it counts.
function checkShort(subject: ShortSubject, vaultPath: VaultRoot, now: Date) {
  if (!existsSync(vaultPath)) throw new Error(`no vault at ${displayPath(vaultPath)}`);
  const content = readFileSync(subject.abs);
  const ledger = ledgerReader();
  const all = workspaceFindings(subject.workspace, vaultPath, now, undefined, ledger);
  const findings = all.filter(({ code, file, warning }: Finding) => !warning && (code === 'SHORT_ASSET_COPY' || file === subject.file || file === REDACTED));
  const shared = [COURSE_FILE, MISSION_FILE];
  const warnings = all.filter(({ code, file, warning }: Finding) => warning && (file === subject.file || code.startsWith('WARN_SHORT_') && shared.includes(file)));
  if (!content.equals(readFileSync(subject.abs))) throw new Error(`${subject.file} changed while it was checked; run the command again`);
  const ledgerWarning = warnings.find(({ ledgerError }) => ledgerError);
  let state;
  try {
    state = shortState(subject, vaultPath, content, { ledger });
  } catch (error) {
    // The page may use the same unreadable ledger as the mission.
    if (!ledgerWarning) throw error;
    return { state: null, ledgerWarning };
  }
  // A secret in a file the reader's prompt is made from, by teach lint's own check.
  const secrets = all.filter(({ code, file }: Finding) => code === 'LESSON_SECRET' && ([MISSION_FILE, 'PATH.md', REDACTED].includes(file) || file.startsWith(`${SHORT_DIR}/`)));
  const learnerReady = lstatSync(join(subject.workspace, MISSION_FILE), { throwIfNoEntry: false })?.isFile() === true
    && !all.some(({ code }) => code === 'WARN_SHORT_LEARNER');
  const courseStale = all.some(({ code }) => code === 'SHORT_COURSE_STALE');
  return { vaultPath, content, ledger, state, courseStale, warnings, secrets, ledgerWarning, checks: shortChecks(state, findings.length, learnerReady) };
}

// `teach status <short page>`: one line a check, `ok` or `open`, then teach lint's warnings on the page, the course page
// and the learner's statement, then the next step. An unreadable ledger gives exit 2.
function shortStatus(subject: ShortSubject, args: Args, now: Date): number {
  let result;
  let vaultPath;
  try {
    vaultPath = shortVault(subject, args);
    result = checkShort(subject, vaultPath, now);
  } catch (error) {
    const code = errorCode(error);
    const denied = code === 'EACCES' || code === 'EPERM';
    // readEntry wraps the filesystem error and keeps its path on the cause.
    const source = error instanceof Error && !('path' in error) ? error.cause : error;
    const path = isRecord(source) && typeof source.path === 'string' ? source.path : '';
    if (denied && !isInside(vaultPath, path, nodePath, null)) throw error;
    // Lint reads the whole vault before the page checks can name an unreadable entry.
    const content = readFileSync(subject.abs);
    if (!handsOnPage(content.toString('utf8'))) throw error;
    let problem = 'cannot resolve vault';
    if (vaultPath) {
      let readable = false;
      try {
        accessSync(vaultPath, constants.R_OK | constants.X_OK);
        readable = statSync(vaultPath).isDirectory();
      } catch { /* No vault to check. */ }
      problem = 'cannot read vault';
      if (readable) {
        const state = shortState(subject, vaultPath, content);
        if (state.storageProblem) problem = replayLine(state);
        else if (!denied) throw error;
        else if (nodePath.relative(vaultPath, path)) problem += ' entry ' + screenName(basename(path));
      }
    }
    const page = screenText(subject.file, WORKSPACE_TEXT_MAX) === subject.file ? subject.file : REDACTED;
    const next = code === OUTSIDE_PROJECT_VAULT ? 'run research-vault trust or pass --vault' : 'restore vault access and run teach replay <page> --store';
    out(`${page}\nopen replay: ${problem}\nnext: ${next}`);
    return EXIT_FAIL;
  }
  if (!result.state || result.ledgerWarning) {
    out(`${subject.file}\nopen learner: cannot read the mission ledger\nnext: teach learner <workspace>`);
    return EXIT_ERROR;
  }
  const { state, courseStale, warnings, checks } = result;
  const open = checks.find(({ holds }) => !holds);
  const next = open?.next ?? (!state.published ? `teach publish <workspace> ${subject.file}`
    : courseStale ? 'teach course <workspace>' : 'none; the page is published, so give the person its address');
  out([subject.file, ...checks.map(({ name, holds, says }) => `${holds ? 'ok' : 'open'} ${name}: ${says}`), ...warnings.map(warningLine), `next: ${next}`].join('\n'));
  return open ? EXIT_FAIL : EXIT_OK;
}

// `teach reader <short page>`: prints the one reader's whole prompt and records which bytes it was printed for, with the
// parts its fixes leave alone. With a verdict line, records that verdict for the same bytes. With FIXED, compares those
// parts with the page as the reader had it. All three want a page that is lint clean and replayed where it has to be.
const FIXED = 'FIXED';
function reader(subject: ShortSubject, word: string, args: Args, now: Date): number {
  const result = checkShort(subject, shortVault(subject, args), now);
  if (result.ledgerWarning) process.stderr.write(warningLine(result.ledgerWarning) + '\n');
  const refuse = (why: string): number => {
    process.stderr.write(`teach reader: ${why}; nothing recorded\n`);
    return EXIT_FAIL;
  };
  if (!result.state) return refuse('cannot read the page ledger');
  const { vaultPath, content, ledger, state, secrets, checks } = result;
  const { sha256 } = state;
  if (word === FIXED) {
    if (state.reader === 'none') return refuse('no verdict is recorded for the page');
    // Before the checks below: a changed command also leaves the replay open, and running it again is not the remedy.
    const before = partsAsRead(subject, vaultPath, { ledger });
    if (before === null) return refuse('no prompt was printed before the verdict, so there is nothing to compare the page with');
    const changed = changedParts(before, content.toString('utf8'));
    if (changed.length) return refuse(`the fixes changed ${changed.join(', ')}; put back what the reader was given`);
    if (state.reader === 'STALLS') return refuse('STALLS, and the page is as the reader had it');
  }
  const open = checks.find(({ name, holds }) => !holds && (name === 'lint' || name === 'replay'));
  if (open) return refuse(`${open.name}: ${open.says} (next: ${open.next})`);
  if (word === FIXED) {
    recordShort(subject, vaultPath, { event: 'reader-fixed', sha256 }, now, ledger);
    out(`recorded the reader's fixes for ${subject.file}`);
  } else if (word) {
    if (state.given === 'never') return refuse('the page was not given to a reader (teach reader <page> prints the prompt)');
    if (state.given === 'changed since') return refuse('the page changed after its prompt was printed; record the verdict before any fix, on the page the reader had');
    recordShort(subject, vaultPath, { event: 'reader', sha256, verdict: word }, now, ledger);
    out(`recorded reader ${word} for ${subject.file}`);
  } else {
    if (secrets[0]) return refuse(`${secrets[0].file} holds what looks like a secret (teach lint names the line), and the prompt is made from it`);
    const brief = readerBrief(subject);
    recordShort(subject, vaultPath, { event: 'reader-sent', sha256, parts: keptHashes(content.toString('utf8')) }, now, ledger);
    out(brief);
  }
  return EXIT_OK;
}

// `teach publish <workspace> short/NNNN-slug.html`: the page stays where it is. Every check must hold; a row records it.
function publishShort(ws: string, page: string, args: Args, now: Date): string {
  const subject = shortSubject(join(ws, page));
  if (!subject || subject.file !== page) throw new Error(`no short lesson page ${displayPath(page)}`);
  const result = checkShort(subject, shortVault(subject, args), now);
  if (!result.state) throw new Error(result.ledgerWarning.message);
  const { vaultPath, content, ledger, state, checks } = result;
  const open = checks.find(({ holds }) => !holds);
  if (open) throw new Error(`${open.name}: ${open.says} (next: ${open.next})`);
  // First, so that a course page that cannot be written leaves no publish row. When the row then cannot be written, the
  // page links a lesson whose checks held, teach lint calls it stale, and publishing again ends that.
  const course = writeCourse(ws, vaultPath, { file: subject.file, content }, { ledger });
  recordShort(subject, vaultPath, { event: 'publish', sha256: state.sha256 }, now, ledger);
  return `published ${subject.file}\n${course === 'by hand' ? `${COURSE_BY_HAND}; add the lesson to it, or move it out of ${SHORT_DIR}/ and run teach course` : `${course} ${COURSE_FILE}`}`;
}

function learner(ws: string, args: Args, now: Date): number {
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws });
  try {
    const mission = join(ws, MISSION_FILE);
    if (!lstatSync(mission).isFile()) return usage();
    if (!statSync(vaultPath).isDirectory()) return usage();
    accessSync(vaultPath, constants.R_OK | constants.X_OK);
    const ledger = ledgerReader();
    const stored = storedTexts(ws, { vaultPath, ledger, entries: buildManifest(vaultPath, now).entries });
    const { checks, root, row, ledgerCause, captures } = stored.learner(mission);
    if (ledgerCause) throw ledgerCause;
    if (args.confirm === true) {
      if (!root) {
        process.stderr.write('teach learner: no ledger, put the workspace in a bound repository or inside the vault\n');
        return EXIT_ERROR;
      }
      const confirmation = checks.at(-1);
      if (confirmation && checks.every((check) => check === confirmation || check.holds)) {
        appendLedgerRow(root, { ts: now.toISOString(), ...row }, { reader: ledger, now });
        confirmation.holds = true;
      }
    }
    const open = checks.find(({ holds }) => !holds);
    const steps = open?.matchingIds ? retirementSteps(captures, open.matchingIds, resolve(vaultPath)) : [open?.next ?? 'write lesson 1'];
    out([...checks.map(({ holds, name }) => `${holds ? 'ok' : 'open'} ${name}`), ...steps.map((step) => `next: ${step}`)].join('\n'));
    return open ? EXIT_FAIL : EXIT_OK;
  } catch (error) {
    if (error instanceof Error && errorCode(error) === LEDGER_BUSY) {
      process.stderr.write(`teach learner: ${error.message}\n`);
      return EXIT_FAIL;
    }
    let problem = 'cannot read the mission or vault or access the ledger';
    if (error instanceof Error && 'ledgerRefusal' in error && typeof error.ledgerRefusal === 'string') {
      const screened = screenText(error.message, WORKSPACE_TEXT_MAX);
      problem = screened === error.message ? screened : screenText(error.ledgerRefusal, WORKSPACE_TEXT_MAX);
    }
    process.stderr.write(`teach learner: ${problem}\n`);
    return EXIT_ERROR;
  }
}

// `teach course [workspace]`: writes the course page from the mission, the path and the published pages of short/. One written by
// hand is left as it is (exit 1), as is any page when the files do not hold what the command needs.
const COURSE_FILE = `${SHORT_DIR}/${SHORT_COURSE_PAGE}`;
const COURSE_BY_HAND = `${COURSE_FILE} is written by hand and was left as it is`;
function course(ws: string, args: Args): number {
  try {
    const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws });
    const done = writeCourse(ws, vaultPath);
    if (done === 'by hand') throw new Error(`${COURSE_BY_HAND}; move it out of ${SHORT_DIR}/ and run the command again`);
    out(`${done} ${COURSE_FILE}`);
    return EXIT_OK;
  } catch (err) {
    process.stderr.write(`teach course: ${screenProblem(err instanceof Error ? err.message : String(err))}\n`);
    return EXIT_FAIL;
  }
}
// A tab is kept: the author copies this output into the page, and go test prints tabs.
const indent = (text: string): string => text.split('\n').map((line: string) => `    ${line.split('\t').map(screenProblem).join('\t')}`).join('\n');
// An output, then a line for each of its lines that ended in white space, which the output here is without. Such a line
// stands two columns in, where the output stands four.
const printed = ({ actual, lineEnds }: ReplayRow): string => [indent(actual), ...lineEnds.map(({ line, space }: ReplayRow['lineEnds'][number]) => `  line ${line} of it also ended in white space, not compared: ${spaceText(space)}`)].join('\n');
// Preserve the original spacing of an already visible problem.
const screenProblem = (problem: string) => escapePathControls(problem) === problem ? problem : screenText(problem, WORKSPACE_TEXT_MAX);

const workspacePath = (pos: string | undefined): string => pos ? resolve(pos) : process.cwd();

// Check the paths the verb reads before its other checks.
function workspace(verb: string, pos: string | undefined, reads: readonly string[]): string | null {
  const ws = workspacePath(pos);
  const say = (problem: string) => {
    process.stderr.write(`teach ${verb}: ${problem}\n`);
    return null;
  };
  if (!lstatSync(join(ws, MISSION_FILE), { throwIfNoEntry: false })) return say(`no ${MISSION_FILE} in ${displayPath(ws)}`);
  for (const name of reads) {
    const problem = refusedPath(ws, name);
    if (problem !== null) return say(problem);
  }
  return ws;
}

function readError(error: unknown): string {
  const code = errorCode(error) ?? (isRecord(error) ? error.code : undefined);
  if (code != null) return `${code}`;
  const message = isRecord(error) ? error.message : undefined;
  if (typeof message !== 'string') throw new Error('readError: expected an error with a code or a message');
  return displayPath(message);
}

// The binding's lab block: loadProjectConfig has checked all three lists.
function labRules(lab: LabConfig) {
  if (lab === undefined) return undefined;
  const { docs, uses, bypass } = lab;
  if (uses === undefined || bypass === undefined) throw new Error('labRules: expected a validated lab block');
  return { docs, uses, bypass };
}

function workspaceFindings(ws: string, vaultPath: string, now: Date, lab?: LabConfig, ledger: ReadLedger = ledgerReader()): Finding[] {
  return lintWorkspace(ws, { vaultPath, entries: buildManifest(vaultPath, now).entries, teachSchema: loadTeachSchema(PLUGIN_ROOT), ledger, lab: labRules(lab) });
}

function lint(ws: string, args: Args, now: Date) {
  // Resolve from the workspace before writing any fixes.
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws });
  if (args.fix) {
    const dir = join(ws, 'learning-records');
    assertInsideWorkspaceFolder(ws, dir);
    const files = existsSync(dir) ? readdirSync(dir).filter((filename: string) => filename.endsWith('.md')) : [];
    out(`fixed ${fixRecordFrontmatters(ws, files)} record(s)`);
  }
  if (!existsSync(vaultPath)) {
    process.stderr.write(`teach lint: no vault at ${displayPath(vaultPath)}\n`);
    return EXIT_ERROR;
  }
  const { lab } = loadProjectConfig(ws, { schema: loadSchema(PLUGIN_ROOT, { vaultPath }) })?.config ?? {};
  const findings = workspaceFindings(ws, vaultPath, now, lab);
  const violations = findings.filter((finding: Finding) => !finding.warning);
  if (violations.length === 0) out('lint: clean');
  else for (const violation of violations) out(`${violation.code}  ${screenName(violation.file)}: ${screenText(violation.message, WORKSPACE_TEXT_MAX)}`);
  for (const warning of findings.filter((finding: Finding) => finding.warning)) out(warningLine(warning));
  return violations.length ? EXIT_FAIL : EXIT_OK;
}

// Spec 17 D1: one `fringe:` line per PATH.md line whose prerequisites are all built (the first is the
// default) and one `inner:` line per built non-review line nothing depends on yet, most recent first.
const pathLineText = (line: PathLine) => `${line.n}. ${screenText(line.title, WORKSPACE_TEXT_MAX)}` +
  (line.terms.length ? ` | terms: ${line.terms.map((term: string) => screenText(term)).join(', ')}` : '') +
  (line.tool ? ` | tool: ${screenText(line.tool)}` : '') +
  (line.after.length ? ` | after: ${line.after.map((prerequisite: string) => screenText(prerequisite)).join(', ')}` : '');

function warnLongLessons(ws: string): void {
  for (const _ of retiredLessonFolders(ws)) process.stderr.write(LONG_LESSONS_NOTICE + '\n');
}

// Run every check before the first write.
function exportCopy(ws: string, args: Args, now: Date) {
  const target = textFlag(args, 'out');
  if (target === undefined) return usage();
  warnLongLessons(ws);
  const dir = resolve(target);
  const shownDir = displayPath(dir);
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws });
  const refuse = (why: string) => { process.stderr.write(`teach export: ${why}\n`); return EXIT_ERROR; };
  if (!existsSync(vaultPath)) return refuse(`no vault at ${displayPath(vaultPath)}`);
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return refuse(`--out ${shownDir} is a symlink`);
  if (mayBeInside(vaultPath, dir)) return refuse(`--out ${shownDir} is inside the vault`);
  for (const folder of [LESSONS_DIR, 'reference', ASSET_DIR, 'brand', SHORT_DIR]) if (mayBeInside(join(ws, folder), dir)) return refuse(`--out ${shownDir} is inside the workspace's ${folder}/`);
  const st = statSync(dir, { throwIfNoEntry: false });
  if (st && !(st.isDirectory() && readdirSync(dir).length === 0)) return refuse(`--out ${shownDir} exists and is not an empty directory`);
  const exported: ExportResult = exportWorkspace(ws, { vaultPath, skipUngated: args['skip-ungated'] === true, includePrivate: args['include-private'] === true, now });
  if (exported.lines.length) out(exported.lines.join('\n'));
  if (exported.code) {
    if (exported.error) process.stderr.write(exported.error + '\n');
    return exported.code;
  }
  try { writeExport(dir, exported.files); } catch (caught) {
    return refuse(`cannot write under ${shownDir} (${readError(caught)}); removed what this run wrote`);
  }
  out(`wrote ${exported.files.size} files to ${shownDir}`);
  return EXIT_OK;
}

function pathLines(ws: string) {
  const path = readPath(ws);
  if (path === null) return ['fringe: none (write PATH.md)'];
  const { fringe, inner, complete } = pathFringe(ws, path);
  const head = complete ? ['fringe: complete']
    : fringe.length ? fringe.map((line: PathLine) => `fringe: ${pathLineText(line)}`)
      : ['fringe: none (every untaken line waits on an untaken or unknown line; run teach lint)'];
  return [...head, ...(inner.length ? inner.map((line: PathLine) => `inner: ${pathLineText(line)}`) : ['inner: none'])];
}

function next(ws: string) {
  const idx = teachIndex(ws);
  if (!idx.criteria.length) {
    process.stderr.write('teach next: MISSION.md has no "Success looks like" section\n');
    return EXIT_ERROR;
  }
  const active = idx.records.filter((record: IndexedRecord) => record.status === 'active');
  out([
    ...idx.criteria.map((criterion: string, i: number) => `${i + 1}. ${screenText(criterion, WORKSPACE_TEXT_MAX)}`),
    '',
    '| id | kind | date | lesson |',
    '|---|---|---|---|',
    ...active.map((record: IndexedRecord) => `| ${screenText(record.id)} | ${screenText(record.kind)} | ${screenText(record.date)} | ${screenText(record.lesson ?? '')} |`),
    '',
    ...pathLines(ws),
  ].join('\n'));
  return EXIT_OK;
}

// Spec 20 D1-D3: `teach path candidates`. Reads the workspace and the vault, writes nothing, prints every
// candidate entry under the PATH.md line it would follow with the query that produced it.
function candidates(ws: string, args: Args, now: Date) {
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws });
  if (!existsSync(vaultPath)) {
    process.stderr.write(`teach path candidates: no vault at ${displayPath(vaultPath)}\n`);
    return EXIT_ERROR;
  }
  const schema = loadSchema(PLUGIN_ROOT, { vaultPath });
  const topic = textFlag(args, 'topic');
  const topics = topic ? csvList(topic) : (loadProjectConfig(ws, { schema })?.config.defaults?.topics ?? []);
  if (!Array.isArray(topics) || !topics.every((value: unknown) => typeof value === 'string')) throw new Error('candidates: expected validated topics');
  if (!topics.length) {
    process.stderr.write('teach path candidates: no topic (pass --topic a,b or set defaults.topics in .research-vault.json)\n');
    return EXIT_ERROR;
  }
  const cited = citingPages(ws);
  const manifest = buildManifest(vaultPath, now);
  const byId = new Map(manifest.entries.map((manifestEntry: typeof manifest.entries[number]) => [manifestEntry.id, manifestEntry]));
  const entryPaths = new Set(walkEntries(vaultPath));
  const folderByType = new Map(Object.entries(TYPE_FOLDER));
  const readBody = (id: string) => {
    const type = byId.get(id)?.type; // a string from the entry: `constructor` names no folder (S-13)
    const folder = folderByType.get(String(type)) ?? '';
    const entryPath = join(vaultPath, folder, `${id}.md`);
    return entryPaths.has(entryPath) && existsSync(entryPath) ? readFileSync(entryPath, 'utf8') : '';
  };
  const matches = pathCandidates({
    lines: readPath(ws) ?? [], floor: missionFloor(ws), topics, manifest, readBody, aliases: schema.taxonomy.topic_aliases,
    cites: uniq(cited.flatMap(({ cites }) => cites)),
  });
  // Each value from an entry passes screenText (S-11): one line each, no hidden characters.
  const entry = (candidate: Candidate, reasons: Candidate['reasons'] | null = candidate.reasons) => `  ${screenText(candidate.id)} [${screenText(candidate.type)}] ${screenText(candidate.title)}${reasons?.length ? ` | ${reasons.join(', ')}` : ''} | ${candidate.queries.map((query: string) => screenText(query)).join('; ')}`;
  const lines = [`candidates for ${displayPath(ws)} | topics: ${matches.poolTopics.map(([poolTopic, topicCount]: Candidates['poolTopics'][number]) => `${screenText(poolTopic)} ${topicCount}`).join(', ')} | pool ${matches.pool} | cited ${matches.cited.length} (lessons ${cited.map(({ page }) => lessonNumberOf(page)).join(', ') || 'none'})`];
  if (!matches.groups.length && !matches.noLine.length && !matches.uncovered.length) lines.push('candidates: none');
  for (const group of matches.groups) lines.push(pathLineText(group.line), ...group.candidates.map((candidate: Candidates['groups'][number]['candidates'][number]) => entry(candidate)));
  if (matches.noLine.length) lines.push('no line', ...matches.noLine.map((candidate: Candidates['noLine'][number]) => entry(candidate)));
  for (const uncoveredTerm of matches.uncovered) lines.push(`term "${screenText(uncoveredTerm.term)}": no path line covers it`, ...(uncoveredTerm.hits.length ? uncoveredTerm.hits.map((hit: Candidates['uncovered'][number]['hits'][number]) => entry(hit, null)) : ['  (no entry)']));
  if (!matches.uncovered.length) lines.push('terms with no line: none');
  out(lines.join('\n'));
  return EXIT_OK;
}

// `teach path edges`. Reads PATH.md, writes nothing, prints one after: proposal per term or tool a line's title names that an
// earlier line its after: does not reach introduces or teaches.
function edges(ws: string) {
  const path = readPath(ws);
  if (path === null) { out('edges: none (write PATH.md)'); return EXIT_OK; }
  const groups = pathEdges(path);
  const lines = [`edges for ${displayPath(ws)} | proposals ${groups.reduce((total, group) => total + group.proposals.length, 0)}`];
  if (!groups.length) lines.push('edges: none');
  for (const group of groups) lines.push(pathLineText(group.line), ...group.proposals.map((proposal) => `  after: ${proposal.after} | title names "${screenText(proposal.term)}" | line ${proposal.after} ${proposal.by.tool === proposal.term ? 'teaches' : 'introduces'} it`));
  out(lines.join('\n'));
  return EXIT_OK;
}

// Browsers keep the "done" marks by address.
const FIRST_COURSE_PORT = 20_000;
const COURSE_PORT_COUNT = 10_000;
const PORT_HASH_DIGITS = 8;
const HEX_RADIX = 16;

// Runs until killed: the returned promise settles only when the server closes.
async function serve(ws: string, vaultPath: string | undefined): Promise<number> {
  const name = '.teach-serve.json';
  const stateError = `${name}: cannot use as a regular workspace state file`;
  const invalidState = () => Object.assign(new Error(stateError), { code: VAULT_PATH_OUTSIDE });
  const refuseState = () => { process.stderr.write(`teach serve: ${stateError}\n`); return EXIT_ERROR; };
  let root;
  try { root = realpathSync.native(ws); } catch { return refuseState(); }
  const file = join(root, name);
  const checkState = () => {
    try {
      if (realpathSync.native(root) === root) {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if ((!stat || stat.isFile()) && isInside(root, file)) return stat;
      }
    } catch { /* refuse an unavailable workspace state path */ }
    throw invalidState();
  };
  try { checkState(); } catch { return refuseState(); }
  warnLongLessons(ws);
  const server = createServer(ws, { vaultPath });
  const usual = FIRST_COURSE_PORT + Number.parseInt(sha256Hex(root).slice(0, PORT_HASH_DIGITS), HEX_RADIX) % COURSE_PORT_COUNT;
  const listen = async (port: number) => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  };
  try { await listen(usual); } catch (caught) {
    // Some systems refuse a reserved port with EACCES.
    if (!['EADDRINUSE', 'EACCES'].includes(errorCode(caught) ?? '')) throw caught;
    await listen(0);
    process.stderr.write(`teach serve: the usual port ${usual} cannot be used, so lessons marked done there do not show as done at this address\n`);
  }
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('serve: expected a TCP listener');
  const { port } = address;
  const state = JSON.stringify({ port, pid: process.pid }) + '\n';
  try {
    if (checkState()) {
      unlinkSync(file);
      checkState();
    }
    writeFileSync(file, state, { flag: 'wx' });
  } catch (caught) {
    server.close();
    const code = errorCode(caught);
    if (code === VAULT_PATH_OUTSIDE || code === 'EEXIST') return refuseState();
    throw caught;
  }
  process.on('exit', () => {
    // Check the directory holding the name. Unlink the name even if it has become a link.
    try { if (realpathSync.native(root) === root) unlinkSync(file); } catch { /* allow the remaining exit handlers to run */ }
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(EXIT_OK)); // exit handler removes the file
  out(`serving ${displayPath(ws)} at http://127.0.0.1:${port}/`);
  await new Promise<void>((ok: (value: void | PromiseLike<void>) => void) => server.on('close', ok));
  return EXIT_OK;
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const [, verb, sub, ...rest] = args._;
  if (verb !== undefined && REMOVED_VERBS.has(verb)) {
    process.stderr.write(`teach ${verb}: removed with the long lesson format; see "Leaving the long lesson format" in docs/REFERENCE.md\n`);
    return EXIT_ERROR;
  }

  const teachSchema = loadTeachSchema(PLUGIN_ROOT);
  if (verb === 'lint' || verb === 'next') {
    const ws = workspace(verb, sub, verb === 'next' ? [MISSION_FILE, 'PATH.md', SHORT_DIR, 'learning-records'] : []);
    if (!ws) return EXIT_ERROR;
    return verb === 'lint' ? lint(ws, args, now) : next(ws);
  }
  if (verb === 'path' && (sub === 'candidates' || sub === 'edges')) {
    const ws = workspace(`path ${sub}`, rest[0], sub === 'edges' ? ['PATH.md'] : [MISSION_FILE, 'PATH.md', SHORT_DIR]);
    if (!ws) return EXIT_ERROR;
    return sub === 'edges' ? edges(ws) : candidates(ws, args, now);
  }
  if (verb === 'record' && sub === 'add') {
    const title = textFlag(args, 'title');
    const kind = textFlag(args, 'kind');
    const ws = workspacePath(rest[0]);
    if (!existsSync(join(ws, MISSION_FILE)) || !title || !kind) return usage();
    const bodyFile = textFlag(args, 'body-file');
    const body = bodyFile ? readFileSync(resolve(bodyFile), 'utf8') : undefined;
    out(writeRecord(ws, { title, kind, lesson: textFlag(args, 'lesson'), body, now }, teachSchema).id);
    return EXIT_OK;
  }
  if (verb === 'record' && sub === 'supersede') {
    const [id, pos] = rest;
    const by = textFlag(args, 'by');
    const ws = workspacePath(pos);
    if (!existsSync(join(ws, MISSION_FILE)) || !id || !by) return usage();
    supersedeRecord(ws, id, by, textFlag(args, 'reason'), teachSchema);
    out(`superseded ${id} by ${by}`);
    return EXIT_OK;
  }
  if (verb === 'replay') return sub && rest.length === 0 ? replay(sub, args, now) : usage();
  if (verb === 'status' || verb === 'reader') {
    const word = rest.join(' ');
    if (!sub || (word !== '' && (verb === 'status' || ![...READER_VERDICTS, FIXED].includes(word)))) return usage();
    const subject = shortSubject(sub);
    if (!subject) {
      process.stderr.write(`teach ${verb}: ${displayPath(sub)} is not a short/NNNN-slug.html page of a workspace\n`);
      return EXIT_ERROR;
    }
    return verb === 'status' ? shortStatus(subject, args, now) : reader(subject, word, args, now);
  }
  if (verb === 'publish') {
    const [id, extra] = rest;
    if (!sub || !id || extra !== undefined) return usage();
    const ws = workspace(verb, sub, [MISSION_FILE]);
    if (!ws) return EXIT_ERROR;
    try {
      out(publishShort(ws, id, args, now));
      return EXIT_OK;
    } catch (err) {
      process.stderr.write(`teach publish: ${screenProblem(err instanceof Error ? err.message : String(err))}\n`);
      return EXIT_FAIL;
    }
  }
  if (verb === 'learner') {
    if (!sub || rest.length) return usage();
    const ws = workspace(verb, sub, [MISSION_FILE]);
    return ws ? learner(ws, args, now) : EXIT_ERROR;
  }
  if (verb === 'course') {
    if (rest.length) return usage();
    const ws = workspace(verb, sub, [MISSION_FILE]);
    return ws ? course(ws, args) : EXIT_ERROR;
  }
  if (verb === 'export') {
    const ws = workspace(verb, sub, [MISSION_FILE]);
    if (!ws) return EXIT_ERROR;
    return exportCopy(ws, args, now);
  }
  if (verb === 'serve') {
    const ws = workspace(verb, sub, [MISSION_FILE]);
    if (!ws) return EXIT_ERROR;
    let vaultPath: string | undefined;
    try {
      ({ path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws }));
    } catch (err) {
      if (errorCode(err) === OUTSIDE_PROJECT_VAULT) throw err;
      // With no vault the server names that as the reason why it shows no lesson page.
    }
    return serve(ws, vaultPath);
  }
  return usage();
}
