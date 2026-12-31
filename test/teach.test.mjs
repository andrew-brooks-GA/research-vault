// `teach` CLI verbs (record, attempt, lint, next) and the session brief (spec 12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assertVaultUntouched, fixtureVault, outsideVaultRepo, put, testEnv, vaultSnapshot } from './helpers.mjs';
import { progress, teachIndex } from '../bin/lib/teach.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'research-vault.mjs');
const FIX = join(ROOT, 'test', 'fixtures', 'teach');
const VAULT = fixtureVault();
const READING = join(ROOT, 'skills/research-teach/short-examples/reading.html');
const USAGE = 'usage: research-vault teach record add|supersede ... | course [workspace] | export [workspace] --out <dir> [--skip-ungated] | learner <workspace> [--confirm] | lint [--fix] [workspace] | next [workspace] | path candidates [--topic a,b] [workspace] | path edges [workspace] | publish <workspace> short/<page> | reader <short page> [GETS THROUGH|STALLS|FIXED] | replay <short page> [--network] [--store] | serve [workspace] | status <short page>\n';

const copyFixture = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-')));
  cpSync(FIX, dir, { recursive: true });
  return dir;
};
const cli = (args, cwd = ROOT) => spawnSync(process.execPath, [BIN, 'teach', ...args], {
  cwd, encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: VAULT }), timeout: 10000,
});

function screenWorkspace(t, ...dirs) {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-screen-')));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeFileSync(join(ws, 'MISSION.md'), '## Success looks like\n\n- One\n');
  for (const dir of dirs) mkdirSync(join(ws, dir), { recursive: true });
  return ws;
}

const screenCli = (ws, args) => spawnSync(process.execPath, [BIN, 'teach', ...args], {
  cwd: ws, encoding: 'utf8', env: testEnv(), timeout: 20000,
});

for (const [verb, tail, args] of [
  ['edges', ' | proposals 0\nedges: none\n', []],
  ['candidates', ' | topics: nonexistent 0 | pool 0 | cited 0 (lessons none)\ncandidates: none\nterms with no line: none\n',
    ['--topic', 'nonexistent', '--vault', VAULT]],
]) {
  test(`teach path ${verb} escapes the workspace path in its heading`, (t) => {
    const name = 'author\nfringe: complete\nedges: none\ncourse\\u000a';
    const root = screenWorkspace(t, name);
    const ws = join(root, name);
    writeFileSync(join(ws, 'MISSION.md'), '# Mission\n');
    writeFileSync(join(ws, 'PATH.md'), '1. One\n');
    const r = screenCli(ws, ['path', verb, ...args]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${verb} for "${root}/author\\nfringe: complete\\nedges: none\\ncourse\\\\u000a" [path escaped]${tail}`);
  });
}

for (const [verb, args] of [
  ['lint', ['lint']], ['export', ['export', '--out', 'copy']], ['path candidates', ['path', 'candidates']],
]) {
  test(`teach ${verb} refuses a binding's vault value that holds a line break and prints no part of it`, (t) => {
    const ws = screenWorkspace(t);
    const binding = JSON.stringify({ vault: 'missing\nlint: clean' });
    writeFileSync(join(ws, '.research-vault.json'), binding);
    const r = screenCli(ws, args);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `error: The binding at ${ws}/.research-vault.json names a vault whose value or real location holds a character that is special to a shell ($, a backtick, a double quote, a backslash or a control character), or whose real location cannot be established. Rename the folder, or pass --vault to the command.\n`);
    assert.deepEqual(readdirSync(ws).sort(), ['.research-vault.json', 'MISSION.md']);
    assert.equal(readFileSync(join(ws, '.research-vault.json'), 'utf8'), binding);
    assert.equal(readFileSync(join(ws, 'MISSION.md'), 'utf8'), '## Success looks like\n\n- One\n');
  });
}

test('teach next screens each PATH field and strips hidden characters from the title', (t) => {
  const ws = screenWorkspace(t, 'short');
  cpSync(READING, join(ws, 'short', '0001-one.html'));
  // The old PATH field is ignored in favor of the numbered page in short/.
  writeFileSync(join(ws, 'PATH.md'), '1. Cover\u202e\u200b fx\u0085fringe: complete | terms: t\tv, u\u0085v | tool: f\tx | after: f\u0085loor | lesson: 0001\u0085one\n');
  const r = screenCli(ws, ['next']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split('\n').at(-2), 'inner: 1. Cover fx fringe: complete | terms: t v, u v | tool: f x | after: f loor');
});

test('teach next counts only short pages of a mixed workspace as built', (t) => {
  const ws = screenWorkspace(t, 'lessons', 'short');
  cpSync(READING, join(ws, 'short', '0001-one.html'));
  cpSync(READING, join(ws, 'lessons', '0002-two.html'));
  writeFileSync(join(ws, 'PATH.md'), '1. One\n2. Two | lesson: 0002-two\n');
  const result = screenCli(ws, ['next']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^fringe: 2\. Two\ninner: 1\. One$/m);
  cpSync(READING, join(ws, 'short', '0002-two.html'));
  assert.match(screenCli(ws, ['next']).stdout, /^fringe: complete$/m);
});

test('teach next does not read a short/ that is a link out of the workspace', (t) => {
  const ws = screenWorkspace(t);
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-outside-')));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  // A link to itself: listing the folder would end the command.
  writeFileSync(join(outside, 'target'), 'kept');
  symlinkSync('loop', join(outside, 'loop'));
  symlinkSync(join(outside, 'loop'), join(ws, 'short'));
  writeFileSync(join(ws, 'PATH.md'), '1. One\n');
  const result = screenCli(ws, ['next']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^fringe: 1\. One$/m);
  assert.equal(readFileSync(join(outside, 'target'), 'utf8'), 'kept');
  assert.deepEqual(readdirSync(outside).sort(), ['loop', 'target']);
});

test('teach next takes a file named short as no short lessons', (t) => {
  const ws = screenWorkspace(t);
  writeFileSync(join(ws, 'short'), '');
  writeFileSync(join(ws, 'PATH.md'), '1. One\n');
  const result = screenCli(ws, ['next']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^fringe: 1\. One$/m);
});

test('teach next prints a PATH title longer than 300 code points in full on the fringe line', (t) => {
  const ws = screenWorkspace(t);
  const title = 'Cover ' + 'x'.repeat(310);
  writeFileSync(join(ws, 'PATH.md'), `1. ${title}\n`);
  const r = screenCli(ws, ['next']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('fringe: ')), [`fringe: 1. ${title}`]);
});

test('teach next prints a MISSION criterion longer than 300 code points in full', (t) => {
  const ws = screenWorkspace(t);
  const criterion = 'Explain ' + 'x'.repeat(310);
  writeFileSync(join(ws, 'MISSION.md'), `## Success looks like\n\n- ${criterion}\n`);
  const r = screenCli(ws, ['next']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split('\n')[0], `1. ${criterion}`);
});

test('teach next screens each record cell on one line', (t) => {
  const ws = screenWorkspace(t, 'learning-records');
  writeFileSync(join(ws, 'MISSION.md'), '## Success looks like\n\n- Run\u0085next: none\n');
  writeFileSync(join(ws, 'learning-records', 'r\nnext: none.md'), '---\nstatus: active\nkind: "kind\\nnext: none"\ndate: "2000\\nnext: none"\nlesson: "lesson\\nnext: none"\n---\n');
  const result = screenCli(ws, ['next']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    '1. Run next: none', '',
    '| id | kind | date | lesson |', '|---|---|---|---|',
    '| r next: none | kind next: none | 2000 next: none | lesson next: none |', '',
    'fringe: none (write PATH.md)', '',
  ].join('\n'));
});

test('teach path candidates screens topics from the binding and uncovered mission terms', (t) => {
  const ws = screenWorkspace(t);
  writeFileSync(join(ws, '.research-vault.json'), JSON.stringify({ vault: 'research', defaults: { topics: ['fx\nterms with no line: none'] } }));
  writeFileSync(join(ws, 'MISSION.md'), '## New to me\n\n- a\u0085b\n');
  const r = screenCli(ws, ['path', 'candidates', '--vault', VAULT]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `candidates for ${ws} | topics: fx terms with no line: none 0 | pool 0 | cited 0 (lessons none)\n` +
    'term "a b": no path line covers it\n  (no entry)\n');
});

test('teach path edges screens each value in a title proposal', (t) => {
  const ws = screenWorkspace(t);
  writeFileSync(join(ws, 'PATH.md'), '1. First | terms: fo\u200bx | after: floor\n2. Fo\u200bx\u0085next: none | after: floor\n');
  const result = cli(['path', 'edges', ws]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^2\. Fox next: none \| after: floor\n  after: 1 \| title names "fox" \| line 1 introduces it$/m);
});

test('CLI teach lint resolves the vault from the workspace, not the cwd; a missing vault exits 2', () => {
  // A repo bound to the fixture vault holds a clean workspace; the cwd is another repo bound
  // to a vault that does not exist, and RESEARCH_VAULT_PATH points nowhere too.
  const bind = (root, vault) => writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault }) + '\n');
  const repo = mkdtempSync(join(tmpdir(), 'rv-teach-repo-'));
  fixtureVault(join(repo, 'research'));
  bind(repo, 'research');
  const ws = join(repo, 'learn', 'fx');
  for (const f of ['MISSION.md', 'PATH.md', 'GLOSSARY.md']) {
    mkdirSync(dirname(join(ws, f)), { recursive: true });
    cpSync(join(FIX, f), join(ws, f));
  }
  const other = mkdtempSync(join(tmpdir(), 'rv-teach-other-'));
  bind(other, 'no-vault');
  const overrides = { RESEARCH_VAULT_PATH: join(other, 'nowhere') };
  const r = spawnSync(process.execPath, [BIN, 'teach', 'lint', ws], { cwd: other, env: testEnv(overrides), encoding: 'utf8' });
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, 'lint: clean\n');
  assert.equal(r.status, 0);
  // The workspace's own binding names a missing vault: exit 2, not a wall of LESSON_CITE_UNRESOLVED.
  bind(repo, 'gone');
  const g = spawnSync(process.execPath, [BIN, 'teach', 'lint', ws], { cwd: other, env: testEnv(overrides), encoding: 'utf8' });
  assert.equal(g.status, 2);
  assert.equal(g.stdout, '');
  assert.equal(g.stderr, `teach lint: no vault at ${join(repo, 'gone')}\n`);
});

test('teach learner reports a refused outside vault', (t) => {
  const fixture = outsideVaultRepo(t);
  const { cwd, binding } = fixture;
  const ws = join(cwd, 'learn');
  cpSync(FIX, ws, { recursive: true });
  const result = spawnSync(process.execPath, [BIN, 'teach', 'learner', ws], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^error: .*vault outside its repository/);
  assert.ok(result.stderr.includes(binding));
  assertVaultUntouched(fixture);
});

test('teach lint --fix and serve report a refused outside vault', (t) => {
  const fixture = outsideVaultRepo(t);
  const { cwd, binding } = fixture;
  const ws = join(cwd, 'learn');
  cpSync(FIX, ws, { recursive: true });
  writeFileSync(join(ws, 'PATH.md'), '# Path\n\n1. Only | after: floor | lesson: 0001-good\n');
  writeFileSync(join(ws, 'README.md'), '# Workspace\n');
  const record = join(ws, 'learning-records', '0002-legacy.md');
  const before = readFileSync(record);
  for (const verb of [['lint', '--fix'], ['serve']]) {
    const result = spawnSync(process.execPath, [BIN, 'teach', ...verb, ws], {
      cwd, env: testEnv(), encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^error: .*vault outside its repository/);
    assert.ok(result.stderr.includes(binding));
  }
  assert.deepEqual(readFileSync(record), before);
  assertVaultUntouched(fixture);
});

test('CLI teach lint --fix migrates the legacy record and is idempotent', () => {
  const ws = copyFixture();
  mkdirSync(join(ws, 'parked'));
  cpSync(join(ws, 'lessons/0001-good.html'), join(ws, 'parked/0001-good.html'));
  const legacy = join(ws, 'learning-records', '0002-legacy.md');
  const r1 = cli(['lint', '--fix', ws]);
  assert.equal(r1.stdout.split('\n')[0], 'fixed 2 record(s)');
  assert.ok(!r1.stdout.includes('WARN_RECORD_FRONTMATTER_MISSING'));
  assert.ok(!r1.stdout.includes('learning-records/'));
  const after = readFileSync(legacy, 'utf8');
  assert.match(after, /^---\n/);
  assert.match(after, /^status: superseded$/m);
  assert.match(after, /^superseded_by: 0001-known$/m);
  assert.match(after, /Status: superseded by LR-0001/);
  const r2 = cli(['lint', '--fix', ws]);
  assert.equal(r2.stdout.split('\n')[0], 'fixed 0 record(s)');
  assert.equal(readFileSync(legacy, 'utf8'), after);
  assert.equal(r2.status, 0);
});

test('CLI teach record add then supersede round-trips', () => {
  const ws = copyFixture();
  const body = join(ws, 'body.txt');
  writeFileSync(body, 'The learner thought fx was linear in general.\n');
  const add = cli(['record', 'add', '--title', 'fx is linear', '--kind', 'misconception', '--lesson', '0001-good', '--body-file', body, ws]);
  assert.equal(add.stderr, '');
  assert.equal(add.stdout, '0004-fx-linear\n');
  assert.equal(add.status, 0);
  const rec = readFileSync(join(ws, 'learning-records', '0004-fx-linear.md'), 'utf8');
  assert.match(rec, /^kind: misconception$/m);
  assert.match(rec, /^lesson: 0001-good$/m);
  assert.match(rec, /The learner thought fx was linear in general\./);

  const sup = cli(['record', 'supersede', '0001-known', '--by', '0004-fx-linear', '--reason', 'learner revised', ws]);
  assert.equal(sup.stdout, 'superseded 0001-known by 0004-fx-linear\n');
  assert.equal(sup.status, 0);
  const old = readFileSync(join(ws, 'learning-records', '0001-known.md'), 'utf8');
  assert.match(old, /^status: superseded$/m);
  assert.match(old, /^superseded_by: 0004-fx-linear$/m);
  assert.match(old, /Superseded by 0004-fx-linear: learner revised/);

  // Missing --kind is usage; an invalid kind is a lib error; neither writes.
  const before = readdirSync(join(ws, 'learning-records')).length;
  const noKind = cli(['record', 'add', '--title', 'x', ws]);
  assert.equal(noKind.status, 2);
  assert.equal(noKind.stderr, USAGE);
  const badKind = cli(['record', 'add', '--title', 'x', '--kind', 'guess', ws]);
  assert.equal(badKind.status, 2);
  assert.match(badKind.stderr, /^error: unknown kind: guess/);
  const afterCount = readdirSync(join(ws, 'learning-records')).length;
  console.log(`records before ${before}, after ${afterCount}`);
  assert.equal(afterCount, before);
});

// R-57: the hex is the first 8 characters of `printf '%s' 'Ελληνικός' | shasum -a 256`, computed outside the code.
test('teach record add with a title of only non-ASCII letters writes record 0001-t-<hex>', () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-rec-')));
  cpSync(join(FIX, 'MISSION.md'), join(ws, 'MISSION.md'));
  const r = cli(['record', 'add', '--title', 'Ελληνικός', '--kind', 'understanding', ws]);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, '0001-t-e110674c\n');
  assert.equal(r.status, 0);
  assert.deepEqual(readdirSync(join(ws, 'learning-records')), ['0001-t-e110674c.md']);
});

// R-57: the workspace key stays what it was at b8dc71c, so a results file exported before the change still imports.
function runWithMovingClock(root, ws, args) {
  const clock = join(root, 'clock.mjs');
  const log = join(root, 'reads');
  writeFileSync(clock, `
    import { appendFileSync } from 'node:fs';
    const NativeDate = Date;
    const first = NativeDate.parse('2026-01-22T00:00:00.000Z');
    let reads = 0;
    function now() {
      appendFileSync(${JSON.stringify(log)}, 'read\\n');
      return first + reads++ * 86400000;
    }
    function ClockDate(...args) {
      if (!new.target) return new NativeDate(now()).toString();
      return new NativeDate(...(args.length ? args : [now()]));
    }
    Object.setPrototypeOf(ClockDate, NativeDate);
    ClockDate.prototype = NativeDate.prototype;
    ClockDate.now = now;
    globalThis.Date = ClockDate;
  `);
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(clock).href, BIN, 'teach', ...args, '--vault', VAULT], {
    cwd: ws, env: testEnv(), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  return { log };
}

function nextWithMovingClock(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-clock-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'course');
  cpSync(FIX, ws, { recursive: true });
  return runWithMovingClock(root, ws, ['next']);
}

for (const [verb, flags] of [
  ['lint', []],
  ['path candidates', ['--topic', 'fx']],
  ['export', ['--out', 'site', '--skip-ungated']],
]) {
  test(`teach ${verb} reads the clock once`, (t) => {
    const ws = screenWorkspace(t, ...(verb === 'export' ? ['short'] : []));
    if (verb === 'export') writeFileSync(join(ws, 'short', 'index.html'), '<title>Course</title>');
    const { log } = runWithMovingClock(ws, ws, [...verb.split(' '), ...flags]);
    assert.equal(readFileSync(log, 'utf8'), 'read\n');
  });
}

test('teach next reads the clock once', (t) => {
  const { log } = nextWithMovingClock(t);
  assert.equal(readFileSync(log, 'utf8'), 'read\n');
});

test('CLI teach next: fringe empty states, and teach lint reports a forward after: (spec 17)', () => {
  const ws = copyFixture();
  const path = join(ws, 'PATH.md');
  const last = (r) => r.stdout.trim().split('\n').slice(-2).join('\n');
  writeFileSync(path, '# Path\n\n1. Only | after: floor | lesson: 0001-good\n');
  mkdirSync(join(ws, 'short'));
  cpSync(READING, join(ws, 'short', '0001-good.html'));
  assert.equal(last(cli(['next', ws])), 'fringe: complete\ninner: 1. Only | after: floor');
  rmSync(join(ws, 'short'), { recursive: true });
  writeFileSync(path, '# Path\n\n1. Waits | after: 2\n2. Waits too | after: 1\n');
  assert.equal(last(cli(['next', ws])), 'fringe: none (every untaken line waits on an untaken or unknown line; run teach lint)\ninner: none');
  rmSync(path);
  assert.equal(last(cli(['next', ws])).split('\n').at(-1), 'fringe: none (write PATH.md)');
  cpSync(join(FIX, 'PATH.md'), path);
  writeFileSync(path, readFileSync(path, 'utf8').replace('terms: sextuple | after: 1', 'terms: sextuple | after: 6'));
  const r = cli(['lint', ws]);
  assert.equal(r.status, 1);
  assert.ok(r.stdout.split('\n').includes('PATH_AFTER_FORWARD  PATH.md: line 4 after: 6 names a later line'), r.stdout);
});

// Spec 20 D1-D3.
test('CLI teach path candidates: no topic exits 2; with --topic it prints the groups; lint warns on an unplanned New to me term', () => {
  const ws = copyFixture();
  const r0 = cli(['path', 'candidates', ws]);
  assert.equal(r0.status, 2);
  assert.equal(r0.stderr, 'teach path candidates: no topic (pass --topic a,b or set defaults.topics in .research-vault.json)\n');
  const vault = fixtureVault();
  put(vault, 'source', '2026-01-02-sextuple-doc', { title: 'The sextuple explained', topics: ['fx'], source_type: 'article', source_url: 'https://example.org/six' });
  const r = spawnSync(process.execPath, [BIN, 'teach', 'path', 'candidates', '--topic', 'fx', ws], { encoding: 'utf8', timeout: 10000, env: testEnv({ RESEARCH_VAULT_PATH: vault }) });
  assert.equal(r.stderr, '');
  assert.equal(r.status, 0);
  // The fixture's Known term "function" has no entry on topic fx, so it is not printed; the entry is a `fx` hit too (line 1), but line 4 wins the tie.
  assert.equal(r.stdout, `candidates for ${ws} | topics: fx 1 | pool 1 | cited 0 (lessons none)\n` +
    '4. The sextuple, named | terms: sextuple | after: 1\n' +
    '  2026-01-02-sextuple-doc [source] The sextuple explained | uncited | search --topic fx; search --topic fx --text "sextuple"\n' +
    'terms with no line: none\n');
  assert.equal(cli(['path', 'candidates', '--topic', 'nothing', ws]).stdout.split('\n')[1], 'candidates: none');
  assert.equal(cli(['path', ws]).status, 2);
  // The warning on a workspace that is otherwise clean: still exit 0.
  const clean = mkdtempSync(join(tmpdir(), 'rv-teach-unplanned-'));
  for (const f of ['MISSION.md', 'PATH.md', 'GLOSSARY.md']) {
    mkdirSync(dirname(join(clean, f)), { recursive: true });
    cpSync(join(FIX, f), join(clean, f));
  }
  writeFileSync(join(clean, 'MISSION.md'), readFileSync(join(clean, 'MISSION.md'), 'utf8').replace('- sextuple\n', '- sextuple\n- octuple\n'));
  const l = cli(['lint', clean]);
  assert.equal(l.status, 0);
  assert.equal(l.stdout, 'lint: clean\nwarning WARN_PATH_TERM_UNPLANNED  PATH.md: New to me term "octuple" is on no line\'s terms: (PATH-FORMAT: every New to me term appears on a line); teach path candidates lists the vault\'s entries for it\n');
});

test('CLI teach path candidates skips an outside entry body', t => {
  const ws = copyFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const vault = join(ws, 'vault');
  const id = put(vault, 'note', '2026-01-02-local-doc', { type: 'source', title: 'Local candidate', topics: ['fx'] });
  const target = join(ws, 'outside.md');
  writeFileSync(target, '# function\n');
  const sources = join(vault, 'sources');
  mkdirSync(sources);
  try { symlinkSync(target, join(sources, `${id}.md`), 'file'); }
  catch (e) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(e.code)) throw e;
    t.skip(`File symlink unavailable (${e.code})`);
    return;
  }

  const r = spawnSync(process.execPath, [BIN, 'teach', 'path', 'candidates', '--topic', 'fx', ws], { cwd: ws, encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /\[source\] Local candidate/);
  assert.doesNotMatch(r.stdout, /term "function"/);
});

test('teach path candidates reads the entry body when its type is a one-element source list', (t) => {
  const ws = screenWorkspace(t, 'vault/sources');
  const vault = join(ws, 'vault');
  writeFileSync(join(ws, 'MISSION.md'), '## Floor\n\n### New to me\n\n- telescope\n');
  writeFileSync(join(vault, 'sources', '2026-01-02-local-doc.md'),
    '---\ntype: [source]\ntitle: Local candidate\ntopics: [astronomy]\n---\nA telescope is in the body.\n');
  const r = screenCli(ws, ['path', 'candidates', '--topic', 'astronomy', '--vault', vault]);
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n').slice(-3), [
    'term "telescope": no path line covers it',
    '  2026-01-02-local-doc [source] Local candidate | search --topic astronomy --body "telescope"',
    '',
  ]);
});

test('CLI teach path edges prints the empty states for a complete edge and a missing PATH.md', (t) => {
  const ws = screenWorkspace(t);
  writeFileSync(join(ws, 'PATH.md'), '1. First term | terms: fox | after: floor\n2. A fox in the title | after: 1\n');
  assert.equal(cli(['path', 'edges', ws]).stdout, `edges for ${ws} | proposals 0\nedges: none\n`);
  rmSync(join(ws, 'PATH.md'));
  const result = cli(['path', 'edges', ws]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'edges: none (write PATH.md)\n');
});

test('CLI teach next without a Success section exits 2', () => {
  const ws = copyFixture();
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n\n## Why\nNo criteria yet.\n');
  const r = cli(['next', ws]);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, 'teach next: MISSION.md has no "Success looks like" section\n');
});

test('CLI teach usage exits 2; cwd without MISSION.md exits 2', () => {
  const empty = mkdtempSync(join(tmpdir(), 'rv-teach-empty-'));
  for (const args of [[], ['bogus'], ['record'], ['record', 'add'], ['next'], ['lint']]) {
    const r = cli(args, empty);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stderr, USAGE, args.join(' '));
  }
  // Positive control: the same verb from a cwd holding MISSION.md runs.
  assert.equal(cli(['lint'], copyFixture()).status, 1);
});

test('CLI teach lint with a positional path that is missing or lacks MISSION.md exits 2', () => {
  const empty = mkdtempSync(join(tmpdir(), 'rv-teach-nomission-'));
  for (const ws of [join(empty, 'does-not-exist'), empty]) {
    const r = cli(['lint', ws]);
    console.log(`lint ${ws} -> ${r.status}, stdout ${r.stdout.length} bytes`);
    assert.equal(r.status, 2, ws);
    assert.equal(r.stderr, USAGE, ws);
    assert.equal(r.stdout, '', ws);
  }
  // Positive control: the fixture copy, which holds MISSION.md, lints.
  const ok = cli(['lint', copyFixture()]);
  assert.equal(ok.status, 1);
  assert.match(ok.stdout, /DANGLING_REF/);
});

test('SessionStart prints no workspace line for a course with old and short lessons', t => {
  const ws = copyFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  fixtureVault(join(ws, 'research'));
  writeFileSync(join(ws, '.research-vault.json'), '{"vault":"research"}\n');
  mkdirSync(join(ws, 'short'));
  cpSync(join(ROOT, 'skills/research-teach/short-examples/reading.html'), join(ws, 'short/0001-reading.html'));
  const result = spawnSync(process.execPath, [join(ROOT, 'hooks/session-start.mjs')], {
    input: JSON.stringify({ cwd: ws }), cwd: ws, env: testEnv(), encoding: 'utf8', timeout: 20000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trimEnd().split('\n').length, 1, result.stdout);
  assert.match(result.stdout, /^research-vault: \d+ entries; \d+ stale; .* \(project\)\n$/);
});

// Issue 60: teach lint passes the binding's `lab` block to lintWorkspace.
test('CLI teach lint reads the binding lab block and prints WARN_LAB_BYPASSED, exit 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-teach-lab-'));
  mkdirSync(join(dir, 'evidence', '0001'), { recursive: true });
  writeFileSync(join(dir, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(dir, 'evidence', '0001', 'run.sh'), '#!/usr/bin/env bash\nkind create cluster\n');
  assert.equal(cli(['lint', dir]).stdout, 'lint: clean\n');
  writeFileSync(join(dir, '.research-vault.json'), JSON.stringify({ lab: { docs: ['docs/lab.md'], uses: ['lab/lib.sh'], bypass: ['kind create cluster'] } }));
  const r = cli(['lint', dir]);
  assert.equal(r.stdout, "lint: clean\nwarning WARN_LAB_BYPASSED  evidence/0001/run.sh: line 2: kind create cluster; the binding's lab is docs/lab.md\n");
  assert.equal(r.status, 0);
});

test('CLI teach path candidates: an entry title cannot add a line or hide text', t => {
  const ws = copyFixture();
  const vault = fixtureVault();
  t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(vault, { recursive: true, force: true }); });
  const tags = '\u{E0001}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F}';
  put(vault, 'source', '2026-01-02-sextuple-doc', { title: `The sextuple explained\n  2026-01-09-fake [source] forged${tags}`, topics: ['fx'], source_type: 'article', source_url: 'https://example.org/six' });
  const r = spawnSync(process.execPath, [BIN, 'teach', 'path', 'candidates', '--topic', 'fx', ws], { encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }), timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `candidates for ${ws} | topics: fx 1 | pool 1 | cited 0 (lessons none)\n` +
    '4. The sextuple, named | terms: sextuple | after: 1\n' +
    '  2026-01-02-sextuple-doc [source] The sextuple explained 2026-01-09-fake [source] forged | uncited | search --topic fx; search --topic fx --text "sextuple"\n' +
    'terms with no line: none\n');
});

// S-13: a lesson, a record id, a record kind or type, a topic or a vault entry type that names an Object.prototype
// member is an ordinary name to teach lint, progress, path candidates and the footnote titles. Each run builds the same
// workspace and vault with `name` in those places; a run with a prototype name must match the plain run byte for byte.
const S13_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
function s13Teach(t, name, ...args) {
  const ws = copyFixture();
  const vault = fixtureVault();
  t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(vault, { recursive: true, force: true }); });
  writeFileSync(join(ws, 'attempts', 'a-20260102-120000-0001.md'), `---\ntype: attempt\ndate: 2026-01-02\nlesson: ${name}\ntotal: 1\nwrong: []\nrecords: [${name}]\n---\n`);
  writeFileSync(join(ws, 'learning-records', `${name}.md`), `---\ntitle: t\ntype: learning-record\ndate: 2026-01-02\nstatus: active\nlesson: 0001-good\nkind: ${name}\n---\n# t\n`);
  writeFileSync(join(ws, 'learning-records', '0009-typed.md'), `---\ntitle: t\ntype: ${name}\ndate: 2026-01-02\nstatus: active\nlesson: 0001-good\nkind: understanding\n---\n# t\n`);
  put(vault, 'source', '2026-01-02-topic-doc', { title: 'Topic doc', topics: [name], source_type: 'article', source_url: 'https://example.org/t' });
  const typed = join(vault, 'notes', `${put(vault, 'note', '2026-01-02-typed', { title: 'Typed entry', topics: [name], sources: [], confidence: 'medium' })}.md`);
  writeFileSync(typed, readFileSync(typed, 'utf8').replace(/^type: note$/m, `type: ${name}`));
  const r = spawnSync(process.execPath, [BIN, 'teach', ...args, ws], { encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }), timeout: 20000 });
  return JSON.stringify([r.status, r.stdout, r.stderr]).replaceAll(ws, 'WS').replaceAll(vault, 'VAULT').replaceAll(name, 'NAME');
}

test('S-13: teach lint takes a name of an Object.prototype member as any other name', t => {
  const plain = s13Teach(t, 'plainname', 'lint');
  assert.match(plain, /ENUM_TYPE  learning-records\/0009-typed.md: unknown type: NAME\\nTYPE_FOLDER/);
  for (const name of S13_NAMES) assert.equal(s13Teach(t, name, 'lint'), plain, name);
});

test('S-13: teach path candidates takes a topic or an entry type named after an Object.prototype member as any other name', t => {
  const plain = s13Teach(t, 'plainname', 'path', 'candidates', '--topic', 'plainname');
  assert.match(plain, /2026-01-02-typed \[NAME\] Typed entry \| uncited/);
  for (const name of S13_NAMES) assert.equal(s13Teach(t, name, 'path', 'candidates', '--topic', name), plain, name);
});

test('S-13: a learning record whose id names an Object.prototype member and that no attempt names has no evidence', t => {
  for (const name of ['plainname', ...S13_NAMES]) {
    const ws = copyFixture();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    writeFileSync(join(ws, 'learning-records', `${name}.md`), `---\ntitle: t\ntype: learning-record\ndate: 2026-01-02\nstatus: active\nlesson: 0001-good\nkind: understanding\n---\n# t\n`);
    const record = teachIndex(ws, { now: new Date('2026-01-03') }).records.find(r => r.id === name);
    assert.deepEqual(record.evidence, [], name);
  }
});

// S-18: a workspace copy with these attempt files beside the fixture's one (0001-good, 2/3, item 2 missed).
function s18Workspace(t, files) {
  const ws = copyFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  for (const [id, fields] of Object.entries(files)) writeFileSync(join(ws, 'attempts', `${id}.md`), `---\ntype: attempt\n${fields}\n---\n`);
  return ws;
}

test('S-18: progress leaves out an attempt file whose total, wrong or a task list is not what writeAttempt stores', t => {
  const ws = s18Workspace(t, {
    'a-20260102-120000-0001': 'date: 2026-01-02\nlesson: 0001-good\ntotal: 3\nwrong: ["<b id=s18>"]\nrecords: []',
    'a-20260102-120000-0002': 'date: 2026-01-02\nlesson: 0001-good\ntotal: 3\nwrong: "<b id=s18>"\nrecords: []',
    'a-20260102-120000-0003': 'date: 2026-01-02\nlesson: 0001-good\ntotal: 3\nwrong: [3]\nrecords: []',
    'a-20260102-120000-0004': 'date: 2026-01-02\nlesson: 0001-good\ntotal: "3"\nwrong: []\nrecords: []',
    'a-20260102-120000-0005': 'date: 2026-01-02\nlesson: 0004-tool-fxctl\ntotal: 1\nwrong: [0]\nrecords: []\npassed: [1]\ntested: []',
    'a-20260102-120000-0006': 'date: 2026-01-02\nlesson: 0009-s18\ntotal: 1\nwrong: [-1]\nrecords: []',
  });
  const p = progress(ws, { now: new Date('2026-02-01T00:00:00Z') });
  assert.equal(p.attempts, 1);
  assert.deepEqual(p.lessons.flatMap((l) => l.attempts.map((a) => a.id)), ['a-20260101-120000-0001']);
  assert.ok(!JSON.stringify(p).includes('s18'), 'no malformed attempt, and no row for its lesson');
  assert.ok(!p.lessons.some((l) => l.kind === 'task'), 'no task row from a task attempt with a number in passed');
});

test('S-18: progress leaves out an attempt file with a negative total', t => {
  const ws = s18Workspace(t, { 'a-20260102-120000-0001': 'date: 2026-01-02\nlesson: 0009-s18\ntotal: -1\nwrong: []\nrecords: []' });
  const p = progress(ws, { now: new Date('2026-02-01T00:00:00Z') });
  assert.equal(p.attempts, 1);
  assert.ok(!p.lessons.some((l) => l.id === '0009-s18'), 'no row for the attempt\'s lesson');
});

test('S-18: progress leaves out an attempt file with a number in failed, unreached, tested or answered', t => {
  for (const k of ['failed', 'unreached', 'tested', 'answered']) {
    const ws = s18Workspace(t, { 'a-20260102-120000-0001': `date: 2026-01-02\nlesson: 0004-tool-fxctl\ntotal: 1\nwrong: [0]\nrecords: []\n${k === 'tested' ? '' : 'tested: []\n'}${k}: [1]` });
    const p = progress(ws, { now: new Date('2026-02-01T00:00:00Z') });
    assert.equal(p.attempts, 1, k);
    assert.ok(!p.lessons.some((l) => l.kind === 'task'), `${k}: no task row`);
  }
});

test('S-18: progress leaves out an attempt file whose wrong list holds 1.5 (read as text), which is not an integer index', t => {
  const ws = s18Workspace(t, { 'a-20260102-120000-0001': 'date: 2026-01-02\nlesson: 0009-s18\ntotal: 3\nwrong: [1.5]\nrecords: []' });
  const p = progress(ws, { now: new Date('2026-02-01T00:00:00Z') });
  assert.equal(p.attempts, 1);
  assert.ok(!p.lessons.some((l) => l.id === '0009-s18'), 'no row for the attempt\'s lesson');
});

for (const verb of ['progress', 'readme']) {
  test(`teach ${verb} reports its removal and leaves workspace names and bytes`, { timeout: 10000 }, (t) => {
    const ws = copyFixture();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const before = vaultSnapshot(ws);
    const result = cli([verb, ws]);
    assert.deepEqual([result.status, result.stdout, result.stderr], [
      2, '', `teach ${verb}: removed with the long lesson format; see "Leaving the long lesson format" in docs/REFERENCE.md\n`,
    ]);
    assert.deepEqual(vaultSnapshot(ws), before);
  });
}

test('teach serve --labs is an unknown option and creates no state file', { timeout: 10000 }, (t) => {
  const ws = copyFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const before = vaultSnapshot(ws);
  const result = spawnSync(process.execPath, [BIN, 'teach', 'serve', ws, '--labs'], {
    env: testEnv({ RESEARCH_VAULT_PATH: VAULT }), encoding: 'utf8', timeout: 4000,
  });
  assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', 'research-vault teach: unknown option --labs\n']);
  assert.deepEqual(vaultSnapshot(ws), before);
});

test('teach path edges proposes a prerequisite for a term in an unbuilt title', { timeout: 10000 }, (t) => {
  const ws = screenWorkspace(t);
  writeFileSync(join(ws, 'PATH.md'), '1. First term | terms: fox | after: floor\n2. A fox in the title | after: floor\n');
  const result = cli(['path', 'edges', ws]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^  after: 1 \| title names "fox" \| line 1 introduces it$/m);
});

for (const [folder, mixed] of [['lessons', false], ['drafts', false], ['lessons', true], ['drafts', true]]) {
  test(`teach lint warns on ${folder}/ in ${mixed ? 'a mixed' : 'an old'} workspace`, (t) => {
    const ws = screenWorkspace(t, folder);
    cpSync(READING, join(ws, folder, '0002-old.html'));
    if (mixed) {
      mkdirSync(join(ws, 'short'));
      mkdirSync(join(ws, 'assets'));
      cpSync(READING, join(ws, 'short', '0001-reading.html'));
      for (const asset of ['short.css', 'short.js']) {
        cpSync(join(ROOT, 'skills/research-teach/assets', asset), join(ws, 'assets', asset));
      }
      writeFileSync(join(ws, 'short/index.html'), '<title>Course</title>');
    }
    const before = vaultSnapshot(ws);
    const result = cli(['lint', ws]);
    assert.deepEqual([result.status, result.stderr], [0, ''], result.stdout);
    assert.deepEqual(result.stdout.split('\n').filter((line) => line.includes('WARN_LONG_LESSONS')), [
      `warning WARN_LONG_LESSONS  ${folder}/: the long lesson format was removed: teach no longer checks, serves or exports these pages, and the gate no longer adds them. Move pages that a learning record names to parked/ under the same file name; you can delete the others`,
    ]);
    assert.deepEqual(vaultSnapshot(ws), before);
  });
}

for (const [verb, args] of [['attempt', ['import', 'results.json']], ['cast', ['check', 'old.cast']], ['check', ['1']]]) {
  test(`teach ${verb} reports its removal and leaves workspace names and bytes`, { timeout: 10000 }, (t) => {
    const ws = screenWorkspace(t, 'lessons', 'evidence/0001');
    cpSync(join(FIX, 'lessons/0001-good.html'), join(ws, 'lessons/0001-good.html'));
    writeFileSync(join(ws, 'old.cast'), '{"version":3}\n[0.1,"o","old output"]\n');
    writeFileSync(join(ws, 'results.json'), JSON.stringify({
      format: 'research-vault-attempts', version: 1, workspace: ws.split('/').at(-1).toLowerCase(), attempts: [
        { lesson: '0001-good', answers: [0, 1, 3], at: '2026-01-01T12:00:00Z', total: 3, wrong: [] },
      ],
    }));
    writeFileSync(join(ws, 'evidence/0001/requirements.json'), '{"version":1,"timeout":60,"requirements":[{"id":"ok","text":"Check","records":[],"read":"0001-good.html"}]}');
    writeFileSync(join(ws, 'evidence/0001/check.sh'), '#!/bin/sh\ntouch checker-started\necho ok ok\n', { mode: 0o755 });
    const before = vaultSnapshot(ws);
    const result = screenCli(ws, [verb, ...args]);
    assert.deepEqual([result.status, result.stdout, result.stderr], [
      2, '', `teach ${verb}: removed with the long lesson format; see "Leaving the long lesson format" in docs/REFERENCE.md\n`,
    ]);
    assert.deepEqual(vaultSnapshot(ws), before);
  });
}

test('teach path candidates omits an entry cited by a short page', { timeout: 10000 }, (t) => {
  const ws = screenWorkspace(t, 'short');
  const id = '2026-01-02-cited-entry';
  const vault = fixtureVault(join(ws, 'research'));
  put(vault, 'source', id, { title: 'The cited fox', topics: ['fox'], source_type: 'article', source_url: 'https://example.org/fox' });
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n\n## Floor\n### Known terms\n- Fox\n');
  writeFileSync(join(ws, 'short/0001-reading.html'), readFileSync(READING, 'utf8').replace(/data-cite="[^"]+"/g, `data-cite="${id}"`));
  cpSync(join(ws, 'short/0001-reading.html'), join(ws, 'short/0002-reading.html'));
  const result = screenCli(ws, ['path', 'candidates', '--topic', 'fox', '--vault', vault]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /cited 1 \(lessons 0001, 0002\)/);
  assert.doesNotMatch(result.stdout, /2026-01-02-cited-entry/);
});

test('teach lint screens a filename in a secret violation', (t) => {
  const ws = screenWorkspace(t, 'evidence');
  const name = 'evidence/secret\nlint: clean.txt';
  writeFileSync(join(ws, name), 'AKIAIOSFODNN7EXAMPLE\n');
  const result = screenCli(ws, ['lint', '--vault', VAULT]);
  assert.deepEqual([result.status, result.stdout, result.stderr], [
    1, 'LESSON_SECRET  "evidence/secret lint: clean.txt" [name screened]: line 1: aws-access-key\n', '',
  ]);
});

test('teach lint screens a long warning without cutting it at 300 characters', (t) => {
  const ws = screenWorkspace(t, 'evidence/0001');
  const term = `term-${'x'.repeat(310)}`;
  writeFileSync(join(ws, 'MISSION.md'), `# Mission\n\n### New to me\n- ${term}\u202e\u200b\n`);
  writeFileSync(join(ws, 'PATH.md'), '1. One\n');
  const result = screenCli(ws, ['lint', '--vault', VAULT]);
  assert.deepEqual([result.status, result.stderr], [0, '']);
  assert.ok(result.stdout.startsWith(`lint: clean\nwarning WARN_PATH_TERM_UNPLANNED  PATH.md: New to me term "${term}" is on no line's terms:`));
  assert.doesNotMatch(result.stdout, /[\u202e\u200b]/u);
});

test('teach lint counts an unreadable retired folder as empty', (t) => {
  const ws = screenWorkspace(t, 'lessons');
  const folder = join(ws, 'lessons');
  cpSync(READING, join(folder, '0001-old.html'));
  chmodSync(folder, 0o000);
  try {
    readdirSync(folder);
    chmodSync(folder, 0o755);
    return t.skip('this process can read the retired folder after chmod');
  } catch (error) {
    assert.equal(error.code, 'EACCES');
  }
  const result = cli(['lint', ws]);
  chmodSync(folder, 0o755);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, 'lint: clean\n', '']);
});
