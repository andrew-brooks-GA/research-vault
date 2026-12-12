// Issue 79: a checked task's requirements file, its checker's output and `teach check` (commit 2: D3, D4 without
// recording). Every checker a test here starts runs in a temp copy of test/fixtures/teach-task, and every test leaves
// no process of the group it started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { basename, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRequirements } from '../bin/lib/task-requirements.ts';
import { parseChecker, checkTask, runChecker, runSetup } from '../bin/lib/task.ts';
import { teachIndex, progress, workspaceKey, attemptOrder } from '../bin/lib/teach.ts';
import { progressHtml } from '../bin/lib/teach-pages.ts';
import { parseFrontmatter } from '../bin/lib/frontmatter.ts';
import { lintWorkspace as rawLintWorkspace } from '../bin/lib/lesson.ts';
import { loadSchema, loadTeachSchema } from '../bin/lib/schema.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { fixtureVault, testEnv } from './helpers.mjs';

// Format 1 task/store tests keep published fixtures and exclude D7's format and checker compatibility warnings.
const lintWorkspace = (...args) => rawLintWorkspace(...args).filter(({ code, warning }) => code !== 'LESSON_FORMAT_OLD' && !(code === 'TASK_CHECK_DIAGNOSIS' && warning));

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'research-vault.mjs');
const FIX = join(ROOT, 'test', 'fixtures', 'teach-task');
const USAGE_RE = /^usage: research-vault teach /;

const copy = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rv-task-')));
  cpSync(FIX, dir, { recursive: true });
  return dir;
};
const script = (ws, name) => assert.equal(spawnSync(join(ws, 'evidence', '0001', name), [], { env: testEnv(), cwd: ws }).status, 0, name);
const runCheck = (ws, args, stdio) => spawnSync(process.execPath, [BIN, 'teach', 'check', ...args, ws], { env: testEnv(), encoding: 'utf8', timeout: 30000, stdio });
const check = (ws, ...args) => runCheck(ws, args);
const editFile = (path, from, to) => writeFileSync(path, readFileSync(path, 'utf8').replace(from, to));
const writeReqs = (ws, doc) => writeFileSync(join(ws, 'evidence', '0001', 'requirements.json'), typeof doc === 'string' ? doc : JSON.stringify(doc));
const writeChecker = (ws, body, timeout) => {
  writeFileSync(join(ws, 'evidence', '0001', 'check.sh'), `#!/usr/bin/env bash\n${body}`, { mode: 0o755 });
  if (timeout) editFile(join(ws, 'evidence', '0001', 'requirements.json'), '"timeout": 60', `"timeout": ${timeout}`);
};
// The checker writes its own pid, which leads its process group, to checker.pid.
const groupGone = (pgid) => { try { process.kill(-pgid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };

const REQS = JSON.parse(readFileSync(join(FIX, 'evidence', '0001', 'requirements.json'), 'utf8')).requirements;
const parse = (code, lines) => parseChecker(REQS, { code, stdout: lines.map((l) => `${l}\n`).join('') });

test('parseChecker: every id ok with exit 0 passes them all; a line of neither form is ignored', () => {
  assert.deepEqual(parse(0, ['ok a-exists', 'ok b-exists', 'ok b-text']), { passed: ['a-exists', 'b-exists', 'b-text'], failed: [], unreached: [] });
  assert.deepEqual(parse(0, ['checking teach-0001', 'ok a-exists', 'okay b-exists', 'OK, all checked', 'FAIL nope', 'OK nope', 'ok b-exists', 'ok b-text']),
    { passed: ['a-exists', 'b-exists', 'b-text'], failed: [], unreached: [] });
});

test('parseChecker: a checker that prints CRLF is read as LF', () => {
  const crlf = (code, lines) => parseChecker(REQS, { code, stdout: lines.map((l) => `${l}\r\n`).join('') });
  assert.deepEqual(crlf(0, ['ok a-exists', 'ok b-exists', 'ok b-text']), { passed: ['a-exists', 'b-exists', 'b-text'], failed: [], unreached: [] });
  assert.deepEqual(crlf(1, ['ok a-exists', 'FAIL b-exists: make b.txt']), { passed: ['a-exists'], failed: [{ id: 'b-exists', hint: 'make b.txt' }], unreached: ['b-text'] });
});

test('parseChecker: one FAIL then silence with exit 1 leaves the rest unreached', () => {
  assert.deepEqual(parse(1, ['FAIL a-exists: make a.txt']), { passed: [], failed: [{ id: 'a-exists', hint: 'make a.txt' }], unreached: ['b-exists', 'b-text'] });
  assert.deepEqual(parse(1, ['ok a-exists', 'FAIL b-exists: make b.txt']), { passed: ['a-exists'], failed: [{ id: 'b-exists', hint: 'make b.txt' }], unreached: ['b-text'] });
});

test('parseChecker: each problem of D3 is a problem, never a result', () => {
  const cases = [
    [7, ['ok a-exists'], 'check.sh exited 7'],
    ['SIGTERM', [], 'check.sh exited SIGTERM'],
    [0, ['ok a-exists', 'ok b-exists'], 'check.sh exited 0 without ok for every requirement'],
    [0, ['ok a-exists', 'ok b-exists', 'FAIL b-text: put hello in b.txt'], 'check.sh exited 0 without ok for every requirement'],
    [1, ['ok a-exists'], 'check.sh exited 1 with no FAIL line'],
    [0, ['ok a-exists', 'ok b-exists', 'ok b-text', 'ok nope'], 'check.sh printed "nope", which requirements.json does not hold'],
    [1, ['FAIL nope: x'], 'check.sh printed "nope", which requirements.json does not hold'],
    [0, ['ok a-exists', 'ok a-exists', 'ok b-exists', 'ok b-text'], 'check.sh printed a-exists twice'],
    [1, ['ok a-exists', 'FAIL a-exists: x'], 'check.sh printed a-exists twice'],
    [1, ['FAIL a-exists: bad \u001b[31m hint'], "check.sh printed a hint for a-exists with a control, line-separator or bidi character"],
    [1, ['FAIL a-exists: bad \u202e hint'], "check.sh printed a hint for a-exists with a control, line-separator or bidi character"],
    // A line that starts with ok or FAIL and an id, in neither form, is named, not skipped.
    [0, ['OK a-exists', 'ok b-exists', 'ok b-text'], 'check.sh printed "OK a-exists", which is not of the form ok <id> or FAIL <id>: <hint>'],
    [0, ['ok: a-exists', 'ok b-exists', 'ok b-text'], 'check.sh printed "ok: a-exists", which is not of the form ok <id> or FAIL <id>: <hint>'],
    [0, ['ok a-exists ', 'ok b-exists', 'ok b-text'], 'check.sh printed "ok a-exists", which is not of the form ok <id> or FAIL <id>: <hint>'],
    [1, ['ok a-exists', 'FAIL b-exists'], 'check.sh printed "FAIL b-exists", which is not of the form ok <id> or FAIL <id>: <hint>'],
    [1, ['FAIL: a-exists missing'], 'check.sh printed "FAIL: a-exists missing", which is not of the form ok <id> or FAIL <id>: <hint>'],
    [1, ['oK a-exists'], 'check.sh printed "oK a-exists", which is not of the form ok <id> or FAIL <id>: <hint>'],
    [0, ['ok:a-exists', 'ok b-exists', 'ok b-text'], 'check.sh printed "ok:a-exists", which is not of the form ok <id> or FAIL <id>: <hint>'],
  ];
  for (const [code, lines, problem] of cases) assert.deepEqual(parse(code, lines), { problem }, lines.join(' | '));
});

test('readRequirements: the fixture file, with the timeout 60 when absent', () => {
  const ws = copy();
  assert.deepEqual(readRequirements(ws, '0001'), { timeout: 60, requirements: REQS, problems: [] });
  editFile(join(ws, 'evidence', '0001', 'requirements.json'), '"timeout": 60,', '');
  assert.equal(readRequirements(ws, '0001').timeout, 60);
  editFile(join(ws, 'evidence', '0001', 'requirements.json'), '"version": 1,', '"version": 1, "timeout": 600,');
  assert.deepEqual(readRequirements(ws, '0001'), { timeout: 600, requirements: REQS, problems: [] });
});

test('readRequirements accepts a 40-character requirement id and refuses a 41-character id', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeReqs(ws, {
    version: 1,
    requirements: [
      { id: 'abcdefghijklmnopqrstuvwxyz0123456789-req', text: 'Do the first step', records: [], read: 'Read the first step' },
      { id: 'abcdefghijklmnopqrstuvwxyz0123456789-reqs', text: 'Do the next step', records: [], read: 'Read the next step' },
    ],
  });
  const path = join(ws, 'evidence', '0001', 'requirements.json');
  const before = readFileSync(path);
  const { requirements, problems } = readRequirements(ws, '0001');
  assert.deepEqual(requirements.map((r) => r.id), ['abcdefghijklmnopqrstuvwxyz0123456789-req']);
  assert.deepEqual(problems, ['requirement 2: id "abcdefghijklmnopqrstuvwxyz0123456789-reqs" does not match ^[a-z][a-z0-9-]{0,39}$']);
  assert.deepEqual(readFileSync(path), before);
});

test('readRequirements: one problem for each broken rule', () => {
  const doc = JSON.parse(readFileSync(join(FIX, 'evidence', '0001', 'requirements.json'), 'utf8'));
  const req = (i, patch) => ({ ...doc, requirements: doc.requirements.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const cases = [
    [{ ...doc, extra: 1 }, 'requirements.json has the key "extra", which is not allowed'],
    [req(1, { note: 'x' }), 'requirement 2 has the key "note", which is not allowed'],
    [req(0, { id: 'A-exists' }), 'requirement 1: id "A-exists" does not match ^[a-z][a-z0-9-]{0,39}$'],
    [req(2, { id: 'a-exists' }), 'requirement 3: id a-exists is repeated'],
    [{ ...doc, requirements: [] }, 'requirements must be a list of one or more'],
    [{ ...doc, timeout: 0 }, 'timeout must be a whole number of seconds from 1 to 600'],
    [{ ...doc, timeout: 601 }, 'timeout must be a whole number of seconds from 1 to 600'],
    [req(0, { text: 'The file\u0007 exists.' }), 'requirement 1: text must be 1 to 300 characters with no control, line-separator or bidi character'],
    [req(0, { records: ['0001-files', '0009-nope'] }), 'requirement 1: record 0009-nope is not in learning-records/'],
    [{ ...doc, version: 2 }, 'version must be 1'],
    ['{', 'requirements.json is not JSON'],
  ];
  for (const [d, problem] of cases) {
    const ws = copy();
    writeReqs(ws, d);
    const r = readRequirements(ws, '0001');
    assert.deepEqual([r.timeout, r.problems], [60, [problem]], problem);
  }
  // With problems, the list keeps only the requirements whose id, text and read are valid (the lint checks each).
  const keep = copy();
  writeReqs(keep, req(0, { id: 'A-exists' }));
  assert.deepEqual(readRequirements(keep, '0001').requirements.map((r) => r.id), ['b-exists', 'b-text']);
  writeReqs(keep, req(0, { records: ['0009-nope'] }));
  assert.deepEqual(readRequirements(keep, '0001').requirements.map((r) => r.id), ['a-exists', 'b-exists', 'b-text']);
  const ws = copy();
  rmSync(join(ws, 'evidence', '0001', 'requirements.json'));
  assert.deepEqual(readRequirements(ws, '0001').problems, ['evidence/0001/requirements.json is missing']);
});

test('readRequirements keeps the original requirement fields when records is malformed but id, text and read are usable', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeReqs(ws, '{"version":1,"requirements":[{"id":"one","text":"Do one","records":42,"read":"reference.html"}]}');
  assert.deepEqual(readRequirements(ws, '0001'), {
    timeout: 60,
    requirements: [{ id: 'one', text: 'Do one', records: 42, read: 'reference.html' }],
    problems: ['requirement 1: records must be a list of learning-record ids'],
  });
});

const FAILED = [
  'FAIL a-exists: The file teach-0001/a.txt exists.',
  '  hint: make the file a.txt inside teach-0001',
  '  read: 0001-files.html',
  'not reached b-exists: The file teach-0001/b.txt exists.',
  'not reached b-text: The file teach-0001/b.txt holds the word hello.',
];
const SOLVED = ['ok a-exists: The file teach-0001/a.txt exists.', 'ok b-exists: The file teach-0001/b.txt exists.', 'ok b-text: The file teach-0001/b.txt holds the word hello.'];
const CHECK_LINE = (lessonNumber = '0001') => `check: evidence/${lessonNumber}/check.sh\n`;
const SHELL_TEST = { skip: process.platform === 'win32' && 'requires executable shell scripts' };

function markCheckerStart(ws, nnnn) {
  const shebang = '#!/usr/bin/env bash\n';
  editFile(join(ws, 'evidence', nnnn, 'check.sh'), shebang, `${shebang}printf 'started ${nnnn}\\n' >> checker-order.log\n`);
}

// Put both CLI streams and the checker's start marker in the same append log to observe their order.
function checkOrder(ws, ...args) {
  const path = join(ws, 'checker-order.log');
  const log = openSync(path, 'a');
  try {
    const r = runCheck(ws, args, ['ignore', log, log]);
    assert.ifError(r.error);
    return [r.status, readFileSync(path, 'utf8')];
  } finally { closeSync(log); }
}

test('checkTask announces the checker before calling its runner', async () => {
  const ws = copy();
  const lines = [];
  const r = await checkTask(ws, '0001', {
    err: (line) => lines.push(`${line}\n`),
    signals: process,
    runner: () => {
      assert.deepEqual(lines, [CHECK_LINE()]);
      return { code: 0, stdout: 'ok a-exists\nok b-exists\nok b-text\n' };
    },
  });
  assert.deepEqual(r.parsed.passed, ['a-exists', 'b-exists', 'b-text']);
  assert.deepEqual(lines, [CHECK_LINE()]);
});

test('checkTask returns the same result and calls its runner when the announcement writer throws', async () => {
  const ws = copy();
  let calls = 0;
  const runner = () => {
    calls++;
    return { code: 0, stdout: 'ok a-exists\nok b-exists\nok b-text\n' };
  };
  const expected = await checkTask(ws, '0001', { err: () => {}, runner, signals: process });
  const err = () => { throw new Error('cannot write to standard error'); };
  assert.deepEqual(await checkTask(ws, '0001', { err, runner, signals: process }), expected);
  assert.equal(calls, 2);
});

test('teach check announces nothing when the evidence or attempts folder is refused', () => {
  const ws = copy();
  writeFileSync(join(ws, 'attempts'), 'a regular file\n');
  const missing = check(ws, '9');
  assert.deepEqual([missing.status, missing.stdout, missing.stderr], [2, '', 'teach check: 0009: no evidence/0009/ folder\n']);
  const attempts = check(ws, '1');
  assert.deepEqual([attempts.status, attempts.stdout, attempts.stderr], [2, '', 'error: attempts/: path is outside its workspace folder or cannot be resolved\n']);
});

test('teach check: after setup.sh it fails the first requirement, with the hint and read lines, and reaches no other', () => {
  const ws = copy();
  script(ws, 'setup.sh');
  const r = check(ws, '1');
  assert.equal(r.stderr, CHECK_LINE());
  assert.equal(r.stdout, FAILED.join('\n') + '\n');
  assert.equal(r.status, 1);
});

test('teach check: after solution.sh every requirement is ok, exit 0', () => {
  const ws = copy();
  script(ws, 'setup.sh');
  script(ws, 'solution.sh');
  const r = check(ws, '0001');
  assert.equal(r.stderr, CHECK_LINE());
  assert.equal(r.stdout, SOLVED.join('\n') + '\n');
  assert.equal(r.status, 0);
});

test('teach check: with Hints: on request the hint waits for --hints, and the last line says how to ask', () => {
  const ws = copy();
  editFile(join(ws, 'MISSION.md'), '- Hints: always', '- Hints: on request');
  script(ws, 'setup.sh');
  const r = check(ws, '1');
  assert.equal(r.stdout, [FAILED[0], ...FAILED.slice(2), 'hints: ./check --hints 1'].join('\n') + '\n');
  assert.equal(r.status, 1);
  const h = check(ws, '--hints', '1');
  assert.equal(h.stderr, CHECK_LINE());
  assert.equal(h.stdout, FAILED.join('\n') + '\n');
  assert.equal(h.status, 1);
  // Every requirement ok: no hints: line.
  script(ws, 'solution.sh');
  assert.equal(check(ws, '1').stdout, SOLVED.join('\n') + '\n');
});

test('teach check prints no count and no fraction', () => {
  const ws = copy();
  editFile(join(ws, 'MISSION.md'), '- Hints: always', '- Hints: on request');
  script(ws, 'setup.sh');
  const outs = [check(ws, '1').stdout, check(ws, '--hints', '1').stdout];
  script(ws, 'solution.sh');
  outs.push(check(ws, '1').stdout);
  for (const o of outs) for (const line of o.split('\n')) assert.doesNotMatch(line, /\d+ of \d+|\d+\/\d+/, line);
});

test('teach check: with the lesson file removed, --dry-run still runs and a plain run exits 2', () => {
  const ws = copy();
  rmSync(join(ws, 'lessons', '0001-files.html'));
  script(ws, 'setup.sh');
  const d = check(ws, '--dry-run', '1');
  assert.equal(d.stderr, CHECK_LINE());
  assert.equal(d.stdout, FAILED.join('\n') + '\n');
  assert.equal(d.status, 1);
  const r = check(ws, '1');
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, 'teach check: 0001: no lessons/0001-*.html\n');
  assert.equal(r.status, 2);
});

test('teach check: two lessons/0001-*.html files exit 2 without --dry-run', () => {
  const ws = copy();
  cpSync(join(ws, 'lessons', '0001-files.html'), join(ws, 'lessons', '0001-other.html'));
  script(ws, 'setup.sh');
  const r = check(ws, '1');
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'teach check: 0001: more than one lessons/0001-*.html\n']);
  assert.equal(check(ws, '--dry-run', '1').status, 1);
});

test('teach check exits 2 without a report for invalid requirements or a checker problem, announcing only the checker that runs', () => {
  const ws = copy();
  writeReqs(ws, '{');
  const r = check(ws, '1');
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'teach check: 0001: requirements.json is not JSON\n']);
  const w = copy();
  writeChecker(w, 'echo "ok a-exists"\necho "first" >&2\necho "the last line" >&2\nexit 1\n');
  const p = check(w, '1');
  assert.deepEqual([p.status, p.stdout, p.stderr], [2, '', CHECK_LINE() + 'teach check: 0001: check.sh exited 1 with no FAIL line; stderr: the last line\n']);
});

test('the runner: no signal handlers are left behind when a checker run resolves after failing to start or exiting normally', SHELL_TEST, async (t) => {
  const ws = copy();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const listeners = signals.map((sig) => process.listeners(sig));
  const counts = () => signals.map((sig) => process.listenerCount(sig));
  const before = counts();
  t.after(() => {
    for (const [i, sig] of signals.entries()) {
      for (const listener of process.listeners(sig)) {
        if (!listeners[i].includes(listener)) process.off(sig, listener);
      }
    }
    rmSync(ws, { recursive: true, force: true });
  });

  chmodSync(join(ws, 'evidence', '0001', 'check.sh'), 0o644);
  const denied = await runChecker(ws, '0001', { timeoutMs: 5000, env: testEnv(), signals: process });
  assert.deepEqual(counts(), before, 'after EACCES');
  assert.deepEqual(denied, { problem: 'check.sh could not start (EACCES)' });

  const invalid = await runChecker(ws, '0001\0', { timeoutMs: 5000, env: testEnv(), signals: process });
  assert.deepEqual(counts(), before, 'after synchronous spawn failure');
  assert.deepEqual(invalid, { problem: 'check.sh could not start (ERR_INVALID_ARG_VALUE)' });

  writeChecker(ws, 'exit 0\n');
  chmodSync(join(ws, 'evidence', '0001', 'check.sh'), 0o755);
  const running = runChecker(ws, '0001', { timeoutMs: 5000, env: testEnv(), signals: process });
  const during = counts();
  const result = await running;
  assert.deepEqual(counts(), before, 'after normal exit');
  assert.deepEqual(during, before.map((count) => count + 1), 'while the run is pending');
  assert.deepEqual(result, { code: 0, stdout: '', stderr: '' });
});

test('runChecker registers its three handlers only on the supplied source and removes them on close', { ...SHELL_TEST, timeout: 10000 }, async (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeChecker(ws, 'exec sleep 1\n');
  const signals = new EventEmitter();
  const names = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const counts = () => names.map((name) => process.listenerCount(name));
  const before = counts();
  const changes = [];
  const note = (name) => { if (names.includes(name)) changes.push(name); };
  process.on('newListener', note);
  process.on('removeListener', note);
  try {
    const pending = runChecker(ws, '0001', { signals, timeoutMs: 5000, env: testEnv() });
    const during = names.map((name) => signals.listenerCount(name));
    const duringProcess = counts();
    await pending;
    assert.deepEqual(during, [1, 1, 1]);
    assert.deepEqual(names.map((name) => signals.listenerCount(name)), [0, 0, 0]);
    assert.deepEqual(duringProcess, before);
    assert.deepEqual(counts(), before);
    assert.deepEqual(changes, []);
  } finally {
    process.off('newListener', note);
    process.off('removeListener', note);
  }
});

test('runChecker stops its group when the supplied source emits SIGTERM', { ...SHELL_TEST, timeout: 10000 }, async (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeChecker(ws, 'echo $$ > checker.pid\nexec sleep 30\n');
  const signals = new EventEmitter();
  const pending = runChecker(ws, '0001', { signals, timeoutMs: 3000, env: testEnv() });
  const pidFile = join(ws, 'checker.pid');
  for (const end = Date.now() + 2000; !(existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n')) && Date.now() < end;) await new Promise((ok) => setTimeout(ok, 20));
  signals.emit('SIGTERM');
  const result = await pending;
  assert.deepEqual(result, { problem: 'stopped by SIGTERM' });
  assert.ok(groupGone(Number(readFileSync(pidFile, 'utf8'))));
});

test('the runner: a checker that hangs is stopped at the timeout, exit 2, and no process of its group is left', () => {
  const ws = copy();
  writeChecker(ws, 'echo $$ > checker.pid\nsleep 30 & sleep 30\n', 1);
  const t0 = Date.now();
  const r = check(ws, '1');
  const pgid = Number(readFileSync(join(ws, 'checker.pid'), 'utf8'));
  try {
    assert.ok(Date.now() - t0 < 10000, `took ${Date.now() - t0} ms`);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', CHECK_LINE() + 'teach check: 0001: ran past 1 seconds\n']);
    assert.ok(groupGone(pgid), `group ${pgid} is still there`);
  } finally { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } }
});

test('the runner: a checker that prints every ok and exits while a background sleep holds its output returns at once and leaves no sleep', () => {
  const ws = copy();
  writeChecker(ws, 'echo $$ > checker.pid\nsleep 20 &\necho $! > sleep.pid\necho "ok a-exists"\necho "ok b-exists"\necho "ok b-text"\n');
  const t0 = Date.now();
  const r = check(ws, '1');
  const pgid = Number(readFileSync(join(ws, 'checker.pid'), 'utf8'));
  const sleeper = Number(readFileSync(join(ws, 'sleep.pid'), 'utf8'));
  try {
    assert.ok(Date.now() - t0 < 10000, `took ${Date.now() - t0} ms`);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, SOLVED.join('\n') + '\n', CHECK_LINE()]);
    assert.throws(() => process.kill(sleeper, 0), { code: 'ESRCH' });
    assert.ok(groupGone(pgid), `group ${pgid} is still there`);
  } finally { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } }
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`the runner: ${sig} to teach check while the checker sleeps stops its group, exit 2`, async () => {
    const ws = copy();
    writeChecker(ws, 'echo $$ > checker.pid\nsleep 30 & sleep 30\n');
    const child = spawn(process.execPath, [BIN, 'teach', 'check', '1', ws], { env: testEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (b) => { stderr += b; });
    const exited = once(child, 'exit');
    const pidFile = join(ws, 'checker.pid');
    for (const end = Date.now() + 10000; !(existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n')) && Date.now() < end;) await new Promise((ok) => setTimeout(ok, 20));
    const pgid = Number(readFileSync(pidFile, 'utf8'));
    try {
      child.kill(sig);
      const [code] = await exited;
      assert.equal(code, 2);
      assert.equal(stderr, CHECK_LINE() + `teach check: 0001: stopped by ${sig}\n`);
      assert.ok(groupGone(pgid), `group ${pgid} is still there`);
    } finally { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } }
  });
}

test('the runner: a checker that prints 2 MiB is stopped, exit 2', () => {
  const ws = copy();
  writeChecker(ws, "head -c 2097152 /dev/zero | tr '\\0' x\n");
  const r = check(ws, '1');
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', CHECK_LINE() + 'teach check: 0001: output past 1 MiB\n']);
});

test('the runner: the 1 MiB cap counts standard error too', () => {
  const ws = copy();
  writeChecker(ws, "head -c 2097152 /dev/zero | tr '\\0' x >&2\n");
  const r = check(ws, '1');
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', CHECK_LINE() + 'teach check: 0001: output past 1 MiB\n']);
});

test('the runner: a checker without the executable bit cannot start, exit 2', () => {
  const ws = copy();
  chmodSync(join(ws, 'evidence', '0001', 'check.sh'), 0o644);
  const r = check(ws, '1');
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', CHECK_LINE() + 'teach check: 0001: check.sh could not start (EACCES)\n']);
});

test('teach check arguments: no evidence folder, no number, and a flag before the number', () => {
  const ws = copy();
  const none = check(ws, '9');
  assert.deepEqual([none.status, none.stdout, none.stderr], [2, '', 'teach check: 0009: no evidence/0009/ folder\n']);
  const bare = check(ws);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, USAGE_RE);
  assert.ok(bare.stderr.includes('check [--dry-run] [--hints|--no-hints] [--machine] <N> [workspace]'));
  const two = check(ws, '1', '2');
  assert.equal(two.status, 2);
  assert.match(two.stderr, USAGE_RE);
  script(ws, 'setup.sh');
  for (const flag of ['--hints', '--dry-run']) {
    const r = check(ws, flag, '1');
    assert.equal(r.status, 1, flag);
    assert.ok(r.stdout.startsWith(FAILED[0]), flag);
  }
});

// teach reset: the learner's ./reset N runs the task's setup.sh from the workspace root.
const reset = (ws, ...args) => spawnSync(process.execPath, [BIN, 'teach', 'reset', ...args, ws], { env: testEnv(), encoding: 'utf8', timeout: 30000 });

test('teach reset runs setup.sh from the workspace root, prints what it prints and empties the task folder', SHELL_TEST, () => {
  const ws = copy();
  mkdirSync(join(ws, 'teach-0001'));
  writeFileSync(join(ws, 'teach-0001', 'old.txt'), 'left over\n');
  writeFileSync(join(ws, 'evidence', '0001', 'setup.sh'), readFileSync(join(ws, 'evidence', '0001', 'setup.sh'), 'utf8') + 'echo "made $(basename "$PWD")/teach-0001"\n');
  const r = reset(ws, '1');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, `made ${basename(ws)}/teach-0001\n`, '']);
  assert.deepEqual(readdirSync(join(ws, 'teach-0001')), []);
});

test('teach reset exits with the exit code of setup.sh', SHELL_TEST, () => {
  const ws = copy();
  writeFileSync(join(ws, 'evidence', '0001', 'setup.sh'), '#!/usr/bin/env bash\necho partly\nexit 3\n', { mode: 0o755 });
  const r = reset(ws, '1');
  assert.deepEqual([r.status, r.stdout, r.stderr], [3, 'partly\n', '']);
});

test('teach reset refuses a missing lesson, a missing script and a number that is no lesson with exit 2, and runs nothing', SHELL_TEST, () => {
  for (const [edit, args, line] of [
    [(ws) => rmSync(join(ws, 'lessons', '0001-files.html')), ['1'], 'teach reset: 0001: no lessons/0001-*.html\n'],
    [(ws) => rmSync(join(ws, 'evidence', '0001', 'setup.sh')), ['1'], 'teach reset: 0001: evidence/0001/setup.sh is missing\n'],
    [() => {}, ['9'], 'teach reset: 0009: no evidence/0009/ folder\n'],
    [() => {}, [], 'teach reset: give one lesson number\n'],
    [() => {}, ['1', '2'], 'teach reset: give one lesson number\n'],
  ]) {
    const ws = copy();
    mkdirSync(join(ws, 'teach-0001'));
    writeFileSync(join(ws, 'teach-0001', 'kept.txt'), 'kept\n');
    edit(ws);
    const r = reset(ws, ...args);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', line], line);
    assert.deepEqual(readdirSync(join(ws, 'teach-0001')), ['kept.txt'], `${line}: the task folder is as it was`);
    assert.equal(existsSync(join(ws, 'teach-0002')), false, line);
  }
});

// Issue 79 commit 4 (D5, D6, D7): a check records an attempt when its lists change, an answer is recorded, and every
// view shows a task attempt as its summary, never as a score.
const TODAY = new Date().toISOString().slice(0, 10);
const teach = (ws, ...args) => spawnSync(process.execPath, [BIN, 'teach', ...args, ws], { env: testEnv(), encoding: 'utf8', timeout: 30000 });
// In the order teachIndex reads them: a-...-0001.md before a-...-0001-2.md.
const attemptFiles = (ws) => (existsSync(join(ws, 'attempts')) ? readdirSync(join(ws, 'attempts')).sort((x, y) => attemptOrder(x.slice(0, -3), y.slice(0, -3))) : []);
const attemptAt = (ws, i) => parseFrontmatter(readFileSync(join(ws, 'attempts', attemptFiles(ws).at(i)), 'utf8')).data;

test('teach check with a closed stderr pipe still exits with the same status, report and attempt', SHELL_TEST, async () => {
  const workingWs = copy();
  const working = check(workingWs, '1');
  assert.ifError(working.error);
  assert.deepEqual([working.status, working.stdout, working.stderr], [1, FAILED.join('\n') + '\n', CHECK_LINE()]);

  const ws = copy();
  const preload = join(ws, 'wait-for-stdin.mjs');
  // Wait for the parent to close the stderr reader before allowing the CLI to start.
  writeFileSync(preload, "import { finished } from 'node:stream/promises';\nawait finished(process.stdin.resume());\n");
  const child = spawn(process.execPath, ['--import', preload, BIN, 'teach', 'check', '1', ws], {
    env: testEnv(), stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000,
  });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
  child.stderr.once('close', () => child.stdin.destroy());
  child.stderr.destroy();
  const [status, signal] = await once(child, 'close');
  assert.deepEqual([status, signal, stdout], [working.status, working.signal, working.stdout]);
  assert.equal(attemptFiles(workingWs).length, 1);
  assert.equal(attemptFiles(ws).length, 1);
  const expected = attemptAt(workingWs, 0);
  // The two checks can straddle midnight.
  assert.deepEqual({ ...attemptAt(ws, 0), date: expected.date }, expected);
});

const record = (ws, id = '0001-files') => teachIndex(ws, { now: new Date() }).records.find((r) => r.id === id);
const nextLine = (ws, prefix) => teach(ws, 'next').stdout.split('\n').find((l) => l.startsWith(prefix));
const write = (ws, rel, text) => { mkdirSync(dirname(join(ws, rel)), { recursive: true }); writeFileSync(join(ws, rel), text); };
// a.txt made, b.txt not: a-exists ok, b-exists failed, b-text not reached.
const half = (ws) => { script(ws, 'setup.sh'); writeFileSync(join(ws, 'teach-0001', 'a.txt'), 'one\n'); };
const solved = (ws) => { script(ws, 'setup.sh'); script(ws, 'solution.sh'); };
// The fixture lesson with a one-item quiz whose item tests a second record, 0002-quiz.
const withQuiz = (ws) => {
  write(ws, 'learning-records/0002-quiz.md', '---\ntitle: quiz\ntype: learning-record\ndate: 2026-01-01\nstatus: active\nkind: understanding\n---\n# quiz\n');
  editFile(join(ws, 'lessons', '0001-files.html'), '<section data-block="sources"',
    '<section data-block="quiz"><script type="application/json" data-quiz>{ "items": [ { "q": "Which command makes a folder?", "options": ["mkdir", "rm", "ls"], "correct": 0, "why": ["Right.", "That removes.", "That lists."], "record": "0002-quiz" } ] }</script></section>\n\n<section data-block="sources"');
  return ws;
};

test('recording: a failing check writes one attempt with its lists; the same run again and --dry-run write none', () => {
  const ws = copy();
  script(ws, 'setup.sh');
  assert.equal(check(ws, '1').status, 1);
  assert.equal(attemptFiles(ws).length, 1);
  const a = attemptAt(ws, 0);
  assert.equal(a.lesson, '0001-files');
  assert.deepEqual([a.passed, a.failed, a.unreached, a.total, a.wrong], [[], ['a-exists'], ['b-exists', 'b-text'], 3, [0, 1, 2]]);
  assert.deepEqual([a.tested, a.records], [[], []]);
  assert.equal(check(ws, '1').status, 1);
  assert.equal(check(ws, '--dry-run', '1').status, 1);
  assert.equal(attemptFiles(ws).length, 1);
  // A dry run of a changed result writes nothing either.
  script(ws, 'solution.sh');
  assert.equal(check(ws, '--dry-run', '1').status, 0);
  assert.equal(attemptFiles(ws).length, 1);
});

test('recording: fail, pass, then the same fail write three attempts', () => {
  const ws = copy();
  script(ws, 'setup.sh');
  check(ws, '1');
  script(ws, 'solution.sh');
  check(ws, '1');
  script(ws, 'setup.sh');
  check(ws, '1');
  assert.equal(attemptFiles(ws).length, 3);
  assert.deepEqual(attemptAt(ws, 1).passed, ['a-exists', 'b-exists', 'b-text']);
  assert.deepEqual(attemptAt(ws, 1).tested, ['0001-files']);
  assert.deepEqual(attemptAt(ws, 2).failed, ['a-exists']);
});

test('recording: a quiz attempt between two equal failing checks does not make the second one written', () => {
  const ws = withQuiz(copy());
  script(ws, 'setup.sh');
  check(ws, '1');
  assert.equal(teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answers', '0').status, 0);
  check(ws, '1');
  assert.equal(attemptFiles(ws).length, 2);
});

test('two requirements, one record: the record counts only when the run reached both', () => {
  const ws = copy();
  half(ws);
  check(ws, '1');
  let a = attemptAt(ws, -1);
  assert.deepEqual([a.passed, a.failed, a.unreached, a.tested, a.records], [['a-exists'], ['b-exists'], ['b-text'], ['0001-files'], ['0001-files']]);
  assert.equal(record(ws).reviewFailed, true);
  // a-exists failed and the run stopped before b-exists: not tested, and the record stays failed.
  script(ws, 'setup.sh');
  check(ws, '1');
  a = attemptAt(ws, -1);
  assert.deepEqual([a.failed, a.tested, a.records], [['a-exists'], [], []]);
  assert.equal(record(ws).reviewFailed, true);
  // From a pass, the same stopped run leaves it not failed.
  solved(ws);
  check(ws, '1');
  assert.equal(record(ws).reviewFailed, false);
  script(ws, 'setup.sh');
  check(ws, '1');
  assert.equal(attemptFiles(ws).length, 4);
  assert.equal(record(ws).reviewFailed, false);
  assert.equal(record(ws).lastAttempt.id, attemptFiles(ws).at(-2).slice(0, -3));
});

test('a failed requirement makes its record review-failed; a later run with every id ok clears it', () => {
  const ws = copy();
  half(ws);
  check(ws, '1');
  assert.equal(record(ws).reviewFailed, true);
  assert.equal(nextLine(ws, 'review-failed:'), 'review-failed: 0001-files');
  solved(ws);
  check(ws, '1');
  assert.equal(record(ws).reviewFailed, false);
  assert.equal(nextLine(ws, 'review-failed:'), 'review-failed: none');
});

test('a lesson with a quiz and a task: a task attempt does not change the last attempt of a record only the quiz tests', () => {
  const ws = withQuiz(copy());
  assert.equal(teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answers', '1').status, 0);
  const before = record(ws, '0002-quiz').lastAttempt;
  assert.equal(before.kind, 'quiz');
  assert.equal(record(ws, '0002-quiz').reviewFailed, true);
  half(ws);
  check(ws, '1');
  solved(ws);
  check(ws, '1');
  assert.equal(attemptFiles(ws).length, 3);
  assert.deepEqual(record(ws, '0002-quiz').lastAttempt, before);
  assert.equal(record(ws, '0002-quiz').reviewFailed, true);
  assert.equal(record(ws).lastAttempt.kind, 'task');
});

test('the answer: --answered stores answered, and sets the record answered and review-failed', () => {
  const ws = copy();
  const r = teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answered', 'a-exists');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^recorded a-\d{8}-\d{6}-0001: answered a-exists\n$/);
  const a = attemptAt(ws, -1);
  assert.deepEqual([a.answered, a.tested, a.records, a.total, a.wrong], [['a-exists'], ['0001-files'], ['0001-files'], 1, [0]]);
  assert.equal(a.passed, undefined);
  const rec = record(ws);
  assert.deepEqual([rec.answered, rec.reviewFailed, rec.lastAttempt.kind], [true, true, 'answered']);
  assert.equal(nextLine(ws, 'answered:'), 'answered: 0001-files');
  assert.equal(nextLine(ws, '| 0001-files'), `| 0001-files | understanding | 2026-01-01 | 0001-files | answered on ${TODAY} |`);
  // all is every id, in file order; b-text names no record.
  assert.equal(teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answered', 'all').status, 0);
  assert.deepEqual([attemptAt(ws, -1).answered, attemptAt(ws, -1).tested, attemptAt(ws, -1).wrong], [['a-exists', 'b-exists', 'b-text'], ['0001-files'], [0, 1, 2]]);
  assert.equal(teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answered', 'b-text').status, 0);
  assert.deepEqual([attemptAt(ws, -1).tested, attemptAt(ws, -1).records], [[], []]);
});

test('the answer: a passing check after it is written and clears answered and review-failed', () => {
  const ws = copy();
  solved(ws);
  check(ws, '1');
  assert.equal(nextLine(ws, 'answered:'), 'answered: none');
  assert.equal(teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answered', 'b-exists').status, 0);
  assert.equal(record(ws).answered, true);
  assert.equal(check(ws, '1').status, 0);
  assert.equal(attemptFiles(ws).length, 3);
  assert.deepEqual([record(ws).answered, record(ws).reviewFailed], [false, false]);
  assert.equal(nextLine(ws, 'answered:'), 'answered: none');
});

test('the answer: an unknown id, --answered with --result, and --answered with --answers exit 2 and write nothing', () => {
  const ws = copy();
  const nope = teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answered', 'nope');
  assert.equal(nope.status, 2);
  assert.match(nope.stderr, /nope/);
  for (const other of [['--result', 'pass'], ['--answers', '0']]) {
    const r = teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answered', 'a-exists', ...other);
    assert.equal(r.status, 2, other.join(' '));
    assert.match(r.stderr, /^usage: research-vault teach /);
  }
  assert.equal(teach(ws, 'attempt', 'add', '--lesson', '0002-none', '--answered', 'a-exists').status, 2);
  assert.deepEqual(attemptFiles(ws), []);
});

const FRACTION = /\d+\/\d+/;
test('the views: teach next, teach progress, the progress page and the timeline show the summaries, never a fraction', () => {
  const ws = copy();
  script(ws, 'setup.sh');
  check(ws, '1');
  const failLine = `| 0001-files | understanding | 2026-01-01 | 0001-files | failed on ${TODAY} |`;
  // The run stopped before b-exists, so the record has no attempt yet.
  assert.equal(nextLine(ws, '| 0001-files'), '| 0001-files | understanding | 2026-01-01 | 0001-files | none |');
  half(ws);
  check(ws, '1');
  assert.equal(nextLine(ws, '| 0001-files'), failLine);
  solved(ws);
  check(ws, '1');
  assert.equal(nextLine(ws, '| 0001-files'), `| 0001-files | understanding | 2026-01-01 | 0001-files | ok on ${TODAY} |`);
  assert.doesNotMatch(teach(ws, 'next').stdout, FRACTION);
  const text = teach(ws, 'progress');
  assert.equal(text.status, 0);
  const rows = text.stdout.split('\n').filter((l) => l.startsWith('| 0001-files'));
  assert.deepEqual(rows, ['| 0001-files | 0 | none | none | none |', `| 0001-files | 3 |  | ok a-exists, b-exists, b-text on ${TODAY} |  |`]);
  assert.doesNotMatch(text.stdout, FRACTION);
  const p = progress(ws, { now: new Date() });
  assert.deepEqual(p.lessons.filter((l) => l.id === '0001-files').map((l) => [l.id, l.kind ?? null, l.attempts.length]), [['0001-files', null, 0], ['0001-files', 'task', 3]]);
  const html = progressHtml(p);
  assert.ok(html.includes(`<td><b>ok a-exists, b-exists, b-text</b> <small>${TODAY}</small></td>`), html);
  for (const s of ['failed a-exists; not reached b-exists, b-text', 'ok a-exists; failed b-exists; not reached b-text']) assert.ok(html.includes(`<b>${s}</b>`), s);
  assert.ok(!html.includes('missed item'));
  assert.doesNotMatch(html, FRACTION);
});

test('the views: the quiz row of a lesson with a quiz and a task is unchanged by task attempts', () => {
  const ws = withQuiz(copy());
  teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answers', '1');
  const quizRow = (s) => s.split('\n').filter((l) => l.startsWith('| 0001-files'))[0];
  const before = teach(ws, 'progress').stdout;
  const beforeHtml = progressHtml(progress(ws, { now: new Date() }));
  half(ws);
  check(ws, '1');
  const after = teach(ws, 'progress').stdout;
  assert.equal(quizRow(after), quizRow(before));
  assert.match(quizRow(before), FRACTION);
  const rowHtml = (h) => /<tr><td><a href="\/lessons\/0001-files\.html">[^]*?<\/tr>/.exec(h)[0];
  assert.equal(rowHtml(progressHtml(progress(ws, { now: new Date() }))), rowHtml(beforeHtml));
  assert.equal(teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answered', 'b-exists').stdout.includes('answered b-exists'), true);
  assert.match(teach(ws, 'progress').stdout, new RegExp(`\\| 0001-files \\| 2 \\|  \\| answered b-exists on ${TODAY} \\|  \\|`));
});

test('the views: a stored id the requirements file no longer holds is printed as it is', () => {
  const ws = copy();
  write(ws, 'attempts/a-20260101-120000-0001.md',
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-files\ntotal: 3\nwrong: [0]\nrecords: [0001-files]\npassed: [a-exists]\nfailed: [gone]\nunreached: []\ntested: [0001-files]\n---\n');
  assert.equal(nextLine(ws, '| 0001-files'), '| 0001-files | understanding | 2026-01-01 | 0001-files | failed on 2026-01-01 |');
  assert.match(teach(ws, 'progress').stdout, /\| 0001-files \| 1 \|  \| ok a-exists; failed gone on 2026-01-01 \|  \|/);
  assert.ok(progressHtml(progress(ws, { now: new Date() })).includes('<b>ok a-exists; failed gone</b>'));
});

test('teach lint is clean on a workspace that holds a check attempt and an answered attempt', () => {
  const ws = copy();
  script(ws, 'setup.sh');
  check(ws, '1');
  assert.equal(teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answered', 'all').status, 0);
  assert.equal(attemptFiles(ws).length, 2);
  rmSync(join(ws, 'teach-0001'), { recursive: true });
  const vault = fixtureVault();
  assert.deepEqual(lintWorkspace(ws, { workspaceDir: ws, vaultPath: vault, entries: buildManifest(vault).entries, schema: loadSchema(ROOT), teachSchema: loadTeachSchema(ROOT), now: '2026-10-26' }), []);
});

// D5's import note (R17): a quiz from the same second and lesson as a task attempt gets a suffix; reimport skips it.
test('the import records a quiz attempt whose base id a task attempt holds and skips reimporting it', (t) => {
  const ws = withQuiz(copy());
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  write(ws, 'attempts/a-20260101-120000-0001.md',
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-files\ntotal: 1\nwrong: []\nrecords: []\ntested: [0001-files]\n---\n');
  const file = join(ws, 'results.json');
  writeFileSync(file, JSON.stringify({ format: 'research-vault-attempts', version: 1, workspace: workspaceKey(ws),
    attempts: [{ lesson: '0001-files', answers: [0], at: '2026-01-01T12:00:00.000Z', total: 1, wrong: [] }] }));
  const r = teach(ws, 'attempt', 'import', file);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'recorded a-20260101-120000-0001-2: 1/1\n');
  assert.deepEqual(attemptFiles(ws), ['a-20260101-120000-0001.md', 'a-20260101-120000-0001-2.md']);
  const again = teach(ws, 'attempt', 'import', file);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, 'skipped a-20260101-120000-0001: already recorded\n');
  assert.deepEqual(attemptFiles(ws), ['a-20260101-120000-0001.md', 'a-20260101-120000-0001-2.md']);
});

// Fix round 1 of the commit 4 review.
test('recording: a failed attempt write exits 2 with nothing on stdout', () => {
  const ws = copy();
  script(ws, 'setup.sh');
  mkdirSync(join(ws, 'attempts'), { mode: 0o555 });
  try {
    const r = check(ws, '1');
    assert.deepEqual([r.status, r.stdout], [2, '']);
    assert.match(r.stderr, /EACCES/);
  } finally { chmodSync(join(ws, 'attempts'), 0o755); }
});

test('the views: a hand-written task attempt with an empty summary does not break the progress page', () => {
  const ws = copy();
  write(ws, 'attempts/a-20260101-120000-0001.md', '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-files\ntotal: 0\nwrong: []\nrecords: []\ntested: []\n---\n');
  const html = progressHtml(progress(ws, { now: new Date() }));
  assert.ok(html.includes('<b></b>'), html);
  assert.ok(!html.includes('missed item'));
});

test('recording: the compare is per lesson; a second task with the same lists as the first is written', () => {
  const ws = copy();
  cpSync(join(ws, 'evidence', '0001'), join(ws, 'evidence', '0002'), { recursive: true });
  cpSync(join(ws, 'lessons', '0001-files.html'), join(ws, 'lessons', '0002-more.html'));
  script(ws, 'setup.sh');
  check(ws, '1');
  check(ws, '2');
  assert.deepEqual(attemptFiles(ws).map((f) => attemptAt(ws, attemptFiles(ws).indexOf(f)).lesson), ['0001-files', '0002-more']);
  assert.deepEqual(attemptAt(ws, 1).failed, attemptAt(ws, 0).failed);
});

test('recording: all three lists are compared; the same failed with another passed and unreached is written', () => {
  const ws = copy();
  writeChecker(ws, 'echo "FAIL a-exists: make a.txt"\necho "ok b-exists"\necho "ok b-text"\nexit 1\n');
  check(ws, '1');
  writeChecker(ws, 'echo "FAIL a-exists: make a.txt"\nexit 1\n');
  check(ws, '1');
  assert.equal(attemptFiles(ws).length, 2);
  assert.deepEqual([attemptAt(ws, 0).failed, attemptAt(ws, 0).passed, attemptAt(ws, 1).failed, attemptAt(ws, 1).unreached],
    [['a-exists'], ['b-exists', 'b-text'], ['a-exists'], ['b-exists', 'b-text']]);
});

test('the views: the progress page task row has empty first and best cells and the summary and date as the latest', () => {
  const ws = copy();
  solved(ws);
  check(ws, '1');
  const html = progressHtml(progress(ws, { now: new Date() }));
  assert.ok(html.includes(`<td>1</td><td></td><td><b>ok a-exists, b-exists, b-text</b> <small>${TODAY}</small></td><td></td></tr>`), html);
});

test('the answer: --answered stores the ids in the file order', () => {
  const ws = copy();
  assert.equal(teach(ws, 'attempt', 'add', '--lesson', '0001-files', '--answered', 'b-text,a-exists').status, 0);
  assert.deepEqual(attemptAt(ws, -1).answered, ['a-exists', 'b-text']);
});

// D3, changed by the owner: the id `all` is reserved, since `--answered all` means every id.
const reserveAll = (ws) => editFile(join(ws, 'evidence', '0001', 'requirements.json'), '"id": "a-exists"', '"id": "all"');
const RESERVED = 'requirement 1: id "all" is reserved for --answered all';
test('readRequirements: the id all is a problem; teach check refuses with exit 2', () => {
  const ws = copy();
  reserveAll(ws);
  assert.deepEqual(readRequirements(ws, '0001').problems, [RESERVED]);
  script(ws, 'setup.sh');
  const r = check(ws, '1');
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `teach check: 0001: ${RESERVED}\n`]);
  assert.deepEqual(attemptFiles(ws), []);
});

test('teach lint reports the id all as TASK_REQUIREMENTS_INVALID', () => {
  const ws = copy();
  reserveAll(ws);
  const page = join(ws, 'lessons', '0001-files.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('data-hint="a-exists"', 'data-hint="all"'));
  const vault = fixtureVault();
  const findings = lintWorkspace(ws, { workspaceDir: ws, vaultPath: vault, entries: buildManifest(vault).entries, schema: loadSchema(ROOT), teachSchema: loadTeachSchema(ROOT), now: '2026-10-26' });
  assert.deepEqual(findings.map((f) => `${f.code} ${f.file}: ${f.message}`), [`TASK_REQUIREMENTS_INVALID evidence/0001/requirements.json: ${RESERVED}`]);
});

// Issue 79 commit 5 (D8): a certification run of one task or several, with one start, one end and one grade. The
// fixture's second task, 0002-more, has two requirements, c-exists and c-text, which name no record.
const { startRun, endRun, cancelRun, readRun, runLine, openLine, checkAttempt } = await import('../bin/lib/task.ts');
const { certificationRuns, writeAttempt, idTimestamp } = await import('../bin/lib/teach.ts');
const RUN = '.teach-certify.json';
const ENDING = '.teach-certify.ending.json';
const runScript = (ws, n, name) => assert.equal(spawnSync(join(ws, 'evidence', n, name), [], { env: testEnv(), cwd: ws }).status, 0, `${n} ${name}`);
const state = (ws) => JSON.parse(readFileSync(join(ws, RUN), 'utf8'));
// An in-process start or end with the clock passed in; what they print is collected, not written.
const io = (now) => { const out = [], err = []; return { now, out: (s) => out.push(s), err: (s) => err.push(s), signals: process, lines: { out, err } }; };
const T0 = new Date('2026-01-01T10:00:00.000Z');
const at = (min, sec = 0) => new Date(T0.getTime() + min * 60000 + sec * 1000);
const RUN_LINE = (id, rest = '') => `certification run ${id}: 0 minutes${rest}; end: ./check --certify; drop: ./check --cancel`;
const FAILED2 = ['FAIL c-exists: The file teach-0002/c.txt exists.', '  hint: make the file c.txt inside teach-0002', '  read: 0002-more.html', 'not reached c-text: The file teach-0002/c.txt holds the word world.'];

test('teach check announces the checker before it starts and before the report', SHELL_TEST, () => {
  for (const [flags, open] of [[[], false], [['--dry-run'], false], [['--hints'], false], [[], true]]) {
    const ws = copy();
    markCheckerStart(ws, '0001');
    const report = [...FAILED];
    if (open) {
      assert.equal(check(ws, '--start', '1').status, 0);
      report.push(RUN_LINE(state(ws).id));
    }
    const expected = CHECK_LINE() + ['started 0001', ...report].join('\n') + '\n';
    assert.deepEqual(checkOrder(ws, ...flags, '1'), [1, expected], open ? 'open run' : flags[0] ?? 'plain check');
  }
});

test('teach check --certify announces each checker before it starts in run order', SHELL_TEST, () => {
  const ws = copy();
  assert.equal(check(ws, '--start', '2', '1').status, 0);
  markCheckerStart(ws, '0002');
  markCheckerStart(ws, '0001');
  const report = ['0002-more: 0 of 2', '0001-files: 0 of 3', 'grade: 0 of 5 requirements', 'time: 0 minutes', '0002-more:', ...FAILED2, '0001-files:', ...FAILED];
  const expected = CHECK_LINE('0002') + 'started 0002\n' + CHECK_LINE() + ['started 0001', ...report].join('\n') + '\n';
  assert.deepEqual(checkOrder(ws, '--certify'), [0, expected]);
});

test('certification start: --start 1 2 runs both setups, writes the state, and takes started from the clock after the second setup', async () => {
  const ws = copy();
  // The clock reads T0 until task 2's setup has made teach-0002/, and T1 after.
  const T1 = at(3);
  const o = io(() => (existsSync(join(ws, 'teach-0002')) ? T1 : T0));
  assert.equal(await startRun(ws, ['1', '2'], { minutes: null, pass: null, hints: true }, o), 0, o.lines.err.join('\n'));
  assert.deepEqual(state(ws), { id: 'c-20260101-100000', started: T1.toISOString(), tasks: ['0001', '0002'], minutes: null, pass: null, hints: true });
  assert.ok(existsSync(join(ws, 'teach-0001')) && existsSync(join(ws, 'teach-0002')));
  assert.deepEqual(o.lines.out, [
    'setup: evidence/0001/setup.sh',
    'setup: evidence/0002/setup.sh',
    'certification run c-20260101-100000: started',
    'tasks: 0001-files, 0002-more',
    'requirements: 5',
    'hints: not held back',
    'check a task: ./check <N>',
    'end and grade: ./check --certify',
    'drop, recording nothing: ./check --cancel',
  ]);
});

test('certification start: the CLI prints the run, the limit and the pass line when set, and hints held back', () => {
  const ws = copy();
  const r = check(ws, '--start', '1', '2', '--minutes', '60', '--pass', '70', '--no-hints');
  assert.equal(r.status, 0, r.stderr);
  const s = state(ws);
  assert.deepEqual([s.tasks, s.minutes, s.pass, s.hints], [['0001', '0002'], 60, 70, false]);
  assert.match(s.id, /^c-\d{8}-\d{6}$/);
  assert.equal(r.stdout, ['setup: evidence/0001/setup.sh', 'setup: evidence/0002/setup.sh', `certification run ${s.id}: started`, 'tasks: 0001-files, 0002-more', 'requirements: 5',
    'time limit: 60 minutes', 'pass line: 70%', 'hints: held back', 'check a task: ./check <N>', 'end and grade: ./check --certify', 'drop, recording nothing: ./check --cancel'].join('\n') + '\n');
});

test('certification start: a second --start exits 2 and leaves the state as it was', () => {
  const ws = copy();
  assert.equal(check(ws, '--start', '1').status, 0);
  const before = readFileSync(join(ws, RUN), 'utf8');
  const r = check(ws, '--start', '2');
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `teach check: certification run ${state(ws).id} is open; end: ./check --certify; drop: ./check --cancel\n`);
  assert.equal(readFileSync(join(ws, RUN), 'utf8'), before);
  assert.ok(!existsSync(join(ws, 'teach-0002')), 'the second start ran no setup');
});

test('certification start: a number twice, a bad --minutes or --pass, a task with no requirements.json and a number with no lesson exit 2 and leave no state', () => {
  const cases = [
    [[], ['1', '1'], 'teach check: 0001 is given twice\n'],
    [[], ['1', '--minutes', '0'], 'teach check: --minutes must be a whole number from 1 to 1440\n'],
    [[], ['1', '--minutes', '1441'], 'teach check: --minutes must be a whole number from 1 to 1440\n'],
    [[], ['1', '--pass', '101'], 'teach check: --pass must be a whole number from 1 to 100\n'],
    [[], ['1', '--pass', 'x'], 'teach check: --pass must be a whole number from 1 to 100\n'],
    [[(ws) => rmSync(join(ws, 'evidence', '0002', 'requirements.json'))], ['1', '2'], 'teach check: 0002: evidence/0002/requirements.json is missing\n'],
    [[(ws) => rmSync(join(ws, 'lessons', '0002-more.html'))], ['1', '2'], 'teach check: 0002: no lessons/0002-*.html\n'],
    [[(ws) => rmSync(join(ws, 'evidence', '0002', 'solution.sh'))], ['2'], 'teach check: 0002: evidence/0002/solution.sh is missing\n'],
    [[(ws) => chmodSync(join(ws, 'evidence', '0002', 'setup.sh'), 0o644)], ['2'], 'teach check: 0002: evidence/0002/setup.sh is not executable\n'],
    [[], ['9'], 'teach check: 0009: no evidence/0009/ folder\n'],
  ];
  for (const [mutate, args, stderr] of cases) {
    const ws = copy();
    for (const m of mutate) m(ws);
    const r = check(ws, '--start', ...args);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', stderr], args.join(' '));
    assert.ok(!existsSync(join(ws, RUN)), args.join(' '));
    assert.ok(!existsSync(join(ws, 'teach-0001')), `${args.join(' ')}: no setup ran`);
  }
});

test('certification start: task 2\'s setup.sh exits 3: exit 2, no state, and the line names task 0001 as reset', () => {
  const ws = copy();
  writeFileSync(join(ws, 'evidence', '0002', 'setup.sh'), '#!/usr/bin/env bash\nexit 3\n', { mode: 0o755 });
  const r = check(ws, '--start', '1', '2');
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'teach check: 0002: setup.sh exited 3; no run started; scopes already reset: 0001\n');
  assert.ok(!existsSync(join(ws, RUN)));
  const first = copy();
  writeFileSync(join(first, 'evidence', '0001', 'setup.sh'), '#!/usr/bin/env bash\nexit 3\n', { mode: 0o755 });
  assert.equal(check(first, '--start', '1', '2').stderr, 'teach check: 0001: setup.sh exited 3; no run started; scopes already reset: none\n');
});

test('certification start: SIGINT during a setup stops its group, removes the state and exits 2', async () => {
  const ws = copy();
  // Silence the shell's notice when its foreground sleep is stopped with the group.
  writeFileSync(join(ws, 'evidence', '0001', 'setup.sh'), '#!/usr/bin/env bash\necho $$ > setup.pid\nexec 2>/dev/null\nsleep 30 & sleep 30\n', { mode: 0o755 });
  const child = spawn(process.execPath, [BIN, 'teach', 'check', '--start', '1', ws], { env: testEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (b) => { stderr += b; });
  const exited = once(child, 'exit');
  const pidFile = join(ws, 'setup.pid');
  for (const end = Date.now() + 10000; !(existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n')) && Date.now() < end;) await new Promise((ok) => setTimeout(ok, 20));
  const pgid = Number(readFileSync(pidFile, 'utf8'));
  try {
    child.kill('SIGINT');
    const [code] = await exited;
    assert.equal(code, 2);
    assert.equal(stderr, 'teach check: 0001: stopped by SIGINT; no run started; scopes already reset: none\n');
    assert.ok(groupGone(pgid), `group ${pgid} is still there`);
    assert.ok(!existsSync(join(ws, RUN)));
  } finally { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } }
});

test('certification forms: --start with --certify, --certify 1, --cancel 1 and --minutes 5 1 without --start print the usage and exit 2', () => {
  const ws = copy();
  for (const args of [['--start', '1', '--certify'], ['--certify', '1'], ['--cancel', '1'], ['--minutes', '5', '1'], ['--pass', '50', '1'], ['--no-hints', '--hints', '1'],
    ['--certify', '--hints'], ['--cancel', '--certify'], ['--start', '1', '--hints'], ['--start']]) {
    const r = check(ws, ...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, USAGE_RE, args.join(' '));
    assert.ok(r.stderr.includes('check --start <N>... [--minutes <M>] [--pass <P>] [--no-hints] [workspace] | check --certify [workspace] | check --cancel [workspace]'), args.join(' '));
  }
  assert.ok(!existsSync(join(ws, RUN)));
});

test('an open run: ./check 1 prints the requirements and the certification run line, exits 1 and writes no attempt; other lessons check as usual', () => {
  const ws = copy();
  assert.equal(check(ws, '--start', '1', '--minutes', '60').status, 0);
  const id = state(ws).id;
  const r = check(ws, '1');
  assert.equal(r.stderr, CHECK_LINE());
  assert.equal(r.stdout, [...FAILED, RUN_LINE(id, ' of 60')].join('\n') + '\n');
  assert.equal(r.status, 1);
  assert.deepEqual(attemptFiles(ws), []);
  runScript(ws, '0002', 'setup.sh');
  const other = check(ws, '2');
  assert.equal(other.stderr, CHECK_LINE('0002'));
  assert.equal(other.stdout, FAILED2.join('\n') + '\n');
  assert.equal(attemptFiles(ws).length, 1);
});

test('an open run with hints held back: ./check 1 prints no hint line, and ./check --hints 1 exits 2', () => {
  const ws = copy();
  editFile(join(ws, 'MISSION.md'), '- Hints: always', '- Hints: on request');
  assert.equal(check(ws, '--start', '1', '--no-hints').status, 0);
  const id = state(ws).id;
  const r = check(ws, '1');
  assert.equal(r.stdout, [FAILED[0], ...FAILED.slice(2), RUN_LINE(id, '')].join('\n') + '\n');
  const h = check(ws, '--hints', '1');
  assert.deepEqual([h.status, h.stdout, h.stderr], [2, '', `teach check: 0001: hints are held back in certification run ${id}\n`]);
  assert.deepEqual(attemptFiles(ws), []);
});

test('an open run with hints not held back: Hints: on request still gives the hints: line before the run line', () => {
  const ws = copy();
  editFile(join(ws, 'MISSION.md'), '- Hints: always', '- Hints: on request');
  assert.equal(check(ws, '--start', '1').status, 0);
  const r = check(ws, '1');
  assert.equal(r.stdout, [FAILED[0], ...FAILED.slice(2), 'hints: ./check --hints 1', RUN_LINE(state(ws).id)].join('\n') + '\n');
  assert.equal(check(ws, '--hints', '1').stdout, [...FAILED, RUN_LINE(state(ws).id)].join('\n') + '\n');
});

test('an open run: teach next prints certification: open with the tasks and the minutes', () => {
  const ws = copy();
  assert.equal(check(ws, '--start', '1', '2', '--minutes', '60', '--no-hints').status, 0);
  assert.equal(nextLine(ws, 'certification:'), `certification: open ${state(ws).id}, tasks 0001, 0002, 0 minutes of 60, hints held back`);
  const plain = copy();
  assert.equal(check(plain, '--start', '2').status, 0);
  assert.equal(nextLine(plain, 'certification:'), `certification: open ${state(plain).id}, tasks 0002, 0 minutes`);
  assert.equal(nextLine(copy(), 'certification:'), undefined);
});

test('certification end: --certify with no run exits 2', () => {
  const r = check(copy(), '--certify');
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'teach check: no certification run is open; start one with ./check --start <N>\n']);
});

test('certification end: task 1 solved and task 2 untouched: two attempts with the run id, the grade over both, and neither state file', () => {
  const ws = copy();
  solved(ws);
  assert.equal(check(ws, '1').status, 0);
  assert.equal(attemptFiles(ws).length, 1);
  assert.equal(check(ws, '--start', '1', '2').status, 0);
  const id = state(ws).id;
  runScript(ws, '0001', 'solution.sh');
  const r = check(ws, '--certify');
  assert.equal(r.stderr, CHECK_LINE() + CHECK_LINE('0002'));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, ['0001-files: 3 of 3', '0002-more: 0 of 2', 'grade: 3 of 5 requirements', 'time: 0 minutes', '0001-files:', ...SOLVED, '0002-more:', ...FAILED2].join('\n') + '\n');
  // Task 1's lists equal its last attempt's, and it is written all the same.
  assert.equal(attemptFiles(ws).length, 3);
  const [a1, a2] = [attemptAt(ws, -2), attemptAt(ws, -1)].sort((x, y) => x.lesson.localeCompare(y.lesson));
  assert.deepEqual([a1.lesson, a1.certification, a1.passed], ['0001-files', id, ['a-exists', 'b-exists', 'b-text']]);
  assert.deepEqual([a2.lesson, a2.certification, a2.failed, a2.unreached], ['0002-more', id, ['c-exists'], ['c-text']]);
  assert.ok(!existsSync(join(ws, RUN)) && !existsSync(join(ws, ENDING)));
  // A plain ./check 1 after the run, with the same lists, writes no attempt.
  assert.equal(check(ws, '1').status, 0);
  assert.equal(attemptFiles(ws).length, 3);
});

test('certification end: the pass line is met at 3 of 5 for 60% and not met for 61%', () => {
  for (const [pass, word] of [['60', 'met'], ['61', 'not met']]) {
    const ws = copy();
    assert.equal(check(ws, '--start', '1', '2', '--pass', pass).status, 0);
    runScript(ws, '0001', 'solution.sh');
    const r = check(ws, '--certify');
    assert.deepEqual(r.stdout.split('\n').slice(2, 5), ['grade: 3 of 5 requirements', `pass line ${pass}%: ${word}`, 'time: 0 minutes']);
  }
});

test('certification end: the time against the limit, with the clock passed in, changes no grade', async () => {
  const schema = loadTeachSchema(ROOT);
  for (const [min, line] of [[42, 'time: 42 minutes (limit 60)'], [60, 'time: 60 minutes (limit 60)'], [65, 'time: 65 minutes, 5 over the limit of 60']]) {
    const ws = copy();
    assert.equal(await startRun(ws, ['1', '2'], { minutes: '60', pass: null, hints: true }, io(() => T0)), 0);
    runScript(ws, '0001', 'solution.sh');
    const o = io(() => at(min, 30));
    assert.equal(await endRun(ws, schema, o), 0, o.lines.err.join('\n'));
    assert.deepEqual(o.lines.out.slice(0, 4), ['0001-files: 3 of 3', '0002-more: 0 of 2', 'grade: 3 of 5 requirements', line]);
  }
});

test('certification end: a problem in task 2 writes no attempt for either task, keeps the run open, and --cancel then removes it', () => {
  const ws = copy();
  assert.equal(check(ws, '--start', '1', '2').status, 0);
  const id = state(ws).id;
  runScript(ws, '0001', 'solution.sh');
  writeFileSync(join(ws, 'evidence', '0002', 'check.sh'), '#!/usr/bin/env bash\nexit 7\n', { mode: 0o755 });
  const r = check(ws, '--certify');
  const problem = `teach check: 0002: check.sh exited 7; certification run ${id} is still open; end: ./check --certify; drop: ./check --cancel\n`;
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', CHECK_LINE() + CHECK_LINE('0002') + problem]);
  assert.deepEqual(attemptFiles(ws), []);
  assert.equal(state(ws).id, id);
  const c = check(ws, '--cancel');
  assert.deepEqual([c.status, c.stdout, c.stderr], [0, `dropped certification run ${id}; nothing was recorded\n`, '']);
  assert.ok(!existsSync(join(ws, RUN)));
  assert.deepEqual(attemptFiles(ws), []);
});

test('certification cancel: a run of two tasks cancelled records nothing; --cancel with no run exits 2', () => {
  const ws = copy();
  assert.equal(check(ws, '--start', '1', '2').status, 0);
  runScript(ws, '0001', 'solution.sh');
  check(ws, '1');
  assert.equal(check(ws, '--cancel').status, 0);
  assert.deepEqual(attemptFiles(ws), []);
  const none = check(ws, '--cancel');
  assert.deepEqual([none.status, none.stdout, none.stderr], [2, '', 'teach check: no certification run is open\n']);
});

test('a crash: a state file that is not JSON makes --certify exit 2 and name --cancel, which removes it', () => {
  const ws = copy();
  writeFileSync(join(ws, RUN), '{');
  const r = check(ws, '--certify');
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'teach check: .teach-certify.json is not a certification run; drop it with ./check --cancel\n');
  assert.equal(nextLine(ws, 'certification:'), 'certification: .teach-certify.json is not a certification run; drop it with ./check --cancel');
  const c = check(ws, '--cancel');
  assert.deepEqual([c.status, c.stdout], [0, 'dropped .teach-certify.json; nothing was recorded\n']);
  assert.ok(!existsSync(join(ws, RUN)));
});

test('a crash: with .teach-certify.ending.json in place, --start and --certify exit 2 and name --cancel, which removes it and the attempts it wrote', async () => {
  const ws = copy();
  assert.equal(check(ws, '1').status, 1); // an attempt of no run, which stays
  assert.equal(check(ws, '--start', '1').status, 0);
  const id = state(ws).id;
  renameSync(join(ws, RUN), join(ws, ENDING));
  // The end was stopped after it wrote the attempt of task 1.
  const { requirements } = readRequirements(ws, '0001');
  const failed = parseChecker(requirements, { code: 1, stdout: 'FAIL a-exists: x\n' });
  writeAttempt(ws, { lesson: '0001-files', task: checkAttempt(requirements, failed, 'c-20250101-000000'), now: at(4) }, loadTeachSchema(ROOT)); // another run's, which stays
  writeAttempt(ws, { lesson: '0001-files', task: checkAttempt(requirements, failed, id), now: at(5) }, loadTeachSchema(ROOT));
  assert.equal(attemptFiles(ws).length, 3);
  const ending = `teach check: an end of certification run ${id} did not finish; ./check --cancel removes it and the attempts it wrote\n`;
  for (const args of [['--start', '2'], ['--certify']]) {
    const r = check(ws, ...args);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', ending], args.join(' '));
  }
  assert.ok(!existsSync(join(ws, 'teach-0002')));
  const c = check(ws, '--cancel');
  assert.deepEqual([c.status, c.stdout], [0, `removed the end of certification run ${id} that did not finish and the 1 attempt it wrote; nothing of the run is recorded\n`]);
  assert.ok(!existsSync(join(ws, ENDING)) && !existsSync(join(ws, RUN)));
  const left = attemptFiles(ws).map((f) => parseFrontmatter(readFileSync(join(ws, 'attempts', f), 'utf8')).data);
  assert.deepEqual(left.map((a) => a.certification).sort(), ['c-20250101-000000', undefined]);
});

test('a crash with no run id in .teach-certify.ending.json: --cancel removes it and says attempts may be recorded', () => {
  const ws = copy();
  writeFileSync(join(ws, ENDING), '{}\n');
  const c = check(ws, '--cancel');
  assert.deepEqual([c.status, c.stdout], [0, 'removed the end of a certification run that did not finish; attempts of the run may be recorded\n']);
});

test('certification start: a --cancel during a setup is not undone; the start exits 2 and writes no state', async () => {
  const ws = copy();
  // Task 2's setup stands in for a --cancel in a second terminal while it runs.
  writeFileSync(join(ws, 'evidence', '0002', 'setup.sh'), '#!/usr/bin/env bash\nrm -f .teach-certify.json\n');
  chmodSync(join(ws, 'evidence', '0002', 'setup.sh'), 0o755);
  const o = io(() => T0);
  assert.equal(await startRun(ws, ['1', '2'], { minutes: null, pass: null, hints: true }, o), 2);
  assert.deepEqual(o.lines.err, ['teach check: certification run c-20260101-100000 was dropped during its setup; no run started; scopes already reset: 0001, 0002']);
  assert.ok(!existsSync(join(ws, RUN)));
});

// R-14: a run acts only on its own id.
const NO_LIMITS = { minutes: null, pass: null, hints: true };
const filesAndBytes = (ws) => attemptFiles(ws).map((f) => [f, readFileSync(join(ws, 'attempts', f), 'utf8')]);

const OPEN_STATE = '{"id":"c-20260101-000000","started":"2026-01-01T00:00:00.000Z","tasks":["0001"],"minutes":null,"pass":null,"hints":true}';
for (const [name, raw, cancelTarget, cancelLine] of [
  ['a task number stored as a list', OPEN_STATE.replace('["0001"]', '[["0001"]]'),
    'the run id', 'dropped certification run c-20260101-000000; nothing was recorded'],
  ['a run id stored as a list', OPEN_STATE.replace('"c-20260101-000000"', '["c-20260101-000000"]'),
    'the file', 'dropped .teach-certify.json; nothing was recorded'],
]) {
  test(`readRun refuses a state file with ${name} without changing it`, (t) => {
    const ws = copy();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const file = join(ws, RUN);
    writeFileSync(file, raw);

    assert.deepEqual(readRun(ws), { problem: '.teach-certify.json is not a certification run; drop it with ./check --cancel' });
    assert.equal(readFileSync(file, 'utf8'), raw);
    assert.equal(existsSync(join(ws, ENDING)), false);
    assert.deepEqual(attemptFiles(ws), []);
  });

  test(`teach check 1 refuses a state file with ${name} before starting the checker`, (t) => {
    const ws = copy();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const file = join(ws, RUN);
    writeFileSync(file, raw);
    writeChecker(ws, 'echo started > checker.marker\n');

    const r = check(ws, '1');
    assert.ifError(r.error);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'teach check: 0001: .teach-certify.json is not a certification run; drop it with ./check --cancel\n']);
    assert.equal(existsSync(join(ws, 'checker.marker')), false);
    assert.equal(readFileSync(file, 'utf8'), raw);
    assert.equal(existsSync(join(ws, ENDING)), false);
    assert.deepEqual(attemptFiles(ws), []);
  });

  test(`cancelRun removes a state file with ${name} and names ${cancelTarget} in its output`, (t) => {
    const ws = copy();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const file = join(ws, RUN);
    writeFileSync(file, raw);
    const o = io();

    assert.equal(cancelRun(ws, o), 0);
    assert.deepEqual(o.lines, { out: [cancelLine], err: [] });
    assert.equal(existsSync(file), false);
    assert.deepEqual(attemptFiles(ws), []);
  });
}

for (const [name, message, launch] of [
  ['runChecker', 'runChecker: expected a signal source', (ws) => runChecker(ws, '0001', { timeoutMs: 3000, env: testEnv() })],
  ['runSetup', 'runSetup: expected a signal source', (ws) => runSetup(ws, '0001', { env: testEnv() })],
  ['checkTask', 'checkTask: expected a signal source', (ws, o) => checkTask(ws, '0001', o)],
  ['startRun', 'startRun: expected a signal source', (ws, o) => startRun(ws, ['1'], NO_LIMITS, o)],
  ['endRun', 'endRun: expected a signal source', (ws, o) => endRun(ws, loadTeachSchema(ROOT), o)],
]) {
  test(`${name} refuses a missing signal source before starting a script`, { ...SHELL_TEST, timeout: 10000 }, async (t) => {
    const ws = copy();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    writeChecker(ws, 'echo started > checker.marker\n');
    writeFileSync(join(ws, 'evidence', '0001', 'setup.sh'), '#!/usr/bin/env bash\necho started > setup.marker\n');
    const file = join(ws, RUN);
    if (name === 'endRun') writeFileSync(file, OPEN_STATE);
    const o = { now: () => T0, out: () => {}, err: () => {}, env: testEnv() };
    await assert.rejects(async () => launch(ws, o), { name: 'Error', message });
    assert.equal(existsSync(join(ws, 'checker.marker')), false);
    assert.equal(existsSync(join(ws, 'setup.marker')), false);
    assert.equal(existsSync(join(ws, ENDING)), false);
    assert.deepEqual(attemptFiles(ws), []);
    if (name === 'endRun') assert.equal(readFileSync(file, 'utf8'), OPEN_STATE);
    else assert.equal(existsSync(file), false);
  });
}

for (const [name, launch] of [
  ['checkTask', (ws, o, capture) => checkTask(ws, '0001', { ...o, runner: capture({ problem: 'runner stopped' }) })],
  ['startRun', (ws, o, capture) => startRun(ws, ['1'], NO_LIMITS, { ...o, setup: capture({ problem: 'setup stopped' }) })],
  ['endRun', (ws, o, capture) => {
    writeFileSync(join(ws, RUN), OPEN_STATE);
    const record = capture({ problem: 'checker stopped' });
    const checker = (w, n, env, signals) => record(w, n, { env, signals });
    return endRun(ws, loadTeachSchema(ROOT), { ...o, checker });
  }],
]) {
  test(`${name} forwards its signal source and environment to the injected function`, async (t) => {
    const ws = copy();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const signals = new EventEmitter();
    const env = testEnv();
    const o = { ...io(() => T0), signals, env };
    let received;
    await launch(ws, o, (result) => (_ws, _n, options) => { received = options; return result; });
    assert.equal(received?.signals, signals);
    assert.equal(received?.env, env);
  });
}

test('idTimestamp uses the UTC date and whole second for an id', () => {
  assert.equal(idTimestamp(new Date('2026-01-01T18:34:56.789-05:00')), '20260101-233456');
});

const NO_END_ID = 'an end of a certification run did not finish; attempts of the run may be recorded; ./check --cancel removes it';
test('an unfinished end with an array id reports no run id', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const file = join(ws, ENDING);
  const raw = '{"id":["c-20260101-000000"]}';
  writeFileSync(file, raw);
  assert.deepEqual(readRun(ws), { problem: 'an end of a certification run did not finish; attempts of the run may be recorded; ./check --cancel removes it' });
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('cancelRun reports no run id for an unfinished end with an array id and leaves the attempts alone', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const file = join(ws, ENDING);
  writeFileSync(file, '{"id":["c-20260101-000000"]}');
  mkdirSync(join(ws, 'attempts'), { recursive: true });
  writeFileSync(join(ws, 'attempts', 'a-20260101-000000-0001.md'), '---\ncertification: c-20260101-000000\n---\n');
  const o = io();
  assert.equal(cancelRun(ws, o), 0);
  assert.deepEqual(o.lines, { out: ['removed the end of a certification run that did not finish; attempts of the run may be recorded'], err: [] });
  assert.equal(existsSync(file), false);
  assert.deepEqual(filesAndBytes(ws), [['a-20260101-000000-0001.md', '---\ncertification: c-20260101-000000\n---\n']]);
});

test('cancelRun names the state file when an open run has an array id', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const file = join(ws, RUN);
  writeFileSync(file, '{"id":["c-20260101-000000"]}');
  const o = io();
  assert.equal(cancelRun(ws, o), 0);
  assert.deepEqual(o.lines, { out: ['dropped .teach-certify.json; nothing was recorded'], err: [] });
  assert.equal(existsSync(file), false);
  assert.deepEqual(attemptFiles(ws), []);
});

for (const [name, raw] of [
  ['invalid JSON', '{'],
  ['null', 'null'],
  ['a number', '42'],
  ['a list', '["c-20260101-000000"]'],
  ['a map without id', '{}'],
  ['a non-matching text id', '{"id":"x"}'],
  ['a number id', '{"id":42}'],
]) {
  test(`an unfinished end containing ${name} reports no run id`, (t) => {
    const ws = copy();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const file = join(ws, ENDING);
    writeFileSync(file, raw);
    assert.deepEqual(readRun(ws), { problem: NO_END_ID });
    assert.equal(readFileSync(file, 'utf8'), raw);
  });
}

for (const [name, value] of [
  ['no started', {}],
  ['invalid text started', { started: 'not a time' }],
  ['null started', { started: null }],
  ['numeric started', { started: 42 }],
  ['boolean started', { started: true }],
  ['list started', { started: ['2026-01-01T00:00:00.000Z'] }],
  ['map started', { started: {} }],
]) {
  test(`endRun leaves a replacement with a matching id and ${name}`, async (t) => {
    const ws = copy();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const file = join(ws, RUN);
    writeFileSync(file, OPEN_STATE);
    const replacement = JSON.stringify({ id: 'c-20260101-000000', ...value });
    const o = io(() => T0);
    o.checker = () => {
      writeFileSync(file, replacement);
      return { requirements: [], parsed: { passed: [], failed: [], unreached: [] } };
    };
    assert.equal(await endRun(ws, loadTeachSchema(ROOT), o), 2);
    assert.deepEqual(o.lines, { out: [], err: ['teach check: certification run c-20260101-000000 was dropped or replaced while it was being checked; nothing recorded'] });
    assert.equal(readFileSync(file, 'utf8'), replacement);
    assert.equal(existsSync(join(ws, ENDING)), false);
    assert.deepEqual(attemptFiles(ws), []);
  });
}

test('readRun reports invalid JSON in the open state and leaves its bytes alone', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const file = join(ws, RUN);
  writeFileSync(file, '{');
  assert.deepEqual(readRun(ws), { problem: '.teach-certify.json is not a certification run; drop it with ./check --cancel' });
  assert.equal(readFileSync(file, 'utf8'), '{');
});

test('readRun refuses a numeric task entry that would match through string coercion', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const file = join(ws, RUN);
  const raw = OPEN_STATE.replace('["0001"]', '[1000]');
  writeFileSync(file, raw);
  assert.deepEqual(readRun(ws), { problem: '.teach-certify.json is not a certification run; drop it with ./check --cancel' });
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('endRun refuses a missing task lesson before invoking the checker and preserves the open run', async (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const file = join(ws, RUN);
  writeFileSync(file, OPEN_STATE);
  rmSync(join(ws, 'lessons', '0001-files.html'));
  const o = { ...io(() => T0), checker: () => assert.fail('checker started') };
  assert.equal(await endRun(ws, loadTeachSchema(ROOT), o), 2);
  assert.deepEqual(o.lines, { out: [], err: ['teach check: 0001: no lessons/0001-*.html; certification run c-20260101-000000 is still open; end: ./check --certify; drop: ./check --cancel'] });
  assert.equal(readFileSync(file, 'utf8'), OPEN_STATE);
  assert.equal(existsSync(join(ws, ENDING)), false);
  assert.deepEqual(attemptFiles(ws), []);
});

test('certification ids: a second run in the same second gets -2, the two stay two runs, and --cancel of its stopped end removes only its attempts', SHELL_TEST, async () => {
  const ws = copy();
  const schema = loadTeachSchema(ROOT);
  assert.equal(await startRun(ws, ['1'], NO_LIMITS, io(() => T0)), 0);
  assert.equal(await endRun(ws, schema, io(() => T0)), 0);
  const first = filesAndBytes(ws);
  assert.equal(await startRun(ws, ['1'], NO_LIMITS, io(() => T0)), 0);
  const second = readFileSync(join(ws, RUN), 'utf8');
  assert.equal(state(ws).id, 'c-20260101-100000-2');
  assert.equal(await endRun(ws, schema, io(() => T0)), 0);
  const attempts = attemptFiles(ws).map((f) => parseFrontmatter(readFileSync(join(ws, 'attempts', f), 'utf8')).data);
  assert.deepEqual(certificationRuns(attempts).map((r) => r.id), ['c-20260101-100000', 'c-20260101-100000-2']);
  // The second end stopped before it removed the renamed state, as the code leaves it.
  writeFileSync(join(ws, ENDING), second);
  const o = io();
  assert.equal(cancelRun(ws, o), 0);
  assert.deepEqual(o.lines.out, ['removed the end of certification run c-20260101-100000-2 that did not finish and the 1 attempt it wrote; nothing of the run is recorded']);
  assert.deepEqual(filesAndBytes(ws), first);
});

test('certification start: a failing setup leaves another run that a --cancel and --start put in place during it', SHELL_TEST, async () => {
  const ws = copy();
  let other;
  const o = io(() => T0);
  o.setup = async () => {
    assert.equal(cancelRun(ws, io()), 0);
    assert.equal(await startRun(ws, ['2'], NO_LIMITS, io(() => at(1))), 0);
    other = readFileSync(join(ws, RUN), 'utf8');
    return { code: 3 };
  };
  assert.equal(await startRun(ws, ['1'], NO_LIMITS, o), 2);
  assert.equal(existsSync(join(ws, RUN)) && readFileSync(join(ws, RUN), 'utf8'), other);
  assert.deepEqual(o.lines.err, ['teach check: certification run c-20260101-100000 was dropped during its setup; no run started; scopes already reset: none']);
});

test('certification end: a --cancel and --start during the checks leave the other run in place and record nothing', SHELL_TEST, async () => {
  const ws = copy();
  assert.equal(await startRun(ws, ['1'], NO_LIMITS, io(() => T0)), 0);
  const before = attemptFiles(ws);
  let other;
  const o = io(() => at(5));
  o.checker = async (w, t) => {
    if (!other) {
      assert.equal(cancelRun(ws, io()), 0);
      assert.equal(await startRun(ws, ['2'], NO_LIMITS, io(() => at(2))), 0);
      other = readFileSync(join(ws, RUN), 'utf8');
    }
    return checkTask(w, t, { err: () => {}, env: testEnv(), signals: process });
  };
  assert.equal(await endRun(ws, loadTeachSchema(ROOT), o), 2);
  assert.deepEqual(o.lines.err, ['teach check: certification run c-20260101-100000 was dropped or replaced while it was being checked; nothing recorded']);
  assert.equal(readFileSync(join(ws, RUN), 'utf8'), other);
  assert.ok(!existsSync(join(ws, ENDING)));
  assert.deepEqual(attemptFiles(ws), before);
});

test('certification end: another run put at the state path just before the rename is renamed back and nothing is recorded', SHELL_TEST, async (t) => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const ws = copy();
  assert.equal(await startRun(ws, ['1'], NO_LIMITS, io(() => T0)), 0);
  const other = JSON.stringify({ id: 'c-20260101-100200', started: at(2).toISOString(), tasks: ['0002'], minutes: null, pass: null, hints: true }) + '\n';
  const rename = fs.renameSync;
  const restore = () => { fs.renameSync = rename; syncBuiltinESMExports(); };
  t.after(restore);
  // The other run lands after endRun's reread of the state, as the first step of its rename.
  fs.renameSync = (from, to) => {
    if (from === join(ws, RUN) && to === join(ws, ENDING)) { restore(); writeFileSync(from, other); }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  const o = io(() => at(5));
  assert.equal(await endRun(ws, loadTeachSchema(ROOT), o), 2);
  assert.equal(o.lines.err.at(-1), 'teach check: certification run c-20260101-100000 was dropped or replaced while it was being checked; nothing recorded');
  assert.equal(readFileSync(join(ws, RUN), 'utf8'), other);
  assert.ok(!existsSync(join(ws, ENDING)));
  assert.deepEqual(attemptFiles(ws), []);
});

test('certification end: when a third run takes the state path after the rename, the renamed file is left beside it and nothing is recorded', SHELL_TEST, async (t) => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const ws = copy();
  assert.equal(await startRun(ws, ['1'], NO_LIMITS, io(() => T0)), 0);
  const run = (min, task) => JSON.stringify({ id: `c-20260101-10${min}00`, started: at(Number(min)).toISOString(), tasks: [task], minutes: null, pass: null, hints: true }) + '\n';
  const other = run('02', '0002'), third = run('03', '0001');
  const rename = fs.renameSync;
  const restore = () => { fs.renameSync = rename; syncBuiltinESMExports(); };
  t.after(restore);
  // The other run lands before endRun's rename moves it, and the third run at the state path right after.
  fs.renameSync = (from, to) => {
    if (from !== join(ws, RUN) || to !== join(ws, ENDING)) return rename(from, to);
    restore();
    writeFileSync(from, other);
    rename(from, to);
    writeFileSync(from, third);
  };
  syncBuiltinESMExports();
  const o = io(() => at(5));
  assert.equal(await endRun(ws, loadTeachSchema(ROOT), o), 2);
  assert.equal(o.lines.err.at(-1), 'teach check: certification run c-20260101-100000 was dropped or replaced while it was being checked; nothing recorded; .teach-certify.ending.json was left beside .teach-certify.json; ./check --cancel removes it');
  assert.equal(readFileSync(join(ws, RUN), 'utf8'), third);
  assert.equal(readFileSync(join(ws, ENDING), 'utf8'), other);
  assert.deepEqual(attemptFiles(ws), []);
});

test('certification end: a run cancelled and another started in the same second share its id; the end refuses the other by its start time', SHELL_TEST, async () => {
  const ws = copy();
  assert.equal(await startRun(ws, ['1'], NO_LIMITS, io(() => T0)), 0);
  let other;
  const o = io(() => at(5));
  o.checker = async (w, t) => {
    if (!other) {
      assert.equal(cancelRun(ws, io()), 0);
      // The other start runs in the same second as this run's start; its started is half a second later.
      assert.equal(await startRun(ws, ['2'], NO_LIMITS, io(() => new Date(T0.getTime() + 500))), 0);
      other = readFileSync(join(ws, RUN), 'utf8');
      assert.equal(JSON.parse(other).id, 'c-20260101-100000');
    }
    return checkTask(w, t, { err: () => {}, env: testEnv(), signals: process });
  };
  assert.equal(await endRun(ws, loadTeachSchema(ROOT), o), 2);
  assert.deepEqual(o.lines.err, ['teach check: certification run c-20260101-100000 was dropped or replaced while it was being checked; nothing recorded']);
  assert.equal(readFileSync(join(ws, RUN), 'utf8'), other);
  assert.ok(!existsSync(join(ws, ENDING)));
  assert.deepEqual(attemptFiles(ws), []);
});

test('readRun: a run id with a -N suffix is a run', () => {
  const ws = copy();
  writeFileSync(join(ws, RUN), JSON.stringify({ id: 'c-20260101-100000-2', started: null, tasks: ['0001'], minutes: null, pass: null, hints: true }));
  assert.equal(readRun(ws).state?.id, 'c-20260101-100000-2');
});

test('certificationRuns counts the last attempt of each lesson in a run, oldest run first', () => {
  const a = (id, lesson, run, passed, failed = [], unreached = [], date = '2026-01-01') => ({ id, date, lesson, tested: [], passed, failed, unreached, certification: run });
  assert.deepEqual(certificationRuns([a('a-1', '0001-files', 'c-1', ['x'], ['y']), a('a-2', '0001-files', 'c-1', ['x', 'y'], [], [], '2026-01-02')]),
    [{ id: 'c-1', date: '2026-01-02', ok: 2, total: 2, tasks: [{ lesson: '0001-files', ok: 2, total: 2 }] }]);
  assert.deepEqual(certificationRuns([a('a-1', '0001-files', 'c-1', ['x']), a('a-2', '0002-more', 'c-1', [], ['p'], ['q']), a('a-3', '0001-files', 'c-2', [], ['x']),
    { id: 'a-4', date: '2026-01-01', lesson: '0001-files', tested: [], passed: ['x'], failed: [], unreached: [] }]).map((r) => [r.id, r.ok, r.total, r.tasks.length]),
  [['c-1', 1, 3, 2], ['c-2', 0, 1, 1]]);
  assert.deepEqual(certificationRuns([]), []);
});

test('the views after a run: teach next prints the grade line, the progress timeline shows certification 3 of 3, and teach lint is clean', () => {
  const ws = copy();
  assert.equal(check(ws, '--start', '1', '2').status, 0);
  const id = state(ws).id;
  runScript(ws, '0001', 'solution.sh');
  assert.equal(check(ws, '--certify').status, 0);
  assert.equal(nextLine(ws, 'certification:'), `certification: ${id} 3 of 5 (0001 3 of 3, 0002 0 of 2)`);
  const next = teach(ws, 'next').stdout.split('\n');
  assert.equal(next.indexOf(`certification: ${id} 3 of 5 (0001 3 of 3, 0002 0 of 2)`), next.findIndex((l) => l.startsWith('answered:')) + 1);
  const html = progressHtml(progress(ws, { now: new Date() }));
  assert.ok(html.includes('<b>certification 3 of 3</b>'), html);
  assert.ok(html.includes('<b>certification 0 of 2</b>'), html);
  for (const d of ['teach-0001', 'teach-0002']) rmSync(join(ws, d), { recursive: true });
  const vault = fixtureVault();
  assert.deepEqual(lintWorkspace(ws, { workspaceDir: ws, vaultPath: vault, entries: buildManifest(vault).entries, schema: loadSchema(ROOT), teachSchema: loadTeachSchema(ROOT), now: '2026-10-26' }), []);
});

test('readRun: none, a run, and a file that is not a run', () => {
  const ws = copy();
  assert.deepEqual(readRun(ws), {});
  writeFileSync(join(ws, RUN), JSON.stringify({ id: 'c-20260101-100000', started: null, tasks: ['0001'], minutes: null, pass: null, hints: true }));
  assert.deepEqual(readRun(ws).state.tasks, ['0001']);
  for (const bad of [{ id: 'x', started: null, tasks: ['0001'], minutes: null, pass: null, hints: true }, { id: 'c-20260101-100000', started: null, tasks: [], minutes: null, pass: null, hints: true },
    { id: 'c-20260101-100000', started: null, tasks: ['0001'], minutes: 0, pass: null, hints: true }, { id: 'c-20260101-100000', started: null, tasks: ['0001'], minutes: null, pass: null, hints: true, extra: 1 }, []]) {
    writeFileSync(join(ws, RUN), JSON.stringify(bad));
    assert.equal(readRun(ws).problem, '.teach-certify.json is not a certification run; drop it with ./check --cancel', JSON.stringify(bad));
  }
});

// Fix round 1 of the commit 5 review.
const writeState = (ws, patch) => writeFileSync(join(ws, RUN), JSON.stringify({ ...state(ws), ...patch }) + '\n');

test('certification start: a setup that leaves a background process exits 0 and the process stays after --start', async () => {
  const ws = copy();
  writeFileSync(join(ws, 'evidence', '0001', 'setup.sh'), '#!/usr/bin/env bash\nrm -rf teach-0001\nmkdir teach-0001\nsleep 30 >/dev/null 2>&1 &\necho $! > bg.pid\n', { mode: 0o755 });
  const o = io(() => T0);
  assert.equal(await startRun(ws, ['1'], { minutes: null, pass: null, hints: true }, o), 0, o.lines.err.join('\n'));
  const pid = Number(readFileSync(join(ws, 'bg.pid'), 'utf8'));
  try {
    await new Promise((ok) => setTimeout(ok, 300));
    assert.doesNotThrow(() => process.kill(pid, 0), 'the background sleep was stopped');
  } finally { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
});

test('an open run with --no-hints and the mission\'s Hints: always prints no hint line and no hints: line', () => {
  const ws = copy();
  assert.match(readFileSync(join(ws, 'MISSION.md'), 'utf8'), /- Hints: always/);
  assert.equal(check(ws, '--start', '1', '--no-hints').status, 0);
  const r = check(ws, '1');
  assert.equal(r.stdout, [FAILED[0], ...FAILED.slice(2), RUN_LINE(state(ws).id)].join('\n') + '\n');
});

test('the open-run lines print the minutes since started, from the clock passed in and from the CLI\'s clock', () => {
  const s = { id: 'c-20260101-100000', started: T0.toISOString(), tasks: ['0001'], minutes: 60, pass: null, hints: true };
  assert.equal(runLine(s, at(42, 10)), 'certification run c-20260101-100000: 42 minutes of 60; end: ./check --certify; drop: ./check --cancel');
  assert.equal(openLine(s, at(42, 10)), 'certification: open c-20260101-100000, tasks 0001, 42 minutes of 60');
  const ws = copy();
  assert.equal(check(ws, '--start', '1', '--minutes', '60').status, 0);
  writeState(ws, { started: new Date(Date.now() - (42 * 60 + 20) * 1000).toISOString() });
  assert.equal(check(ws, '1').stdout.trimEnd().split('\n').at(-1), RUN_LINE(state(ws).id, ' of 60').replace('0 minutes', '42 minutes'));
  assert.equal(nextLine(ws, 'certification:'), `certification: open ${state(ws).id}, tasks 0001, 42 minutes of 60`);
});

test('with two finished runs, teach next shows the latest', () => {
  const ws = copy();
  assert.equal(check(ws, '--start', '1').status, 0);
  writeState(ws, { id: 'c-20260101-000000' });
  assert.equal(check(ws, '--certify').status, 0);
  assert.equal(check(ws, '--start', '1', '2').status, 0);
  const id = state(ws).id;
  runScript(ws, '0001', 'solution.sh');
  assert.equal(check(ws, '--certify').status, 0);
  assert.equal(nextLine(ws, 'certification:'), `certification: ${id} 3 of 5 (0001 3 of 3, 0002 0 of 2)`);
});

test('the end report gives hints by the mission\'s bullet: with Hints: on request it prints no hint: line', () => {
  const ws = copy();
  editFile(join(ws, 'MISSION.md'), '- Hints: always', '- Hints: on request');
  assert.equal(check(ws, '--start', '1', '2').status, 0);
  const r = check(ws, '--certify');
  assert.equal(r.status, 0);
  const out = r.stdout.split('\n');
  assert.ok(!out.some((l) => l.startsWith('  hint:')), r.stdout);
  assert.deepEqual(out.slice(-4, -1), ['  read: 0002-more.html', 'not reached c-text: The file teach-0002/c.txt holds the word world.', 'hints: ./check --hints 2']);
});

test('certification end: of two ends at the same moment, the one that finds no state to rename exits 2 and records nothing', async () => {
  const ws = copy();
  const schema = loadTeachSchema(ROOT);
  assert.equal(await startRun(ws, ['1', '2'], { minutes: null, pass: null, hints: true }, io(() => T0)), 0);
  const [a, b] = [io(() => at(5)), io(() => at(5))];
  const codes = await Promise.all([endRun(ws, schema, a), endRun(ws, schema, b)]);
  assert.deepEqual([...codes].sort(), [0, 2]);
  const loser = codes[0] === 2 ? a : b;
  assert.deepEqual(loser.lines.err, [
    'check: evidence/0001/check.sh',
    'check: evidence/0002/check.sh',
    'teach check: no certification run is open; start one with ./check --start <N>',
  ]);
  assert.deepEqual(loser.lines.out, []);
  assert.equal(attemptFiles(ws).length, 2);
  assert.ok(!existsSync(join(ws, RUN)) && !existsSync(join(ws, ENDING)));
});

test('certification end: a state with started null is refused, names --cancel and records nothing', () => {
  const ws = copy();
  assert.equal(check(ws, '--start', '1').status, 0);
  writeState(ws, { started: null });
  const r = check(ws, '--certify');
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `teach check: certification run ${state(ws).id} has not started: its start did not finish; ./check --cancel removes it\n`]);
  assert.deepEqual(attemptFiles(ws), []);
  assert.ok(existsSync(join(ws, RUN)));
});

test('R08 run-state update replaces its inode and leaves the old temporary name untouched', async t => {
  const { linkSync } = await import('node:fs');
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const file = join(ws, RUN);
  writeFileSync(file + '.tmp', 'sentinel');
  const o = io(() => T0);
  let initial;
  const result = await startRun(ws, ['1'], { minutes: null, pass: null, hints: true }, {
    ...o, env: testEnv(), setup: async () => {
      initial = readFileSync(file, 'utf8');
      linkSync(file, join(ws, 'initial-state'));
      return { code: 0 };
    },
  });
  assert.equal(result, 0, o.lines.err.join('\n'));
  assert.equal(state(ws).started, '2026-01-01T10:00:00.000Z');
  assert.equal(readFileSync(join(ws, 'initial-state'), 'utf8'), initial);
  assert.equal(readFileSync(file + '.tmp', 'utf8'), 'sentinel');
});

test('readRequirements: null at the top level is refused as a non-object', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeReqs(ws, 'null');
  assert.deepEqual(readRequirements(ws, '0001'), { timeout: 60, requirements: [], problems: ['requirements.json is not a JSON object'] });
  assert.equal(readFileSync(join(ws, 'evidence', '0001', 'requirements.json'), 'utf8'), 'null');
});

test('readRequirements: a null requirement is refused as a non-object', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const raw = '{"version":1,"requirements":[null]}';
  writeReqs(ws, raw);
  assert.deepEqual(readRequirements(ws, '0001'), { timeout: 60, requirements: [], problems: ['requirement 1 is not an object'] });
  assert.equal(readFileSync(join(ws, 'evidence', '0001', 'requirements.json'), 'utf8'), raw);
});

test('readRun: a null state is refused as an invalid run', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const file = join(ws, RUN);
  writeFileSync(file, 'null');
  assert.deepEqual(readRun(ws), { problem: '.teach-certify.json is not a certification run; drop it with ./check --cancel' });
  assert.equal(readFileSync(file, 'utf8'), 'null');
});

test('readRun: a stored pass percentage over 100 is refused', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const file = join(ws, RUN);
  const raw = JSON.stringify({ id: 'c-20260101-100000', started: null, tasks: ['0001'], minutes: null, pass: 101, hints: true });
  writeFileSync(file, raw);
  assert.deepEqual(readRun(ws), { problem: '.teach-certify.json is not a certification run; drop it with ./check --cancel' });
  assert.equal(readFileSync(file, 'utf8'), raw);
});

test('requirements accept optional unique procedure identities', t => {
  const ws = copy(); t.after(() => rmSync(ws, { recursive: true, force: true }));
  const requirements = REQS.map(req => ({ ...req, procedures: ['save-v1'] }));
  writeReqs(ws, { version: 1, requirements });
  assert.deepEqual(readRequirements(ws, '0001').problems, []);
  assert.deepEqual(readRequirements(ws, '0001').requirements, requirements);
  for (const procedures of [['none'], ['Bad'], ['save-v1', 'save-v1'], 'save-v1']) {
    writeReqs(ws, { version: 1, requirements: [{ ...REQS[0], procedures }] });
    const snapshot = () => readdirSync(ws, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name))]);
    const before = snapshot();
    assert.ok(readRequirements(ws, '0001').problems.length);
    assert.deepEqual(snapshot(), before);
  }
});

test('a procedure spanning requirements passes only when all pass in one check run', () => {
  const requirements = [{ id: 'first', records: [], procedures: ['save-v1'] }, { id: 'second', records: [], procedures: ['save-v1'] }];
  for (const parsed of [
    { passed: ['first'], failed: [{ id: 'second', hint: 'try' }], unreached: [] },
    { passed: ['second'], failed: [], unreached: ['first'] },
  ]) assert.deepEqual(checkAttempt(requirements, parsed).procedures, []);
  assert.deepEqual(checkAttempt(requirements, { passed: ['first', 'second'], failed: [], unreached: [] }).procedures, ['save-v1']);
});

test('checking the same results after a procedure definition changes records a fresh digest', { timeout: 10000 }, async t => {
  const { run } = await import('../bin/commands/teach.ts');
  const ws = copy(); t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeReqs(ws, { version: 1, requirements: REQS.map(req => ({ ...req, procedures: ['save-v1'] })) });
  writeFileSync(join(ws, 'PATH.md'), '1. Save | procedures: save-v1 | lesson: 0001-files\n');
  writeChecker(ws, 'echo "ok a-exists"\necho "ok b-exists"\necho "ok b-text"\n');
  const stdout = process.stdout.write, stderr = process.stderr.write;
  process.stdout.write = process.stderr.write = () => true;
  try {
    assert.equal(await run({ _: ['teach', 'check', '1', ws] }), 0);
    const first = readdirSync(join(ws, 'attempts')).filter(name => name.endsWith('.md'));
    writeChecker(ws, '# new definition\necho "ok a-exists"\necho "ok b-exists"\necho "ok b-text"\n');
    assert.equal(await run({ _: ['teach', 'check', '1', ws] }), 0);
    const after = readdirSync(join(ws, 'attempts')).filter(name => name.endsWith('.md'));
    assert.equal(after.length, first.length + 1);
    const digests = after.map(name => parseFrontmatter(readFileSync(join(ws, 'attempts', name), 'utf8')).data.check_digest).filter(Boolean);
    assert.equal(new Set(digests).size, 2);
  } finally { process.stdout.write = stdout; process.stderr.write = stderr; }
});

test('protocol 2 parses diagnostic failures with LF or CRLF and leaves omitted requirements unreached', () => {
  for (const newline of ['\n', '\r\n']) assert.deepEqual(parseChecker(REQS, { code: 1, stdout: ['ok a-exists', 'FAIL b-exists: {"diagnosis":"b.txt is absent","hint":"Create b.txt"}', ''].join(newline) }, 2), {
    passed: ['a-exists'], failed: [{ id: 'b-exists', diagnosis: 'b.txt is absent', hint: 'Create b.txt' }], unreached: ['b-text'],
  });
});

test('protocol 2 rejects malformed result lines and inconsistent exits', () => {
  const failure = 'FAIL a-exists: {"diagnosis":"Missing file","hint":""}';
  for (const stdout of ['FAIL unknown', 'ok', 'OK unknown', 'FAIL a-exists: old hint', 'FAIL a-exists: {',
    ...[{ hint: '' }, { diagnosis: 'x' }, { diagnosis: ' ', hint: '' }, { diagnosis: 'x', hint: '', extra: 1 }, { diagnosis: 3, hint: '' },
      ...['\u0000', '\n', '\r', '\u2028', '\u202e'].flatMap(char => [{ diagnosis: `x${char}`, hint: '' }, { diagnosis: 'x', hint: char }])].map(value => `FAIL a-exists: ${JSON.stringify(value)}`),
    `${failure}\n${failure}`, `${failure}\nok unknown`]) {
    assert.ok(parseChecker(REQS, { code: 1, stdout }, 2).problem, JSON.stringify(stdout));
  }
  for (const [code, stdout] of [[0, failure], [0, ''], [1, 'ok a-exists'], [2, failure]]) assert.ok(parseChecker(REQS, { code, stdout }, 2).problem);
});

test('diagnosis stays visible when hints are withheld and empty hints are omitted', async () => {
  const { reportLines } = await import('../bin/lib/task.ts');
  const requirements = [{ id: 'first', text: 'First requirement', read: 'model' }, { id: 'next', text: 'Next requirement', read: 'example' }];
  const parsed = { passed: [], failed: [{ id: 'first', diagnosis: 'Expected 42; found 13.', hint: 'Multiply by six.' }] };
  for (const ask of [true, false]) assert.deepEqual(reportLines(requirements, parsed, { hints: false, n: 1, ask }), [
    'FAIL first: First requirement', '  diagnosis: Expected 42; found 13.', '  read: model', 'not reached next: Next requirement', ...(ask ? ['hints: ./check --hints 1'] : []),
  ]);
  assert.ok(reportLines(requirements, parsed, { hints: true, n: 1 }).includes('  hint: Multiply by six.'));
  parsed.failed[0].hint = '';
  assert.ok(!reportLines(requirements, parsed, { hints: true, n: 1 }).some(line => line.startsWith('  hint:')));
});

test('checkerVersion 2 selects diagnostic parsing without changing requirements version', async t => {
  const ws = copy(); t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeReqs(ws, { version: 1, checkerVersion: 2, requirements: REQS });
  assert.deepEqual(readRequirements(ws, '0001').problems, []);
  const checked = await checkTask(ws, '0001', { err: () => {}, signals: process, runner: () => ({ code: 1, stdout: 'FAIL a-exists: {"diagnosis":"File absent","hint":"Create it"}\n' }) });
  assert.equal(checked.parsed?.failed[0].diagnosis, 'File absent');
});

test('malformed protocol 2 output changes no workspace names or bytes', async t => {
  const ws = copy(); t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeReqs(ws, { version: 1, checkerVersion: 2, requirements: REQS });
  writeChecker(ws, `echo 'FAIL a-exists: old hint'\nexit 1\n`);
  const snapshot = () => readdirSync(ws, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name))]);
  const before = snapshot();
  const checked = await directCheck(ws, {});
  assert.equal(checked.status, 2);
  assert.equal(checked.stdout, '');
  assert.deepEqual(snapshot(), before);
});

test('format 2 refuses an undeclared old checker without writing workspace files', async t => {
  const ws = copy(); t.after(() => rmSync(ws, { recursive: true, force: true }));
  editFile(join(ws, 'lessons', '0001-files.html'), '<body ', '<body data-lesson-format="2" ');
  const snapshot = () => readdirSync(ws, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name))]);
  const before = snapshot();
  const result = await checkTask(ws, '0001', { err: () => {}, signals: process, runner: () => ({ code: 1, stdout: 'FAIL a-exists: Create it\n' }) });
  assert.match(result.problem ?? '', /CHECKER_OUTPUT_INVALID/);
  assert.deepEqual(snapshot(), before);
});

test('lint requires current captured diagnostic failures covering every requirement and warns for published old checkers', async t => {
  const { createHash } = await import('node:crypto');
  const ws = copy(), vault = fixtureVault();
  t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(vault, { recursive: true, force: true }); });
  const findings = () => rawLintWorkspace(ws, { workspaceDir: ws, vaultPath: vault, entries: buildManifest(vault).entries, schema: loadSchema(ROOT), teachSchema: loadTeachSchema(ROOT), now: '2026-10-26' }).filter(row => row.code === 'TASK_CHECK_DIAGNOSIS' && row.file.includes('0001'));
  assert.equal(findings()[0]?.warning, true);
  editFile(join(ws, 'lessons', '0001-files.html'), '<body ', '<body data-lesson-format="2" ');
  assert.equal(findings()[0]?.warning, false);
  writeReqs(ws, { version: 1, checkerVersion: 2, requirements: REQS });
  assert.equal(findings()[0]?.warning, false);
  const checkerSha256 = createHash('sha256').update(readFileSync(join(ws, 'evidence', '0001', 'check.sh'))).digest('hex');
  const runs = REQS.map(({ id }) => ({ code: 1, stdout: `FAIL ${id}: {"diagnosis":"Expected file content is absent","hint":""}\n` }));
  const evidence = join(ws, 'evidence', '0001', 'checker-failures.json');
  writeFileSync(evidence, JSON.stringify({ checkerSha256, runs }));
  assert.deepEqual(findings(), []);
  for (const doc of [{ checkerSha256: '0'.repeat(64), runs }, { checkerSha256, runs: runs.slice(1) }, { checkerSha256, runs: [{ code: 1, stdout: 'FAIL a-exists: old hint' }] }]) {
    writeFileSync(evidence, JSON.stringify(doc));
    assert.equal(findings()[0]?.warning, false);
  }
});

test('check --no-hints prints diagnosis and records no hint disclosure', { timeout: 10000 }, async t => {
  const ws = copy(); t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeReqs(ws, { version: 1, checkerVersion: 2, requirements: REQS });
  writeChecker(ws, `echo 'FAIL a-exists: {"diagnosis":"File absent","hint":"Create it"}'\nexit 1\n`);
  const result = await directCheck(ws, { 'no-hints': true });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /  diagnosis: File absent/);
  assert.doesNotMatch(result.stdout, /  hint: Create it/);
});

test('machine check emits protocol results without recording an attempt', { timeout: 10000 }, async t => {
  const ws = copy(); t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeReqs(ws, { version: 1, checkerVersion: 2, requirements: REQS });
  writeChecker(ws, `echo 'FAIL a-exists: {"diagnosis":"File absent","hint":"Create it"}'\nexit 1\n`);
  const snapshot = () => readdirSync(ws, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name))]);
  const before = snapshot();
  const result = await directCheck(ws, { machine: true });
  assert.equal(result.stdout, 'FAIL a-exists: {"diagnosis":"File absent","hint":"Create it"}\n');
  assert.equal(result.status, 1);
  assert.deepEqual(snapshot(), before);
});

function directCheck(ws, flags) {
  const result = runCheck(ws, [...Object.keys(flags).map(flag => `--${flag}`), '1']);
  assert.ifError(result.error);
  return result;
}

test('certification grading retains diagnosis while holding hints back', async t => {
  const ws = copy(); t.after(() => rmSync(ws, { recursive: true, force: true }));
  const output = io(() => T0);
  assert.equal(await startRun(ws, ['1'], { minutes: null, pass: null, hints: false }, { ...output, setup: () => ({ code: 0 }) }), 0);
  output.lines.out.length = 0;
  const checker = () => ({ requirements: REQS, parsed: { passed: [], failed: [{ id: 'a-exists', diagnosis: 'File absent', hint: 'Create it' }], unreached: ['b-exists', 'b-text'] } });
  assert.equal(await endRun(ws, loadTeachSchema(ROOT), { ...output, checker }), 0);
  assert.ok(output.lines.out.includes('  diagnosis: File absent'));
  assert.ok(!output.lines.out.some(line => /hint:|hints:/.test(line)));
});

test('draft checker diagnosis evidence is required outside checked-task shapes', t => {
  const ws = copy(), vault = fixtureVault();
  t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(vault, { recursive: true, force: true }); });
  mkdirSync(join(ws, 'drafts'), { recursive: true });
  const html = readFileSync(join(ws, 'lessons', '0001-files.html'), 'utf8').replace('data-shape="project"', 'data-shape="concept"');
  writeFileSync(join(ws, 'drafts', '0001-files.html'), html);
  const findings = rawLintWorkspace(ws, { workspaceDir: ws, vaultPath: vault, entries: buildManifest(vault).entries, schema: loadSchema(ROOT), teachSchema: loadTeachSchema(ROOT) });
  assert.ok(findings.some(row => row.code === 'TASK_CHECK_DIAGNOSIS' && !row.warning));
});
