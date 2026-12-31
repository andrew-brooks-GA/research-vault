import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, cpSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, tmpVault, put, testEnv, vaultSnapshot } from './helpers.mjs';
import { spawnSync } from 'node:child_process';
import { fixVault } from '../bin/lib/lintrules.ts';
import { run } from '../bin/commands/lint.ts';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { parseFrontmatter } from '../bin/lib/frontmatter.ts';

function runWithHeldDate(vault) {
  const OriginalDate = Date;
  let constructions = 0;
  globalThis.Date = new Proxy(OriginalDate, {
    construct(Date, args) {
      constructions++;
      return args.length ? new Date(...args) : new Date('2020-01-02T00:00:00Z');
    },
  });
  try {
    return { result: run({ _: ['lint'], vault }), constructions };
  } finally {
    globalThis.Date = OriginalDate;
  }
}

test('lint run reads the clock once and forwards the held date to the manifest', async t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const { result, constructions } = runWithHeldDate(vault);
  assert.equal(await result, 0);
  assert.equal(constructions, 1);
  const manifest = JSON.parse(readFileSync(join(vault, '.vault-manifest.json'), 'utf8'));
  assert.equal(manifest.generated, '2020-01-02');
});

test('lint run reads the clock once even when a parse finding skips the manifest', async t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const id = put(vault, 'source', '2026-01-01-broken');
  writeFileSync(join(vault, 'sources', id + '.md'), 'broken\n');
  const { result, constructions } = runWithHeldDate(vault);
  assert.equal(await result, 1);
  assert.equal(constructions, 1);
});

test('--fix strips BOM and CRLF and re-serializes canonically', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  const f = join(dir, 'sources', '2026-01-01-a.md');
  writeFileSync(f, '﻿' + readFileSync(f, 'utf8').replace(/\n/g, '\r\n'), 'utf8');
  const { fixed } = fixVault(dir, REPO_ROOT);
  const after = readFileSync(f, 'utf8');
  assert.notEqual(after.charCodeAt(0), 0xFEFF);
  assert.ok(!/\r/.test(after));
  assert.ok(fixed > 0);
});

test('fixVault leaves an unreadable type intact and fixes the next entry', t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const id = put(vault, 'source', '2026-01-01-a', {
    type: { toString: 1 }, source_type: 'article', source_url: 'https://example.org/a',
  });
  const odd = join(vault, 'sources', `${id}.md`);
  const before = readFileSync(odd);
  const ordinary = join(vault, 'sources', '2026-01-01-b.md');
  const expected = '---\ntitle: Ordinary\ntype: source\nsource_type: article\nsource_url: "https://example.org/b"\n---\n# Ordinary\n';
  writeFileSync(ordinary, '\uFEFF' + expected.replaceAll('\n', '\r\n'));

  assert.deepEqual(fixVault(vault, REPO_ROOT), { fixed: 1 });
  assert.deepEqual(readFileSync(ordinary), Buffer.from(expected));
  assert.deepEqual(readFileSync(odd), before);
});

test('lint --fix via run() strips BOM/CRLF on a temp vault', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  const f = join(dir, 'sources', '2026-01-01-a.md');
  writeFileSync(f, '﻿' + readFileSync(f, 'utf8').replace(/\n/g, '\r\n'), 'utf8');
  const code = await run({ fix: true, vault: dir });
  const after = readFileSync(f, 'utf8');
  assert.notEqual(after.charCodeAt(0), 0xFEFF);
  assert.ok(!/\r/.test(after));
  assert.equal(code, 0, 'normalized vault lints clean');
});

test('lint --fix preserves the parsed values in a mixed verifications list', async t => {
  const root = mkdtempSync(join(tmpdir(), 'rv-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  const f = join(dir, 'sources', '2026-01-01-a.md');
  writeFileSync(f, readFileSync(f, 'utf8').replace(/^source_type:/m, '  - x\nsource_type:'));
  await run({ fix: true, vault: dir });
  assert.deepEqual(parseFrontmatter(readFileSync(f, 'utf8')).data.verifications, [
    { date: '2026-01-01', by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' },
    'x',
  ]);
});

function extraField(t, value) {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const id = put(vault, 'source', '2026-01-01-extra', { source_type: 'article', source_url: 'https://example.org/extra' });
  const path = join(vault, 'sources', `${id}.md`);
  const text = '\uFEFF' + readFileSync(path, 'utf8').replace(/^title:/m, `extra: ${value}\ntitle:`);
  writeFileSync(path, text);
  return { vault, path, text };
}

for (const [label, value, expected] of [
  ['a nested list', '[[a, b], c]', [['a', 'b'], 'c']],
  ['a 20-digit number', '12345678901234567890', '12345678901234567890'],
  ['leading zeroes', '007', '007'],
  ['minus zero', '-0', '-0'],
  ['a quote inside a word', "it's plain # discard this comment", "it's plain"],
]) {
  test(`lint --fix preserves ${label}`, async t => {
    const { vault, path } = extraField(t, value);
    await run({ _: ['lint'], vault, fix: true });
    assert.deepEqual(parseFrontmatter(readFileSync(path, 'utf8')).data.extra, expected);
  });
}

test('lint --fix quotes a closing bracket within a flow member', async t => {
  const { vault, path } = extraField(t, '["a]", b]');
  await run({ _: ['lint'], vault, fix: true });
  const fixed = readFileSync(path, 'utf8');
  assert.match(fixed, /^extra: \["a\]", b\]$/m);
  assert.deepEqual(parseFrontmatter(fixed).data.extra, ['a]', 'b']);
});

// Substitute a faulty serializer only for the deliberate reserialization by lint --fix.
function faultySerializer() {
  const frontmatter = new URL('../bin/lib/frontmatter.ts', import.meta.url).href;
  const substitute = 'data:text/javascript,' + encodeURIComponent(`
    import { serializeFrontmatter as serialize } from ${JSON.stringify(frontmatter)};
    export * from ${JSON.stringify(frontmatter)};
    export function serializeFrontmatter(data, body, order, options) {
      const text = serialize(data, body, order, options);
      return options?.preserve === false ? text.replace(/^extra: keep$/m, 'extra: changed') : text;
    }
  `);
  return '--import=data:text/javascript,' + encodeURIComponent(`
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      return specifier === './frontmatter.ts' && context.parentURL?.endsWith('/lintrules.ts')
        ? { url: ${JSON.stringify(substitute)}, shortCircuit: true } : next(specifier, context);
    } });
  `);
}

for (const [label, launcher, prefix] of [
  ['lint --fix stderr', 'bin/research-vault.mjs', ''],
  ['post-edit context', 'hooks/post-tool-use.mjs', 'research-vault: '],
]) {
  test(`${label} reports an entry left byte-identical after a failed round-trip`, t => {
    const { vault, path, text } = extraField(t, 'keep');
    const hook = prefix !== '';
    const result = spawnSync(process.execPath, [
      faultySerializer(), join(REPO_ROOT, launcher), ...(hook ? [] : ['lint', '--fix', '--json', '--vault', vault]),
    ], {
      cwd: vault, env: testEnv(hook ? { RESEARCH_VAULT_PATH: vault } : {}), encoding: 'utf8', timeout: 20000,
      input: hook ? JSON.stringify({ cwd: vault, tool_input: { file_path: path } }) : undefined,
    });
    assert.deepEqual(readFileSync(path), Buffer.from(text));
    assert.equal(result.status, hook ? 0 : 1, result.stderr);
    const message = hook ? JSON.parse(result.stdout).hookSpecificOutput.additionalContext : result.stderr;
    assert.ok(message.split('\n').some(line =>
      line === `${prefix}lint --fix left an entry as it is: frontmatter write refused for ${JSON.stringify(path)} at "extra": value does not round-trip`), message);
  });
}

// A vault under a directory holding a .research-vault.json with the k8s pair, and one entry carrying an alias.
function aliasVault() {
  const root = mkdtempSync(join(tmpdir(), 'rv-alias-'));
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"v","taxonomy_extensions":{"topic_aliases":{"k8s":"kubernetes"}}}');
  const dir = join(root, 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  const f = join(dir, 'sources', '2026-01-01-a.md');
  writeFileSync(f, readFileSync(f, 'utf8').replace(/^topics:.*$/m, 'topics: [k8s, kubernetes, tdd]'), 'utf8');
  return { dir, f };
}
const topicsOf = f => readFileSync(f, 'utf8').match(/^topics:.*$/m)[0];

test('lint --fix --topics rewrites aliased topics through built-in and vault pairs and deduplicates; --fix alone does not (spec 24 D3)', async () => {
  const { dir, f } = aliasVault();
  fixVault(dir, REPO_ROOT);
  assert.equal(topicsOf(f), 'topics: [k8s, kubernetes, tdd]', '--fix alone leaves topics');
  fixVault(dir, REPO_ROOT, { topics: true });
  assert.equal(topicsOf(f), 'topics: [kubernetes, test-driven-development]');
  const { dir: dir2, f: f2 } = aliasVault();
  const so = process.stdout.write; process.stdout.write = () => true;
  try { await run({ _: ['lint'], vault: dir2, fix: true, topics: true }); } finally { process.stdout.write = so; }
  assert.equal(topicsOf(f2), 'topics: [kubernetes, test-driven-development]', 'through run with a value-less --topics');
});

test('R08 fixVault replaces entries and leaves the old temporary name untouched', async t => {
  const { linkSync, rmSync, realpathSync } = await import('node:fs');
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-fix-atomic-')), 'v');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  const path = join(dir, 'sources', '2026-01-01-a.md');
  const raw = '\uFEFF' + readFileSync(path, 'utf8');
  writeFileSync(path, raw);
  writeFileSync(path + '.tmp', 'sentinel');
  linkSync(path, join(dir, 'original'));
  fixVault(dir, REPO_ROOT);
  assert.equal(readFileSync(path, 'utf8').startsWith('\uFEFF'), false);
  assert.equal(readFileSync(join(dir, 'original'), 'utf8'), raw);
  assert.equal(readFileSync(path + '.tmp', 'utf8'), 'sentinel');
});

test('R08 round2 lint --fix preserves private entry permissions', async t => {
  if (process.platform === 'win32') return t.skip('POSIX permission bits unavailable on Windows');
  const { chmodSync, statSync, rmSync, realpathSync } = await import('node:fs');
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-mode-')), 'v');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  const path = join(dir, 'sources', '2026-01-01-a.md');
  writeFileSync(path, '\uFEFF' + readFileSync(path, 'utf8')); chmodSync(path, 0o600);
  assert.equal(await run({ fix: true, vault: dir }), 0);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, 'utf8').startsWith('\uFEFF'), false);
});

test('lint --fix --topics rewrites a non-string topic that coerces to an alias key', t => {
  const { dir, f } = aliasVault();
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  writeFileSync(f, readFileSync(f, 'utf8').replace(/^topics:.*$/m, 'topics:\n  - [tdd]'));
  fixVault(dir, REPO_ROOT, { topics: true });
  assert.equal(topicsOf(f), 'topics: [test-driven-development]');
});

for (const [description, frontmatter, expected] of [
  ['a top-level map', 'extra:\n  name: "\'Wrapped\'"', { name: 'Wrapped' }],
  ['a list of scalars', 'extra: ["\'Wrapped\'"]', ['Wrapped']],
  ['a list row', 'extra:\n  - name: "\'Wrapped\'"', [{ name: 'Wrapped' }]],
  ['a nested list', 'extra:\n  - ["\'Wrapped\'"]', [['Wrapped']]],
]) {
  test(`lint --fix unwraps a quote artifact in ${description}`, t => {
    const root = mkdtempSync(join(tmpdir(), 'rv-lint-slot-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, 'v');
    cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
    const f = join(dir, 'sources', '2026-01-01-a.md');
    writeFileSync(f, readFileSync(f, 'utf8').replace(/^title:/m, frontmatter + '\ntitle:'));
    fixVault(dir, REPO_ROOT);
    assert.deepEqual(parseFrontmatter(readFileSync(f, 'utf8')).data.extra, expected);
  });
}

test('lint --fix leaves entries alone while another writer holds the lock', async t => {
  const vault = realpathSync(tmpVault());
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const id = put(vault, 'source', '2026-01-01-held', { source_type: 'article', source_url: 'https://example.org/held' });
  const entry = join(vault, 'sources', id + '.md');
  writeFileSync(entry, readFileSync(entry, 'utf8').replace(/\n/g, '\r\n'));
  const lock = takeWriterLock(vault, 'test-writer', new Date());
  assert.equal(lock.stage, undefined);
  const before = vaultSnapshot(vault);
  t.mock.method(process.stderr, 'write', () => true);
  const previous = process.env.RESEARCH_VAULT_LOCK_WAIT_MS;
  process.env.RESEARCH_VAULT_LOCK_WAIT_MS = '0';
  try {
    const status = await run({ _: ['lint'], vault, fix: true });
    assert.deepEqual(vaultSnapshot(vault), before);
    assert.equal(status, 1);
    assert.match(process.stderr.write.mock.calls[0].arguments[0], /^lint: nothing written: writer lock /);
  } finally {
    lock.release();
    if (previous === undefined) delete process.env.RESEARCH_VAULT_LOCK_WAIT_MS;
    else process.env.RESEARCH_VAULT_LOCK_WAIT_MS = previous;
  }
});
