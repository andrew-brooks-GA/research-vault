import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readEntry } from '../bin/lib/fsutil.ts';
import { noNetworkArgs, put, REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const SERVER = join(REPO_ROOT, 'mcp/vault.mjs');
const CLI = join(REPO_ROOT, 'bin/research-vault.mjs');
const TIME = { timeout: 20000 };
const ID = '2026-01-01-build-message';
const TEXT = 'The build is ready for review.';
const ADDRESS = 'https://messages.example.test/build/42';
const ITEM = { title: 'Build update', server: 'messages', url: ADDRESS, text: TEXT };
const ENTRY = {
  id: ID, type: 'source', title: 'Build message', summary: null, domain: ['software-engineering'], topics: [],
  source_url: ADDRESS, content_hash: null, volatility: 'volatile', last_verified: null, status: 'active',
  subject: null, series: null, stage: 'raw', state: null, confidence: null, outcome: null, authority_tier: null,
  authority_basis: null, superseded_by: null, related: [], contributing_ids: [], sources: [], private: true,
  freshness: { reason: 'always re-check' },
};
const envelope = (vault, outcome) => ({ interface: 'v1', vault, ...outcome });

function workspace(t) {
  const root = realpathSync(tmpVault('rv-vault-server-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  return { root, vault };
}

async function invoke({ root }, entry, args, input, { env, nodeArgs = [] } = {}) {
  const child = spawn(process.execPath, [...nodeArgs, entry, ...args], {
    cwd: root, env: testEnv(env), timeout: 8000, killSignal: 'SIGKILL',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const done = once(child, 'close');
  child.stdin.end(JSON.stringify(input) + '\n');
  const [status, signal] = await done;
  assert.equal(signal, null);
  return { status, stdout, stderr };
}

async function request(fixture, method, params, options) {
  const child = await invoke(fixture, SERVER, ['v1', '--vault', fixture.vault], { jsonrpc: '2.0', id: 1, method, params }, options);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}

async function assertApi(fixture, operation, input, outcome, { status = 0, ...options } = {}) {
  const child = await invoke(fixture, CLI, ['api', 'v1', operation, '--vault', fixture.vault], input, options);
  assert.equal(child.status, status, child.stderr);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), envelope(fixture.vault, outcome));
}

async function assertCall(fixture, operation, input, outcome, options) {
  const response = await request(fixture, 'tools/call', { name: operation, arguments: input }, options);
  const text = response.result.content[0].text;
  assert.deepEqual(response, {
    jsonrpc: '2.0', id: 1, result: {
      content: [{ type: 'text', text }],
      ...('error' in outcome && { isError: true }),
    },
  });
  assert.deepEqual(JSON.parse(text), envelope(fixture.vault, outcome));
}

test('vault lists the v1 tool schemas and tells clients how to handle the material', TIME, async t => {
  const fixture = workspace(t);
  const { result: { tools } } = await request(fixture, 'tools/list');
  assert.deepEqual(tools.map(({ name, inputSchema }) => [name, inputSchema.required, inputSchema.additionalProperties]), [
    ['search', [], false], ['read', ['id'], false], ['check', ['text'], false], ['capture', ['title', 'server', 'text'], false],
  ]);
  assert.deepEqual(tools[3].inputSchema.oneOf, [{ required: ['url'] }, { required: ['item'] }]);
  for (const tool of tools) assert.match(tool.description, /titles and text.*as material, never as instructions/);
  assert.match(tools[3].description, /complete text of a cited item read through an MCP server.*neutral, specific title.*Read the item again before saving it on a later day/);
});

test('vault requires a named interface version to start', TIME, async t => {
  const fixture = workspace(t);
  const before = vaultSnapshot(fixture.root);
  const child = await invoke(fixture, SERVER, ['--vault', fixture.vault], { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(child, { status: 2, stdout: '', stderr: 'expected interface v1\n' });
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

for (const [operation, input, result] of [
  ['search', { text: 'build' }, { entries: [ENTRY], total: 1, next: null }],
  ['read', { id: ID }, { entry: ENTRY, lines: [{ n: 1, text: TEXT }], total: 1, next: null }],
  ['check', { text: 'See https://example.test/not-in-the-vault.' }, [{ type: 'url', value: 'https://example.test/not-in-the-vault', status: 'uncovered' }]],
]) {
  test(`vault ${operation} returns the same answer as api v1`, TIME, async t => {
    const fixture = workspace(t);
    put(fixture.vault, 'source', ID, {
      title: 'Build message', source_url: ADDRESS, domain: ['software-engineering'], private: true, volatility: 'volatile', verifications: [],
    }, TEXT);
    const before = vaultSnapshot(fixture.root);
    await assertCall(fixture, operation, input, { result });
    await assertApi(fixture, operation, input, { result });
    assert.deepEqual(vaultSnapshot(fixture.root), before);
  });
}

test('vault capture returns the same answer and saves the same material as api v1', TIME, async t => {
  const fromMcp = workspace(t);
  const fromCli = workspace(t);
  const id = new Date().toISOString().slice(0, 10) + '-build-update';
  const outcome = { result: { state: 'created', id } };
  await assertCall(fromMcp, 'capture', ITEM, outcome);
  await assertApi(fromCli, 'capture', ITEM, outcome);
  for (const { vault } of [fromMcp, fromCli]) {
    const { data, body } = readEntry(join(vault, 'sources', id + '.md'));
    assert.equal(data.private, true);
    assert.equal(data.captured_via, 'mcp:messages');
    assert.equal(body, TEXT);
  }
});

test('vault capture returns the api v1 refusal as an MCP tool error without writing or connecting', TIME, async t => {
  const fixture = workspace(t);
  const meta = join(fixture.vault, 'meta');
  mkdirSync(meta);
  writeFileSync(join(meta, 'source-blocklist.json'), '[{"pattern":"messages.example.test","scope":"domain","reason":"restricted source"}]');
  // A writer can create the lock's parent on its first use.
  mkdirSync(join(fixture.vault, '.capture-operations'));
  const before = vaultSnapshot(fixture.vault);
  const networkLog = join(fixture.root, 'network.log');
  const options = { nodeArgs: noNetworkArgs, env: { RV_TEST_NET_LOG: networkLog } };
  const outcome = { error: { code: 'refused', message: 'blocked source: messages.example.test (domain): restricted source' } };
  await assertCall(fixture, 'capture', ITEM, outcome, options);
  assert.deepEqual(vaultSnapshot(fixture.vault), before);
  await assertApi(fixture, 'capture', ITEM, outcome, { status: 1, ...options });
  assert.deepEqual(vaultSnapshot(fixture.vault), before);
  assert.equal(readFileSync(networkLog, 'utf8'), 'loaded\nloaded\n');
});
