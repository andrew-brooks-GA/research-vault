// research-teach workspace verbs: record, attempt, lint and next (spec 12 "Workspace store").
import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, writeFileSync, unlinkSync, realpathSync, statSync, lstatSync, mkdirSync, renameSync, rmdirSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import nodePath, { basename, join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OUTSIDE_PROJECT_VAULT, resolveVault, type VaultRoot } from '../lib/resolve.ts';
import { buildManifest } from '../lib/manifest.ts';
import { loadSchema, loadTeachSchema } from '../lib/schema.ts';
import { TYPE_FOLDER, walkEntries } from '../lib/fsutil.ts';
import { loadProjectConfig } from '../lib/projectconfig.ts';
import { csvList, textFlag } from '../lib/args.ts';
import { errorCode, isRecord } from '../lib/unknowns.ts';
import { writeRecord, supersedeRecord, writeAttempt, importAttempts, RESULTS_MAX, fixRecordFrontmatters, teachIndex, progress, missionPrefs, listedPages, taskSummary, previousTaskAttempt } from '../lib/teach.ts';
import { progressText, readmeDraft, lessonIndex } from '../lib/teach-pages.ts';
import { exportWorkspace, writeExport } from '../lib/teach-export.ts';
import { createServer } from '../lib/teach-server.ts';
import { LESSON_ID_RE, LESSON_NUMBER_DIGITS, DRAFTS_DIR, DRAFT_PATH_UNASSIGNED, builtLessonPath, LESSONS_DIR, lessonPage, lessonNumberOf, publishedPagePath, readPath } from '../lib/lesson-format.ts';
import { escapeHtml } from '../lib/escape.ts';
import { readRequirements } from '../lib/task-requirements.ts';
import { reportLines, checkAttempt, answeredAttempt, taskLesson, checkTask } from '../lib/task.ts';
import { scanCast, castTranscript } from '../lib/cast.ts';
import { handsOnPage, MISSION_FILE, shortBlocks, shortRouteFindings, isShortPage, SHORT_COURSE_PAGE, SHORT_DIR } from '../lib/short-lesson.ts';
import { hasLedger, partsAsRead, READER_VERDICTS, recordShort, replayKey, replayLine, shortChecks, shortState, shortSubject } from '../lib/short-checks.ts';
import type { ShortSubject, StoredRun } from '../lib/short-checks.ts';
import { writeCourse } from '../lib/short-course.ts';
import { changedParts, keptHashes, readerBrief } from '../lib/short-reader.ts';
import { replayPage, REPLAY_TIMEOUT_MS, spaceText } from '../lib/short-replay.ts';
import type { ReplayRow } from '../lib/short-replay.ts';
import { assertStorable, storeRun } from '../lib/short-run.ts';
import { LEDGER_BUSY } from '../lib/gate-contract.ts';
import type { ReadLedger } from '../lib/gate-ledger.ts';
import { appendLedgerRow, ledgerReader } from '../lib/gate-ledger.ts';
import { teachGate } from '../lib/teach-gate.ts';
import { fitSubject, lessonFits } from '../lib/fit.ts';
import { readLabs, secretHits } from '../lib/labs.ts';
import { REDACTED } from '../lib/secrets.ts';
import { readBrand } from '../lib/brand.ts';
import { assertInsideWorkspaceFolder, displayPath, escapePathControls, isInside, isInsideWorkspaceFolder, mayBeInside, VAULT_PATH_OUTSIDE } from '../lib/containment.ts';
import { retirementSteps } from '../lib/short-advice.ts';
import { screenName, screenText, WORKSPACE_TEXT_MAX } from '../lib/screen.ts';
import { storedTexts, lintWorkspace, proseMetrics, pathFringe, pathCandidates, missionFloor, pathEdges, lessonUses, commandTools, parseLesson, topicSlug } from '../lib/lesson.ts';
import type { parseArgs } from '../lib/args.ts';
import type { Finding } from '../lib/lesson.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';

type Args = ReturnType<typeof parseArgs>;
type TeachSchema = ReturnType<typeof loadTeachSchema>;
type LabConfig = NonNullable<ReturnType<typeof loadProjectConfig>>['config']['lab'];
type PathLine = NonNullable<ReturnType<typeof readPath>>[number];
type IndexedRecord = ReturnType<typeof teachIndex>['records'][number];
type Candidates = ReturnType<typeof pathCandidates>;
type Candidate = Candidates['uncovered'][number]['hits'][number] & { reasons?: Candidates['noLine'][number]['reasons'] };
type PathUse = Pick<ReturnType<typeof pathEdges>[number]['proposals'][number], 'term' | 'via'>;
type ExportResult = ReturnType<typeof exportWorkspace>;
type CheckedTask = Awaited<ReturnType<typeof checkTask>>;
type AnsweredRequirement = Parameters<typeof answeredAttempt>[0][number];
type ServerResult = ReturnType<typeof createServer>;
type SecretHit = ReturnType<typeof secretHits>[number];

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAB_OPEN_TOKEN_BYTES = 32;
const USAGE = 'usage: research-vault teach record add|supersede ... | attempt add ... | attempt import <file> [workspace] | cast check <file> [--needle <value>]... | cast transcript <file> | check [--dry-run] [--hints] <N> [workspace] | course [workspace] | export [workspace] --out <dir> [--skip-ungated] | learner <workspace> [--confirm] | lint [--fix] [--prose] [workspace] | next [workspace] | path candidates [--topic a,b] [workspace] | path edges [workspace] | progress [workspace] | publish <workspace> <lesson id or number> | publish <workspace> short/<page> | reader <short page> [GETS THROUGH|STALLS|FIXED] | readme [workspace] | replay <short page> [--network] [--store] | serve [--labs] [workspace] | status <short page>';

const usage = () => { process.stderr.write(USAGE + '\n'); return EXIT_ERROR; };
const out = (text: string) => process.stdout.write(text + '\n');
const warningLine = ({ code, file, message }: Finding): string => `warning ${code}  ${screenName(file)}: ${screenText(message, WORKSPACE_TEXT_MAX)}`;

// `teach replay <short page>`: runs the page's commands in a clean container of the image its opening names and
// prints one line a command. Exit 0 when every shown output is what ran, 1 when one differs or has no recorded
// output, 2 when nothing could be compared. The result of a comparison is recorded for a page of a bound workspace.
// With --store, a run that exits 0 is kept in the vault. An interrupted store can leave a partial pair.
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
    if (row.status === 'differs') out(`  the page shows:\n${indent(row.expected)}\n  it printed:\n${printed(row)}`);
    if (row.status === 'unrecorded') out(`  it printed:\n${printed(row)}`);
  }
  const failed = rows.filter((row: ReplayRow) => row.status === 'differs' || row.status === 'unrecorded').length;
  out(`replay: ${rows.length} commands, ${failed} not as the page shows`);
  if (recorded) {
    const verdict = failed ? 'FAIL' : 'PASS';
    let written = false;
    const record = (stored?: StoredRun) => {
      recordShort(recorded.subject, recorded.vaultPath, { event: 'replay', verdict, blocks: replayKey(blocks), network, ...stored }, now);
      if (!written) out(`recorded replay ${verdict} for ${recorded.subject.file}`);
      written = true;
    };
    if (store && !failed) {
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
  return { vaultPath, content, ledger, state, warnings, secrets, ledgerWarning, checks: shortChecks(state, findings.length, learnerReady) };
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
  const { state, warnings, checks } = result;
  const open = checks.find(({ holds }) => !holds);
  const next = open?.next ?? (state.published ? 'none; the page is published, so give the person its address' : `teach publish <workspace> ${subject.file}`);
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
  const { vaultPath, ledger, state, checks } = result;
  const open = checks.find(({ holds }) => !holds);
  if (open) throw new Error(`${open.name}: ${open.says} (next: ${open.next})`);
  // First, so that a course page that cannot be written leaves no publish row. When the row then cannot be written, the
  // page links a lesson whose checks held, teach lint calls it stale, and publishing again ends that.
  const course = writeCourse(ws, vaultPath, subject.file, { ledger });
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
    const stored = storedTexts({ vaultPath, ledger, entries: buildManifest(vaultPath, now).entries });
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

// The positional path, else the cwd; either must hold MISSION.md, else null (usage).
function workspace(pos: string | undefined, checkMission: boolean = false): string | null {
  const ws = pos ? resolve(pos) : process.cwd();
  const mission = join(ws, 'MISSION.md');
  return (!checkMission || isInside(ws, mission)) && existsSync(mission) ? ws : null;
}

function parseAnswers(list: string): number[] {
  return list.split(',').map((answer: string) => {
    if (!/^\s*-?\d+\s*$/.test(answer)) throw new Error(`answers must be a comma list of integers: ${list}`);
    return Number(answer);
  });
}

function readResults(file: string): string | null {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (stat.isDirectory()) throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
    if (!stat.isFile()) throw new Error('not a regular file');
    const bytes = Buffer.alloc(RESULTS_MAX + 1);
    let length = 0;
    while (length < bytes.length) {
      const bytesRead = readSync(fd, bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length > RESULTS_MAX ? null : bytes.toString('utf8', 0, length);
  } finally { closeSync(fd); }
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
  const schema = loadSchema(PLUGIN_ROOT, { vaultPath });
  return lintWorkspace(ws, {
    workspaceDir: ws, vaultPath, entries: buildManifest(vaultPath, now).entries,
    schema, teachSchema: loadTeachSchema(PLUGIN_ROOT), now, ledger, env: process.env, lab: labRules(lab),
  });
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
  // Spec 39: numbers, not findings; the exit code is unchanged.
  if (args.prose) for (const metric of proseMetrics(ws)) out(`prose ${screenName(metric.file)} ${screenText(metric.block)}: ${metric.paragraphs} paragraphs, ${metric.sentences} sentences, avg ${metric.avg} words, longest ${metric.longest}`);
  return violations.length ? EXIT_FAIL : EXIT_OK;
}

// Spec 17 D1: one `fringe:` line per PATH.md line whose prerequisites are all built (the first is the
// default) and one `inner:` line per built non-review line nothing depends on yet, most recent first.
const pathLineText = (line: PathLine) => `${line.n}. ${screenText(line.title, WORKSPACE_TEXT_MAX)}` +
  (line.terms.length ? ` | terms: ${line.terms.map((term: string) => screenText(term)).join(', ')}` : '') +
  (line.tool ? ` | tool: ${screenText(line.tool)}` : '') +
  (line.after.length ? ` | after: ${line.after.map((prerequisite: string) => screenText(prerequisite)).join(', ')}` : '') +
  (line.lesson ? ` | lesson: ${screenText(line.lesson)}` : '');

// Issue 66: after `fringe: complete`, the README's state: missing (no regular file), ok (a PASS or MERIT for its
// current content, by gate status's own rule and ledger) or ungated (none, or no ledger resolves).
function readmeLine(ws: string, args: Args) {
  const file = join(ws, 'README.md');
  if (!isInside(ws, file) || !statSync(file, { throwIfNoEntry: false })?.isFile()) return 'readme: missing';
  try {
    const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws });
    return teachGate.hasVerdict(file, vaultPath, ws) ? 'readme: ok' : 'readme: ungated';
  } catch (err) {
    if (errorCode(err) === OUTSIDE_PROJECT_VAULT) throw err;
    return 'readme: ungated';
  }
}

// Spec 48: `teach export`. Exit 2 before any work on a bad --out or no vault; every check runs before the first
// write, so a refusal (exit 1) leaves nothing behind.
function exportCopy(ws: string, args: Args, now: Date) {
  const target = textFlag(args, 'out');
  if (target === undefined) return usage();
  const dir = resolve(target);
  const shownDir = displayPath(dir);
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws });
  const refuse = (why: string) => { process.stderr.write(`teach export: ${why}\n`); return EXIT_ERROR; };
  if (!existsSync(vaultPath)) return refuse(`no vault at ${displayPath(vaultPath)}`);
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return refuse(`--out ${shownDir} is a symlink`);
  if (mayBeInside(vaultPath, dir)) return refuse(`--out ${shownDir} is inside the vault`);
  for (const folder of ['lessons', 'reference', 'assets', 'brand', SHORT_DIR]) if (mayBeInside(join(ws, folder), dir)) return refuse(`--out ${shownDir} is inside the workspace's ${folder}/`);
  const st = statSync(dir, { throwIfNoEntry: false });
  if (st && !(st.isDirectory() && readdirSync(dir).length === 0)) return refuse(`--out ${shownDir} exists and is not an empty directory`);
  const exported: ExportResult = exportWorkspace(ws, { vaultPath, entries: buildManifest(vaultPath, now).entries, skipUngated: args['skip-ungated'] === true, now });
  if (exported.lines.length) out(exported.lines.join('\n'));
  if (exported.code) {
    if (exported.error) process.stderr.write(exported.error + '\n');
    return exported.code;
  }
  try { writeExport(dir, exported.files, exported.executable); } catch (caught) {
    return refuse(`cannot write under ${shownDir} (${readError(caught)}); removed what this run wrote`);
  }
  out(`wrote ${exported.files.size} files to ${shownDir}`);
  return EXIT_OK;
}

// Issue 65 (spec 47 D2): `teach cast check` exits 0 when the cast is clean and 1 with one line per hit, naming the
// needle's kind and the event, never the value; `teach cast transcript` prints the output events, HTML-escaped, for the
// replay's <pre>. Exit 2 on usage, or a file that cannot be read or is no asciicast (no parser message: it may quote the file).
function cast(sub: string | undefined, file: string | undefined, args: Args) {
  const needles = args.needle ?? [];
  if ((sub !== 'check' && sub !== 'transcript') || !file || !needles.every((needle: unknown): needle is string => typeof needle === 'string' && needle.length > 0)) return usage();
  try {
    const text = readFileSync(file, 'utf8');
    if (sub === 'transcript') { process.stdout.write(escapeHtml(castTranscript(text))); return EXIT_OK; }
    const hits = scanCast(text, needles);
    out(hits.length ? hits.map((hit: ReturnType<typeof scanCast>[number]) => `secret ${displayPath(file)}: ${hit.kind} at ${hit.at === 'header' ? 'the header' : `event ${hit.at}`}`).join('\n') : 'cast: clean');
    return hits.length ? EXIT_FAIL : EXIT_OK;
  } catch (caught) {
    const code = errorCode(caught) ?? (isRecord(caught) ? caught.code : undefined);
    process.stderr.write(`teach cast: ${displayPath(file)}: ${code ? `cannot read (${code})` : 'not an asciicast v2 or v3 file'}\n`);
    return EXIT_ERROR;
  }
}

function pathLines(ws: string, args: Args) {
  const path = readPath(ws);
  if (path === null) return ['fringe: none (write PATH.md)'];
  const { fringe, inner, complete, shortOnly } = pathFringe(ws, path);
  // The README's map is of the long format's lessons. A course of short pages alone has its course page.
  const head = complete ? ['fringe: complete', ...(shortOnly ? [] : [readmeLine(ws, args)])]
    : fringe.length ? fringe.map((line: PathLine) => `fringe: ${pathLineText(line)}`)
      : ['fringe: none (every untaken line waits on an untaken or unknown line; run teach lint)'];
  return [...head, ...(inner.length ? inner.map((line: PathLine) => `inner: ${pathLineText(line)}`) : ['inner: none'])];
}

function next(ws: string, args: Args) {
  const idx = teachIndex(ws);
  if (!idx.criteria.length) {
    process.stderr.write('teach next: MISSION.md has no "Success looks like" section\n');
    return EXIT_ERROR;
  }
  const active = idx.records.filter((record: IndexedRecord) => record.status === 'active');
  const ids = (rows: readonly Pick<IndexedRecord, 'id'>[]) => (rows.length > 1 || rows[0]?.id) ? rows.map((row: Pick<IndexedRecord, 'id'>) => screenText(row.id)).join(', ') : 'none';
  // Issue 79 D6: a task attempt reads ok, failed or answered, never a score.
  const last = (attempt: IndexedRecord['lastAttempt']) => (attempt ? `${attempt.kind === 'answered' ? 'answered' : attempt.kind === 'task' ? (attempt.wrongHere ? 'failed' : 'ok') : `${attempt.score}/${screenText(attempt.total)}`} on ${screenText(attempt.date)}` : 'none');
  out([
    ...idx.criteria.map((criterion: string, i: number) => `${i + 1}. ${screenText(criterion, WORKSPACE_TEXT_MAX)}`),
    '',
    '| id | kind | date | lesson | last attempt |',
    '|---|---|---|---|---|',
    ...active.map((record: IndexedRecord) => `| ${screenText(record.id)} | ${screenText(record.kind)} | ${screenText(record.date)} | ${screenText(record.lesson ?? '')} | ${last(record.lastAttempt)} |`),
    '',
    `review-failed: ${ids(active.filter((record: IndexedRecord) => record.reviewFailed))}`,
    `answered: ${ids(active.filter((record: IndexedRecord) => record.answered))}`,
    // Issue 79 D1: the preference the skill reads, and whether to ask for it.
    `preferences: hints ${idx.prefs.hints}`,
    ...(idx.prefs.unset ? ['preferences-unset: hints'] : []),
    ...pathLines(ws, args),
  ].join('\n'));
  return EXIT_OK;
}

// Issue 79 D3, D4: `teach check [--dry-run] [--hints] <N> [workspace]`. A word of one to four digits is the lesson
// number; at most one other word is the workspace. Without --dry-run, N must also name one lessons/NNNN-*.html. Exit 0
// when every requirement is ok, 1 otherwise, and 2 for a problem, with one problem line on stderr
// (the checker's last stderr line added to a problem with its output) and no report. Issue 79 D4: without --dry-run, an
// attempt is written when the three lists differ from those of the lesson's last attempt that has a `tested` list, or
// there is none.
const checkWithAnnouncement = (ws: string, lessonNumber: string) => checkTask(ws, lessonNumber, {
  // Accessing the stream initializes POSIX pipes as nonblocking before writing directly to the descriptor.
  err: (line: string) => writeFileSync(process.stderr.fd, line + '\n'),
  signals: process,
});
async function check(words: readonly string[], args: Args, schema: TeachSchema): Promise<number> {
  const nums = words.filter((word: string) => /^\d{1,4}$/.test(word));
  const other = words.filter((word: string) => !/^\d{1,4}$/.test(word));
  if (nums.length !== 1 || other.length > 1) return usage();
  const ws = workspace(other[0]);
  if (!ws) return usage();
  const [number] = nums;
  if (number === undefined) throw new Error('check: expected one task number');
  const lessonNumber = number.padStart(LESSON_NUMBER_DIGITS, '0');
  const refuse = (why: string) => { process.stderr.write(`teach check: ${lessonNumber}: ${why}\n`); return EXIT_ERROR; };
  if (!statSync(join(ws, 'evidence', lessonNumber), { throwIfNoEntry: false })?.isDirectory()) return refuse(`no evidence/${lessonNumber}/ folder`);
  let lesson = null;
  if (args['dry-run'] !== true) {
    const lookup = taskLesson(ws, lessonNumber);
    if (lookup.problem !== undefined) return refuse(lookup.problem);
    lesson = lookup.lesson;
  }
  if (lesson) assertInsideWorkspaceFolder(ws, join(ws, 'attempts'));
  const checked: CheckedTask = await checkWithAnnouncement(ws, lessonNumber);
  if ('problem' in checked) return refuse(screenProblem(checked.problem));
  const { requirements, parsed } = checked;
  // The attempt is written before the report, so a write that fails leaves nothing on stdout.
  if (lesson) {
    const task = checkAttempt(requirements, parsed);
    const prev = previousTaskAttempt(ws, lesson);
    const lists: ('passed' | 'failed' | 'unreached')[] = ['passed', 'failed', 'unreached'];
    // Date the attempt after the checker has finished.
    if (!prev || lists.some((listKey: typeof lists[number]) => JSON.stringify(task[listKey]) !== JSON.stringify(prev[listKey]))) writeAttempt(ws, { lesson, task, now: new Date() }, schema);
  }
  const hints = args.hints === true || missionPrefs(ws).hints === 'always';
  out(reportLines(requirements, parsed, { hints, n: Number(lessonNumber) }).join('\n'));
  return parsed.failed.length || parsed.unreached.length ? EXIT_FAIL : EXIT_OK;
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
  const idx = teachIndex(ws);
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
    cites: [...idx.lessons.flatMap((lesson: typeof idx.lessons[number]) => lesson.cites), ...idx.reference.flatMap((document: typeof idx.reference[number]) => document.cites)],
  });
  // Each value from an entry passes screenText (S-11): one line each, no hidden characters.
  const entry = (candidate: Candidate, reasons: Candidate['reasons'] | null = candidate.reasons) => `  ${screenText(candidate.id)} [${screenText(candidate.type)}] ${screenText(candidate.title)}${reasons?.length ? ` | ${reasons.join(', ')}` : ''} | ${candidate.queries.map((query: string) => screenText(query)).join('; ')}`;
  const lessons = idx.lessons.filter((lesson: typeof idx.lessons[number]) => lesson.cites.length).map((lesson: typeof idx.lessons[number]) => lesson.number);
  const lines = [`candidates for ${displayPath(ws)} | topics: ${matches.poolTopics.map(([poolTopic, topicCount]: Candidates['poolTopics'][number]) => `${screenText(poolTopic)} ${topicCount}`).join(', ')} | pool ${matches.pool} | cited ${matches.cited.length} (lessons ${lessons.join(', ') || 'none'})`];
  if (!matches.groups.length && !matches.noLine.length && !matches.uncovered.length) lines.push('candidates: none');
  for (const group of matches.groups) lines.push(pathLineText(group.line), ...group.candidates.map((candidate: Candidates['groups'][number]['candidates'][number]) => entry(candidate)));
  if (matches.noLine.length) lines.push('no line', ...matches.noLine.map((candidate: Candidates['noLine'][number]) => entry(candidate)));
  for (const uncoveredTerm of matches.uncovered) lines.push(`term "${screenText(uncoveredTerm.term)}": no path line covers it`, ...(uncoveredTerm.hits.length ? uncoveredTerm.hits.map((hit: Candidates['uncovered'][number]['hits'][number]) => entry(hit, null)) : ['  (no entry)']));
  if (!matches.uncovered.length) lines.push('terms with no line: none');
  out(lines.join('\n'));
  return EXIT_OK;
}

// Spec 19 D1-D3: `teach path edges`. Reads PATH.md and the built lessons, writes nothing, prints one after:
// proposal per term or tool a line uses that an earlier line its after: does not reach introduces or teaches.
function edges(ws: string) {
  const path = readPath(ws);
  if (path === null) { out('edges: none (write PATH.md)'); return EXIT_OK; }
  const terms = [...new Set(path.flatMap((line: PathLine) => [...line.terms, ...(line.tool ? [line.tool] : [])]))];
  const uses = new Map<number, PathUse[]>();
  const built = new Map<PathLine, string>();
  for (const line of path) {
    const file = builtLessonPath(ws, line);
    if (file) {
      built.set(line, lessonNumberOf(basename(file)));
      const html = readFileSync(file, 'utf8');
      uses.set(line.n, [...lessonUses(html, terms).map((term: string): PathUse => ({ term, via: 'uses' })), ...[...commandTools(parseLesson(html).blocks).keys()].map((term: string): PathUse => ({ term, via: 'runs' }))]);
    } else {
      const slug = topicSlug(line.title);
      uses.set(line.n, terms.filter((term: string) => slug.includes(topicSlug(term))).map((term: string) => ({ term, via: 'names' })));
    }
  }
  const groups = pathEdges({ lines: path, uses });
  const proposalCount = groups.reduce((total: number, group: typeof groups[number]) => total + group.proposals.length, 0);
  const builtNumbers = [...built.values()].map((number) => screenText(number));
  const lines = [`edges for ${displayPath(ws)} | built ${builtNumbers.length ? builtNumbers.join(', ') : 'none'} | proposals ${proposalCount}`];
  if (!proposalCount) lines.push('edges: none');
  for (const group of groups) lines.push(pathLineText(group.line), ...group.proposals.map((proposal: typeof group.proposals[number]) => `  after: ${proposal.after} | ${screenText(built.has(group.line) ? group.line.lesson : 'title')} ${proposal.via} "${screenText(proposal.term)}" | line ${proposal.after} ${proposal.by.tool === proposal.term ? 'teaches' : 'introduces'} it (${screenText(built.has(proposal.by) ? proposal.by.lesson : 'untaken')})`));
  out(lines.join('\n'));
  return EXIT_OK;
}

// Runs until killed: the returned promise settles only when the server closes. Spec 49 D4: with --labs, an invalid
// labs/labs.json exits 2, and the lab address is printed once, here, and nowhere else. D6: a lesson or reference page
// that holds a declared env value gets one warning line. D5: with --labs, SIGINT, SIGTERM and SIGHUP run the Stop
// sequence on every running lab group before exiting (a second signal exits at once), and exit sends each SIGKILL.
// Spec 50 D4: an invalid brand/brand.json gets one line at start, and the pages are served unbranded.
async function serve(ws: string, teachSchema: TeachSchema, titles: Readonly<Record<string, unknown>>, vaultPath: string | undefined, labs: boolean): Promise<number> {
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
  if (readBrand(ws).problems.length) process.stderr.write('brand: brand/brand.json is invalid; run teach lint\n');
  if (labs) {
    let manifest;
    try { ({ labs: manifest } = readLabs(ws)); } catch {
      process.stderr.write('teach serve: labs/labs.json is invalid; run teach lint\n');
      return EXIT_ERROR;
    }
    const { lessons, reference } = lessonIndex(ws);
    const pages = [...lessons, ...reference].flatMap(({ path }: Pick<typeof reference[number], 'path'>): SecretHit[] => {
      const file = join(ws, path);
      return isInsideWorkspaceFolder(ws, dirname(file), file) ? [[path.slice(1), readFileSync(file, 'utf8')]] : [];
    });
    for (const [pagePath, name] of secretHits(pages, manifest, process.env)) process.stderr.write(`warning: ${screenName(pagePath)} holds the value of ${name}\n`);
  }
  const openToken = labs ? randomBytes(LAB_OPEN_TOKEN_BYTES).toString('hex') : undefined;
  const { server, stopLabs, killLabs }: ServerResult = createServer(ws, { schema: teachSchema, titles, vaultPath, labs, openToken, log: out });
  await new Promise<void>((ok: (value: void | PromiseLike<void>) => void, fail: (reason: unknown) => void) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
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
  if (labs) {
    let stopping = false;
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, () => {
        if (stopping) process.exit(EXIT_OK);
        stopping = true;
        Promise.resolve(stopLabs?.()).finally(() => process.exit(EXIT_OK));
      });
    }
    process.on('exit', () => { killLabs?.(); });
  } else {
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(EXIT_OK)); // exit handler removes the file
  }
  out(`serving ${displayPath(ws)} at http://127.0.0.1:${port}/`);
  if (labs) out(`labs: open http://127.0.0.1:${port}/labs/open?t=${openToken}`);
  await new Promise<void>((ok: (value: void | PromiseLike<void>) => void) => server.on('close', ok));
  return EXIT_OK;
}

export function publishLesson(ws: string, selector: string, vaultPath: string): string {
  const drafts = join(ws, DRAFTS_DIR);
  assertInsideWorkspaceFolder(ws, drafts);
  let draft = join(drafts, `${selector}.html`);
  if (!LESSON_ID_RE.test(selector)) {
    if (!/^\d+$/.test(selector) || selector.length > LESSON_NUMBER_DIGITS) throw new Error('expected a lesson id or number');
    const number = selector.padStart(LESSON_NUMBER_DIGITS, '0');
    const found = listedPages(ws, drafts, (file) => {
      const candidate = lessonPage(join(drafts, file));
      return candidate !== null && lessonNumberOf(candidate.id) === number;
    });
    const [file, another] = found;
    if (file === undefined) throw new Error(`no draft for lesson ${number}`);
    if (another !== undefined) throw new Error(`more than one draft for lesson ${number}; give the lesson id`);
    draft = join(drafts, file);
  }
  const published = publishedPagePath(draft);
  const lessons = dirname(published);
  assertInsideWorkspaceFolder(ws, drafts, draft, { regular: true });
  if (!lstatSync(draft, { throwIfNoEntry: false })?.isFile()) throw new Error(`no draft ${displayPath(draft)}`);
  assertInsideWorkspaceFolder(ws, lessons, published);
  const ensureAbsent = () => {
    if (lstatSync(published, { throwIfNoEntry: false })) throw new Error(`${displayPath(published)} already exists`);
  };
  ensureAbsent();
  const subject = fitSubject(draft);
  if (!subject && !lessonPage(draft)?.review) throw new Error(DRAFT_PATH_UNASSIGNED);
  const ledger = ledgerReader();
  if (!teachGate.hasVerdict(draft, vaultPath, ws, { ledger })) throw new Error('draft needs a current claims verdict');
  if (subject && !lessonFits(draft, vaultPath, { ledger })) throw new Error('draft needs a current FITS verdict from the fit gate');

  assertInsideWorkspaceFolder(ws, drafts, draft, { regular: true });
  assertInsideWorkspaceFolder(ws, lessons, published);
  ensureAbsent();
  const created = !lstatSync(lessons, { throwIfNoEntry: false });
  if (created) mkdirSync(lessons);
  try { renameSync(draft, published); }
  catch (err) {
    if (created) {
      try { rmdirSync(lessons); } catch { /* another process may have used the new folder */ }
    }
    throw err;
  }
  return `published ${LESSONS_DIR}/${basename(published)}`;
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const [, verb, sub, ...rest] = args._;
  const teachSchema = loadTeachSchema(PLUGIN_ROOT);

  if (verb === 'progress') {
    const ws = workspace(sub);
    if (!ws) return usage();
    process.stdout.write(progressText(progress(ws)));
    return EXIT_OK;
  }
  // Issue 66: the README's lesson map and lab list on stdout; nothing is written.
  if (verb === 'readme') {
    const ws = workspace(sub);
    if (!ws) return usage();
    process.stdout.write(readmeDraft(ws));
    return EXIT_OK;
  }
  if (verb === 'lint' || verb === 'next') {
    const ws = workspace(sub);
    if (!ws) return usage();
    return verb === 'lint' ? lint(ws, args, now) : next(ws, args);
  }
  if (verb === 'path' && (sub === 'candidates' || sub === 'edges')) {
    const ws = workspace(rest[0]);
    if (!ws) return usage();
    return sub === 'edges' ? edges(ws) : candidates(ws, args, now);
  }
  if (verb === 'record' && sub === 'add') {
    const ws = workspace(rest[0]);
    const title = textFlag(args, 'title');
    const kind = textFlag(args, 'kind');
    if (!ws || !title || !kind) return usage();
    const bodyFile = textFlag(args, 'body-file');
    const body = bodyFile ? readFileSync(resolve(bodyFile), 'utf8') : undefined;
    out(writeRecord(ws, { title, kind, lesson: textFlag(args, 'lesson'), body, now }, teachSchema).id);
    return EXIT_OK;
  }
  if (verb === 'record' && sub === 'supersede') {
    const [id, pos] = rest;
    const ws = workspace(pos);
    const by = textFlag(args, 'by');
    if (!ws || !id || !by) return usage();
    supersedeRecord(ws, id, by, textFlag(args, 'reason'), teachSchema);
    out(`superseded ${id} by ${by}`);
    return EXIT_OK;
  }
  if (verb === 'attempt' && sub === 'add') {
    const ws = workspace(rest[0]);
    const lesson = textFlag(args, 'lesson');
    const answers = textFlag(args, 'answers');
    const result = textFlag(args, 'result');
    const answered = textFlag(args, 'answered');
    if (!ws || !lesson || [answers, result, answered].filter((optionValue: string | undefined) => optionValue !== undefined).length !== 1) return usage(); // exactly one of --answers, --result, --answered
    // Issue 79 D5, D7: --answered <ids> (or all) records the answer to those requirements of the lesson's task.
    let task;
    if (answered !== undefined) {
      if (!LESSON_ID_RE.test(lesson)) return usage();
      const { requirements, problems } = readRequirements(ws, lessonNumberOf(lesson));
      const [problem] = problems;
      if (problem !== undefined) { process.stderr.write(`teach attempt add: ${screenProblem(problem)}\n`); return EXIT_ERROR; }
      if (!requirements.every((requirement: unknown): requirement is AnsweredRequirement => isRecord(requirement) && typeof requirement.id === 'string' && Array.isArray(requirement.records) &&
        requirement.records.every((id: unknown) => typeof id === 'string'))) throw new Error('run: expected validated task requirements');
      task = answeredAttempt(requirements, csvList(answered));
    }
    const attempt = writeAttempt(ws, { lesson, answers: answers && parseAnswers(answers), result, task, now }, teachSchema);
    out(`recorded ${attempt.id}: ${task ? taskSummary(task) : attempt.result ?? `${attempt.score}/${attempt.total}`}`);
    return EXIT_OK;
  }
  // Spec 48 D4: the results file of an exported copy; reject an oversized file before parsing.
  if (verb === 'attempt' && sub === 'import') {
    const [file, pos] = rest;
    const ws = workspace(pos);
    if (!file || !ws) return usage();
    let text;
    try {
      text = readResults(file);
    } catch (caught) {
      process.stderr.write(`teach attempt import: cannot read ${displayPath(file)} (${readError(caught)})\n`);
      return EXIT_ERROR;
    }
    if (text === null) {
      process.stderr.write(`teach attempt import: ${displayPath(file)} is over 1 MiB\n`);
      return EXIT_ERROR;
    }
    const { code, lines } = importAttempts(ws, text, { schema: teachSchema, now });
    if (lines.length) out(lines.join('\n'));
    return code;
  }
  if (verb === 'cast') return cast(sub, rest[0], args);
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
  if (verb === 'check') return check([sub, ...rest].filter((word: string | undefined) => word !== undefined), args, teachSchema);
  if (verb === 'publish') {
    const ws = sub && workspace(sub, true);
    const [id, extra] = rest;
    if (!ws || !id || extra !== undefined) return usage();
    try {
      if (id.startsWith(`${SHORT_DIR}/`)) {
        out(publishShort(ws, id, args, now));
        return EXIT_OK;
      }
      const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws });
      out(publishLesson(ws, id, vaultPath));
      return EXIT_OK;
    } catch (err) {
      process.stderr.write(`teach publish: ${screenProblem(err instanceof Error ? err.message : String(err))}\n`);
      return EXIT_FAIL;
    }
  }
  if (verb === 'learner') {
    const ws = sub && workspace(sub, true);
    return ws && rest.length === 0 ? learner(ws, args, now) : usage();
  }
  if (verb === 'course') {
    const ws = workspace(sub, true);
    return ws && rest.length === 0 ? course(ws, args) : usage();
  }
  if (verb === 'export') {
    const ws = workspace(sub, true);
    if (!ws) return usage();
    return exportCopy(ws, args, now);
  }
  if (verb === 'serve') {
    const ws = workspace(sub, true);
    if (!ws) return usage();
    // Vault titles for the footnote rendering; a missing vault just leaves ids as titles.
    let titles = {};
    let vaultPath: string | undefined;
    try {
      ({ path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws }));
      if (existsSync(vaultPath)) titles = Object.fromEntries(buildManifest(vaultPath, now).entries.map((entry: ReturnType<typeof buildManifest>['entries'][number]) => [entry.id, entry.title ?? entry.id]));
    } catch (err) {
      if (errorCode(err) === OUTSIDE_PROJECT_VAULT) throw err;
      // Serve without titles when the vault cannot otherwise be read.
    }
    return serve(ws, teachSchema, titles, vaultPath, args.labs === true);
  }
  return usage();
}
