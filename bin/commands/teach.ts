import { renderLesson, PLAYWRIGHT_INSTALL } from '../lib/teach-render.ts';
import { designFile, pageName } from '../lib/design-inputs.ts';
// research-teach workspace verbs: record, attempt, lint and next (spec 12 "Workspace store").
import { upgradeTeachAssets } from '../lib/teach-assets.ts';
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, writeFileSync, unlinkSync, realpathSync, statSync, lstatSync, mkdirSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OUTSIDE_PROJECT_VAULT, resolveVault } from '../lib/resolve.ts';
import { buildManifest } from '../lib/manifest.ts';
import { loadSchema, loadTeachSchema } from '../lib/schema.ts';
import { TYPE_FOLDER, walkEntries } from '../lib/fsutil.ts';
import { loadProjectConfig } from '../lib/projectconfig.ts';
import { csvList, textFlag } from '../lib/args.ts';
import { errorCode, isRecord, parseJson } from '../lib/unknowns.ts';
import { procedureCheckDigest, writeRecord, supersedeRecord, writeAttempt, importAttempts, RESULTS_MAX, fixRecordFrontmatters, teachIndex, progress, missionPrefs, listedPages, taskSummary, previousTaskAttempt, certificationRuns, successProof } from '../lib/teach.ts';
import { progressText, proofText, readmeDraft, lessonIndex } from '../lib/teach-pages.ts';
import { exportWorkspace, writeExport } from '../lib/teach-export.ts';
import { createServer } from '../lib/teach-server.ts';
import { LESSON_ID_RE, LESSON_NUMBER_DIGITS, DRAFTS_DIR, isFormat2, builtLessonPath, LESSONS_DIR, lessonPage, lessonNumberOf, publishedPagePath, readPath } from '../lib/lesson-format.ts';
import { escapeHtml, tryTextValue } from '../lib/escape.ts';
import { readRequirements } from '../lib/task-requirements.ts';
import { machineLines, taskDiagnosisProblem, reportLines, checkAttempt, answeredAttempt, taskLesson, checkTask, readRun, runLine, openLine, startRun, endRun, cancelRun, resetTask } from '../lib/task.ts';
import { scanCast, castTranscript } from '../lib/cast.ts';
import { appendLedgerRow, LEDGER_FILENAME, ledgerKey, contentHash, hasVerdict, lessonReaderPrompt, recordLessonReader, fixesPrompt, recordFixes, keepLessonFinding, lessonGateStatus, designPrompt, recordDesign, ledgerRoot } from '../lib/gate.ts';
import { readLabs, secretHits } from '../lib/labs.ts';
import { readBrand } from '../lib/brand.ts';
import { ptyAvailable } from '../lib/terminal.ts';
import { assertInsideWorkspaceFolder, displayPath, escapePathControls, isInside, isInsideWorkspaceFolder, mayBeInside, VAULT_PATH_OUTSIDE } from '../lib/containment.ts';
import { screenName, screenText } from '../lib/screen.ts';
import { lintWorkspace, proseMetrics, pathFringe, pathCandidates, missionFloor, pathEdges, lessonUses, commandTools, topicSlug } from '../lib/lesson.ts';
import { deferrals, depthPrompt } from '../lib/inventory.ts';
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
type RunResult = ReturnType<typeof readRun>;
type ServerResult = ReturnType<typeof createServer>;
type SecretHit = ReturnType<typeof secretHits>[number];

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAB_OPEN_TOKEN_BYTES = 32;
// Keep sentences and longer workspace text readable after screening.
const WORKSPACE_TEXT_MAX = 4096;
const USAGE = 'usage: research-vault teach assets upgrade <workspace> | record add|supersede ... | attempt add ... | attempt import <file> [workspace] | cast check <file> [--needle <value>]... | cast transcript <file> | check [--dry-run] [--hints|--no-hints] [--machine] <N> [workspace] | check --start <N>... [--minutes <M>] [--pass <P>] [--no-hints] [workspace] | check --certify [workspace] | check --cancel [workspace] | render <workspace> <lesson id or number> | design <workspace> <lesson id or number> [--rendering <record>] | design-record <workspace> <lesson id or number> --reader <id> --reply <file> | lesson <workspace> <lesson id or number> | lesson-record <workspace> <lesson id or number> --reader <id> --reply <file> | depth-record <workspace> <lesson id or number> --reader <id> --reply <file> | fixes <workspace> <lesson id or number> | fixes-record <workspace> <lesson id or number> --reader <id> --reply <file> | finding keep <workspace> <lesson id or number> <finding id> --reason <text> --fault <name> | gates <workspace> <lesson id or number> | depth <workspace> <lesson id or number> | export [workspace] --out <dir> [--skip-ungated] | lint [--fix] [--prose] [workspace] | next [workspace] | path candidates [--topic a,b] [workspace] | path edges [workspace] | progress [workspace] | publish <workspace> <lesson id or number> [--rebuild] | readme [workspace] | reset <N> [workspace] | serve [--labs] [--terminal] [workspace]';

const usage = () => { process.stderr.write(USAGE + '\n'); return EXIT_ERROR; };
const out = (text: string) => process.stdout.write(text + '\n');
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
  const schema = loadSchema(PLUGIN_ROOT, { vaultPath });
  const findings = lintWorkspace(ws, {
    recordReceipts: true, workspaceDir: ws, vaultPath, entries: buildManifest(vaultPath, now).entries,
    schema, teachSchema: loadTeachSchema(PLUGIN_ROOT), now, env: process.env,
    lab: labRules(loadProjectConfig(ws, { schema })?.config.lab),
  });
  const violations = findings.filter((finding: Finding) => !finding.warning);
  if (violations.length === 0) out('lint: clean');
  else for (const violation of violations) out(`${violation.code}  ${screenName(violation.file)}: ${screenText(violation.message, WORKSPACE_TEXT_MAX)}`);
  for (const warning of findings.filter((finding: Finding) => finding.warning)) out(`warning ${warning.code}  ${screenName(warning.file)}: ${screenText(warning.message, WORKSPACE_TEXT_MAX)}`);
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
    return hasVerdict(file, vaultPath, ws) ? 'readme: ok' : 'readme: ungated';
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
  for (const folder of ['lessons', 'reference', 'assets', 'brand']) if (mayBeInside(join(ws, folder), dir)) return refuse(`--out ${shownDir} is inside the workspace's ${folder}/`);
  const st = statSync(dir, { throwIfNoEntry: false });
  if (st && !(st.isDirectory() && readdirSync(dir).length === 0)) return refuse(`--out ${shownDir} exists and is not an empty directory`);
  const exported: ExportResult = exportWorkspace(ws, { vaultPath, entries: buildManifest(vaultPath, now).entries, skipUngated: args['skip-ungated'] === true, now });
  if (exported.lines.length) out(exported.lines.join('\n'));
  if (exported.code) {
    if (exported.error) process.stderr.write(exported.error + '\n');
    return exported.code;
  }
  try { writeExport(dir, exported.files, exported.executable, exported.recheck); } catch (caught) {
    if (errorCode(caught) === 'LESSON_GATES_CHANGED') { process.stderr.write('teach export: lesson gates changed; nothing written\n'); return EXIT_FAIL; }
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
  const { fringe, inner, complete } = pathFringe(ws, path);
  const head = complete ? ['fringe: complete', readmeLine(ws, args)]
    : fringe.length ? fringe.map((line: PathLine) => `fringe: ${pathLineText(line)}`)
      : ['fringe: none (every untaken line waits on an untaken or unknown line; run teach lint)'];
  return [...head, ...(inner.length ? inner.map((line: PathLine) => `inner: ${pathLineText(line)}`) : ['inner: none'])];
}

// Stage E (P1): one `owed:` line per path line that an inventory item is marked for (`line N`) and that no lesson
// carries yet: a line with no draft and no lesson, a line whose lesson does not carry the item, or a line PATH.md lacks.
function owedLines(ws: string) {
  const owed = Map.groupBy(deferrals(ws).filter(({ state }) => state !== 'carried'), ({ line }) => line);
  if (!owed.size) return ['owed: none'];
  return [...owed].sort(([left], [right]) => left - right).map(([line, items]) => {
    const [first] = items;
    const why = first?.state === 'no line' ? ' (not in PATH.md)' : first?.page ? ` (${screenText(first.page.id)} does not carry it)` : '';
    return `owed: line ${line}${why}: ${items.map(({ from, item }) => `${from} ${screenText(item.id)} ${screenText(item.text, WORKSPACE_TEXT_MAX)}`).join('; ')}`;
  });
}

function next(ws: string, args: Args, now: Date) {
  const idx = teachIndex(ws, { now });
  if (!idx.criteria.length) {
    process.stderr.write('teach next: MISSION.md has no "Success looks like" section\n');
    return EXIT_ERROR;
  }
  const active = idx.records.filter((record: IndexedRecord) => record.status === 'active');
  const success = successProof(ws, idx.attempts);
  const run: RunResult = readRun(ws);
  const ids = (rows: readonly Pick<IndexedRecord, 'id'>[]) => (rows.length > 1 || rows[0]?.id) ? rows.map((row: Pick<IndexedRecord, 'id'>) => screenText(row.id)).join(', ') : 'none';
  // Issue 79 D6: a task attempt reads ok, failed or answered, never a score.
  const last = (attempt: IndexedRecord['lastAttempt']) => (attempt ? `${attempt.kind === 'answered' ? 'answered' : attempt.kind === 'task' ? (attempt.wrongHere ? 'failed' : 'ok') : `${attempt.score}/${screenText(attempt.total)}`} on ${screenText(attempt.date)}` : 'none');
  out([
    ...idx.criteria.map((criterion: string, i: number) => `${i + 1}. ${screenText(criterion, WORKSPACE_TEXT_MAX)}`),
    // Stage D (P19, P7): each success line as proved or not yet, with its Proof level, and the lines no path line serves.
    proofText(success),
    `unserved: ${success.filter(({ served }) => !served).map(({ n }) => n).join(', ') || 'none'}`,
    '',
    '| id | kind | date | lesson | last attempt |',
    '|---|---|---|---|---|',
    ...active.map((record: IndexedRecord) => `| ${screenText(record.id)} | ${screenText(record.kind)} | ${screenText(record.date)} | ${screenText(record.lesson ?? '')} | ${last(record.lastAttempt)} |`),
    '',
    // Issue 79 D1, D2: review-due only with reminders; the preferences the skill reads, and those to ask for.
    ...(idx.prefs.reminders ? [`review-due: ${ids(active.filter((record: IndexedRecord) => record.reviewDue))}`] : []),
    `review-failed: ${ids(active.filter((record: IndexedRecord) => record.reviewFailed))}`,
    `answered: ${ids(active.filter((record: IndexedRecord) => record.answered))}`,
    // Issue 79 D8: the latest run's grade, derived from its attempts, and the open run.
    ...certificationRuns(idx.attempts).slice(-1).map((grade: ReturnType<typeof certificationRuns>[number]) => `certification: ${screenText(grade.id)} ${grade.ok} of ${grade.total} (${grade.tasks.map((taskGrade: typeof grade.tasks[number]) => `${screenText(tryTextValue(taskGrade.lesson)?.slice(0, LESSON_NUMBER_DIGITS) ?? taskGrade.lesson)} ${taskGrade.ok} of ${taskGrade.total}`).join(', ')})`),
    ...(run.state ? [openLine(run.state, now)] : run.problem ? [`certification: ${run.problem}`] : []),
    `preferences: hints ${idx.prefs.hints}, path reviews ${idx.prefs.pathReviews ? 'yes' : 'no'}, reminders ${
      idx.prefs.reminders ? `every ${idx.prefs.reminders} day${idx.prefs.reminders === 1 ? '' : 's'}` : 'none'}`,
    ...(idx.prefs.unset.length ? [`preferences-unset: ${idx.prefs.unset.join(', ')}`] : []),
    ...owedLines(ws),
    ...pathLines(ws, args),
  ].join('\n'));
  return EXIT_OK;
}

// Issue 79 D3, D4: `teach check [--dry-run] [--hints|--no-hints] [--machine] <N> [workspace]`. A word of one to four digits is the lesson
// number; at most one other word is the workspace. Without --dry-run, N must also name one lessons/NNNN-*.html. Exit 0
// when every requirement is ok, 1 otherwise, and 2 for a problem, with one problem line on stderr
// (the checker's last stderr line added to a problem with its output) and no report. Issue 79 D4: without --dry-run, an
// attempt is written when the three lists differ from those of the lesson's last attempt that has a `tested` list, or
// there is none. D8: `--start <N>... [--minutes <M>] [--pass <P>] [--no-hints]`, `--certify` and `--cancel` start, end
// and drop a certification run; a check of a task in an open run records nothing and ends with the run's line.
const RUN_ONLY = ['minutes', 'pass'];
const checkWithAnnouncement = (ws: string, lessonNumber: string, env?: NodeJS.ProcessEnv) => checkTask(ws, lessonNumber, {
  // Accessing the stream initializes POSIX pipes as nonblocking before writing directly to the descriptor.
  err: (line: string) => writeFileSync(process.stderr.fd, line + '\n'),
  ...(env === undefined ? {} : { env }),
  signals: process,
});
async function check(words: readonly string[], args: Args, schema: TeachSchema): Promise<number> {
  const nums = words.filter((word: string) => /^\d{1,4}$/.test(word));
  const other = words.filter((word: string) => !/^\d{1,4}$/.test(word));
  const flags = Object.keys(args).filter((flag: string) => flag !== '_');
  const mode = Object.entries({ start: args.start, certify: args.certify, cancel: args.cancel }).filter(([, enabled]: [string, Args[string]]) => enabled === true).map(([flag]: [string, Args[string]]) => flag);
  if (args.machine === true && (mode.length || args.hints === true || args['no-hints'] === true)) return usage();
  if (args.hints === true && args['no-hints'] === true) return usage();
  if (mode.length > 1 || other.length > 1) return usage();
  if (mode[0] === 'certify' || mode[0] === 'cancel' ? nums.length || flags.length !== 1
    : mode[0] === 'start' ? !nums.length || flags.some((flag: string) => flag !== 'start' && flag !== 'no-hints' && !RUN_ONLY.includes(flag))
      : nums.length !== 1 || flags.some((flag: string) => RUN_ONLY.includes(flag))) return usage();
  const ws = workspace(other[0]);
  if (!ws) return usage();
  // Certification dates its run id and measures when setup or checking has finished.
  const io = { now: () => new Date(), out, err: (message: string) => process.stderr.write(message + '\n'), signals: process };
  // A flag given with no value is '', which startRun refuses as out of range.
  const given = (flag: 'minutes' | 'pass', flagValue: string | undefined) => (flag in args ? flagValue ?? '' : null);
  if (mode[0] === 'start') return startRun(ws, nums, { minutes: given('minutes', textFlag(args, 'minutes')), pass: given('pass', textFlag(args, 'pass')), hints: args['no-hints'] !== true }, io);
  if (mode[0] === 'certify') return endRun(ws, schema, { ...io, checker: checkWithAnnouncement });
  if (mode[0] === 'cancel') return cancelRun(ws, io);
  const [number] = nums;
  if (number === undefined) throw new Error('check: expected one task number');
  const lessonNumber = number.padStart(LESSON_NUMBER_DIGITS, '0');
  const refuse = (why: string) => { process.stderr.write(`teach check: ${lessonNumber}: ${why}\n`); return EXIT_ERROR; };
  if (!statSync(join(ws, 'evidence', lessonNumber), { throwIfNoEntry: false })?.isDirectory()) return refuse(`no evidence/${lessonNumber}/ folder`);
  let lesson = null;
  if (args['dry-run'] !== true && args.machine !== true) {
    const lookup = taskLesson(ws, lessonNumber);
    if (lookup.problem !== undefined) return refuse(lookup.problem);
    lesson = lookup.lesson;
  }
  const open: RunResult = readRun(ws);
  if (open.problem) return refuse(open.problem);
  const run = open.state?.tasks.includes(lessonNumber) ? open.state : null;
  if (run && !run.hints && args.hints === true) return refuse(`hints are held back in certification run ${run.id}`);
  if (lesson && !run) assertInsideWorkspaceFolder(ws, join(ws, 'attempts'));
  const checked: CheckedTask = await checkWithAnnouncement(ws, lessonNumber);
  if ('problem' in checked) return refuse(screenProblem(checked.problem));
  const { requirements, parsed } = checked;
  if (args.machine === true) {
    if (parsed.failed.some(failure => failure.diagnosis === undefined)) return refuse('CHECKER_OUTPUT_INVALID: machine output requires protocol 2');
    out(machineLines(requirements, parsed).join('\n'));
    return parsed.failed.length ? EXIT_FAIL : EXIT_OK;
  }
  // The attempt is written before the report, so a write that fails leaves nothing on stdout.
  if (lesson && !run) {
    const task = checkAttempt(requirements, parsed);
    const prev = previousTaskAttempt(ws, lesson);
    const lists: ('passed' | 'failed' | 'unreached')[] = ['passed', 'failed', 'unreached'];
    // Date the attempt after the checker has finished.
    if (!prev || (requirements.some(requirement => requirement.procedures !== undefined) && prev.check_digest !== procedureCheckDigest(ws, lesson)) || lists.some((listKey: typeof lists[number]) => JSON.stringify(task[listKey]) !== JSON.stringify(prev[listKey]))) writeAttempt(ws, { lesson, task, now: new Date() }, schema);
  }
  const held = run?.hints === false;
  const hints = !held && args['no-hints'] !== true && (args.hints === true || missionPrefs(ws).hints === 'always');
  // The elapsed minutes include the time spent in the checker.
  out([...reportLines(requirements, parsed, { hints, n: Number(lessonNumber), ask: !held }), ...(run ? [runLine(run, new Date())] : [])].join('\n'));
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
  const idx = teachIndex(ws, { now });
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
      uses.set(line.n, [...lessonUses(html, terms).map((term: string): PathUse => ({ term, via: 'uses' })), ...[...commandTools(html).keys()].map((term: string): PathUse => ({ term, via: 'runs' }))]);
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
// Spec 50 D4: an invalid brand/brand.json gets one line at start, and the pages are served unbranded. Plan 2026-11-18
// browser terminal D1 and D2: --terminal needs python3 with its pty module, else exit 2; it makes openToken as --labs does and,
// without --labs, prints the terminal: open line in place of the labs: open one; SIGINT, SIGTERM and SIGHUP send SIGHUP
// to the shell's helper group before exiting, and exit sends it SIGKILL.
async function serve(ws: string, teachSchema: TeachSchema, titles: Readonly<Record<string, unknown>>, labs: boolean, terminal: boolean): Promise<number> {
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
  if (terminal && !ptyAvailable('python3')) {
    process.stderr.write('teach serve: --terminal needs python3 with its pty module\n');
    return EXIT_ERROR;
  }
  const openToken = labs || terminal ? randomBytes(LAB_OPEN_TOKEN_BYTES).toString('hex') : undefined;
  const { server, stopLabs, killLabs, stopShell, killShell }: ServerResult = createServer(ws, { schema: teachSchema, titles, labs, terminal, openToken, log: out });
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
  if (labs || terminal) {
    let stopping = false;
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, () => {
        if (stopping) process.exit(EXIT_OK);
        stopping = true;
        stopShell?.();
        Promise.resolve(stopLabs?.()).finally(() => process.exit(EXIT_OK));
      });
    }
    process.on('exit', () => { killLabs?.(); killShell?.(); });
  } else {
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(EXIT_OK)); // exit handler removes the file
  }
  out(`serving ${displayPath(ws)} at http://127.0.0.1:${port}/`);
  if (labs) out(`labs: open http://127.0.0.1:${port}/labs/open?t=${openToken}`);
  else if (terminal) out(`terminal: open http://127.0.0.1:${port}/labs/open?t=${openToken}`);
  await new Promise<void>((ok: (value: void | PromiseLike<void>) => void) => server.on('close', ok));
  return EXIT_OK;
}

// Preflight the archive before creating any folder or replacing the publication.
function rebuildArchive(ws: string, published: string): { path: string; bytes: Buffer } {
  const archive = join(ws, 'archive');
  const lessons = join(archive, LESSONS_DIR);
  const bytes = readFileSync(published);
  const path = join(lessons, `${basename(published, '.html')}-${contentHash(bytes)}.html`);
  assertInsideWorkspaceFolder(ws, archive);
  assertInsideWorkspaceFolder(archive, lessons, path, { regular: true });
  if (existsSync(path) && !readFileSync(path).equals(bytes)) throw new Error('lesson archive already exists with different bytes');
  return { path, bytes };
}

export function publishLesson(ws: string, selector: string, vaultPath: string, { rebuild = false } = {}): string {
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
  if (!lstatSync(draft, { throwIfNoEntry: false })?.isFile()) throw new Error(`no draft ${DRAFTS_DIR}/${basename(draft)}`);
  assertInsideWorkspaceFolder(ws, lessons, published);
  const ensureDestination = () => {
    if (rebuild) {
      assertInsideWorkspaceFolder(ws, lessons, published, { regular: true });
      if (!lstatSync(published, { throwIfNoEntry: false })?.isFile() || !isFormat2(readFileSync(draft, 'utf8'))) {
        throw new Error('rebuild requires a format 2 draft and a published lesson');
      }
    } else if (lstatSync(published, { throwIfNoEntry: false })) throw new Error(`${LESSONS_DIR}/${basename(published)} already exists`);
  };
  ensureDestination();
  const diagnosisProblem = taskDiagnosisProblem(ws, lessonNumberOf(basename(draft)));
  if (diagnosisProblem) throw new Error(`TASK_CHECK_DIAGNOSIS: ${diagnosisProblem}`);
  const root = ledgerRoot(draft, vaultPath, { workspaceDir: ws });
  if (!root) throw new Error('lesson gates: no ledger root');
  const checkGates = () => {
    const status = lessonGateStatus(root, draft, vaultPath);
    if (!status.pass) throw new Error(`lesson gates refused; nothing written\n${status.lines.join('\n')}`);
  };
  checkGates();

  assertInsideWorkspaceFolder(ws, drafts, draft, { regular: true });
  assertInsideWorkspaceFolder(ws, lessons, published);
  ensureDestination();
  const archive = rebuild ? rebuildArchive(ws, published) : null;
  checkGates();
  const created = !lstatSync(lessons, { throwIfNoEntry: false });
  const ledger = join(root, LEDGER_FILENAME);
  const previousLedger = existsSync(ledger) ? readFileSync(ledger) : null;
  const archiveExisted = archive ? existsSync(archive.path) : true;
  const archiveFolderExisted = existsSync(join(ws, 'archive'));
  let moved = false;
  if (created) mkdirSync(lessons);
  try {
    if (archive) {
      mkdirSync(dirname(archive.path), { recursive: true });
      if (!existsSync(archive.path)) writeFileSync(archive.path, archive.bytes, { flag: 'wx' });
    }
    renameSync(draft, published);
    moved = true;
    appendLedgerRow(root, { event: 'teach-publish', version: 2, file: ledgerKey(root, published), sha256: contentHash(readFileSync(published)), ts: new Date().toISOString() });
  }
  catch {
    if (moved) renameSync(published, draft);
    if (archive) {
      if (moved) writeFileSync(published, archive.bytes);
      if (!archiveExisted) rmSync(archive.path, { force: true });
      if (!archiveFolderExisted) rmSync(join(ws, 'archive'), { recursive: true, force: true });
    }
    if (previousLedger) writeFileSync(ledger, previousLedger);
    else rmSync(ledger, { force: true });
    if (created) {
      try { rmdirSync(lessons); } catch { /* another process may have used the new folder */ }
    }
    throw new Error('could not publish the lesson; the draft is retained');
  }
  return `published ${LESSONS_DIR}/${basename(published)}`;
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const [, verb, sub, ...rest] = args._;
  const teachSchema = loadTeachSchema(PLUGIN_ROOT);

  if (verb === 'assets' && sub === 'upgrade') {
    const [pos, extra] = rest;
    const ws = pos && workspace(pos, true);
    if (!ws || extra !== undefined) return usage();
    try {
      upgradeTeachAssets(ws);
      out('assets: teach-2 ready');
      return EXIT_OK;
    } catch (err) {
      process.stderr.write(`teach assets upgrade: ${screenProblem(err instanceof Error ? err.message : String(err))}\n`);
      return EXIT_FAIL;
    }
  }
  if (verb === 'progress') {
    const ws = workspace(sub);
    if (!ws) return usage();
    process.stdout.write(progressText(progress(ws, { now })));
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
    return verb === 'lint' ? lint(ws, args, now) : next(ws, args, now);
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
    out(writeRecord(ws, { title, kind, lesson: textFlag(args, 'lesson'), body, now,
      procedures: textFlag(args, 'procedures') === undefined ? undefined : csvList(textFlag(args, 'procedures')),
      checkAttempt: textFlag(args, 'check-attempt'), checkDigest: textFlag(args, 'check-digest') }, teachSchema).id);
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
    const checkFile = textFlag(args, 'check-file');
    if (!ws || !lesson || [answers, result, answered, checkFile].filter((optionValue: string | undefined) => optionValue !== undefined).length !== 1) return usage(); // exactly one of --answers, --result, --answered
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
    let conversation: unknown;
    if (checkFile) {
      try { conversation = parseJson(readFileSync(resolve(checkFile), 'utf8')); }
      catch { throw new Error('conversation check file must be readable JSON'); }
    }
    const attempt = writeAttempt(ws, { lesson, answers: answers && parseAnswers(answers), result, task, now, conversation }, teachSchema);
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
  if (verb === 'check') return check([sub, ...rest].filter((word: string | undefined) => word !== undefined), args, teachSchema);
  if (verb === 'reset') {
    // As teach check reads its words: a word of one to four digits is the lesson number, one other word the workspace.
    const words = [sub, ...rest].filter((word: string | undefined) => word !== undefined);
    const nums = words.filter((word: string) => /^\d{1,4}$/.test(word));
    const other = words.filter((word: string) => !/^\d{1,4}$/.test(word));
    const err = (message: string) => { process.stderr.write(message + '\n'); };
    const [number] = nums;
    if (number === undefined || nums.length > 1 || other.length > 1) { err('teach reset: give one lesson number'); return EXIT_ERROR; }
    const ws = workspace(other[0]);
    if (!ws) return usage();
    return resetTask(ws, number.padStart(LESSON_NUMBER_DIGITS, '0'), { err, signals: process });
  }
  if (verb === 'publish') {
    const ws = sub && workspace(sub, true);
    const [id, extra] = rest;
    if (!ws || !id || extra !== undefined) return usage();
    try {
      const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws });
      out(publishLesson(ws, id, vaultPath, { rebuild: args.rebuild === true }));
      return EXIT_OK;
    } catch (err) {
      const message = isRecord(err) && typeof err.syscall === 'string' ? 'could not read or write lesson publication files' : err instanceof Error ? err.message : 'could not publish the lesson';
      const lines = message.split('\n');
      const safe = lines[0] === 'lesson gates refused; nothing written' && lines.slice(1).every(line =>
        /^(?:[a-z]+: (?:PASS|PASS \(findings closed\)|missing or stale|missing: no receipt|failed: last receipt is (?:FAIL|MISFIT|FAIL-as-sent)|stale: (?:page changed|repair inputs changed|rendering record changed|rendering record missing or stale|inputs changed)|format 2 declaration required|not required for a review lesson)|findings: \d+ open)$/.test(line) ||
        /^  (?:lesson|depth|design)-[^:]+-\d+: /.test(line) && line.trimStart() === screenText(line.trimStart(), WORKSPACE_TEXT_MAX)) ? message : screenProblem(message);
      process.stderr.write(`teach publish: ${safe}\n`);
      return EXIT_FAIL;
    }
  }
  if (verb === 'render') {
    const [id, extra] = rest;
    if (!sub || !id || extra !== undefined) return usage();
    const ws = workspace(sub, true);
    if (!ws) {
      process.stderr.write('teach render: not a course folder; expected MISSION.md inside it.\n');
      return EXIT_ERROR;
    }
    try {
      const result = await renderLesson(ws, id);
      out(`rendering record: ${result.file}; ${result.passed ? 'checks passed' : 'checks failed or could not run'}`);
      return result.passed ? EXIT_OK : EXIT_FAIL;
    } catch (error) {
      process.stderr.write(`teach render: ${error instanceof Error && error.message === PLAYWRIGHT_INSTALL ? PLAYWRIGHT_INSTALL : 'cannot render the lesson; check its files, assets and browser installation.'}\n`);
      return EXIT_FAIL;
    }
  }
  if (verb === 'finding') {
    const [folder, id, finding, extra] = rest;
    if (sub !== 'keep' || !folder || !id || !finding || extra !== undefined) return usage();
    try {
      const ws = workspace(folder, true);
      if (!ws) throw new Error('finding keep: missing workspace');
      const vault = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws }).path;
      const page = join(ws, pageName(ws, id));
      const root = ledgerRoot(page, vault, { workspaceDir: ws });
      if (!root) throw new Error('finding keep: no ledger root');
      keepLessonFinding(root, page, finding, textFlag(args, 'reason') ?? '', textFlag(args, 'fault') ?? '', now);
      out(`kept finding ${screenName(finding)}`);
      return EXIT_OK;
    } catch (error) {
      process.stderr.write(`teach finding keep: ${screenProblem(error instanceof Error ? error.message : 'cannot keep finding')}\n`);
      return EXIT_FAIL;
    }
  }
  if (['lesson', 'lesson-record', 'depth-record', 'fixes', 'fixes-record', 'gates'].includes(verb ?? '')) {
    const [id, extra] = rest;
    if (!sub || !id || extra !== undefined) return usage();
    try {
      const ws = workspace(sub, true);
      if (!ws) throw new Error('reader input: missing workspace');
      const vault = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws }).path;
      const root = ledgerRoot(join(ws, 'lessons'), vault, { workspaceDir: ws });
      if (!root) throw new Error('reader input: no ledger root');
      if (verb === 'fixes') {
        out(fixesPrompt(root, ws, id));
        return EXIT_OK;
      }
      if (verb === 'lesson') {
        const prepared = lessonReaderPrompt(ws, id, 'lesson', vault);
        out(`Reader: ${prepared.reader}\nPage: ${prepared.prompt}`);
        return EXIT_OK;
      }
      if (verb === 'gates') {
        const status = lessonGateStatus(root, join(ws, pageName(ws, id)), vault);
        out(status.lines.join('\n'));
        return status.pass ? EXIT_OK : EXIT_FAIL;
      }
      const reader = textFlag(args, 'reader'), reply = textFlag(args, 'reply');
      if (!reader || !reply) return usage();
      const bytes = designFile(ws, reply);
      if (!bytes) throw new Error('reader reply: missing reply');
      if (verb === 'fixes-record') {
        const recorded = recordFixes(root, ws, id, reader, bytes.toString('utf8'), now);
        out(`recorded fixes: ${recorded.fixed} fixed, ${recorded.sameAsKept} same as kept, ${recorded.notFixed} not fixed`);
        return EXIT_OK;
      }
      const kind = verb === 'depth-record' ? 'depth' : 'lesson';
      const recorded = recordLessonReader(root, ws, id, kind, reader, bytes.toString('utf8'), vault, now);
      out(`recorded ${kind} ${recorded.verdict} for ${screenName(recorded.file)}`);
      return recorded.verdict === 'PASS' ? EXIT_OK : EXIT_FAIL;
    } catch (error) {
      const cause = error instanceof Error && /^(?:reader|depth|design) (?:input|reply|capture):/.test(error.message) ? error.message : 'cannot resolve the lesson, capture or reply';
      process.stderr.write(`teach ${verb}: ${cause}\n`);
      return EXIT_FAIL;
    }
  }
  if (verb === 'design' || verb === 'design-record') {
    const [id, extra] = rest;
    if (!sub || !id || extra !== undefined) return usage();
    try {
      const ws = workspace(sub, true);
      if (!ws) throw new Error('missing workspace');
      if (verb === 'design') {
        const rendering = textFlag(args, 'rendering');
        out(designPrompt(ws, id, rendering === undefined ? {} : { rendering }).prompt);
        return EXIT_OK;
      }
      const reader = textFlag(args, 'reader'), reply = textFlag(args, 'reply');
      if (!reader || !reply) return usage();
      const bytes = designFile(ws, reply);
      if (!bytes) throw new Error('missing reply');
      const vaultPath = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws }).path;
      const root = ledgerRoot(join(ws, 'lessons'), vaultPath, { workspaceDir: ws });
      if (!root) throw new Error('no ledger root');
      const recorded = recordDesign(root, ws, id, reader, parseJson(bytes.toString('utf8')), now);
      out(`recorded design ${recorded.verdict} for ${screenName(recorded.file)}`);
      return recorded.verdict === 'PASS' ? EXIT_OK : EXIT_FAIL;
    } catch (error) {
      // The plugin's own refusals name their cause and hold no path; a system error's text may hold one, so it is left out.
      const cause = error instanceof Error && !('syscall' in error) ? ` (${screenProblem(error.message)})` : '';
      process.stderr.write(verb === 'design'
        ? `teach design: cannot prepare the reader; check the lesson and its dependencies${cause}.\n`
        : `teach design-record: cannot record the design reply; check the inputs, capture and reply${cause}.\n`);
      return EXIT_FAIL;
    }
  }
  // Stage E (P1): the depth reader's prompt on stdout; nothing is written.
  if (verb === 'depth') {
    const ws = sub && workspace(sub, true);
    const [id, extra] = rest;
    if (!ws || !id || extra !== undefined) return usage();
    try {
      const vaultPath = resolve(resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws }).path);
      if (!existsSync(vaultPath)) throw new Error(`no vault at ${displayPath(vaultPath)}`);
      const { page, plan, entries, outOfScope } = depthPrompt(ws, id, buildManifest(vaultPath, now).entries, vaultPath);
      if (isFormat2(readFileSync(page, 'utf8'))) {
        const prepared = lessonReaderPrompt(ws, id, 'depth', vaultPath);
        out(`Reader: ${prepared.reader}\n${prepared.prompt}`);
        return EXIT_OK;
      }
      out([
        `Page: ${displayPath(page)}`, `Plan: ${displayPath(plan)}`, `Vault: ${displayPath(vaultPath)}`,
        'Entries (read ONLY these vault entries):', ...(entries.length ? entries : ['(none)']),
        'Out of scope:', ...(outOfScope.length ? outOfScope : ['(none)']).map((bullet) => `- ${screenText(bullet, WORKSPACE_TEXT_MAX)}`),
      ].join('\n'));
      return EXIT_OK;
    } catch (err) {
      process.stderr.write(`teach depth: ${screenProblem(err instanceof Error ? err.message : String(err))}\n`);
      return EXIT_FAIL;
    }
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
    try {
      const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd: ws, workspaceDir: ws });
      if (existsSync(vaultPath)) titles = Object.fromEntries(buildManifest(vaultPath, now).entries.map((entry: ReturnType<typeof buildManifest>['entries'][number]) => [entry.id, entry.title ?? entry.id]));
    } catch (err) {
      if (errorCode(err) === OUTSIDE_PROJECT_VAULT) throw err;
      // Serve without titles when the vault cannot otherwise be read.
    }
    return serve(ws, teachSchema, titles, args.labs === true, args.terminal === true);
  }
  return usage();
}
