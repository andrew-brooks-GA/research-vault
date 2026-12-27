import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const cli = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const goodId = '2026-01-01-alpha';
const otherId = '2026-01-01-beta';
const badId = '2026-01-01-broken';
const parseProblem = 'missing or malformed frontmatter';

function fixture(t, malformedId = badId) {
  const root = realpathSync(tmpVault('rv-malformed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.match(relative(realpathSync(tmpdir()), root), /^rv-malformed-[^/\\]+$/);
  const vault = join(root, 'vault');
  const repo = join(root, 'repo');
  mkdirSync(repo);
  put(vault, 'note', goodId, { title: 'Quartz alpha', related: [otherId] }, 'Shared quartz body\n');
  put(vault, 'note', otherId, { title: 'Quartz beta' }, 'Shared quartz body\n');
  const path = join(vault, 'notes', malformedId + '.md');
  writeFileSync(path, '---\ntitle: Broken\n');
  writeFileSync(join(repo, '.research-vault.json'), JSON.stringify({ vault }));
  const draft = 'draft.md';
  writeFileSync(join(repo, draft), `# Draft\n\n<!-- evidence: ${goodId} -->\n\nA claim.\n`);
  return { root, vault, repo, path, draft };
}

function run(program, args, { cwd, env, input }) {
  const result = spawnSync(process.execPath, [program, ...args], {
    cwd, env: testEnv(env), input, encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(result.error);
  return result;
}

function command({ vault, repo }, args) {
  return run(cli, [...args, '--vault', vault], { cwd: repo });
}

function snapshot(root) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [relative(root, path), entry.isDirectory() ? null : readFileSync(path).toString('base64')];
  }));
}

for (const [name, args, writer] of [
  ['check --check', draft => ['check', '--check', draft]],
  ['gate evidence', draft => ['gate', 'evidence', draft]],
  ['verify --id', () => ['verify', '--id', goodId, '--method', 'human-spot-check', '--result', 'confirmed'], true],
  ['manifest --rebuild', () => ['manifest', '--rebuild'], true],
]) {
  test(`${name} still refuses a vault with a malformed entry and changes no file`, t => {
    const sample = fixture(t);
    if (writer) mkdirSync(join(sample.vault, '.capture-operations'));
    const before = snapshot(sample.root);
    const result = command(sample, args(sample.draft));
    assert.deepEqual(snapshot(sample.root), before);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.includes(`notes/${badId}.md: ${parseProblem}`), result.stderr);
  });
}

const badPath = `notes/${badId}.md`;
const oneNotice = `1 entry is left out because it cannot be parsed: ${badPath}: ${parseProblem}. Run lint --check.`;

function searchIds(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).map(row => row.id);
}

function hook({ vault, repo }, name, event = {}) {
  return run(join(REPO_ROOT, 'hooks', name + '.mjs'), [], {
    cwd: repo, env: { RESEARCH_VAULT_PATH: vault },
    input: JSON.stringify({ cwd: vault, ...event }),
  });
}

function web(sample, input) {
  return hook(sample, 'pre-web', { tool_name: 'WebSearch', tool_input: input });
}

function webContext(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout, 'the hook emitted no context');
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

const hookBadId = '2026-01-01-filename-marker';
const hookBadLine = 'Frontmatter line marker';
const hookNotice = 'research-vault: 1 entry is left out because it cannot be parsed. Run lint --check.';

function hookFixture(t) {
  const sample = fixture(t, hookBadId);
  writeFileSync(sample.path, `---\ntitle: Broken\n${hookBadLine}\n---\n`);
  return sample;
}

function assertOmittedDetails(context) {
  assert.deepEqual([hookBadId, hookBadLine].filter(marker => context.includes(marker)), [], context);
}

test('search answers from the entries it can parse and names the one it left out', t => {
  const sample = fixture(t);
  const result = command(sample, ['search', '--text', 'quartz', '--json']);
  assert.deepEqual(searchIds(result), [goodId, otherId]);
  assert.equal(result.stderr, `search: ${oneNotice}\n`);
  assert.ok(!readdirSync(sample.vault).includes('.vault-manifest.json'));
});

test('search --body names a malformed entry once', t => {
  const result = command(fixture(t), ['search', '--body', 'shared quartz', '--json']);
  assert.deepEqual(searchIds(result), [goodId, otherId]);
  assert.equal(result.stderr, `search: ${oneNotice}\n`);
});

test('search --semantic ranks the entries it can parse and names the one it left out', t => {
  const { vault, repo } = fixture(t);
  const url = 'https://embed.example.test/';
  const model = 'fixture';
  writeFileSync(join(repo, '.research-vault.json'), JSON.stringify({ vault, embedding: { url, model } }));
  mkdirSync(join(vault, '_index'));
  const chunk = { index: 0, start: 0, end: 1, total: 1 };
  const index = [
    { url, model, dimensions: 2 },
    { id: goodId, chunk, text: 'a', vector: [0, 1] },
    { id: otherId, chunk, text: 'b', vector: [1, 0] },
    { id: badId, chunk, text: 'broken', vector: [1, 0] },
  ];
  writeFileSync(join(vault, '_index', 'embeddings.jsonl'), index.map(row => JSON.stringify(row)).join('\n') + '\n');
  const endpoint = "globalThis.fetch = async () => Response.json({ data: [{ embedding: [1, 0] }] });";
  const result = run('--import', [
    `data:text/javascript,${encodeURIComponent(endpoint)}`, cli, 'search', '--vault', vault,
    '--semantic', 'quartz', '--ack-data-egress', '--json',
  ], { cwd: repo, env: { RESEARCH_VAULT_ALLOW_NETWORK: '1', RESEARCH_VAULT_EMBED_URL: url } });
  assert.deepEqual(searchIds(result), [otherId, goodId]);
  assert.deepEqual(result.stderr.split('\n').filter(line => line.includes('cannot be parsed')), [`search: ${oneNotice}`]);
});

test('related answers for a good entry and names the malformed one', t => {
  const result = command(fixture(t), ['related', goodId]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).forward, [otherId]);
  assert.equal(result.stderr, `related: ${oneNotice}\n`);
});

test("related refuses the id of a malformed entry with that entry's problem and prints nothing on standard output", t => {
  const sample = fixture(t);
  const before = snapshot(sample.root);
  const result = command(sample, ['related', badId]);
  assert.deepEqual(snapshot(sample.root), before);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `error: ${badPath}: ${parseProblem}\n`);
});

test('session-start counts readable entries and omits malformed entry details', t => {
  const result = hook(hookFixture(t), 'session-start');
  assert.equal(result.status, 0, result.stderr);
  assertOmittedDetails(result.stdout);
  const lines = result.stdout.trimEnd().split('\n');
  assert.match(lines[0], /^research-vault: 2 entries; \d+ stale; /);
  assert.equal(lines[1], hookNotice);
});

test('pre-web gives its matches and omits malformed entry details', t => {
  const context = webContext(web(hookFixture(t), { query: 'quartz' }));
  assertOmittedDetails(context);
  const lines = context.split('\n');
  assert.equal(lines[0], 'Vault entries matching this query:');
  assert.match(lines[1], /^- 2026-01-01-alpha .* Quartz alpha$/);
  assert.match(lines[2], /^- 2026-01-01-beta .* Quartz beta$/);
  assert.equal(lines.at(-1), hookNotice);
});

test('pre-web gives its no-match context and omits malformed entry details', t => {
  const context = webContext(web(hookFixture(t), { query: 'obsidian' }));
  assertOmittedDetails(context);
  assert.equal(context, `research-vault: no entry matches [obsidian].\n${hookNotice}`);
});

test('an entry with a field of the wrong shape is left out in the same way', t => {
  const sample = fixture(t);
  put(sample.vault, 'note', badId, { topics: 'quartz' });
  const result = command(sample, ['search', '--json']);
  assert.deepEqual(searchIds(result), [goodId, otherId]);
  assert.equal(result.stderr, `search: 1 entry is left out because it cannot be parsed: ${badPath}: topics must be a list. Run lint --check.\n`);
});

test('two malformed entries give one line with the count and the first path', t => {
  const sample = fixture(t);
  writeFileSync(join(sample.vault, 'notes', '2026-01-01-zebra.md'), '---\ntitle: Zebra\n');
  const result = command(sample, ['search', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, `search: 2 entries are left out because they cannot be parsed, the first: ${badPath}: ${parseProblem}. Run lint --check.\n`);
});

test("a hidden character in a malformed entry's file name does not reach the notice", t => {
  const result = command(fixture(t, '2026-01-01-bro\u202Eken'), ['search', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, `search: ${oneNotice}\n`);
});

for (const [reader, read, status] of [
  ['related', sample => command(sample, ['related', goodId]), 2],
  ['session-start', sample => hook(sample, 'session-start'), 0],
  ['pre-web', sample => web(sample, { query: 'quartz' }), 0],
]) {
  test(`${reader} gives nothing for a vault in which an entry's path is a folder`, t => {
    const sample = fixture(t);
    rmSync(sample.path);
    mkdirSync(sample.path);
    const before = snapshot(sample.root);
    const result = read(sample);
    assert.deepEqual(snapshot(sample.root), before);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, '');
    if (reader === 'related') assert.match(result.stderr, /EISDIR/);
    else assert.equal(result.stderr, '');
  });
}
