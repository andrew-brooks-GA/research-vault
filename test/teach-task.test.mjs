// Issue 79: a checked task's requirements file, its checker's output and `teach check` (commit 2: D3, D4 without
// recording). Every checker a test here starts runs in a temp copy of test/fixtures/teach-task, and every test leaves
// no process of the group it started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRequirements } from '../bin/lib/task-requirements.ts';
import { parseChecker, checkTask, runChecker } from '../bin/lib/task.ts';
import { idTimestamp, teachIndex, progress, workspaceKey, attemptOrder } from '../bin/lib/teach.ts';
import { progressHtml } from '../bin/lib/teach-pages.ts';
import { parseFrontmatter } from '../bin/lib/frontmatter.ts';
import { lintWorkspace } from '../bin/lib/lesson.ts';
import { loadSchema, loadTeachSchema } from '../bin/lib/schema.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { fixtureVault, testEnv } from './helpers.mjs';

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
  assert.ok(bare.stderr.includes('check [--dry-run] [--hints] <N> [workspace]'));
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

test('teach check announces the checker before it starts and before the report', SHELL_TEST, () => {
  for (const flags of [[], ['--dry-run'], ['--hints']]) {
    const ws = copy();
    markCheckerStart(ws, '0001');
    const expected = CHECK_LINE() + ['started 0001', ...FAILED].join('\n') + '\n';
    assert.deepEqual(checkOrder(ws, ...flags, '1'), [1, expected], flags[0] ?? 'plain check');
  }
});

// Certification was removed after 0.17.2. A course can still hold what it wrote.
for (const name of ['.teach-certify.json', '.teach-certify.ending.json']) {
  test(`a leftover ${name} changes nothing: teach check records as usual, teach next is silent and the file stays`, SHELL_TEST, (t) => {
    const ws = copy();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const raw = '{"id":"c-20260101-000000","started":"2026-01-01T00:00:00.000Z","tasks":["0001"],"minutes":60,"pass":null,"hints":false}\n';
    writeFileSync(join(ws, name), raw);
    const r = check(ws, '--hints', '1');
    assert.deepEqual([r.status, r.stdout, r.stderr], [1, FAILED.join('\n') + '\n', CHECK_LINE()]);
    assert.equal(attemptFiles(ws).length, 1);
    const next = teach(ws, 'next');
    assert.equal(next.status, 0, next.stderr);
    assert.doesNotMatch(next.stdout, /certif/);
    assert.equal(readFileSync(join(ws, name), 'utf8'), raw);
  });
}

test('stored certification attempts lint clean, stay as they are and read as ordinary checks with no combined grade', (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const files = {
    'attempts/a-20260101-100000-0001.md': '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-files\ntotal: 3\nwrong: []\nrecords: []\npassed: [a-exists, b-exists, b-text]\nfailed: []\nunreached: []\ntested: [0001-files]\ncertification: c-20260101-100000\n---\n',
    'attempts/a-20260101-100000-0002.md': '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0002-more\ntotal: 2\nwrong: [0, 1]\nrecords: []\npassed: []\nfailed: [c-exists]\nunreached: [c-text]\ntested: []\ncertification: c-20260101-100000\n---\n',
  };
  for (const [rel, text] of Object.entries(files)) write(ws, rel, text);
  const next = teach(ws, 'next').stdout;
  assert.ok(next.includes('| 0001-files | understanding | 2026-01-01 | 0001-files | ok on 2026-01-01 |'), next);
  const shown = teach(ws, 'progress').stdout;
  assert.ok(shown.includes('ok a-exists, b-exists, b-text on 2026-01-01') && shown.includes('failed c-exists; not reached c-text on 2026-01-01'), shown);
  const html = progressHtml(progress(ws, { now: new Date() }));
  assert.ok(html.includes('<b>failed c-exists; not reached c-text</b>'), html);
  for (const view of [next, shown, html]) assert.doesNotMatch(view, /certif|3 of 5/);
  const vault = fixtureVault();
  assert.deepEqual(lintWorkspace(ws, { workspaceDir: ws, vaultPath: vault, entries: buildManifest(vault).entries, schema: loadSchema(ROOT), teachSchema: loadTeachSchema(ROOT), now: '2026-10-26' }), []);
  for (const [rel, text] of Object.entries(files)) assert.equal(readFileSync(join(ws, rel), 'utf8'), text, rel);
});

for (const [name, launch] of [
  ['runChecker', (ws) => runChecker(ws, '0001', { timeoutMs: 3000, env: testEnv() })],
  ['checkTask', (ws) => checkTask(ws, '0001', { err: () => {}, env: testEnv() })],
]) {
  test(`${name} refuses a missing signal source before starting a script`, { ...SHELL_TEST, timeout: 10000 }, async (t) => {
    const ws = copy();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    writeChecker(ws, 'echo started > checker.marker\n');
    await assert.rejects(async () => launch(ws), { name: 'Error', message: `${name}: expected a signal source` });
    assert.equal(existsSync(join(ws, 'checker.marker')), false);
    assert.deepEqual(attemptFiles(ws), []);
  });
}

test('checkTask forwards its signal source and environment to the injected function', async (t) => {
  const ws = copy();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const signals = new EventEmitter();
  const env = testEnv();
  let received;
  await checkTask(ws, '0001', { err: () => {}, signals, env, runner: (_ws, _n, options) => { received = options; return { problem: 'runner stopped' }; } });
  assert.equal(received?.signals, signals);
  assert.equal(received?.env, env);
});

test('idTimestamp uses the UTC date and whole second for an id', () => {
  assert.equal(idTimestamp(new Date('2026-01-01T18:34:56.789-05:00')), '20260101-233456');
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
