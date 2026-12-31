import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, put, testEnv } from './helpers.mjs';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { captureOperation } from '../bin/lib/capture-operation.ts';
import { readEntry, walkEntries } from '../bin/lib/fsutil.ts';
import { sha256Tagged } from '../bin/lib/hash.ts';
import { defaultVaultPath } from '../bin/lib/resolve.ts';
const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const CHILD_LIMIT_MS = 30_000;
const now = '2026-11-13';
function fixture(plan = [{ type: 'question', title: 'First' }, { type: 'question', title: 'Second' }]) {
  const root = fs.mkdtempSync(join(tmpdir(), 'rv-op $; ')), vault = join(fs.realpathSync(root), 'vault B');
  fs.mkdirSync(vault); const path = join(root, 'plan.json'); fs.writeFileSync(path, JSON.stringify(plan));
  return { root, vault, path, run: opts => captureOperation(vault, path, 'stable_key', { now, ...opts }) };
}
const fail = code => { throw Object.assign(new Error(`injected ${code}`), { code }); };
const bytes = v => walkEntries(v).map(p => [p, fs.readFileSync(p, 'utf8')]);
test('opt-in replay is historical, immutable inputs still checked, frozen date and bytes', async () => {
  const f = fixture(), first = await f.run(); assert.equal(first.errors.length, 0); const original = bytes(f.vault);
  const replay = await f.run({ now: '2026-11-14' }); assert.equal(replay.historical, true); assert.deepEqual(bytes(f.vault), original);
  fs.appendFileSync(first.created[0].path, '\nlegitimate edit');
  assert.equal((await f.run()).historical, true);
  fs.unlinkSync(first.created[1].path); assert.equal((await f.run()).historical, true);
  fs.writeFileSync(f.path, '[{"type":"question","title":"Changed"}]');
  assert.notEqual((await f.run()).errors.length, 0); assert.equal(walkEntries(f.vault).length, 1);
});
test('invalid fields/references/collision leave all artifact bytes unchanged', async () => {
  for (const bad of [{ type: 'note', title: 'Bad', sources: ['invented'] }, { type: 'source', title: 'Bad' }, { type: 'question', title: 'Bad', state: 'nonsense' }]) {
    const f = fixture([{ type: 'question', title: 'Good' }, bad]); assert.ok((await f.run()).errors.length); assert.deepEqual(bytes(f.vault), []);
  }
  const f = fixture(); const r = await f.run(); const before = bytes(f.vault);
  fs.writeFileSync(f.path, JSON.stringify([{ type: 'question', title: 'First', body: 'unrelated content' }]));
  const c = await captureOperation(f.vault, f.path, 'new_key', { now }); assert.equal(c.errors[0].code, 'DESTINATION_CONFLICT'); assert.deepEqual(bytes(f.vault), before);
  assert.ok(r.created.length);
});
test('capture operation reports a destination with different bytes as DESTINATION_CONFLICT', async () => {
  const f = fixture([{ type: 'question', title: 'First', body: 'replacement' }]);
  put(f.vault, 'question', '2026-11-13-first');
  const before = bytes(f.vault);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'destination conflict: 2026-11-13-first' }]);
  assert.deepEqual(bytes(f.vault), before);
});
test('resuming a pending row refuses changed destination bytes before publishing anything else', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  await f.run({ event: (name, receipt) => { if (name === 'receipt' && receipt.phase === 'writing') fail('EIO'); } });
  const receiptPath = join(f.vault, '.capture-operations/stable_key.json');
  const receipt = JSON.parse(fs.readFileSync(receiptPath));
  assert.equal(receipt.phase, 'prepared');
  assert.deepEqual(receipt.results.map(row => row.state), ['pending', 'pending']);
  put(f.vault, 'question', '2026-11-13-first');
  const before = vaultFiles(f.vault);
  before.delete(receiptPath);

  const resumed = await f.run();
  assert.deepEqual(resumed.errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'destination fingerprint changed' }]);
  assert.deepEqual(resumed.created, []);
  const after = vaultFiles(f.vault);
  after.delete(receiptPath);
  assert.deepEqual(after, before);
});
test('first/middle failures: pending stays pending, deterministic permission failures never retry', async () => {
  for (const index of [0, 1]) for (const code of ['EACCES', 'ENOSPC', 'EAGAIN']) {
    const f = fixture(); const r = await f.run({ event: (event, row) => { if (event === 'artifact' && row.index === index) fail(code); } });
    assert.equal(r.created.length, index); assert.equal(bytes(f.vault).length, index);
    assert.equal(r.operation.results[index].state, 'pending'); assert.equal(r.errors[0].retryable, code === 'EAGAIN');
    const before = bytes(f.vault); const resumed = await f.run({ now: '2026-11-14' }); assert.equal(resumed.operation.phase, 'complete');
    assert.deepEqual(bytes(f.vault).slice(0, index), before); assert.ok(resumed.created.every(c => c.id.startsWith(now)));
  }
});
test('receipt initial/update failure and manifest failure retain recovery and created IDs', async () => {
  const initial = fixture(); const r = await initial.run({ event: e => { if (e === 'receipt') fail('EACCES'); } });
  assert.equal(r.recoveryStateCreated, false); assert.equal(bytes(initial.vault).length, 0);
  const f = fixture(); let calls = 0;
  const broken = await f.run({ event: e => { if (e === 'receipt' && ++calls === 3) fail('EIO'); } });
  assert.equal(broken.created.length, 1); assert.equal(bytes(f.vault).length, 1);
  const prior = JSON.parse(fs.readFileSync(join(f.vault, '.capture-operations/stable_key.json'))); assert.equal(prior.results[0].state, 'pending');
  assert.equal((await f.run()).operation.phase, 'complete'); assert.equal(bytes(f.vault).length, 2);
  const m = fixture(); const bad = await m.run({ event: e => { if (e === 'manifest') fail('EIO'); } });
  assert.equal(bad.created.length, 2); assert.equal(bad.operation.phase, 'needs-repair'); const before = bytes(m.vault);
  assert.equal((await m.run()).operation.manifest, 'complete'); assert.deepEqual(bytes(m.vault), before);
});
test('incomplete reconciliation refuses changed, missing, malformed or unreadable completed files', async () => {
  for (const mutate of [p => fs.appendFileSync(p, 'changed'), p => fs.unlinkSync(p), p => fs.writeFileSync(p, '---\ninvalid'), p => { fs.unlinkSync(p); fs.mkdirSync(p); }]) {
    const f = fixture(); const r = await f.run({ event: (e, row) => { if (e === 'artifact' && row.index === 1) fail('EBUSY'); } });
    mutate(r.created[0].path); const after = await f.run(); assert.equal(after.errors[0].code, 'DESTINATION_CONFLICT');
    assert.equal(fs.existsSync(join(f.vault, 'questions', `${now}-second.md`)), false);
  }
});
test('resuming a capture operation refuses a related entry that disappeared', async t => {
  const f = fixture([{ type: 'question', title: 'Dependent', related: ['2026-11-12-related'] }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  put(f.vault, 'question', '2026-11-12-related');
  await f.run({ event: e => { if (e === 'artifact') fail('EACCES'); } });
  fs.unlinkSync(join(f.vault, 'questions', '2026-11-12-related.md'));
  const receipt = join(f.vault, '.capture-operations', 'stable_key.json');
  const before = fs.readFileSync(receipt);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'reference disappeared or became ambiguous: 2026-11-12-related' }]);
  assert.deepEqual(bytes(f.vault), []);
  assert.deepEqual(fs.readFileSync(receipt), before);
});
test('resuming a capture operation refuses a source that disappeared', async t => {
  const f = fixture([{ type: 'note', title: 'Dependent', sources: ['2026-11-12-source'] }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  put(f.vault, 'source', '2026-11-12-source', { source_type: 'article', source_url: 'https://example.test/a' });
  await f.run({ event: e => { if (e === 'artifact') fail('EACCES'); } });
  fs.unlinkSync(join(f.vault, 'sources', '2026-11-12-source.md'));
  const receipt = join(f.vault, '.capture-operations', 'stable_key.json');
  const before = fs.readFileSync(receipt);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'reference disappeared or became ambiguous: 2026-11-12-source' }]);
  assert.deepEqual(bytes(f.vault), []);
  assert.deepEqual(fs.readFileSync(receipt), before);
});
test('resuming a capture operation refuses a contributing entry that disappeared', async t => {
  const f = fixture([{ type: 'synthesis', title: 'Dependent', contributingIds: ['2026-11-12-contributor'] }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  put(f.vault, 'question', '2026-11-12-contributor');
  const first = await f.run({ event: e => { if (e === 'artifact') fail('EACCES'); } });
  assert.equal(first.errors[0]?.code, 'ARTIFACT_IO');
  fs.unlinkSync(join(f.vault, 'questions', '2026-11-12-contributor.md'));
  const receipt = join(f.vault, '.capture-operations', 'stable_key.json');
  const before = fs.readFileSync(receipt);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'reference disappeared or became ambiguous: 2026-11-12-contributor' }]);
  assert.deepEqual(bytes(f.vault), []);
  assert.deepEqual(fs.readFileSync(receipt), before);
});
test('relative content inputs, missing/changed inputs and schema drift block replay', async () => {
  const f = fixture([{ type: 'source', title: 'Source', url: 'https://example.test/a', contentFile: 'body.txt' }]);
  fs.writeFileSync(join(f.root, 'body.txt'), 'original'); assert.equal((await f.run()).errors.length, 0);
  const before = bytes(f.vault); fs.writeFileSync(join(f.root, 'body.txt'), 'changed'); assert.equal((await f.run()).errors[0].code, 'INPUT_CHANGED');
  fs.unlinkSync(join(f.root, 'body.txt')); assert.ok((await f.run()).errors.length); assert.deepEqual(bytes(f.vault), before);
  const s = fixture(); await s.run(); const repo = join(s.root, 'repo'); fs.mkdirSync(repo); fs.cpSync(join(REPO_ROOT, 'schema'), join(repo, 'schema'), { recursive: true });
  const taxonomy = join(repo, 'schema/taxonomy.json'); const data = JSON.parse(fs.readFileSync(taxonomy)); data.extra = 'changed'; fs.writeFileSync(taxonomy, JSON.stringify(data));
  assert.equal((await s.run({ pluginRoot: repo })).errors[0].code, 'INPUT_CHANGED');
});
test('source dedup resolves actual ID and alias references reject whole plan', async () => {
  const f = fixture([{ type: 'source', title: 'Original', url: 'https://example.test/a' }]); await f.run(); const before = bytes(f.vault);
  fs.writeFileSync(f.path, JSON.stringify([{ type: 'source', title: 'Alias', url: 'https://example.test/a' }, { type: 'note', title: 'Dependent', sources: [`${now}-alias`] }]));
  const bad = await captureOperation(f.vault, f.path, 'alias', { now }); assert.ok(bad.errors.length); assert.equal(bad.results[0].id, `${now}-original`); assert.deepEqual(bytes(f.vault), before);
  const plan = JSON.parse(fs.readFileSync(f.path)); plan[1].sources = [`${now}-original`]; fs.writeFileSync(f.path, JSON.stringify(plan));
  const good = await captureOperation(f.vault, f.path, 'actual', { now }); assert.equal(good.skipped[0].id, `${now}-original`); assert.equal(good.created.length, 1);
});
for (const [label, field] of [['no', ''], ['an empty', 'source_url: ""\n'], ['an invalid', 'source_url: "not a url"\n']]) {
  test(`issue 118: capture creates an unrelated source when an existing source has ${label} source_url`, async t => {
    const url = 'https://example.org/unrelated-probe';
    const f = fixture([{ type: 'source', title: 'Unrelated probe', url, domain: 'meta', topics: 'probe', volatility: 'stable', content: 'x' }]);
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
    const id = put(f.vault, 'source', '2026-01-01-old', { source_type: 'article', source_url: 'https://example.org/old' });
    const oldPath = join(f.vault, 'sources', `${id}.md`);
    fs.writeFileSync(oldPath, fs.readFileSync(oldPath, 'utf8').replace(/^source_url: .*\n/m, field));
    const before = fs.readFileSync(oldPath);

    const result = await f.run();
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.created.map(({ index, id }) => [index, id]), [[0, `${now}-unrelated-probe`]]);
    assert.equal(readEntry(result.created[0].path).data.source_url, url);
    assert.deepEqual(fs.readFileSync(oldPath), before);
    const receipt = JSON.parse(fs.readFileSync(join(f.vault, '.capture-operations/stable_key.json'), 'utf8'));
    assert.equal(receipt.phase, 'complete');
  });
}
test('issue 118: capture reuses a matching source at the same version with a URL-less source in the vault', async t => {
  const url = 'https://example.org/page';
  const f = fixture([{ type: 'source', title: 'Planned', url, subjectName: 'Page', subjectVersion: '1.0' }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  put(f.vault, 'source', '2026-01-01-url-less', { source_type: 'article' });
  const id = put(f.vault, 'source', '2026-01-02-original', { source_type: 'article', source_url: url, subject: { name: 'Page', version: '1.0' } });
  const before = bytes(f.vault);

  const result = await f.run();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.created, []);
  assert.deepEqual(result.operation.results.map(row => [row.id, row.state]), [[id, 'reused']]);
  assert.equal(result.operation.phase, 'complete');
  assert.deepEqual(bytes(f.vault), before);
});
test('a matching source is reused when an existing question has the planned source id', async t => {
  const url = 'https://example.test/page';
  const f = fixture([{ type: 'source', title: 'Planned', url, subjectName: 'Page', subjectVersion: '1.0' }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  put(f.vault, 'source', '2026-01-02-original', { source_type: 'article', source_url: url, subject: { name: 'Page', version: '1.0' } });
  put(f.vault, 'question', '2026-11-13-planned');
  const before = bytes(f.vault);

  const result = await f.run();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.created, []);
  assert.deepEqual(result.skipped, [{ index: 0, id: '2026-01-02-original', reason: 'existing suitable entry' }]);
  assert.deepEqual(bytes(f.vault), before);
});
function vaultFiles(vault) {
  return new Map(fs.readdirSync(vault, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, fs.readFileSync(path)];
  }));
}
test('planned invalid URL: a lone source is refused in an empty vault', async t => {
  const f = fixture([{ type: 'source', title: 'Bad', url: 'not a url' }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const before = vaultFiles(f.vault);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'INPUT_INVALID', index: 0, retryable: false, error: 'invalid address not a url: it is not a full address, such as https://example.org/page' }]);
  assert.deepEqual(vaultFiles(f.vault), before);
});
test('a planned source with an invalid URL and a missing reference reports the address first', async t => {
  const f = fixture([{ type: 'source', title: 'Bad', url: 'not a url', related: ['missing'] }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const before = vaultFiles(f.vault);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'INPUT_INVALID', index: 0, retryable: false, error: 'invalid address not a url: it is not a full address, such as https://example.org/page' }]);
  assert.deepEqual(vaultFiles(f.vault), before);
});
test('planned invalid URL: a lone source is refused when the only disk source has no URL', async t => {
  const f = fixture([{ type: 'source', title: 'Bad', url: 'not a url' }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  put(f.vault, 'source', '2026-01-01-url-less', { source_type: 'article' });
  const before = vaultFiles(f.vault);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'INPUT_INVALID', index: 0, retryable: false, error: 'invalid address not a url: it is not a full address, such as https://example.org/page' }]);
  assert.deepEqual(vaultFiles(f.vault), before);
});
test('planned invalid URL: a bad first source gets the error and the next source is checked', async t => {
  const f = fixture([{ type: 'source', title: 'Bad', url: 'not a url' }, { type: 'source', title: 'Good', url: 'https://example.org/g' }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const before = vaultFiles(f.vault);
  const { errors, results } = await f.run();
  assert.deepEqual(errors, [{ code: 'INPUT_INVALID', index: 0, retryable: false, error: 'invalid address not a url: it is not a full address, such as https://example.org/page' }]);
  assert.deepEqual(results.map(row => row.index), [1]);
  assert.deepEqual(vaultFiles(f.vault), before);
});
test('planned invalid URL: a bad second item gets the error after the first item is checked', async t => {
  const f = fixture([{ type: 'question', title: 'Good' }, { type: 'source', title: 'Bad', url: 'not a url' }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const before = vaultFiles(f.vault);
  const { errors, results } = await f.run();
  assert.deepEqual(errors, [{ code: 'INPUT_INVALID', index: 1, retryable: false, error: 'invalid address not a url: it is not a full address, such as https://example.org/page' }]);
  assert.deepEqual(results.map(row => row.index), [0]);
  assert.deepEqual(vaultFiles(f.vault), before);
});
test('capture operation reports two sources at one URL and version as DESTINATION_CONFLICT', async () => {
  const url = 'https://example.test/a';
  const f = fixture([{ type: 'source', title: 'Planned', url }]);
  put(f.vault, 'source', '2026-11-12-one', { source_type: 'article', source_url: url });
  put(f.vault, 'source', '2026-11-12-two', { source_type: 'article', source_url: url });
  const before = bytes(f.vault);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'ambiguous source URL/version' }]);
  assert.deepEqual(bytes(f.vault), before);
});
test('capture operation reports an unsuitable source at the same URL and version as DESTINATION_CONFLICT', async () => {
  const url = 'https://example.test/a';
  const f = fixture([{ type: 'source', title: 'Planned', url }]);
  put(f.vault, 'source', '2026-11-12-old', { source_type: 'article', source_url: url, status: 'superseded' });
  const before = bytes(f.vault);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'unsuitable existing source: 2026-11-12-old' }]);
  assert.deepEqual(bytes(f.vault), before);
});
test('the run after a killed capture finishes it with no recovery command', { timeout: CHILD_LIMIT_MS }, async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const module = new URL('../bin/lib/capture-operation.ts', import.meta.url).href;
  const code = `import { captureOperation } from ${JSON.stringify(module)}; await captureOperation(${JSON.stringify(f.vault)},${JSON.stringify(f.path)},'stable_key',{now:${JSON.stringify(now)},event:e=>{if(e==='published')process.kill(process.pid,'SIGKILL')}})`;
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: testEnv(), stdio: 'ignore', timeout: CHILD_LIMIT_MS });
  assert.equal(killed.signal, 'SIGKILL');
  const before = bytes(f.vault);
  assert.equal(before.length, 1);
  const lock = join(f.vault, '.capture-operations', 'writer.lock');
  const owner = JSON.parse(fs.readFileSync(join(lock, 'owner.json')));
  assert.equal(owner.operationId, 'stable_key');
  let resumed = await f.run({ lockWait: { waitMs: 0 } });
  if (!owner.process) {
    assert.equal(resumed.errors[0]?.code, 'LOCK_BUSY');
    assert.equal(resumed.errors[0].retryable, false);
    assert.deepEqual(bytes(f.vault), before);
    assert.deepEqual(JSON.parse(fs.readFileSync(join(lock, 'owner.json'))), owner);
    fs.rmSync(lock, { recursive: true });
    resumed = await f.run();
  }
  assert.deepEqual(resumed.errors, []);
  assert.equal(resumed.operation.phase, 'complete');
  assert.deepEqual(bytes(f.vault).slice(0, 1), before);
});

test('exclusive publication refuses a late destination collision; discovery ignores private dirs', async () => {
  const f = fixture(); const r = await f.run({ event: (e, row) => { if (e === 'artifact' && row.index === 0) { fs.mkdirSync(join(f.vault, 'questions')); fs.writeFileSync(join(f.vault, row.path), 'human data'); } } });
  assert.equal(r.errors[0].code, 'DESTINATION_CONFLICT'); assert.equal(fs.readFileSync(join(f.vault, 'questions', `${now}-first.md`), 'utf8'), 'human data');
  fs.mkdirSync(join(f.vault, '.research-tasks')); fs.writeFileSync(join(f.vault, '.research-tasks/hidden.md'), 'not an entry'); assert.equal(walkEntries(f.vault).length, 1);
});
test('CLI explicit vault overrides binding/env from unrelated cwd with metacharacters; invalid combinations exit 2', () => {
  const f = fixture([{ type: 'question', title: 'payload $(); quote "', body: '$(touch forbidden); `literal`' }]);
  const a = join(f.root, 'vault A'), d = join(f.root, 'default'), cwd = join(f.root, 'cwd'); for (const dir of [a, d, cwd]) fs.mkdirSync(dir);
  fs.writeFileSync(join(cwd, '.research-vault.json'), JSON.stringify({ vault: a }));
  const overrides = { RESEARCH_VAULT_PATH: d, HOME: f.root, USERPROFILE: f.root, APPDATA: join(f.root, 'AppData', 'Roaming'), LOCALAPPDATA: join(f.root, 'AppData', 'Local'), XDG_CONFIG_HOME: join(f.root, 'config'), XDG_DATA_HOME: join(f.root, 'data') };
  const osDefault = defaultVaultPath({ platform: process.platform, home: f.root, env: overrides });
  const relativeDefault = relative(f.root, osDefault);
  assert.ok(relativeDefault && !isAbsolute(relativeDefault) && relativeDefault.split(sep)[0] !== '..', `Test refuses to write outside its root: ${osDefault}`);
  fs.mkdirSync(osDefault, { recursive: true }); fs.writeFileSync(join(osDefault, 'sentinel'), 'unchanged');
  const args = [CLI, 'capture', '--batch', f.path, '--operation-id', 'explicit', '--vault', f.vault];
  const r = spawnSync(process.execPath, args, { cwd, env: testEnv(overrides), encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr + r.stdout); assert.equal(JSON.parse(r.stdout).created.length, 1);
  assert.deepEqual(fs.readdirSync(a), []); assert.deepEqual(fs.readdirSync(d), []); assert.equal(fs.existsSync(join(cwd, 'forbidden')), false); assert.deepEqual(fs.readdirSync(osDefault), ['sentinel']); assert.equal(fs.readFileSync(join(osDefault, 'sentinel'), 'utf8'), 'unchanged');
  const bad = spawnSync(process.execPath, [...args, '--continue'], { cwd, env: testEnv(overrides), encoding: 'utf8' }); assert.equal(bad.status, 2); assert.equal(JSON.parse(bad.stdout).recoveryStateCreated, false);
});
test('adversarial: normalized empty references rejected and intra-plan source reuse completes', async () => {
  for (const spec of [{ type: 'note', title: 'Bad', sources: ',' }, { type: 'synthesis', title: 'Bad', contributingIds: ',' }]) {
    const f = fixture([spec]); assert.ok((await f.run()).errors.length); assert.deepEqual(bytes(f.vault), []);
  }
  const f = fixture([{ type: 'source', title: 'One', url: 'https://example.test' }, { type: 'source', title: 'Alias', url: 'https://example.test' }]);
  const r = await f.run(); assert.equal(r.errors.length, 0); assert.equal(r.created.length, 1); assert.equal(r.skipped.length, 1); assert.equal((await f.run()).historical, true);
});
test('adversarial: reload receipt under lock; competing completed key cannot be replaced', async () => {
  const f = fixture([{ type: 'question', title: 'A' }]); const other = join(f.root, 'other.json'); fs.writeFileSync(other, '[{"type":"question","title":"B"}]');
  const module = new URL('../bin/lib/capture-operation.ts', import.meta.url).href;
  const r = await f.run({ event: event => {
    if (event !== 'before-lock') return;
    const code = `import {captureOperation} from ${JSON.stringify(module)};const r=await captureOperation(${JSON.stringify(f.vault)},${JSON.stringify(other)},'stable_key',{now:${JSON.stringify(now)}});process.exit(r.errors.length?1:0)`;
    assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: testEnv(), stdio: 'ignore', timeout: CHILD_LIMIT_MS }).status, 0);
  } });
  assert.equal(r.errors[0].code, 'INPUT_CHANGED'); assert.equal(bytes(f.vault).length, 1); assert.match(bytes(f.vault)[0][0], /-b.md$/);
  assert.equal((await captureOperation(f.vault, other, 'stable_key', { now })).historical, true);
});
test('two live opt-in writers cannot share the vault lock', async () => {
  const f = fixture(); const module = new URL('../bin/lib/capture-operation.ts', import.meta.url).href;
  await f.run({ event: event => {
    if (event !== 'locked') return;
    const code = `import {captureOperation} from ${JSON.stringify(module)};console.log(JSON.stringify(await captureOperation(${JSON.stringify(f.vault)},${JSON.stringify(f.path)},'competitor',{now:${JSON.stringify(now)},lockWait:{waitMs:0}})))`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: testEnv(), encoding: 'utf8', timeout: CHILD_LIMIT_MS });
    assert.equal(JSON.parse(child.stdout).errors[0].code, 'LOCK_BUSY'); assert.deepEqual(bytes(f.vault), []);
  } });
  assert.equal(bytes(f.vault).length, 2);
});
test('canonical object keys replay identically; array order and semantic options change identity', async () => {
  const f = fixture([{ type: 'question', title: 'One', topics: ['a', 'b'] }]); assert.equal((await f.run()).errors.length, 0);
  fs.writeFileSync(f.path, JSON.stringify([{ topics: ['a', 'b'], title: 'One', type: 'question' }])); assert.equal((await f.run()).historical, true);
  assert.equal((await f.run({ ackDataEgress: true })).errors[0].code, 'INPUT_CHANGED');
  fs.writeFileSync(f.path, JSON.stringify([{ topics: ['b', 'a'], title: 'One', type: 'question' }])); assert.equal((await f.run()).errors[0].code, 'INPUT_CHANGED');
});
test('CLI historical flags, ingest/consent refusals, and validation/conflict/storage/finalization exits', () => {
  const run = (f, key, extra = [], nodeArgs = []) => {
    const r = spawnSync(process.execPath, [...nodeArgs, CLI, 'capture', '--batch', f.path, '--operation-id', key, '--vault', f.vault, ...extra], { env: testEnv(), encoding: 'utf8' });
    return { status: r.status, report: JSON.parse(r.stdout) };
  };
  const f = fixture(); assert.equal(run(f, 'key').status, 0); const before = bytes(f.vault);
  const replay = run(f, 'key'); assert.equal(replay.status, 0); assert.equal(replay.report.replay, true); assert.equal(replay.report.historical, true); assert.deepEqual(bytes(f.vault), before);
  const bad = fixture([{ type: 'note', title: 'Bad' }]); assert.equal(run(bad, 'bad').status, 1); assert.deepEqual(bytes(bad.vault), []);
  const ingest = fixture(); ingest.path = join(ingest.root, 'urls.txt'); fs.writeFileSync(ingest.path, 'https://example.test'); assert.equal(run(ingest, 'ingest').status, 2); assert.deepEqual(bytes(ingest.vault), []);
  const consent = fixture([{ type: 'source', title: 'Body', url: 'https://example.test', content: 'consented fixture text', storeBody: true }]);
  assert.equal(run(consent, 'body').status, 1); assert.deepEqual(bytes(consent.vault), []); assert.equal(run(consent, 'body', ['--ack-data-egress']).status, 0);
  fs.writeFileSync(f.path, '[{"type":"question","title":"First","body":"collision"}]'); assert.equal(run(f, 'conflict').status, 1); assert.deepEqual(bytes(f.vault), before);
  const manifest = fixture(); fs.mkdirSync(join(manifest.vault, '.vault-manifest.json')); const m = run(manifest, 'manifest'); assert.equal(m.status, 1); assert.equal(m.report.errors[0].code, 'MANIFEST_IO'); assert.equal(bytes(manifest.vault).length, 2);
  const storage = fixture(); const inject = join(storage.root, 'inject.mjs');
  fs.writeFileSync(inject, "import fs from 'node:fs';import{syncBuiltinESMExports}from'node:module';fs.linkSync=()=>{throw Object.assign(new Error('injected EACCES'),{code:'EACCES'})};syncBuiltinESMExports();");
  const s = run(storage, 'storage', [], ['--import', inject]); assert.equal(s.status, 1); assert.equal(s.report.errors[0].code, 'ARTIFACT_IO'); assert.equal(s.report.errors[0].retryable, false); assert.deepEqual(bytes(storage.vault), []);
});
test('actual temporary-open and rename failures preserve prior receipt bytes', async () => {
  const mutable = (await import('node:fs')).default; const { syncBuiltinESMExports } = await import('node:module');
  for (const method of ['openSync', 'renameSync']) {
    const f = fixture(); const original = mutable[method]; let calls = 0; let prior;
    mutable[method] = (...args) => {
      const destination = String(args[method === 'renameSync' ? 1 : 0]);
      if ((method === 'renameSync' ? destination.endsWith('stable_key.json') : destination.includes(join('.capture-operations', '.rv-atomic-'))) && ++calls === 3) {
        prior = fs.readFileSync(join(f.vault, '.capture-operations/stable_key.json'), 'utf8');
        fail('EACCES');
      }
      return original(...args);
    };
    syncBuiltinESMExports(); let result;
    try { result = await f.run(); } finally { mutable[method] = original; syncBuiltinESMExports(); }
    assert.equal(result.errors[0].code, 'RECEIPT_IO'); assert.equal(result.created.length, 1); assert.equal(bytes(f.vault).length, 1);
    assert.equal(fs.readFileSync(join(f.vault, '.capture-operations/stable_key.json'), 'utf8'), prior);
    assert.equal((await f.run()).operation.phase, 'complete'); assert.equal(bytes(f.vault).length, 2);
  }
});
test('connected host paths output is explicit without installing a host', () => {
  const f = fixture(); const r = spawnSync(process.execPath, [CLI, 'host', 'paths', '--vault', f.vault], { env: testEnv(), encoding: 'utf8' });
  assert.equal(r.status, 0); const result = JSON.parse(r.stdout);
  assert.equal(result.vault, f.vault); assert.equal(result.cli, CLI); assert.equal(result.package, REPO_ROOT); assert.equal(result.assets, join(REPO_ROOT, 'skills', 'research-teach', 'assets'));
});
test('unwritable receipt directory reports receipt I/O and creates no artifacts', async () => {
  const f = fixture(); fs.writeFileSync(join(f.vault, '.capture-operations'), 'obstruction');
  const result = await f.run(); assert.equal(result.errors[0].code, 'RECEIPT_IO'); assert.equal(result.recoveryStateCreated, false); assert.deepEqual(bytes(f.vault), []);
});
test('every failing entry is reported, an unresolved reference is INPUT_INVALID, nothing is written', async () => {
  const f = fixture([{ type: 'question', title: 'Good' }, { type: 'question', title: 'Bad A', state: 'nonsense' }, { type: 'question', title: 'Bad B', state: 'alsobad' }, { type: 'note', title: 'Dangling', sources: ['2026-01-01-invented'], body: 'x' }]);
  const r = await f.run();
  assert.deepEqual(r.errors.map(e => [e.index, e.code]), [[1, 'INPUT_INVALID'], [2, 'INPUT_INVALID'], [3, 'INPUT_INVALID']]);
  assert.match(r.errors[2].error, /^unresolved reference: 2026-01-01-invented/);
  assert.equal(r.recoveryStateCreated, false); assert.deepEqual(bytes(f.vault), []); assert.equal(r.results.length, 1);
  const g = fixture([{ type: 'question', title: 'Bad', state: 'nonsense' }, { type: 'question', title: 'Same' }, { type: 'question', title: 'Same' }]);
  assert.deepEqual((await g.run()).results.map(x => [x.index, x.reuseOf]), [[1, undefined], [2, 1]]);
});
test('capture operation preparation refuses an unresolved related reference', async t => {
  const f = fixture([{ type: 'question', title: 'Dependent', related: ['2026-11-12-missing'] }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  put(f.vault, 'question', '2026-11-12-existing');
  const before = bytes(f.vault);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'INPUT_INVALID', index: 0, retryable: false, error: 'unresolved reference: 2026-11-12-missing; use actual reused IDs when replanning' }]);
  assert.deepEqual(bytes(f.vault), before);
  assert.deepEqual(fs.readdirSync(join(f.vault, '.capture-operations')), []);
});
test('capture operation preparation refuses an unresolved contributing id', async t => {
  const f = fixture([{ type: 'synthesis', title: 'Dependent', contributingIds: ['2026-11-12-missing'] }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  put(f.vault, 'question', '2026-11-12-existing');
  const before = bytes(f.vault);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'INPUT_INVALID', index: 0, retryable: false, error: 'unresolved reference: 2026-11-12-missing; use actual reused IDs when replanning' }]);
  assert.deepEqual(bytes(f.vault), before);
  assert.deepEqual(fs.readdirSync(join(f.vault, '.capture-operations')), []);
});
test('capture operation reports a reference matching two entries as DESTINATION_CONFLICT', async () => {
  const f = fixture([{ type: 'note', title: 'Dependent', sources: ['2026-11-12-shared'] }]);
  put(f.vault, 'source', '2026-11-12-shared', { source_type: 'article', source_url: 'https://example.test/a' });
  put(f.vault, 'question', '2026-11-12-shared');
  const before = bytes(f.vault);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'ambiguous reference: 2026-11-12-shared; use actual reused IDs when replanning' }]);
  assert.deepEqual(bytes(f.vault), before);
});
test('capture operation reports an invalid type named conflict as INPUT_INVALID', async () => {
  const f = fixture([{ type: 'conflict', title: 'Bad' }]);
  const { errors } = await f.run();
  assert.deepEqual(errors, [{ code: 'INPUT_INVALID', index: 0, retryable: false, error: 'invalid type: conflict' }]);
  assert.deepEqual(bytes(f.vault), []);
});
test('a lock whose owner file could not be written is removed, not left to block later writers', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const f = fixture(); fs.mkdirSync(join(f.vault, '.capture-operations'));
  // ponytail: umask is process-wide; fine while this file's tests run one after another.
  const old = process.umask(0o300);
  let blocked; try { blocked = await f.run(); } finally { process.umask(old); }
  assert.equal(blocked.errors[0].code, 'RECEIPT_IO'); assert.equal(blocked.errors[0].phase, 'lock'); assert.equal(fs.existsSync(join(f.vault, '.capture-operations/writer.lock')), false);
  assert.equal((await f.run()).errors.length, 0);
});

// Issue 72 items 1, 2, 3, 5 and 6. Item 4 (Windows paths) has no test: the suite does not run on Windows.
test('issue 72 item 1: the next lock holder removes the temporary link a killed writer left, and no other file', async () => {
  const f = fixture(); const module = new URL('../bin/lib/capture-operation.ts', import.meta.url).href;
  const code = `import { captureOperation } from ${JSON.stringify(module)}; await captureOperation(${JSON.stringify(f.vault)},${JSON.stringify(f.path)},'stable_key',{now:${JSON.stringify(now)},event:e=>{if(e==='published')process.kill(process.pid,'SIGKILL')}})`;
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: testEnv(), stdio: 'ignore', timeout: CHILD_LIMIT_MS }).signal, 'SIGKILL');
  const dir = join(f.vault, 'questions'), litter = () => fs.readdirSync(dir).filter(n => n.endsWith('.tmp'));
  assert.equal(litter().length, 1);
  fs.writeFileSync(join(dir, 'other.md.tmp'), 'not this protocol\'s');
  fs.rmSync(join(f.vault, '.capture-operations/writer.lock'), { recursive: true });
  assert.equal((await f.run()).operation.phase, 'complete');
  assert.deepEqual(litter(), ['other.md.tmp']);
});
test('issue 72 item 2: an entry takes the mode capture without --operation-id gives one', { skip: process.platform === 'win32' }, async () => {
  const { captureEntry } = await import('../bin/lib/capture-entry.ts');
  const f = fixture([{ type: 'question', title: 'By the operation' }]);
  // ponytail: umask is process-wide; fine while this file's tests run one after another.
  const old = process.umask(0o002);
  let op, legacy; try { op = await f.run(); legacy = captureEntry(f.vault, { type: 'question', title: 'By capture', now }).path; } finally { process.umask(old); }
  assert.equal(op.operation.phase, 'complete');
  const mode = p => fs.statSync(p).mode & 0o777;
  assert.equal(mode(legacy), 0o664);
  assert.equal(mode(op.created[0].path), 0o664);
});
test('issue 72 item 3: LOCK_BUSY says when the lock holds no owner.json', async () => {
  const f = fixture(); const lock = join(f.vault, '.capture-operations/writer.lock');
  fs.mkdirSync(lock, { recursive: true });
  const bare = (await f.run({ lockWait: { waitMs: 0 } })).errors[0];
  assert.equal(bare.code, 'LOCK_BUSY'); assert.match(bare.error, /holds no owner\.json/); assert.doesNotMatch(bare.error, /inspect owner\.json/);
  fs.writeFileSync(join(lock, 'owner.json'), '{}');
  const named = (await f.run({ lockWait: { waitMs: 0 } })).errors[0];
  assert.equal(named.code, 'LOCK_BUSY'); assert.match(named.error, /inspect owner\.json/);
  // A lock that could not be made for another reason than that it exists is not called a lock with no owner.json.
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  const g = fixture(); const ops = join(g.vault, '.capture-operations'); fs.mkdirSync(ops); fs.chmodSync(ops, 0o500);
  let denied; try { denied = (await g.run()).errors[0]; } finally { fs.chmodSync(ops, 0o700); }
  assert.equal(denied.code, 'RECEIPT_IO'); assert.match(denied.error, /needs write access to/);
});
test('issue 72 item 5: a replay checks a reused source by the rules it was reused by, and any other reused entry by its bytes', async () => {
  const { applyVerification } = await import('../bin/commands/verify.ts');
  const src = { type: 'source', title: 'A page', url: 'https://example.com/a' }, q = { type: 'question', title: 'Asked' };
  const change = (p, from, to) => fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(from, to));
  const cases = [
    ['verified', src, (p, id, v) => applyVerification(v, { id, method: 'existence-check', result: 'confirmed' }), true],
    ['gone', src, p => fs.unlinkSync(p), false],
    ['superseded', src, p => change(p, 'status: active', 'status: superseded'), false],
    ['another URL', src, p => change(p, 'https://example.com/a', 'https://example.com/b'), false],
    ['another type', src, p => change(p, 'type: source', 'type: note'), false],
    ['a question reused for its bytes, then edited', q, p => change(p, '# Asked', '# Asked\n\nThe opposite claim.'), false],
  ];
  for (const [name, spec, edit, completes] of cases) {
    const f = fixture([spec, { type: 'question', title: 'After' }]);
    const first = join(f.root, 'first.json'); fs.writeFileSync(first, JSON.stringify([spec]));
    assert.equal((await captureOperation(f.vault, first, 'first_key', { now })).operation.phase, 'complete', name);
    const failed = await f.run({ event: (e, row) => { if (e === 'artifact' && row.index === 1) fail('EBUSY'); } });
    assert.deepEqual(failed.operation.results.map(r => r.state), ['reused', 'pending'], name);
    const path = join(f.vault, failed.operation.results[0].path);
    edit(path, failed.operation.results[0].id, f.vault);
    const edited = fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null;
    const replay = await f.run();
    if (!completes) { assert.equal(replay.errors[0]?.code, 'DESTINATION_CONFLICT', name); assert.equal(replay.errors[0].index, 0, name); continue; }
    assert.deepEqual(replay.errors, [], name); assert.equal(replay.operation.phase, 'complete', name);
    assert.equal(fs.readFileSync(path, 'utf8'), edited, name);
  }
});
test('issue 118: replay reports a reused source that lost its URL as unsuitable and publishes nothing', async t => {
  const url = 'https://example.org/page';
  const f = fixture([{ type: 'source', title: 'Planned', url }, { type: 'question', title: 'After' }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const id = put(f.vault, 'source', '2026-01-01-original', { source_type: 'article', source_url: url });
  const first = await f.run({ event: (e, receipt) => { if (e === 'receipt' && receipt.phase === 'writing') fail('EIO'); } });
  assert.equal(first.errors[0]?.code, 'RECEIPT_IO');
  const receipt = JSON.parse(fs.readFileSync(join(f.vault, '.capture-operations/stable_key.json'), 'utf8'));
  assert.equal(receipt.phase, 'prepared');
  assert.deepEqual(receipt.results.map(row => row.state), ['reused', 'pending']);
  const path = join(f.vault, 'sources', `${id}.md`);
  fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replace(/^source_url: .*\n/m, ''));
  const before = bytes(f.vault);
  const names = fs.readdirSync(f.vault, { recursive: true }).sort();

  const replay = await f.run();
  assert.deepEqual(replay.errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'reused source no longer suitable' }]);
  assert.equal(replay.operation.phase, 'needs-repair');
  assert.deepEqual(replay.created, []);
  assert.deepEqual(bytes(f.vault), before);
  assert.deepEqual(fs.readdirSync(f.vault, { recursive: true }).sort(), names);
});
test('issue 72 item 6: every plan entry that cannot be read is reported, and nothing is written', async () => {
  const f = fixture(['not an object', { type: 'question', title: 'Good' }, 42, { type: 'note', title: 'One', contentFile: 'missing-1.txt' }, { type: 'note', title: 'Two', contentFile: 'missing-2.txt' }]);
  const r = await f.run();
  assert.deepEqual(r.errors.map(e => [e.index, e.code]), [[0, 'INPUT_INVALID'], [2, 'INPUT_INVALID'], [3, 'INPUT_INVALID'], [4, 'INPUT_INVALID']]);
  assert.match(r.errors[2].error, /missing-1\.txt/); assert.match(r.errors[3].error, /missing-2\.txt/);
  assert.equal(r.recoveryStateCreated, false); assert.deepEqual(bytes(f.vault), []);
});

test('R08 round2 atomicJson receipts use explicit private permissions', async t => {
  if (process.platform === 'win32') return t.skip('POSIX permission bits unavailable on Windows');
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  assert.deepEqual((await f.run()).errors, []);
  assert.equal(fs.statSync(join(f.vault, '.capture-operations/stable_key.json')).mode & 0o777, 0o600);
});

// S-13: an entry a vault holds under a hand-chosen name that is an Object.prototype member resolves as any other id
// when the operation checks references.
test('S-13: capture --batch --operation-id captures a reference to an existing entry named __proto__, constructor, toString or hasOwnProperty', () => {
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const f = fixture([{ type: 'note', title: 'Note one', sources: [name], body: 'x' }]);
    put(f.vault, 'source', name, { created: '2026-01-01', source_type: 'article', source_url: 'https://example.com/s' });
    const r = spawnSync(process.execPath, [CLI, 'capture', '--batch', f.path, '--operation-id', 'key', '--vault', f.vault], { env: testEnv(), encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, `${name}: ${r.stdout}${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.errors, [], name);
    assert.equal(out.created.length, 1, name);
    assert.match(fs.readFileSync(out.created[0].path, 'utf8'), new RegExp(`^sources: \\[${name}\\]$`, 'm'), name);
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

function linkedVault(t, f) {
  const link = join(f.root, 'vault link');
  try { fs.symlinkSync(f.vault, link, 'dir'); }
  catch (e) {
    if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP'].includes(e.code)) throw e;
    t.skip(`directory symlinks unavailable: ${e.code}`);
    return;
  }
  return link;
}

test('capture through a vault symlink writes the real manifest and keeps the real receipt identity', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const link = linkedVault(t, f);
  if (!link) return;
  const result = await captureOperation(link, f.path, 'stable_key', { now });
  assert.deepEqual(result.errors, []);
  assert.equal(result.operation.phase, 'complete');
  const manifest = join(f.vault, '.vault-manifest.json');
  assert.ok(fs.lstatSync(manifest).isFile());
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest)).entries.map(row => row.id), ['2026-11-13-first', '2026-11-13-second']);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(JSON.parse(fs.readFileSync(join(f.vault, '.capture-operations/stable_key.json'))).vault, fs.realpathSync(f.vault));
});

test('a manifest shrink refusal through a vault symlink names the real path', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const link = linkedVault(t, f);
  if (!link) return;
  const manifest = join(f.vault, '.vault-manifest.json');
  const original = '{"entries":[{"id":"old-source","type":"source"}]}';
  fs.writeFileSync(manifest, original);
  const result = await captureOperation(link, f.path, 'stable_key', { now });
  assert.deepEqual(result.errors, [{ code: 'MANIFEST_IO', phase: 'manifest', retryable: false, error: `manifest not written: it would drop 1 listed entry that is not gone (old-source: sources/ is missing); remove ${join(f.vault, '.vault-manifest.json')} to accept the shrink` }]);
  assert.equal(fs.readFileSync(manifest, 'utf8'), original);
  assert.equal(fs.existsSync(join(f.vault, 'sources')), false);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

for (const [name, corrupt, message, late] of [
  ['null', () => null, 'invalid receipt identity or structure'],
  ['a list', () => [], 'invalid receipt identity or structure'],
  ['a null row', receipt => ({ ...receipt, results: [null, receipt.results[1]] }), 'invalid receipt result'],
  ['null appearing before lock acquisition', () => null, 'invalid receipt identity or structure', true],
]) {
  test(`a receipt containing ${name} is refused without changing vault files`, async t => {
    const f = fixture();
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
    assert.deepEqual((await f.run()).errors, []);
    const receipt = join(f.vault, '.capture-operations/stable_key.json');
    fs.writeFileSync(receipt, JSON.stringify(corrupt(JSON.parse(fs.readFileSync(receipt)))));
    const snapshot = () => fs.readdirSync(f.vault, { recursive: true }).sort().map(name => {
      const path = join(f.vault, name);
      return [name, fs.lstatSync(path).isFile() ? fs.readFileSync(path) : null];
    });
    const before = snapshot();
    const original = fs.readFileSync(receipt);
    if (late) fs.unlinkSync(receipt);
    const result = await f.run({ event: name => { if (late && name === 'before-lock') fs.writeFileSync(receipt, original); } });
    assert.deepEqual(result.errors, [{ code: 'RECEIPT_IO', phase: 'receipt', retryable: false, error: message }]);
    assert.equal(result.recoveryStateCreated, false);
    assert.deepEqual(snapshot(), before);
  });
}

test('a complete receipt appearing before lock acquisition is returned as a historical replay', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  assert.deepEqual((await f.run()).errors, []);
  const receipt = join(f.vault, '.capture-operations/stable_key.json');
  const original = fs.readFileSync(receipt);
  const artifacts = bytes(f.vault);
  fs.unlinkSync(receipt);
  const replay = await f.run({ event: name => { if (name === 'before-lock') fs.writeFileSync(receipt, original); } });
  assert.equal(replay.historical, true);
  assert.equal(replay.replay, true);
  assert.equal(replay.recoveryStateCreated, true);
  assert.deepEqual(replay.errors, []);
  assert.deepEqual(fs.readFileSync(receipt), original);
  assert.deepEqual(bytes(f.vault), artifacts);
});

for (const [name, corrupt] of [
  ['has a different path', row => { row.path = 'questions/2026-11-13-one.md'; }],
  ['has a different fingerprint', row => { row.fingerprint = `sha256:${'0'.repeat(64)}`; }],
  ['points to itself', row => { row.reuseOf = 1; }],
]) {
  test(`a receipt whose reused row ${name} is refused without changing vault files`, async t => {
    const f = fixture([{ type: 'source', title: 'One', url: 'https://example.test' }, { type: 'source', title: 'Alias', url: 'https://example.test' }]);
    t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
    assert.deepEqual((await f.run()).errors, []);
    const path = join(f.vault, '.capture-operations/stable_key.json');
    const receipt = JSON.parse(fs.readFileSync(path));
    assert.equal(receipt.results[1].reuseOf, 0);
    corrupt(receipt.results[1]);
    fs.writeFileSync(path, JSON.stringify(receipt));
    const before = vaultFiles(f.vault);

    const result = await f.run();
    assert.deepEqual(result.errors, [{ code: 'RECEIPT_IO', phase: 'receipt', retryable: false, error: 'invalid receipt reuse' }]);
    assert.deepEqual(vaultFiles(f.vault), before);
  });
}

test('the lock owner started time was sampled before the before-lock event', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  let beforeLock, owner;
  const before = Date.now();
  const result = await f.run({ event: (name, detail) => {
    if (name === 'before-lock') {
      beforeLock = Date.now();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    if (name === 'locked') owner = JSON.parse(fs.readFileSync(join(detail.lock, 'owner.json')));
  } });
  assert.deepEqual(result.errors, []);
  const started = new Date(owner.started);
  assert.equal(started.toISOString(), owner.started);
  assert.ok(started.getTime() >= before && started.getTime() <= beforeLock);
});

test('the manifest uses the run day while the explicit day is frozen in the receipt and entries', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const before = new Date().toISOString().slice(0, 10);
  const result = await f.run({ now: '2001-02-03' });
  const after = new Date().toISOString().slice(0, 10);
  assert.deepEqual(result.errors, []);
  assert.ok([before, after].includes(JSON.parse(fs.readFileSync(join(f.vault, '.vault-manifest.json'))).generated));
  assert.equal(JSON.parse(fs.readFileSync(join(f.vault, '.capture-operations/stable_key.json'))).created, '2001-02-03');
  assert.deepEqual(result.created.map(row => readEntry(row.path).data.created), ['2001-02-03', '2001-02-03']);
});

test('one clock read supplies the lock, receipt, entry id and manifest across midnight', async t => {
  const f = fixture([{ type: 'question', title: 'First' }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const RealDate = globalThis.Date;
  let reads = 0, owner, result;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [reads++ === 0 ? '2026-01-31T23:59:59.999Z' : '2026-02-01T00:00:00.000Z']));
    }
  };
  try {
    result = await captureOperation(f.vault, f.path, 'stable_key', { event: (name, detail) => {
      if (name === 'locked') owner = JSON.parse(fs.readFileSync(join(detail.lock, 'owner.json')));
    } });
  } finally {
    globalThis.Date = RealDate;
  }

  assert.deepEqual(result.errors, []);
  assert.equal(owner.started, '2026-01-31T23:59:59.999Z');
  assert.equal(JSON.parse(fs.readFileSync(join(f.vault, '.capture-operations/stable_key.json'))).created, '2026-01-31');
  assert.equal(result.created[0].id.slice(0, 10), '2026-01-31');
  assert.equal(JSON.parse(fs.readFileSync(join(f.vault, '.vault-manifest.json'))).generated, '2026-01-31');
  assert.equal(reads, 1);
});

test('a plan object reports the default fault index without writing to the vault', async t => {
  const f = fixture({});
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  assert.deepEqual((await f.run()).errors, [{ code: 'INPUT_INVALID', index: -1, retryable: false, error: 'plan must be a non-empty JSON array' }]);
  assert.deepEqual(fs.readdirSync(f.vault), []);
});

test('a truthy non-string contentFile is reported at its plan index with the contentFile type error', async t => {
  const f = fixture([{ type: 'question', title: 'Good' }, { type: 'question', title: 'Bad', contentFile: 42 }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  assert.deepEqual((await f.run()).errors, [{ code: 'INPUT_INVALID', index: 1, retryable: false, error: 'contentFile must be a string' }]);
  assert.deepEqual(fs.readdirSync(f.vault), []);
});

test('a falsy contentFile reads no file', async t => {
  const f = fixture([
    { type: 'question', title: 'First', content: 'First question', contentFile: '' },
    { type: 'question', title: 'Second', content: 'Second question', contentFile: 0 },
    { type: 'question', title: 'Third', content: 'Third question', contentFile: false },
  ]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  assert.deepEqual((await f.run()).errors, []);
  assert.equal(walkEntries(f.vault).length, 3);
  assert.equal(JSON.parse(fs.readFileSync(join(f.vault, '.capture-operations/stable_key.json'))).phase, 'complete');
});

test('a reused source resumes with a receipt whose date and fingerprint are single-item arrays', async t => {
  const f = fixture([{ type: 'source', title: 'Source', url: 'https://example.test/a' }]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  assert.deepEqual((await captureOperation(f.vault, f.path, 'seed', { now })).errors, []);
  assert.deepEqual((await f.run()).errors, []);
  const path = join(f.vault, '.capture-operations/stable_key.json');
  const receipt = JSON.parse(fs.readFileSync(path));
  receipt.phase = 'prepared';
  receipt.manifest = 'pending';
  receipt.created = ['2026-11-13'];
  receipt.results[0].fingerprint = [receipt.results[0].fingerprint];
  receipt.results[0].reason = { custom: true };
  receipt.errors = [null];
  fs.writeFileSync(path, JSON.stringify(receipt));
  const artifacts = bytes(f.vault);
  const resumed = await f.run({ now: '2001-02-03' });
  assert.deepEqual(resumed.errors, []);
  assert.equal(resumed.operation.phase, 'complete');
  assert.deepEqual(resumed.operation.created, ['2026-11-13']);
  assert.deepEqual(resumed.skipped, [{ index: 0, id: '2026-11-13-source', reason: { custom: true } }]);
  assert.deepEqual(bytes(f.vault), artifacts);
});

const LEGACY_BODY = '# Old page\n\nPreviously stored page text.\n';
const LEGACY_STORED = {
  type: 'source', title: 'Old page', url: 'https://example.test/old', content: 'Previously stored page text.', storeBody: true,
};

test('a storeBody plan refuses an old-form source with identical text without duplicating it', async t => {
  const f = fixture([LEGACY_STORED]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  put(f.vault, 'source', '2026-01-01-existing', { source_url: LEGACY_STORED.url, content_hash: sha256Tagged(LEGACY_STORED.content) },
    LEGACY_BODY);
  const before = vaultFiles(f.vault);
  const reply = await f.run({ ackDataEgress: true });
  assert.deepEqual(reply.errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'unsuitable existing source: 2026-01-01-existing' }]);
  assert.deepEqual(vaultFiles(f.vault), before);
});

test('replaying an incomplete old-form receipt refuses the changed rendering without touching artifacts', async t => {
  const f = fixture([LEGACY_STORED]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const { created: [{ path }] } = await f.run({ ackDataEgress: true });
  const old = fs.readFileSync(path, 'utf8').split('# Old page\n')[0] + LEGACY_BODY;
  fs.writeFileSync(path, old);
  const receiptPath = join(f.vault, '.capture-operations/stable_key.json');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  receipt.phase = 'writing';
  receipt.manifest = 'pending';
  receipt.results[0].fingerprint = sha256Tagged(old);
  fs.writeFileSync(receiptPath, JSON.stringify(receipt) + '\n');
  fs.unlinkSync(join(f.vault, '.vault-manifest.json'));
  const before = vaultFiles(f.vault);
  const reply = await f.run({ ackDataEgress: true });
  assert.deepEqual(reply.errors, [{ code: 'INPUT_CHANGED', index: 0, retryable: false, error: 'prepared content changed; implementation/defaults are incompatible' }]);
  assert.deepEqual(vaultFiles(f.vault), before);
});

test('replaying a receipt that reused an old-form source records the conflict without changing entries', async t => {
  const f = fixture([LEGACY_STORED]);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const id = '2026-01-01-existing';
  put(f.vault, 'source', id, { source_url: LEGACY_STORED.url, content_hash: sha256Tagged(LEGACY_STORED.content) },
    '# Old page\n```\nPreviously stored page text.\n```\n');
  await f.run({ ackDataEgress: true, event: (name, receipt) => {
    if (name === 'receipt' && receipt.phase === 'writing') fail('EIO');
  } });
  const source = join(f.vault, 'sources', id + '.md');
  const receiptPath = join(f.vault, '.capture-operations/stable_key.json');
  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.phase, 'prepared');
  assert.deepEqual(receipt.results.map(row => [row.id, row.state]), [[id, 'reused']]);
  // Model the older writer's source and the fingerprint it saved for the reuse.
  const old = fs.readFileSync(source, 'utf8').split('# Old page\n')[0] + LEGACY_BODY;
  fs.writeFileSync(source, old);
  receipt.results[0].fingerprint = sha256Tagged(old);
  fs.writeFileSync(receiptPath, JSON.stringify(receipt) + '\n');
  const before = vaultFiles(f.vault);
  before.delete(receiptPath);

  const replay = await f.run({ ackDataEgress: true });
  const errors = [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: 'reused source no longer suitable' }];
  const saved = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.deepEqual([replay.errors, replay.created, saved.phase, saved.errors], [errors, [], 'needs-repair', errors]);
  const after = vaultFiles(f.vault);
  after.delete(receiptPath);
  assert.deepEqual(after, before);
});

test('an operation deletes the abandoned temporary file of an operation and leaves one of an ordinary write', async t => {
  const f = fixture();
  const root = fs.realpathSync(f.root);
  assert.match(relative(fs.realpathSync(tmpdir()), root), /^rv-op \$; [^/\\]+$/);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = join(f.vault, 'questions');
  fs.mkdirSync(folder);
  const operation = join(folder, 'abandoned.md.12345678-1234-1234-1234-123456789abc.tmp');
  const atomic = join(folder, '.rv-atomic-12345678-1234-1234-1234-123456789abc.tmp');
  fs.writeFileSync(operation, 'abandoned operation');
  fs.writeFileSync(atomic, 'ordinary write');
  assert.equal((await f.run()).operation.phase, 'complete');
  assert.equal(fs.existsSync(operation), false);
  assert.equal(fs.readFileSync(atomic, 'utf8'), 'ordinary write');
});

test('resumable capture waits for a lock that is released', { timeout: 5000 }, async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const lock = takeWriterLock(f.vault, 'other-writer', new Date());
  assert.equal(lock.stage, undefined);
  const pending = f.run({ lockWait: { waitMs: 2000, pollMs: 1 } });
  try {
    await nextTurn();
    assert.equal(fs.existsSync(join(f.vault, '.capture-operations', 'stable_key.json')), false);
  } finally { lock.release(); }
  const result = await pending;
  assert.deepEqual(result.errors, []);
  assert.equal(result.operation.phase, 'complete');
});

test('LOCK_BUSY is retryable while the holder runs, and not when its state is unknown', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const lock = takeWriterLock(f.vault, 'other-writer', new Date());
  assert.equal(lock.stage, undefined);
  t.after(lock.release);
  const owner = join(lock.lock, 'owner.json');
  for (const retryable of [true, false]) {
    if (!retryable) fs.writeFileSync(owner, '{}');
    const before = vaultFiles(f.vault);
    const result = await f.run({ lockWait: { waitMs: 0 } });
    assert.deepEqual(vaultFiles(f.vault), before);
    assert.equal(result.errors[0]?.code, 'LOCK_BUSY');
    assert.equal(result.errors[0].retryable, retryable);
  }
});

test('an error of whenHeld writes no receipt and no entry, and frees the lock', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const privateFolder = join(f.vault, '.capture-operations');
  fs.mkdirSync(privateFolder);
  const before = fs.readdirSync(f.vault, { recursive: true }).sort();
  const fault = new Error('stop under the lock');
  await assert.rejects(async () => await f.run({ whenHeld() {
    assert.equal(fs.existsSync(join(privateFolder, 'writer.lock', 'owner.json')), true);
    throw fault;
  } }), error => error === fault);
  assert.deepEqual(fs.readdirSync(f.vault, { recursive: true }).sort(), before);
});

test('a resumable capture that cannot read its lock record back says that the lock is still there', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const lock = join(f.vault, '.capture-operations', 'writer.lock');
  const owner = join(lock, 'owner.json');
  const open = fs.default.openSync;
  const opener = t.mock.method(fs.default, 'openSync', (path, ...rest) => path === owner ? fail('EIO') : open(path, ...rest));
  syncBuiltinESMExports();
  let result;
  try { result = await f.run({ lockWait: { waitMs: 0 } }); }
  finally { opener.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual([...vaultFiles(f.vault).keys()], [owner]);
  const { operationId, pid } = JSON.parse(fs.readFileSync(owner, 'utf8'));
  assert.deepEqual({ operationId, pid }, { operationId: 'stable_key', pid: process.pid });
  assert.deepEqual(result, { created: [], skipped: [], recoveryStateCreated: false, errors: [{ code: 'RECEIPT_IO', phase: 'lock', retryable: false,
    error: `writer lock ${lock}: failed at owner (EIO). The lock and its owner.json are still there. Stop all writers and other removals. To remove the lock run research-vault capture --remove-writer-lock --vault '${f.vault}'` }] });
});

test('a capture that leaves its lock folder is not retryable and writes nothing', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const lock = join(f.vault, '.capture-operations', 'writer.lock');
  fs.writeFileSync(join(f.vault, 'README.md'), 'kept bytes');
  const before = vaultFiles(f.vault);
  const { openSync, rmdirSync } = fs.default;
  const open = t.mock.method(fs.default, 'openSync', (path, ...args) => {
    if (String(path).startsWith(lock + sep)) fail('EAGAIN');
    return openSync(path, ...args);
  });
  const remove = t.mock.method(fs.default, 'rmdirSync', (path, ...args) => {
    if (path === lock) fail('EIO');
    return rmdirSync(path, ...args);
  });
  syncBuiltinESMExports();
  let result;
  try { result = await f.run(); }
  finally { open.mock.restore(); remove.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(vaultFiles(f.vault), before);
  assert.deepEqual(fs.readdirSync(lock), []);
  assert.equal(result.recoveryStateCreated, false);
  assert.deepEqual(result.errors, [{ code: 'RECEIPT_IO', phase: 'lock', retryable: false, error: `writer lock ${lock}: failed at owner (EAGAIN). `
    + `The lock folder could not be removed (EIO). writer lock ${lock}: holds no owner.json and names no process. `
    + 'Stop all writers and other removals. Check every machine with vault access for writers. '
    + `Only then run research-vault capture --remove-writer-lock --vault '${f.vault}' --ack-no-writers` }]);
});
