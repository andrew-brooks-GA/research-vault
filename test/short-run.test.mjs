// teach replay --store (bin/lib/short-run.ts, bin/commands/teach.ts): a passing replay becomes the lesson's snippet and
// experiment in the vault. No test starts docker: a script of that name stands in for it and runs the copied script
// here, so the pages hold echo lines only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { put, REPO_ROOT, testEnv } from './helpers.mjs';

const CLI = { timeout: 60000 };
const PAGE = 'short/0001-page.html';
const LEDGER = '.research-vault-ledger.jsonl';
const IMAGE_ID = `sha256:${'a1'.repeat(32)}`;
const block = (command, out, marks = '') => `<pre class="run">${command}</pre>${out === null ? '' : `<pre class="out"${marks}>${out}</pre>`}`;
const page = (...blocks) => `<section data-step="open"><pre class="run" data-silent>docker run --rm -it img:1 sh</pre></section><section data-step="idea">${blocks.join('')}</section>`;
const HI = page(block('echo hi', 'hi'), block('echo two; false', 'two'));

function course(t, html, { bound = true, imageId = IMAGE_ID, lockWait } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-short-run-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  const vault = join(ws, 'vault');
  const bin = join(root, 'bin');
  for (const folder of [join(ws, 'short'), vault, bin]) mkdirSync(folder, { recursive: true });
  put(vault, 'snippet', '2026-01-01-other', { language: 'sh', tested: true });
  if (bound) writeFileSync(join(ws, '.research-vault.json'), JSON.stringify({ vault: 'vault', defaults: { topics: ['course-topic'], volatility: 'fast' } }) + '\n');
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n## Constraints\n- Task environment: Docker\n');
  const write = (text) => writeFileSync(join(ws, PAGE), text);
  write(html);
  const calls = join(root, 'calls');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$1" >> "${calls}"\ncase "$1" in\n  cp) cp "$2" "${bin}/script" ;;\n  inspect) echo "${imageId}" ;;\n  start) sh "${bin}/script" ;;\nesac\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  const replay = (...flags) => spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'replay', join(ws, PAGE), ...flags], { encoding: 'utf8', env: testEnv({ PATH: `${bin}:${process.env.PATH}`, RESEARCH_VAULT_LOCK_WAIT_MS: lockWait }), timeout: 30000 });
  const store = () => replay('--store');
  // Every entry file by its path in the vault, with its bytes.
  const entries = () => Object.fromEntries(['snippets', 'experiments'].flatMap((folder) => (existsSync(join(vault, folder)) ? readdirSync(join(vault, folder)) : []).map((name) => [`${folder}/${name}`, readFileSync(join(vault, folder, name), 'utf8')])));
  return { root, ws, vault, calls, write, replay, store, entries };
}
const cited = ({ stdout }) => /^data-cite: (\S+) (\S+)$/m.exec(stdout)?.slice(1) ?? assert.fail(`no data-cite line in: ${stdout}`);

test('CLI teach replay --store keeps the commands in order as a snippet and what each printed as an experiment', CLI, (t) => {
  const { store, entries } = course(t, HI);
  const run = store();
  assert.equal(run.status, 0, run.stderr);
  const [snippet, experiment] = cited(run);
  const commands = entries()[`snippets/${snippet}.md`];
  assert.match(commands, /## Command 1\n\n```sh\necho hi\n```\n\n## Command 2\n\n```sh\necho two; false\n```\n$/);
  assert.match(commands, /^topics: \[course-topic\]$/m);
  const output = entries()[`experiments/${experiment}.md`];
  assert.ok(output.includes('`img:1`') && output.includes(IMAGE_ID), output);
  assert.match(output, /echo hi\n```\n\nThe block ended with exit status 0\. It printed:\n\n```\nhi\n```\n\nThe page shows the same\./);
  assert.match(output, new RegExp(`^related: \\[${snippet}\\]$`, 'm'));
});

test('CLI teach replay --store keeps a failure whose real output matches the page', CLI, (t) => {
  const { store, entries } = course(t, page(block('echo two; false', 'two')));
  const run = store();
  assert.equal(run.status, 0, run.stderr);
  const [, experiment] = cited(run);
  assert.match(entries()[`experiments/${experiment}.md`], /echo two; false\n```\n\nThe block ended with exit status 1\. It printed:\n\n```\ntwo\n```/);
});

test('CLI teach replay --store names a failed data-varies command and leaves the earlier pair intact', CLI, (t) => {
  const { store, write, entries } = course(t, HI);
  cited(store());
  write(page(block('echo hi', 'hi'), block('echo unavailable; false', 'two', ' data-varies')));
  const before = entries();
  const { status, stdout, stderr } = store();
  assert.deepEqual(entries(), before);
  assert.equal(status, 1);
  assert.match(stdout, /^varies 2: echo unavailable; false\n  it ended with exit status 1, and data-varies keeps that from being compared\. It printed:\n    unavailable$/m);
  assert.doesNotMatch(stdout, /^data-cite:/m);
  assert.equal(stderr, 'teach replay: the run was not stored: command 2 failed under data-varies. Fix it, or, where the failure is meant, show its real output without data-varies\n');
});

test('CLI teach replay --store verifies both entries as a program\'s run', CLI, (t) => {
  const { store, entries } = course(t, HI);
  const ids = cited(store());
  for (const [name, text] of Object.entries(entries()).filter(([name]) => ids.some((id) => name.includes(id)))) {
    assert.match(text, /by_type: agent\n {4}by_id: teach-replay\n {4}method: tool-probe\n {4}result: confirmed/, name);
  }
});

test('gate evidence lists both entries for a page that cites them', CLI, (t) => {
  const { ws, store, write } = course(t, HI);
  const [snippet, experiment] = cited(store());
  write(HI.replace('data-step="open"', `data-step="open" data-cite="${snippet} ${experiment}"`));
  const { stdout } = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'gate', 'evidence', join(ws, PAGE)], { cwd: ws, encoding: 'utf8', env: testEnv(), timeout: 30000 });
  assert.ok(stdout.includes(`${snippet} [snippet, active]\n${experiment} [experiment, active]\n`), stdout);
});

test('CLI teach replay without --store writes nothing to the vault', CLI, (t) => {
  const { replay, entries } = course(t, HI);
  const before = entries();
  assert.equal(replay().status, 0);
  assert.deepEqual(entries(), before);
});

test('CLI teach replay --store stores nothing when an output differs', CLI, (t) => {
  const { ws, store, entries } = course(t, page(block('echo hi', 'ho')));
  const before = entries();
  const { status, stdout } = store();
  assert.equal(status, 1);
  assert.ok(!stdout.includes('data-cite'));
  assert.deepEqual(entries(), before);
  const row = JSON.parse(readFileSync(join(ws, LEDGER), 'utf8'));
  assert.deepEqual([row.verdict, row.snippet, row.experiment], ['FAIL', undefined, undefined]);
});

test('CLI teach replay --store stores nothing when the commands did not all run', CLI, (t) => {
  const { ws, calls, store, entries } = course(t, page(block('echo hi; exit 0', 'hi'), block('echo two', 'two')));
  const before = entries();
  const { status, stderr } = store();
  assert.equal(status, 2);
  assert.match(stderr, /did not all run/);
  assert.match(readFileSync(calls, 'utf8'), /^start$/m);
  assert.deepEqual(entries(), before);
  assert.equal(existsSync(join(ws, LEDGER)), false);
});

test('CLI teach replay --store stores nothing when docker gives no image id, and records the comparison', CLI, (t) => {
  const { ws, store, entries } = course(t, HI, { imageId: '' });
  const before = entries();
  const { status, stderr } = store();
  assert.equal(status, 2);
  assert.match(stderr, /--store did not finish: docker did not give the id/);
  assert.equal(JSON.parse(readFileSync(join(ws, LEDGER), 'utf8')).verdict, 'PASS');
  assert.deepEqual(entries(), before);
});

test('CLI teach replay --store runs nothing for a page of no bound repo', CLI, (t) => {
  const { store, entries, calls } = course(t, HI, { bound: false });
  const before = entries();
  const { status, stderr } = store();
  assert.equal(status, 2);
  assert.match(stderr, /nothing was run/);
  assert.equal(existsSync(calls), false);
  assert.deepEqual(entries(), before);
});

test('a second run that is the same keeps the entries as they are, also when an output marked data-varies differs', CLI, (t) => {
  const { store, entries } = course(t, page(block('date +%s%N', '1', ' data-varies'), block('echo hi', 'hi')));
  const first = cited(store());
  const before = entries();
  assert.deepEqual(cited(store()), first);
  assert.deepEqual(entries(), before);
});

test('a second run that is the same verifies again an entry that is stale', CLI, (t) => {
  const { vault, store, entries } = course(t, HI);
  const [snippet] = cited(store());
  const name = `snippets/${snippet}.md`;
  writeFileSync(join(vault, name), entries()[name].replaceAll(/^ {2}- date: .*$/gm, '  - date: 2020-01-01'));
  assert.equal(cited(store())[0], snippet);
  assert.equal(entries()[name].match(/method: tool-probe/g).length, 2);
});

test('a run with other commands is a new pair, and the earlier pair is superseded by it', CLI, (t) => {
  const { store, write, entries } = course(t, HI);
  const [oldSnippet, oldExperiment] = cited(store());
  write(page(block('echo hello', 'hello')));
  const [snippet, experiment] = cited(store());
  assert.notEqual(snippet, oldSnippet);
  const files = entries();
  assert.match(files[`snippets/${oldSnippet}.md`], new RegExp(`^status: superseded$[^]*^superseded_by: ${snippet}$`, 'm'));
  assert.match(files[`experiments/${oldExperiment}.md`], new RegExp(`^status: superseded$[^]*^superseded_by: ${experiment}$`, 'm'));
  assert.match(files[`snippets/${snippet}.md`], /^status: active$/m);
});

test('a run that prints the same with another command is a new pair', CLI, (t) => {
  const { store, write } = course(t, HI);
  const [first] = cited(store());
  write(HI.replace('echo hi', 'echo "hi"'));
  assert.notEqual(cited(store())[0], first);
});

test('a page that goes back to commands whose pair is superseded gets a new pair', CLI, (t) => {
  const { store, write, entries } = course(t, HI);
  const [first] = cited(store());
  write(page(block('echo hello', 'hello')));
  store();
  write(HI);
  const [third] = cited(store());
  assert.notEqual(third, first);
  assert.match(entries()[`snippets/${third}.md`], /^status: active$/m);
});

test('an entry of another lesson or course, with another title or with the id of a note is not superseded when a ledger row names it', CLI, (t) => {
  const { ws, vault, store, entries } = course(t, HI);
  const other = put(vault, 'snippet', '2026-01-02-replay-commands-00000000-lesson-0002-other', { title: 'Replay commands 00000000 of lesson 0002-other (ws, img:1)', language: 'sh', tested: true });
  const course2 = put(vault, 'snippet', '2026-01-02-replay-commands-00000001-lesson-0001-page', { title: 'Replay commands 00000001 of lesson 0001-page (ws2, img:1)', language: 'sh', tested: true });
  const noted = put(vault, 'snippet', '2026-01-02-replay-commands-00000002-lesson-0001-page', { title: 'Replay commands 00000002 of lesson 0001-page (ws, img:1)', language: 'sh', tested: true });
  put(vault, 'note', noted, { sources: [], confidence: 'medium' });
  const ids = ['2026-01-01-other', other, course2, noted];
  const names = ids.map((id) => `snippets/${id}.md`);
  const read = () => [...names.map((name) => entries()[name]), readFileSync(join(vault, 'notes', `${noted}.md`), 'utf8')];
  const before = read();
  for (const snippet of ids) appendFileSync(join(ws, LEDGER), JSON.stringify({ event: 'replay', file: PAGE, verdict: 'PASS', run: 'x', snippet, experiment: snippet }) + '\n');
  assert.equal(store().status, 0);
  assert.deepEqual(read(), before);
});

test('CLI teach replay --store writes neither entry when one of their folders is a link out of the vault', CLI, (t) => {
  const { root, vault, calls, store, entries } = course(t, HI);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(vault, 'experiments'));
  const before = entries();
  const { status, stderr } = store();
  assert.equal(status, 2);
  assert.match(stderr, /nothing was run/);
  assert.equal(existsSync(calls), false);
  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(entries(), before);
});

test('a pair whose experiment was edited since is not kept for a run that is the same', CLI, (t) => {
  const { vault, store, entries } = course(t, HI);
  const [, experiment] = cited(store());
  const name = `experiments/${experiment}.md`;
  writeFileSync(join(vault, name), entries()[name].replace('\nhi\n', '\nho\n'));
  const [, later] = cited(store());
  assert.notEqual(later, experiment);
  assert.match(entries()[name], new RegExp(`^superseded_by: ${later}$`, 'm'));
});

test('an archived entry is neither kept nor superseded', CLI, (t) => {
  const { vault, store, entries } = course(t, HI);
  const [snippet] = cited(store());
  const name = `snippets/${snippet}.md`;
  const archived = entries()[name].replace('status: active', 'status: archived');
  writeFileSync(join(vault, name), archived);
  assert.notEqual(cited(store())[0], snippet);
  assert.equal(entries()[name], archived);
});

test('CLI teach replay --store completes a pending row by reusing both intact entries', CLI, (t) => {
  const { ws, store } = course(t, HI);
  const ids = cited(store());
  const ledger = join(ws, LEDGER);
  const last = () => JSON.parse(readFileSync(ledger, 'utf8').trimEnd().split('\n').at(-1));
  writeFileSync(ledger, JSON.stringify({ ...last(), pending: true }) + '\n');
  const retry = store();
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(cited(retry), ids);
  const completed = last();
  assert.deepEqual([completed.snippet, completed.experiment], ids);
  assert.ok(!Object.hasOwn(completed, 'pending'));
  const status = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'status', join(ws, PAGE)], { encoding: 'utf8', env: testEnv(), timeout: 30000 });
  assert.match(status.stdout, /^ok replay: PASS for the present commands and outputs$/m);
});

test('a store that stops between the two entries is made good by the next run', { ...CLI, skip: process.getuid?.() === 0 }, (t) => {
  const { ws, vault, store, entries } = course(t, HI);
  const status = () => spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'status', join(ws, PAGE)], { encoding: 'utf8', env: testEnv(), timeout: 30000 }).stdout;
  const folder = join(vault, 'experiments');
  mkdirSync(folder);
  chmodSync(folder, 0o555);
  const stopped = store();
  chmodSync(folder, 0o755);
  assert.equal(stopped.status, 2);
  assert.match(stopped.stderr, /--store did not finish/);
  assert.match(status(), /^open replay: experiment is missing/m);
  assert.equal(JSON.parse(readFileSync(join(ws, LEDGER), 'utf8')).pending, true);
  const [orphan] = Object.keys(entries()).filter((name) => name.includes('replay-commands'));
  const [snippet] = cited(store());
  assert.match(status(), /^ok replay: PASS for the present commands and outputs$/m);
  assert.match(entries()[orphan], new RegExp(`^superseded_by: ${snippet}$`, 'm'));
});

test('CLI teach replay --store stores nothing while another command holds the vault\'s writer lock, and leaves the lock', CLI, (t) => {
  const { vault, store, entries } = course(t, HI, { lockWait: '0' });
  const lock = join(vault, '.capture-operations', 'writer.lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({
    operationId: 'other', pid: process.pid, vault, started: '2026-01-01T00:00:00Z',
  }));
  const lockSnapshot = () => readdirSync(lock).map(name => [name, readFileSync(join(lock, name))]);
  const held = lockSnapshot();
  const before = entries();
  const { status, stderr } = store();
  assert.equal(status, 2);
  assert.match(stderr, /writer lock.*--remove-writer-lock.*--ack-no-writers/);
  assert.deepEqual(entries(), before);
  assert.deepEqual(lockSnapshot(), held);
});

test('a control character that a command prints is written out in the experiment', CLI, (t) => {
  const { store, entries } = course(t, page(block("printf 'a\\007b\\n'", 'a\u0007b')));
  const [, experiment] = cited(store());
  const text = entries()[`experiments/${experiment}.md`];
  assert.ok(text.includes('\na\\u{7}b\n'), text);
  assert.ok(!text.includes('\u0007'));
});

test('CLI teach status says when no run of a passing page is stored, and counts one stored before the latest replay', CLI, (t) => {
  const { ws, replay, store } = course(t, HI);
  const status = () => spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'status', join(ws, PAGE)], { encoding: 'utf8', env: testEnv(), timeout: 30000 }).stdout;
  replay();
  assert.match(status(), /^open replay: PASS [^\n]*no run of them is stored/m);
  store();
  replay();
  assert.match(status(), /^ok replay: PASS for the present commands and outputs$/m);
});

test('CLI teach replay prints the tabs of an output that is not on the page yet', CLI, (t) => {
  const { replay } = course(t, page(block("printf 'ok\\tgreet\\n'", null)));
  assert.match(replay().stdout, /^ {2}it printed:\n {4}ok\tgreet$/m);
});

for (const [status, out] of [['unrecorded', null], ['differs', 'Name:']]) {
  test(`CLI teach replay says under an output that is ${status} which of its lines ended in white space`, CLI, (t) => {
    const { replay } = course(t, page(block("printf 'File: \\nend\\n'", out)));
    assert.match(replay().stdout, new RegExp(`^${status} 1: .*\\n(?:.*\\n)* {2}it printed:\\n {4}File:\\n {4}end\\n {2}line 1 of it also ended in white space, not compared: 1 space\\nreplay: 1 commands, 1 not`, 'm'));
  });
}

test('one route stops replay before Docker for a collapsed opening', CLI, (t) => {
  const { ws, calls, entries, store } = course(t, HI.replace('</section>', '<details>Local shell</details></section>'));
  const before = entries();
  const { status, stderr } = store();
  assert.equal(existsSync(calls), false);
  assert.equal(existsSync(join(ws, LEDGER)), false);
  assert.deepEqual(entries(), before);
  assert.equal(status, 2);
  assert.match(stderr, /SHORT_OPEN_DETAILS/);
});

test('one route stops replay before Docker without a task environment', CLI, (t) => {
  const { ws, calls, entries, replay } = course(t, HI);
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n## Known tools\n- Docker\n');
  const before = entries();
  const { status, stderr } = replay();
  assert.equal(existsSync(calls), false);
  assert.equal(existsSync(join(ws, LEDGER)), false);
  assert.deepEqual(entries(), before);
  assert.equal(status, 2);
  assert.match(stderr, /SHORT_TASK_ENVIRONMENT/);
});

test('one route replays the second command in the opening', CLI, (t) => {
  const html = page(block('echo hi', 'hi')).replace('</section><section data-step="idea">', '');
  const { replay } = course(t, html);
  const result = replay();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ok 1: echo hi$/m);
});

test('stored replay waits for a lock that is released', { timeout: 5000 }, async t => {
  const { ws, vault, entries } = course(t, HI);
  const { storeRun } = await import('../bin/lib/short-run.ts');
  const { takeWriterLock } = await import('../bin/lib/writer-lock.ts');
  const { setImmediate: nextTurn } = await import('node:timers/promises');
  const now = new Date('2026-01-02T00:00:00Z');
  const lock = takeWriterLock(vault, 'other-writer', now);
  assert.equal(lock.stage, undefined);
  const before = entries();
  const recorded = [];
  const subject = { workspace: ws, file: PAGE, abs: join(ws, PAGE) };
  const run = { opening: 'docker run --rm -it img:1 sh', route: { image: 'img:1', shell: 'sh' },
    imageId: IMAGE_ID, network: false, rows: [] };
  const pending = Promise.resolve().then(() => storeRun(subject, vault, run, 'aabbccdd', now, row => recorded.push(row), () => {}));
  try {
    await nextTurn();
    assert.deepEqual(entries(), before);
    assert.deepEqual(recorded, []);
  } finally { lock.release(); }
  const stored = await pending;
  assert.deepEqual([stored.snippet, stored.experiment], ['2026-01-02-replay-commands-aabbccdd-lesson-0001-page', '2026-01-02-replay-output-aabbccdd-lesson-0001-page']);
  assert.deepEqual(recorded.at(-1), stored);
});
