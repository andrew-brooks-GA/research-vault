// research-teach workspace verbs: record, attempt, lint and next (spec 12 "Workspace store").
import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, writeFileSync, unlinkSync, realpathSync, statSync, lstatSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OUTSIDE_PROJECT_VAULT, resolveVault } from '../lib/resolve.ts';
import { buildManifest } from '../lib/manifest.ts';
import { loadSchema, loadTeachSchema } from '../lib/schema.ts';
import { TYPE_FOLDER, walkEntries } from '../lib/fsutil.ts';
import { loadProjectConfig } from '../lib/projectconfig.ts';
import { csvList, textFlag } from '../lib/args.ts';
import { errorCode, isRecord } from '../lib/unknowns.ts';
import { writeRecord, supersedeRecord, writeAttempt, importAttempts, RESULTS_MAX, fixRecordFrontmatters, teachIndex, createServer, progress, progressText, readmeDraft, exportWorkspace, writeExport, lessonIndex, missionPrefs, taskSummary, previousTaskAttempt, certificationRuns } from '../lib/teach.ts';
import { LESSON_ID_RE, LESSON_NUMBER_DIGITS, lessonNumberOf, readPath } from '../lib/lesson-format.ts';
import { escapeHtml, tryTextValue } from '../lib/escape.ts';
import { readRequirements, reportLines, checkAttempt, answeredAttempt, taskLesson, checkTask, readRun, runLine, openLine, startRun, endRun, cancelRun } from '../lib/task.ts';
import { scanCast, castTranscript } from '../lib/cast.ts';
import { hasVerdict } from '../lib/gate.ts';
import { readLabs, secretHits } from '../lib/labs.ts';
import { readBrand } from '../lib/brand.ts';
import { ptyAvailable } from '../lib/terminal.ts';
import { assertInsideWorkspaceFolder, displayPath, escapePathControls, isInside, isInsideWorkspaceFolder, mayBeInside, VAULT_PATH_OUTSIDE } from '../lib/containment.ts';
import { screenName, screenText } from '../lib/screen.ts';
import { lintWorkspace, proseMetrics, pathFringe, pathCandidates, missionFloor, pathEdges, lessonUses, commandTools, parseLesson, topicSlug } from '../lib/lesson.ts';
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
const USAGE = 'usage: research-vault teach record add|supersede ... | attempt add ... | attempt import <file> [workspace] | cast check <file> [--needle <value>]... | cast transcript <file> | check [--dry-run] [--hints] <N> [workspace] | check --start <N>... [--minutes <M>] [--pass <P>] [--no-hints] [workspace] | check --certify [workspace] | check --cancel [workspace] | export [workspace] --out <dir> [--skip-ungated] | lint [--fix] [--prose] [workspace] | next [workspace] | path candidates [--topic a,b] [workspace] | path edges [workspace] | progress [workspace] | readme [workspace] | serve [--labs] [--terminal] [workspace]';

const usage = () => { process.stderr.write(USAGE + '\n'); return EXIT_ERROR; };
const out = (s: string) => process.stdout.write(s + '\n');
// Preserve the original spacing of an already visible problem.
const screenProblem = (s: string) => escapePathControls(s) === s ? s : screenText(s, WORKSPACE_TEXT_MAX);

// The positional path, else the cwd; either must hold MISSION.md, else null (usage).
function workspace(pos: string | undefined, checkMission: boolean = false): string | null {
  const ws = pos ? resolve(pos) : process.cwd();
  const mission = join(ws, 'MISSION.md');
  return (!checkMission || isInside(ws, mission)) && existsSync(mission) ? ws : null;
}

function parseAnswers(list: string): number[] {
  return list.split(',').map((s: string) => {
    if (!/^\s*-?\d+\s*$/.test(s)) throw new Error(`answers must be a comma list of integers: ${list}`);
    return Number(s);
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
      const n = readSync(fd, bytes, length, bytes.length - length, null);
      if (n === 0) break;
      length += n;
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
    const files = existsSync(dir) ? readdirSync(dir).filter((f: string) => f.endsWith('.md')) : [];
    out(`fixed ${fixRecordFrontmatters(ws, files)} record(s)`);
  }
  if (!existsSync(vaultPath)) {
    process.stderr.write(`teach lint: no vault at ${displayPath(vaultPath)}\n`);
    return EXIT_ERROR;
  }
  const schema = loadSchema(PLUGIN_ROOT, { vaultPath });
  const findings = lintWorkspace(ws, {
    workspaceDir: ws, vaultPath, entries: buildManifest(vaultPath, now).entries,
    schema, teachSchema: loadTeachSchema(PLUGIN_ROOT), now,
    lab: labRules(loadProjectConfig(ws, { schema })?.config.lab),
  });
  const violations = findings.filter((f: Finding) => !f.warning);
  if (violations.length === 0) out('lint: clean');
  else for (const v of violations) out(`${v.code}  ${screenName(v.file)}: ${screenText(v.message, WORKSPACE_TEXT_MAX)}`);
  for (const w of findings.filter((f: Finding) => f.warning)) out(`warning ${w.code}  ${screenName(w.file)}: ${screenText(w.message, WORKSPACE_TEXT_MAX)}`);
  // Spec 39: numbers, not findings; the exit code is unchanged.
  if (args.prose) for (const r of proseMetrics(ws)) out(`prose ${screenName(r.file)} ${screenText(r.block)}: ${r.paragraphs} paragraphs, ${r.sentences} sentences, avg ${r.avg} words, longest ${r.longest}`);
  return violations.length ? EXIT_FAIL : EXIT_OK;
}

// Spec 17 D1: one `fringe:` line per PATH.md line whose prerequisites are all built (the first is the
// default) and one `inner:` line per built non-review line nothing depends on yet, most recent first.
const pathLineText = (l: PathLine) => `${l.n}. ${screenText(l.title, WORKSPACE_TEXT_MAX)}` +
  (l.terms.length ? ` | terms: ${l.terms.map((v: string) => screenText(v)).join(', ')}` : '') +
  (l.tool ? ` | tool: ${screenText(l.tool)}` : '') +
  (l.after.length ? ` | after: ${l.after.map((v: string) => screenText(v)).join(', ')}` : '') +
  (l.lesson ? ` | lesson: ${screenText(l.lesson)}` : '');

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
  for (const d of ['lessons', 'reference', 'assets', 'brand']) if (mayBeInside(join(ws, d), dir)) return refuse(`--out ${shownDir} is inside the workspace's ${d}/`);
  const st = statSync(dir, { throwIfNoEntry: false });
  if (st && !(st.isDirectory() && readdirSync(dir).length === 0)) return refuse(`--out ${shownDir} exists and is not an empty directory`);
  const exported: ExportResult = exportWorkspace(ws, { vaultPath, entries: buildManifest(vaultPath, now).entries, skipUngated: args['skip-ungated'] === true, now });
  if (exported.lines.length) out(exported.lines.join('\n'));
  if (exported.code) {
    if (exported.error) process.stderr.write(exported.error + '\n');
    return exported.code;
  }
  try { writeExport(dir, exported.files); } catch (e) {
    return refuse(`cannot write under ${shownDir} (${readError(e)}); removed what this run wrote`);
  }
  out(`wrote ${exported.files.size} files to ${shownDir}`);
  return EXIT_OK;
}

// Issue 65 (spec 47 D2): `teach cast check` exits 0 when the cast is clean and 1 with one line per hit, naming the
// needle's kind and the event, never the value; `teach cast transcript` prints the output events, HTML-escaped, for the
// replay's <pre>. Exit 2 on usage, or a file that cannot be read or is no asciicast (no parser message: it may quote the file).
function cast(sub: string | undefined, file: string | undefined, args: Args) {
  const needles = args.needle ?? [];
  if ((sub !== 'check' && sub !== 'transcript') || !file || !needles.every((n: unknown): n is string => typeof n === 'string' && n.length > 0)) return usage();
  try {
    const text = readFileSync(file, 'utf8');
    if (sub === 'transcript') { process.stdout.write(escapeHtml(castTranscript(text))); return EXIT_OK; }
    const hits = scanCast(text, needles);
    out(hits.length ? hits.map((h: ReturnType<typeof scanCast>[number]) => `secret ${displayPath(file)}: ${h.kind} at ${h.at === 'header' ? 'the header' : `event ${h.at}`}`).join('\n') : 'cast: clean');
    return hits.length ? EXIT_FAIL : EXIT_OK;
  } catch (e) {
    const code = errorCode(e) ?? (isRecord(e) ? e.code : undefined);
    process.stderr.write(`teach cast: ${displayPath(file)}: ${code ? `cannot read (${code})` : 'not an asciicast v2 or v3 file'}\n`);
    return EXIT_ERROR;
  }
}

function pathLines(ws: string, args: Args) {
  const path = readPath(ws);
  if (path === null) return ['fringe: none (write PATH.md)'];
  const { fringe, inner } = pathFringe(path);
  const head = path.every((l: PathLine) => l.lesson) ? ['fringe: complete', readmeLine(ws, args)]
    : fringe.length ? fringe.map((l: PathLine) => `fringe: ${pathLineText(l)}`)
      : ['fringe: none (every untaken line waits on an untaken or unknown line; run teach lint)'];
  return [...head, ...(inner.length ? inner.map((l: PathLine) => `inner: ${pathLineText(l)}`) : ['inner: none'])];
}

function next(ws: string, args: Args, now: Date) {
  const idx = teachIndex(ws, { now });
  if (!idx.criteria.length) {
    process.stderr.write('teach next: MISSION.md has no "Success looks like" section\n');
    return EXIT_ERROR;
  }
  const active = idx.records.filter((r: IndexedRecord) => r.status === 'active');
  const run: RunResult = readRun(ws);
  const ids = (rows: readonly Pick<IndexedRecord, 'id'>[]) => (rows.length > 1 || rows[0]?.id) ? rows.map((r: Pick<IndexedRecord, 'id'>) => screenText(r.id)).join(', ') : 'none';
  // Issue 79 D6: a task attempt reads ok, failed or answered, never a score.
  const last = (a: IndexedRecord['lastAttempt']) => (a ? `${a.kind === 'answered' ? 'answered' : a.kind === 'task' ? (a.wrongHere ? 'failed' : 'ok') : `${a.score}/${screenText(a.total)}`} on ${screenText(a.date)}` : 'none');
  out([
    ...idx.criteria.map((c: string, i: number) => `${i + 1}. ${screenText(c, WORKSPACE_TEXT_MAX)}`),
    '',
    '| id | kind | date | lesson | last attempt |',
    '|---|---|---|---|---|',
    ...active.map((r: IndexedRecord) => `| ${screenText(r.id)} | ${screenText(r.kind)} | ${screenText(r.date)} | ${screenText(r.lesson ?? '')} | ${last(r.lastAttempt)} |`),
    '',
    // Issue 79 D1, D2: review-due only with reminders; the preferences the skill reads, and those to ask for.
    ...(idx.prefs.reminders ? [`review-due: ${ids(active.filter((r: IndexedRecord) => r.reviewDue))}`] : []),
    `review-failed: ${ids(active.filter((r: IndexedRecord) => r.reviewFailed))}`,
    `answered: ${ids(active.filter((r: IndexedRecord) => r.answered))}`,
    // Issue 79 D8: the latest run's grade, derived from its attempts, and the open run.
    ...certificationRuns(idx.attempts).slice(-1).map((g: ReturnType<typeof certificationRuns>[number]) => `certification: ${screenText(g.id)} ${g.ok} of ${g.total} (${g.tasks.map((t: typeof g.tasks[number]) => `${screenText(tryTextValue(t.lesson)?.slice(0, LESSON_NUMBER_DIGITS) ?? t.lesson)} ${t.ok} of ${t.total}`).join(', ')})`),
    ...(run.state ? [openLine(run.state, now)] : run.problem ? [`certification: ${run.problem}`] : []),
    `preferences: hints ${idx.prefs.hints}, path reviews ${idx.prefs.pathReviews ? 'yes' : 'no'}, reminders ${
      idx.prefs.reminders ? `every ${idx.prefs.reminders} day${idx.prefs.reminders === 1 ? '' : 's'}` : 'none'}`,
    ...(idx.prefs.unset.length ? [`preferences-unset: ${idx.prefs.unset.join(', ')}`] : []),
    ...pathLines(ws, args),
  ].join('\n'));
  return EXIT_OK;
}

// Issue 79 D3, D4: `teach check [--dry-run] [--hints] <N> [workspace]`. A word of one to four digits is the lesson
// number; at most one other word is the workspace. Without --dry-run, N must also name one lessons/NNNN-*.html. Exit 0
// when every requirement is ok, 1 otherwise, and 2 for a problem, with one problem line on stderr
// (the checker's last stderr line added to a problem with its output) and no report. Issue 79 D4: without --dry-run, an
// attempt is written when the three lists differ from those of the lesson's last attempt that has a `tested` list, or
// there is none. D8: `--start <N>... [--minutes <M>] [--pass <P>] [--no-hints]`, `--certify` and `--cancel` start, end
// and drop a certification run; a check of a task in an open run records nothing and ends with the run's line.
const RUN_ONLY = ['minutes', 'pass', 'no-hints'];
const checkWithAnnouncement = (ws: string, lessonNumber: string, env?: NodeJS.ProcessEnv) => checkTask(ws, lessonNumber, {
  // Accessing the stream initializes POSIX pipes as nonblocking before writing directly to the descriptor.
  err: (line: string) => writeFileSync(process.stderr.fd, line + '\n'),
  ...(env === undefined ? {} : { env }),
  signals: process,
});
async function check(words: readonly string[], args: Args, schema: TeachSchema): Promise<number> {
  const nums = words.filter((w: string) => /^\d{1,4}$/.test(w));
  const other = words.filter((w: string) => !/^\d{1,4}$/.test(w));
  const flags = Object.keys(args).filter((k: string) => k !== '_');
  const mode = Object.entries({ start: args.start, certify: args.certify, cancel: args.cancel }).filter(([, v]: [string, Args[string]]) => v === true).map(([k]: [string, Args[string]]) => k);
  if (mode.length > 1 || other.length > 1) return usage();
  if (mode[0] === 'certify' || mode[0] === 'cancel' ? nums.length || flags.length !== 1
    : mode[0] === 'start' ? !nums.length || flags.some((k: string) => k !== 'start' && !RUN_ONLY.includes(k))
      : nums.length !== 1 || flags.some((k: string) => RUN_ONLY.includes(k))) return usage();
  const ws = workspace(other[0]);
  if (!ws) return usage();
  // Certification dates its run id and measures when setup or checking has finished.
  const io = { now: () => new Date(), out, err: (s: string) => process.stderr.write(s + '\n'), signals: process };
  // A flag given with no value is '', which startRun refuses as out of range.
  const given = (k: 'minutes' | 'pass', v: string | undefined) => (k in args ? v ?? '' : null);
  if (mode[0] === 'start') return startRun(ws, nums, { minutes: given('minutes', textFlag(args, 'minutes')), pass: given('pass', textFlag(args, 'pass')), hints: args['no-hints'] !== true }, io);
  if (mode[0] === 'certify') return endRun(ws, schema, { ...io, checker: checkWithAnnouncement });
  if (mode[0] === 'cancel') return cancelRun(ws, io);
  const [number] = nums;
  if (number === undefined) throw new Error('check: expected one task number');
  const lessonNumber = number.padStart(LESSON_NUMBER_DIGITS, '0');
  const refuse = (why: string) => { process.stderr.write(`teach check: ${lessonNumber}: ${why}\n`); return EXIT_ERROR; };
  if (!statSync(join(ws, 'evidence', lessonNumber), { throwIfNoEntry: false })?.isDirectory()) return refuse(`no evidence/${lessonNumber}/ folder`);
  let lesson = null;
  if (args['dry-run'] !== true) {
    const l = taskLesson(ws, lessonNumber);
    if (l.problem !== undefined) return refuse(l.problem);
    lesson = l.lesson;
  }
  const open: RunResult = readRun(ws);
  if (open.problem) return refuse(open.problem);
  const run = open.state?.tasks.includes(lessonNumber) ? open.state : null;
  if (run && !run.hints && args.hints === true) return refuse(`hints are held back in certification run ${run.id}`);
  if (lesson && !run) assertInsideWorkspaceFolder(ws, join(ws, 'attempts'));
  const checked: CheckedTask = await checkWithAnnouncement(ws, lessonNumber);
  if ('problem' in checked) return refuse(screenProblem(checked.problem));
  const { requirements, parsed } = checked;
  // The attempt is written before the report, so a write that fails leaves nothing on stdout.
  if (lesson && !run) {
    const task = checkAttempt(requirements, parsed);
    const prev = previousTaskAttempt(ws, lesson);
    const lists: ('passed' | 'failed' | 'unreached')[] = ['passed', 'failed', 'unreached'];
    // Date the attempt after the checker has finished.
    if (!prev || lists.some((k: typeof lists[number]) => JSON.stringify(task[k]) !== JSON.stringify(prev[k]))) writeAttempt(ws, { lesson, task, now: new Date() }, schema);
  }
  const held = run?.hints === false;
  const hints = !held && (args.hints === true || missionPrefs(ws).hints === 'always');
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
  const byId = new Map(manifest.entries.map((e: typeof manifest.entries[number]) => [e.id, e]));
  const entryPaths = new Set(walkEntries(vaultPath));
  const folderByType = new Map(Object.entries(TYPE_FOLDER));
  const readBody = (id: string) => {
    const type = byId.get(id)?.type; // a string from the entry: `constructor` names no folder (S-13)
    const folder = folderByType.get(String(type)) ?? '';
    const p = join(vaultPath, folder, `${id}.md`);
    return entryPaths.has(p) && existsSync(p) ? readFileSync(p, 'utf8') : '';
  };
  const matches = pathCandidates({
    lines: readPath(ws) ?? [], floor: missionFloor(ws), topics, manifest, readBody, aliases: schema.taxonomy.topic_aliases,
    cites: [...idx.lessons.flatMap((l: typeof idx.lessons[number]) => l.cites), ...idx.reference.flatMap((d: typeof idx.reference[number]) => d.cites)],
  });
  // Each value from an entry passes screenText (S-11): one line each, no hidden characters.
  const entry = (c: Candidate, reasons: Candidate['reasons'] | null = c.reasons) => `  ${screenText(c.id)} [${screenText(c.type)}] ${screenText(c.title)}${reasons?.length ? ` | ${reasons.join(', ')}` : ''} | ${c.queries.map((q: string) => screenText(q)).join('; ')}`;
  const lessons = idx.lessons.filter((l: typeof idx.lessons[number]) => l.cites.length).map((l: typeof idx.lessons[number]) => l.number);
  const lines = [`candidates for ${displayPath(ws)} | topics: ${matches.poolTopics.map(([t, n]: Candidates['poolTopics'][number]) => `${screenText(t)} ${n}`).join(', ')} | pool ${matches.pool} | cited ${matches.cited.length} (lessons ${lessons.join(', ') || 'none'})`];
  if (!matches.groups.length && !matches.noLine.length && !matches.uncovered.length) lines.push('candidates: none');
  for (const g of matches.groups) lines.push(pathLineText(g.line), ...g.candidates.map((c: Candidates['groups'][number]['candidates'][number]) => entry(c)));
  if (matches.noLine.length) lines.push('no line', ...matches.noLine.map((c: Candidates['noLine'][number]) => entry(c)));
  for (const u of matches.uncovered) lines.push(`term "${screenText(u.term)}": no path line covers it`, ...(u.hits.length ? u.hits.map((h: Candidates['uncovered'][number]['hits'][number]) => entry(h, null)) : ['  (no entry)']));
  if (!matches.uncovered.length) lines.push('terms with no line: none');
  out(lines.join('\n'));
  return EXIT_OK;
}

// Spec 19 D1-D3: `teach path edges`. Reads PATH.md and the built lessons, writes nothing, prints one after:
// proposal per term or tool a line uses that an earlier line its after: does not reach introduces or teaches.
function edges(ws: string) {
  const path = readPath(ws);
  if (path === null) { out('edges: none (write PATH.md)'); return EXIT_OK; }
  const terms = [...new Set(path.flatMap((l: PathLine) => [...l.terms, ...(l.tool ? [l.tool] : [])]))];
  const uses = new Map<number, PathUse[]>();
  for (const l of path) {
    const file = l.lesson ? join(ws, 'lessons', `${l.lesson}.html`) : null;
    if (file && existsSync(file)) {
      const html = readFileSync(file, 'utf8');
      uses.set(l.n, [...lessonUses(html, terms).map((term: string): PathUse => ({ term, via: 'uses' })), ...[...commandTools(parseLesson(html).blocks).keys()].map((term: string): PathUse => ({ term, via: 'runs' }))]);
    } else if (!l.lesson) {
      const slug = topicSlug(l.title);
      uses.set(l.n, terms.filter((t: string) => slug.includes(topicSlug(t))).map((term: string) => ({ term, via: 'names' })));
    }
  }
  const groups = pathEdges({ lines: path, uses });
  const proposalCount = groups.reduce((s: number, g: typeof groups[number]) => s + g.proposals.length, 0);
  const built = path.flatMap(({ lesson }: PathLine) => lesson ? [screenText(lessonNumberOf(lesson))] : []);
  const lines = [`edges for ${displayPath(ws)} | built ${built.length ? built.join(', ') : 'none'} | proposals ${proposalCount}`];
  if (!proposalCount) lines.push('edges: none');
  for (const g of groups) lines.push(pathLineText(g.line), ...g.proposals.map((p: typeof g.proposals[number]) => `  after: ${p.after} | ${screenText(g.line.lesson ?? 'title')} ${p.via} "${screenText(p.term)}" | line ${p.after} ${p.by.tool === p.term ? 'teaches' : 'introduces'} it (${screenText(p.by.lesson ?? 'untaken')})`));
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
    for (const [p, name] of secretHits(pages, manifest, process.env)) process.stderr.write(`warning: ${screenName(p)} holds the value of ${name}\n`);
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
  } catch (e) {
    server.close();
    const code = errorCode(e);
    if (code === VAULT_PATH_OUTSIDE || code === 'EEXIST') return refuseState();
    throw e;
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

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const [, verb, sub, ...rest] = args._;
  const teachSchema = loadTeachSchema(PLUGIN_ROOT);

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
    if (!ws || !lesson || [answers, result, answered].filter((x: string | undefined) => x !== undefined).length !== 1) return usage(); // exactly one of --answers, --result, --answered
    // Issue 79 D5, D7: --answered <ids> (or all) records the answer to those requirements of the lesson's task.
    let task;
    if (answered !== undefined) {
      if (!LESSON_ID_RE.test(lesson)) return usage();
      const { requirements, problems } = readRequirements(ws, lessonNumberOf(lesson));
      const [problem] = problems;
      if (problem !== undefined) { process.stderr.write(`teach attempt add: ${screenProblem(problem)}\n`); return EXIT_ERROR; }
      if (!requirements.every((r: unknown): r is AnsweredRequirement => isRecord(r) && typeof r.id === 'string' && Array.isArray(r.records) &&
        r.records.every((id: unknown) => typeof id === 'string'))) throw new Error('run: expected validated task requirements');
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
    } catch (e) {
      process.stderr.write(`teach attempt import: cannot read ${displayPath(file)} (${readError(e)})\n`);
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
  if (verb === 'check') return check([sub, ...rest].filter((w: string | undefined) => w !== undefined), args, teachSchema);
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
      if (existsSync(vaultPath)) titles = Object.fromEntries(buildManifest(vaultPath, now).entries.map((e: ReturnType<typeof buildManifest>['entries'][number]) => [e.id, e.title ?? e.id]));
    } catch (err) {
      if (errorCode(err) === OUTSIDE_PROJECT_VAULT) throw err;
      // Serve without titles when the vault cannot otherwise be read.
    }
    return serve(ws, teachSchema, titles, args.labs === true, args.terminal === true);
  }
  return usage();
}
