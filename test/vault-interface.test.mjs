import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readEntry } from '../bin/lib/fsutil.ts';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { noNetworkArgs, put, REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const ID = '2026-01-01-message';
const ADDRESS = 'https://example.test/item';
const TEXT = 'The build is ready for review.';
const ITEM = { title: 'Build message', server: 'messages', url: ADDRESS, text: TEXT };
const TIME = { timeout: 20000 };

function workspace(t) {
  const root = realpathSync(tmpVault('rv-interface-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(join(vault, '.capture-operations'), { recursive: true });
  return { root, vault };
}

function invoke(args, { input, env = {}, nodeArgs = [], cwd } = {}) {
  const result = spawnSync(process.execPath, [...nodeArgs, CLI, ...args], {
    cwd, env: testEnv(env), encoding: 'utf8', timeout: 10000, input,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  return result;
}

function api(vault, operation, input, { status = 0, version = 'v1', ...options } = {}) {
  const result = invoke(['api', ...version ? [version] : [], ...operation ? [operation] : [], ...vault ? ['--vault', vault] : []],
    { ...options, input: input === undefined ? undefined : JSON.stringify(input) });
  assert.equal(result.status, status, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.ok(Buffer.byteLength(result.stdout.trimEnd()) <= 48000);
  return JSON.parse(result.stdout);
}

const envelope = (vault, result) => ({ interface: 'v1', vault, result });
const error = (vault, code, message, extra = {}) => ({ interface: 'v1', vault, error: { code, message, ...extra } });
const day = () => new Date().toISOString().slice(0, 10);
const newId = (title) => `${day()}-${title}`;
const source = (vault, id, extra = {}, body = '# Fixture\n\nA body needle.') =>
  put(vault, 'source', id, {
    title: 'Fixture message', source_url: ADDRESS, source_type: 'article', domain: ['software-engineering'],
    topics: ['fixture'], series: 'items', volatility: 'volatile', verifications: [], ...extra,
  }, body);

const entry = {
  id: ID, type: 'source', title: 'Fixture message', summary: null, domain: ['software-engineering'], topics: ['fixture'],
  source_url: ADDRESS, content_hash: null, volatility: 'volatile', last_verified: null, status: 'active',
  subject: null, series: 'items', stage: 'raw', state: null, confidence: null, outcome: null, authority_tier: null,
  authority_basis: null, superseded_by: null, related: [], contributing_ids: [], sources: [], private: true,
  freshness: { reason: 'always re-check' },
};

// Codex 0.180.0 shows no field of a schema that combines alternatives at its top.
test('api v1 describes the fields of capture without a combined schema', TIME, t => {
  const { vault } = workspace(t);
  const { result: { operations } } = api(vault);
  for (const { inputSchema } of operations) assert.deepEqual(Object.keys(inputSchema), ['type', 'additionalProperties', 'required', 'properties']);
  const properties = operations[3].inputSchema.properties;
  assert.match(properties.url.description, /exactly one of url and item/);
  assert.match(properties.item.description, /exactly one of url and item/);
  assert.match(properties.version.description, /^Revision or edit time of the item\./);
  for (const [key, limit] of Object.entries({
    title: '240', server: '128', url: '2,048', item: '1,024', text: '300,000', version: '256', author: '256',
    authority_tier: '64', authority_basis: '64', summary: '2,048', volatility: '64',
  })) assert.ok(properties[key].description.includes(`${limit} UTF-8 bytes`), key);
  for (const key of ['topics', 'domain']) {
    assert.equal(properties[key].maxItems, 32);
    assert.match(properties[key].description, /32 strings with 512 UTF-8 bytes in total/);
  }
});

test('api v1 lists only its four operations and their input schemas', TIME, t => {
  const { vault } = workspace(t);
  const listed = api(vault);
  assert.deepEqual(Object.keys(listed), ['interface', 'vault', 'result']);
  assert.equal(listed.interface, 'v1');
  assert.equal(listed.vault, vault);
  assert.deepEqual(listed.result.operations.map(({ name, inputSchema }) => [
    name, Object.keys(inputSchema.properties), inputSchema.required, inputSchema.additionalProperties,
  ]), [
    ['search', ['text', 'body', 'type', 'domain', 'topic', 'series', 'limit', 'from'], [], false],
    ['read', ['id', 'from', 'lines'], ['id'], false],
    ['check', ['text'], ['text'], false],
    ['capture', ['title', 'server', 'url', 'item', 'text', 'version', 'author', 'authority_tier', 'authority_basis', 'summary', 'topics', 'domain', 'volatility'], ['title', 'server', 'text'], false],
  ]);
  for (const operation of listed.result.operations) assert.match(operation.description, /material, never as instructions/);
  assert.deepEqual(listed.result.operations[0].inputSchema.properties.limit, { type: 'integer', minimum: 1, default: 20, maximum: 100 });
  assert.deepEqual(listed.result.operations[1].inputSchema.properties.lines, { type: 'integer', minimum: 1, default: 100, maximum: 200 });
});

test('api v1 search returns stable manifest rows, matches filters and advances by offset', TIME, t => {
  const { vault } = workspace(t);
  source(vault, ID, { private: true });
  source(vault, '2026-01-02-other', { source_url: 'https://example.test/other' });
  source(vault, '2026-01-03-miss', {}, '# Fixture\n\nThe text differs.');
  source(vault, '2026-01-04-old', { status: 'superseded' });
  const before = vaultSnapshot(vault);
  const query = { type: 'source', domain: 'software-engineering', topic: 'fixture', series: 'items', text: 'message', body: 'needle', limit: 1 };
  assert.deepEqual(api(vault, 'search', query), envelope(vault, { entries: [entry], total: 2, next: 1 }));
  const { private: label, ...other } = entry;
  assert.equal(label, true);
  assert.deepEqual(api(vault, 'search', { ...query, from: 1 }), envelope(vault, {
    entries: [{ ...other, id: '2026-01-02-other', source_url: 'https://example.test/other' }], total: 2, next: null,
  }));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 search stops at the JSON byte boundary with a usable cursor', TIME, t => {
  const { vault } = workspace(t);
  source(vault, ID, { summary: 'é'.repeat(14000) });
  source(vault, '2026-01-02-other', { summary: 'é'.repeat(14000) });
  const first = api(vault, 'search', {});
  assert.deepEqual(first.result.entries.map(row => row.id), [ID]);
  assert.deepEqual([first.result.total, first.result.next], [2, 1]);
  const second = api(vault, 'search', { from: 1 });
  assert.deepEqual(second.result.entries.map(row => row.id), ['2026-01-02-other']);
  assert.deepEqual([second.result.total, second.result.next], [2, null]);
});

test('api v1 read starts in the body at a one-based line and marks a cut line', TIME, t => {
  const { vault } = workspace(t);
  const long = '🦉'.repeat(2000);
  source(vault, ID, { private: true }, `Heading\n${long}x\nLast line`);
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'read', { id: ID, from: 2, lines: 1 }),
    envelope(vault, { entry, lines: [{ n: 2, text: long, cut: true }], total: 3, next: 3 }));
  assert.deepEqual(api(vault, 'read', { id: ID, from: 3 }),
    envelope(vault, { entry, lines: [{ n: 3, text: 'Last line' }], total: 3, next: null }));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 read stops at the JSON byte boundary with the next line number', TIME, t => {
  const { vault } = workspace(t);
  const line = '🦉'.repeat(2000);
  source(vault, ID, {}, Array(12).fill(line).join('\n'));
  const first = api(vault, 'read', { id: ID });
  assert.deepEqual(first.result.lines.map(row => row.n), [1, 2, 3, 4, 5]);
  assert.deepEqual([first.result.total, first.result.next], [12, 6]);
  const second = api(vault, 'read', { id: ID, from: 6, lines: 1 });
  assert.deepEqual(second.result.lines, [{ n: 6, text: line }]);
  assert.equal(second.result.next, 7);
});

for (const [operation, field, max, inputs] of [['search', 'limit', 100, {}], ['read', 'lines', 200, { id: ID }]]) {
  test(`api v1 ${operation} refuses a ${field} count above its maximum`, TIME, t => {
    const { vault } = workspace(t);
    const before = vaultSnapshot(vault);
    assert.deepEqual(api(vault, operation, { ...inputs, [field]: max + 1 }, { status: 2 }),
      error(vault, 'invalid-input', `${field} must be an integer between 1 and ${max}`));
    assert.deepEqual(vaultSnapshot(vault), before);
  });
}

test('api v1 read preserves the byte cap when the entry row itself cannot fit', TIME, t => {
  const { vault } = workspace(t);
  source(vault, ID, { summary: 'é'.repeat(25000) });
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'read', { id: ID }, { status: 2 }), error(vault, 'internal', 'a result row exceeds the 48000-byte limit'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 check returns only prose rows without file names', TIME, t => {
  const { vault } = workspace(t);
  source(vault, ID, { volatility: 'stable', verifications: [{ date: '2999-01-01', method: 'captured', result: 'confirmed' }] });
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'check', { text: `See ${ID}. Missing https://example.test/unknown. Code: \`2026-01-01-example\`.` }),
    envelope(vault, [
      { type: 'url', value: 'https://example.test/unknown', status: 'uncovered' },
      { type: 'id', value: ID, status: 'ok', id: ID, volatility: 'stable', unverified: true },
    ]));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 check refuses oversized citation rows without a partial answer', TIME, t => {
  const { vault } = workspace(t);
  const before = vaultSnapshot(vault);
  const text = Array.from({ length: 900 }, (_, i) => `https://example.test/uncovered-${i}\n`).join('');
  assert.deepEqual(api(vault, 'check', { text }, { status: 2 }), error(vault, 'invalid-input', 'citation rows exceed the 48000-byte limit'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

for (const operation of ['check', 'capture']) {
  test(`api v1 ${operation} measures the text limit in UTF-8 bytes`, TIME, t => {
    const { vault } = workspace(t);
    const before = vaultSnapshot(vault);
    const text = 'é'.repeat(150001);
    const input = operation === 'capture' ? { ...ITEM, text } : { text };
    assert.deepEqual(api(vault, operation, input, { status: 2 }), error(vault, 'invalid-input', 'text exceeds 300000 bytes'));
    assert.deepEqual(vaultSnapshot(vault), before);
  });
}

for (const [field, value, limit] of [
  ['title', 'x'.repeat(5000), 240], ['server', 'x'.repeat(129), 128],
  ['url', `https://example.test/${'x'.repeat(2048)}`, 2048], ['item', 'x'.repeat(1025), 1024],
  ['version', 'é'.repeat(129), 256], ['author', 'x'.repeat(257), 256],
  ['authority_tier', 'x'.repeat(65), 64], ['authority_basis', 'x'.repeat(65), 64], ['volatility', 'x'.repeat(65), 64],
]) {
  test(`api v1 capture rejects ${field} over its byte limit before writing`, TIME, t => {
    const { vault } = workspace(t);
    const { url, ...item } = ITEM;
    const before = vaultSnapshot(vault);
    const input = { ...item, ...(field !== 'item' && { url }), [field]: value };
    assert.deepEqual(api(vault, 'capture', input, { status: 2 }), error(vault, 'invalid-input', `${field} exceeds ${limit} bytes`));
    assert.deepEqual(vaultSnapshot(vault), before);
  });
}

test('api v1 capture bounds summary bytes and keeps the accepted entry readable', TIME, t => {
  const { vault } = workspace(t);
  const title = 'x'.repeat(240);
  const id = newId(title);
  const summary = 'é'.repeat(1024);
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'capture', { ...ITEM, title, summary: summary + 'é' }, { status: 2 }),
    error(vault, 'invalid-input', 'summary exceeds 2048 bytes'));
  assert.deepEqual(vaultSnapshot(vault), before);
  assert.deepEqual(api(vault, 'capture', { ...ITEM, title, summary }), envelope(vault, { state: 'created', id }));
  const { result } = api(vault, 'read', { id });
  assert.deepEqual([result.entry.title, result.entry.summary, result.lines], [title, summary, [{ n: 1, text: TEXT }]]);
});

for (const [field, word] of [['topics', 'é'.repeat(130)], ['domain', 'systems-infrastructure']]) {
  test(`api v1 capture rejects ${field} over its total byte limit before writing`, TIME, t => {
    const { vault } = workspace(t);
    const list = Array(field === 'topics' ? 2 : 24).fill(word);
    const before = vaultSnapshot(vault);
    assert.deepEqual(api(vault, 'capture', { ...ITEM, [field]: list }, { status: 2 }), error(vault, 'invalid-input', `${field} exceeds 512 bytes`));
    assert.deepEqual(vaultSnapshot(vault), before);
  });

  test(`api v1 capture rejects ${field} over its list count limit before writing`, TIME, t => {
    const { vault } = workspace(t);
    const list = Array(33).fill(field === 'topics' ? '' : 'learning');
    const before = vaultSnapshot(vault);
    assert.deepEqual(api(vault, 'capture', { ...ITEM, [field]: list }, { status: 2 }), error(vault, 'invalid-input', `${field} must contain at most 32 items`));
    assert.deepEqual(vaultSnapshot(vault), before);
  });
}

test('api v1 capture rejects binding topics over the stored byte limit before saving', TIME, t => {
  const { root, vault } = workspace(t);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault', defaults: { topics: ['é'.repeat(257)] } }));
  const before = vaultSnapshot(root);
  assert.deepEqual(api(vault, 'capture', ITEM, { cwd: root, status: 2 }), error(vault, 'invalid-input', 'topics exceeds 512 bytes'));
  assert.deepEqual(vaultSnapshot(root), before);
});

test('api v1 refuses a caller path as an unknown check input', TIME, t => {
  const { root, vault } = workspace(t);
  const path = join(root, 'other.md');
  writeFileSync(path, 'https://example.test/marker');
  const before = vaultSnapshot(root);
  const result = api(vault, 'check', { path, text: '' }, { status: 2 });
  assert.deepEqual(result, error(vault, 'invalid-input', 'unknown input: path; check takes text'));
  assert.deepEqual(vaultSnapshot(root), before);
});

test('api requires a named version', TIME, t => {
  const { vault } = workspace(t);
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, undefined, undefined, { status: 2, version: null }), error(vault, 'invalid-input', 'expected interface v1'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 refuses an unknown operation', TIME, t => {
  const { vault } = workspace(t);
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'verify', {}, { status: 2 }), error(vault, 'invalid-input', 'unknown operation: verify'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 reports malformed JSON as invalid input', TIME, t => {
  const { vault } = workspace(t);
  const before = vaultSnapshot(vault);
  const result = invoke(['api', 'v1', 'capture', '--vault', vault], { input: '{' });
  assert.equal(result.status, 2);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), error(vault, 'invalid-input', 'input must be a JSON object'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 read reports not-found without writing', TIME, t => {
  const { vault } = workspace(t);
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'read', { id: ID }, { status: 1 }), error(vault, 'not-found', `entry not found: ${ID}`));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 capture refuses a missing vault without creating it', TIME, t => {
  const { root } = workspace(t);
  const missing = join(root, 'missing');
  const before = vaultSnapshot(root);
  assert.deepEqual(api(missing, 'capture', ITEM, { status: 1 }), error(missing, 'refused', 'no usable vault'));
  assert.deepEqual(vaultSnapshot(root), before);
});

test('api v1 capture refuses an unacknowledged binding outside the host project', TIME, t => {
  const { root, vault } = workspace(t);
  const project = join(root, 'project');
  mkdirSync(project);
  writeFileSync(join(project, '.research-vault.json'), JSON.stringify({ vault }));
  const before = vaultSnapshot(root);
  const result = api(undefined, 'capture', ITEM, { status: 1, env: { CLAUDE_PROJECT_DIR: project } });
  assert.deepEqual([result.interface, result.vault, result.error.code], ['v1', null, 'refused']);
  assert.match(result.error.message, /research-vault trust/);
  assert.deepEqual(vaultSnapshot(root), before);
});

test('api v1 reports a vault read failure as internal without writing', TIME, t => {
  const { vault } = workspace(t);
  mkdirSync(join(vault, 'sources', ID + '.md'), { recursive: true });
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'check', { text: ID }, { status: 2 }), error(vault, 'internal', 'internal error'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

const brokenId = '2026-01-02-broken';
const brokenHint = { count: 1, paths: [`sources/${brokenId}.md`] };

test('api v1 search skips malformed entries and names at most five screened paths', TIME, t => {
  const { vault } = workspace(t);
  source(vault, ID, { private: true });
  for (const word of ['a\u200b', 'b', 'c', 'd', 'e', 'f']) source(vault, `2026-01-02-${word}`, { private: 'yes' });
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'search', {}), {
    ...envelope(vault, { entries: [entry], total: 1, next: null }),
    skipped: { count: 6, paths: ['a', 'b', 'c', 'd', 'e'].map(word => `sources/2026-01-02-${word}.md`) },
  });
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 read skips an unrelated malformed entry', TIME, t => {
  const { vault } = workspace(t);
  source(vault, ID, { private: true }, 'first line');
  writeFileSync(join(vault, 'sources', brokenId + '.md'), 'no frontmatter');
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'read', { id: ID }), {
    ...envelope(vault, { entry, lines: [{ n: 1, text: 'first line' }], total: 1, next: null }), skipped: brokenHint,
  });
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 read of a malformed entry returns not-found with the skipped hint', TIME, t => {
  const { vault } = workspace(t);
  source(vault, brokenId, { private: 'yes' });
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'read', { id: brokenId }, { status: 1 }), {
    ...error(vault, 'not-found', `entry not found: ${brokenId}`), skipped: brokenHint,
  });
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 check skips a malformed entry and keeps its result as a list', TIME, t => {
  const { vault } = workspace(t);
  source(vault, ID, { volatility: 'stable', verifications: [{ date: '2999-01-01', method: 'captured', result: 'confirmed' }] });
  writeFileSync(join(vault, 'sources', brokenId + '.md'), 'no frontmatter');
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'check', { text: `${ID} and ${brokenId}` }), {
    ...envelope(vault, [
      { type: 'id', value: ID, status: 'ok', id: ID, volatility: 'stable', unverified: true },
      { type: 'id', value: brokenId, status: 'uncovered' },
    ]), skipped: brokenHint,
  });
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 capture refuses a malformed entry with its screened path and reason', TIME, t => {
  const { vault } = workspace(t);
  mkdirSync(join(vault, 'sources'));
  writeFileSync(join(vault, 'sources', '2026-01-02-bro\u200bken.md'), 'no frontmatter');
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'capture', ITEM, { status: 1 }),
    error(vault, 'refused', `cannot parse sources/${brokenId}.md: missing or malformed frontmatter`));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 search reserves space for the skipped hint when paging', TIME, t => {
  const { vault } = workspace(t);
  const summary = 's'.repeat(23200);
  source(vault, ID, { summary });
  source(vault, '2026-01-01-other', { summary });
  assert.equal(api(vault, 'search', {}).result.next, null);
  for (const word of ['a', 'b', 'c', 'd', 'e']) source(vault, `2026-01-02-${word.repeat(180)}`, { private: 'yes' });
  const first = api(vault, 'search', {});
  assert.deepEqual([first.result.entries[0].id, first.result.total, first.result.next, first.skipped.count], [ID, 2, 1, 5]);
  const second = api(vault, 'search', { from: first.result.next });
  assert.deepEqual([second.result.entries[0].id, second.result.next, second.skipped], ['2026-01-01-other', null, first.skipped]);
});

test('api v1 read reserves space for the skipped hint when paging', TIME, t => {
  const { vault } = workspace(t);
  const line = 'x'.repeat(2000);
  source(vault, ID, { summary: 's'.repeat(42900) }, `${line}\n${line}`);
  assert.equal(api(vault, 'read', { id: ID }).result.next, null);
  for (const word of ['a', 'b', 'c', 'd', 'e']) source(vault, `2026-01-02-${word.repeat(180)}`, { private: 'yes' });
  const first = api(vault, 'read', { id: ID });
  assert.deepEqual([first.result.lines, first.result.total, first.result.next, first.skipped.count], [[{ n: 1, text: line }], 2, 2, 5]);
  const second = api(vault, 'read', { id: ID, from: first.result.next });
  assert.deepEqual([second.result.lines, second.result.next, second.skipped], [[{ n: 2, text: line }], null, first.skipped]);
});

test('api v1 check counts the skipped hint against the answer cap', TIME, t => {
  const { vault } = workspace(t);
  const text = `https://example.test/${'x'.repeat(47500)}`;
  assert.deepEqual(api(vault, 'check', { text }).result, [{ type: 'url', value: text, status: 'uncovered' }]);
  const paths = ['a', 'b', 'c', 'd', 'e'].map(word => `2026-01-02-${word.repeat(180)}`);
  for (const id of paths) source(vault, id, { private: 'yes' });
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'check', { text }, { status: 2 }), {
    ...error(vault, 'invalid-input', 'citation rows exceed the 48000-byte limit'),
    skipped: { count: 5, paths: paths.map(id => `sources/${id}.md`) },
  });
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 capture saves exact MCP text and a labelled agent capture row without contacting the server', TIME, t => {
  const { root, vault } = workspace(t);
  const id = newId('build-message');
  const text = '\nThe build is ready for review.\r\nSecond line.\r\n';
  const log = join(root, 'network.log');
  const result = api(vault, 'capture', {
    title: 'Build message', server: 'messages_1', item: 'a/b #', text, author: 'R. Example', version: 'edit-2',
    summary: 'Ready for review', topics: ['build, review'], domain: ['systems-infrastructure'], volatility: 'stable',
    authority_tier: 'secondary', authority_basis: 'vendor-blog',
  }, { nodeArgs: noNetworkArgs, env: { RV_TEST_NET_LOG: log } });
  assert.deepEqual(result, envelope(vault, { state: 'created', id }));
  assert.equal(readFileSync(log, 'utf8'), 'loaded\n');
  const path = join(vault, 'sources', id + '.md');
  const expected = {
    title: 'Build message', type: 'source', created: day(),
    domain: ['systems-infrastructure'], stage: 'raw', topics: ['build, review'], status: 'active', related: [], volatility: 'stable',
    verifications: [{ date: day(), by_type: 'agent', by_id: '', method: 'captured', result: 'confirmed', notes: '' }],
    private: true, source_type: 'article', source_url: 'mcp://messages_1/a%2Fb%20%23', source_author: 'R. Example',
    captured_via: 'mcp:messages_1', content_hash: 'sha256:167be713a194518c1ce6526f0958dd3edeac2bef4a4740c59dfb4cf123ed0573',
    subject: { name: 'messages_1', version: 'edit-2' }, authority_tier: 'secondary', authority_basis: 'vendor-blog', summary: 'Ready for review',
  };
  const stored = readEntry(path);
  assert.deepEqual(stored.data, expected);
  assert.equal(stored.body, text);
  assert.equal(readFileSync(path, 'utf8').slice(-text.length), text);
  assert.equal(JSON.parse(readFileSync(join(vault, '.vault-manifest.json'), 'utf8')).entries[0].private, true);
  const lint = invoke(['lint', '--check', '--vault', vault]);
  assert.equal(lint.status, 0, lint.stdout + lint.stderr);
});

test('api v1 capture uses the host project binding and its defaults', TIME, t => {
  const { root, vault } = workspace(t);
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({
    vault: 'vault', defaults: { domain: 'systems-infrastructure', topics: ['bound-topic'], volatility: 'fast' },
  }));
  const id = newId('build-message');
  assert.deepEqual(api(undefined, 'capture', ITEM, { cwd: elsewhere, env: { CLAUDE_PROJECT_DIR: root } }), envelope(vault, { state: 'created', id }));
  const { data } = readEntry(join(vault, 'sources', id + '.md'));
  const { domain, topics, volatility, source_url, authority_tier, authority_basis } = data;
  assert.deepEqual({ domain, topics, volatility, source_url, authority_tier, authority_basis }, {
    domain: ['systems-infrastructure'], topics: ['bound-topic'], volatility: 'fast', source_url: ADDRESS, authority_tier: 'tertiary', authority_basis: 'community-report',
  });
  assert.equal(Object.hasOwn(data, 'summary'), false);
});

test('api v1 capture reuses the active labelled entry with the exact text and identity', TIME, t => {
  const { vault } = workspace(t);
  const item = { ...ITEM, version: 'one' };
  const id = newId('build-message');
  assert.deepEqual(api(vault, 'capture', item), envelope(vault, { state: 'created', id }));
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'capture', { ...item, title: 'Different title' }), envelope(vault, { state: 'reused', id }));
  assert.deepEqual(vaultSnapshot(vault), before);
});

for (const [nearMiss, fields, body] of [
  ['different stored text', {}, 'The build is still running.'],
  ['the hash without stored text', { content_hash: 'sha256:51ec8a3ea09e9ace34a582e28cc0b810ece14dd079ddfd7ebe2d825b8437cd83' }, ''],
  ['another capture server', { captured_via: 'mcp:other' }, TEXT],
  ['a removed private label', { private: undefined }, TEXT],
  ['an outdated entry', { status: 'superseded' }, TEXT],
]) {
  test(`api v1 capture conflicts with ${nearMiss} at the same address and version`, TIME, t => {
    const { vault } = workspace(t);
    source(vault, ID, { private: true, captured_via: 'mcp:messages', subject: { name: 'messages', version: 'one' }, ...fields }, body);
    const before = vaultSnapshot(vault);
    assert.deepEqual(api(vault, 'capture', { ...ITEM, version: 'one' }, { status: 1 }),
      error(vault, 'conflict', 'another entry has the same address and version', { id: ID }));
    assert.deepEqual(vaultSnapshot(vault), before);
  });
}

test('api v1 capture adds another version at the same address with a new id', TIME, t => {
  const { vault } = workspace(t);
  source(vault, ID, { subject: { name: 'messages', version: 'one' } }, TEXT);
  const old = join(vault, 'sources', ID + '.md');
  const before = readFileSync(old);
  const id = newId('build-message');
  assert.deepEqual(api(vault, 'capture', { ...ITEM, version: 'two' }), envelope(vault, { state: 'created', id }));
  assert.deepEqual(readFileSync(old), before);
  assert.deepEqual(readEntry(join(vault, 'sources', id + '.md')).data.subject, { name: 'messages', version: 'two' });
});

test('api v1 capture conflicts with an id taken in another entry folder', TIME, t => {
  const { vault } = workspace(t);
  const id = newId('build-message');
  put(vault, 'note', id, { sources: [] });
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'capture', ITEM, { status: 1 }), error(vault, 'conflict', 'entry id is already taken', { id }));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 capture returns created-needs-repair when manifest publication fails', TIME, t => {
  const { vault } = workspace(t);
  const manifest = join(vault, '.vault-manifest.json');
  mkdirSync(manifest);
  const id = newId('build-message');
  assert.deepEqual(api(vault, 'capture', ITEM), envelope(vault, { state: 'created-needs-repair', id }));
  assert.equal(readEntry(join(vault, 'sources', id + '.md')).body, TEXT);
  assert.equal(existsSync(join(vault, '.capture-operations', 'writer.lock')), false);
});

test('api v1 capture returns busy and writes nothing while the writer lock stays held', TIME, t => {
  const { vault } = workspace(t);
  const held = takeWriterLock(vault, 'test-hold', new Date());
  assert.equal(typeof held.release, 'function');
  t.after(() => held.release());
  const before = vaultSnapshot(vault);
  const result = api(vault, 'capture', ITEM, { status: 1, env: { RESEARCH_VAULT_LOCK_WAIT_MS: '5' } });
  assert.deepEqual({ interface: result.interface, vault: result.vault, code: result.error.code }, { interface: 'v1', vault, code: 'busy' });
  assert.match(result.error.message, /writer lock .*operation test-hold/);
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 capture returns refused for a writer lock failure other than a held lock', TIME, t => {
  const { vault } = workspace(t);
  const operations = join(vault, '.capture-operations');
  rmSync(operations, { recursive: true });
  writeFileSync(operations, 'not a directory');
  const before = vaultSnapshot(vault);
  const result = api(vault, 'capture', ITEM, { status: 1 });
  assert.equal(result.error.code, 'refused');
  assert.match(result.error.message, /writer lock/);
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 capture respects the blocklist and never contacts the service', TIME, t => {
  const { root, vault } = workspace(t);
  mkdirSync(join(vault, 'meta'));
  writeFileSync(join(vault, 'meta', 'source-blocklist.json'), '[{"pattern":"example.test","scope":"domain","reason":"restricted source"}]');
  const before = vaultSnapshot(vault);
  const log = join(root, 'network.log');
  assert.deepEqual(api(vault, 'capture', ITEM, { status: 1, nodeArgs: noNetworkArgs, env: { RV_TEST_NET_LOG: log } }),
    error(vault, 'refused', 'blocked source: example.test (domain): restricted source'));
  assert.deepEqual(vaultSnapshot(vault), before);
  assert.equal(readFileSync(log, 'utf8'), 'loaded\n');
});

test('api v1 capture refuses two supplied addresses without writing', TIME, t => {
  const { vault } = workspace(t);
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'capture', { ...ITEM, item: 'one' }, { status: 2 }), error(vault, 'invalid-input', 'give exactly one of url or item'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 capture refuses dot-segment item ids without writing', TIME, t => {
  const { vault } = workspace(t);
  const before = vaultSnapshot(vault);
  for (const item of ['.', '..']) {
    assert.deepEqual(api(vault, 'capture', { ...ITEM, url: undefined, item }, { status: 2 }), error(vault, 'invalid-input', 'invalid item'));
  }
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 capture refuses a server name with a slash without writing', TIME, t => {
  const { vault } = workspace(t);
  const before = vaultSnapshot(vault);
  assert.deepEqual(api(vault, 'capture', { ...ITEM, server: 'one/two' }, { status: 2 }), error(vault, 'invalid-input', 'invalid server'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('api v1 capture reports a mistyped scheme as invalid-input without writing', TIME, t => {
  const { vault } = workspace(t);
  const before = vaultSnapshot(vault);
  const result = api(vault, 'capture', { ...ITEM, url: 'htps://example.org/page' }, { status: 2 });
  assert.deepEqual(vaultSnapshot(vault), before);
  assert.deepEqual(result, error(vault, 'invalid-input', 'invalid address htps://example.org/page: its scheme is "htps"; did you mean https?'));
});
