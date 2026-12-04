import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { REPO_ROOT, noNetworkArgs, testEnv, tmpVault } from './helpers.mjs';
import { resolverTripwire } from './resolver-tripwire.mjs';
import { createProbeRun, deskLines, handleDeskLine, handleDeskMessage } from '../bin/lib/desk.ts';

const CLI = join(REPO_ROOT, 'bin/research-vault.mjs');
const SERVER = join(REPO_ROOT, 'mcp/desk.mjs');
const TOOLS = ['hand_in', 'read_evidence', 'run_step'];
const NOW = new Date('2026-01-01T00:00:00.000Z');
const END = '2026-01-01T00:30:00.000Z';
const jsonLine = value => JSON.stringify(value) + '\n';
const request = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const response = (id, result) => ({ jsonrpc: '2.0', id, result });
const reply = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
const sha = value => createHash('sha256').update(value).digest('hex');
const recordPath = (vault, key) => join(vault, '.research-tasks', key, 'desk-run.json');
const FILE_LINK_KEY = 'run-abcdefgh1234';
const receiptPath = path => join(dirname(path), 'receipt-hand_in.json');
const cancelledPath = path => join(dirname(path), 'cancelled');
const preloadArgs = code => ['--import', 'data:text/javascript,' + encodeURIComponent(code)];
const fsPreload = code => preloadArgs(`import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  ${code}
  syncBuiltinESMExports();`);
const internalError = id => ({ jsonrpc: '2.0', id, error: { code: -32603, message: 'internal error' } });

function fixture(t, { missingVault = false } = {}) {
  const cwd = tmpVault('rv-desk-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, 'vault');
  if (!missingVault) mkdirSync(vault);
  const env = { RESEARCH_VAULT_PATH: vault };
  return { cwd, vault, env, now: NOW };
}

function child({ cwd, env }, file, { input, args = [], nodeArgs = [], stdio } = {}) {
  const result = spawnSync(process.execPath, [...nodeArgs, file, ...args], {
    cwd, env: testEnv(env), input, stdio, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function startServer({ cwd, env }, nodeArgs = []) {
  const server = spawn(process.execPath, [...nodeArgs, SERVER], { cwd, env: testEnv(env) });
  const output = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr']) server[stream].setEncoding('utf8').on('data', text => { output[stream] += text; });
  server.stdin.on('error', () => { /* The server may exit before it consumes the input. */ });
  let error;
  server.on('error', cause => { error = cause; });
  const timeout = setTimeout(() => {
    error = new Error('desk server timed out');
    server.kill('SIGKILL');
  }, 15000);
  const done = new Promise(resolve => server.once('close', status => {
    clearTimeout(timeout);
    resolve({ status, error, ...output });
  }));
  return { server, done };
}

function cli(fx, ...args) { return child(fx, CLI, { args: ['desk', ...args] }); }
const call = async (fx, name, args) => (await handleDeskMessage(request('tools/call', { name, arguments: args }), fx)).result;
const listing = path => readdirSync(path, { recursive: true }).sort();

function recordSnapshot(path) {
  const { ino, mtimeNs } = statSync(path, { bigint: true });
  return { ino, mtimeNs, bytes: readFileSync(path) };
}

function runSnapshot(path) {
  return { names: listing(dirname(path)), record: recordSnapshot(path) };
}

function treeSnapshot(root) {
  return listing(root).map(name => {
    const path = join(root, name);
    const entry = lstatSync(path);
    if (entry.isFile()) return [name, readFileSync(path)];
    if (entry.isSymbolicLink()) return [name, readlinkSync(path)];
    return [name];
  });
}

test('initialize echoes the protocol version and returns the desk tool capability and package version', async () => {
  const { version } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(await handleDeskMessage(request('initialize', { protocolVersion: '2025-03-26' })),
    response(1, { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'desk', version } }));
});

test('initialize defaults to protocol version 2025-06-18', async () => {
  assert.equal((await handleDeskMessage(request('initialize'))).result.protocolVersion, '2025-06-18');
});

test('tools/list exposes exactly the three desk tools and their ticket and value schemas', async () => {
  const schema = {
    type: 'object', required: ['ticket'], additionalProperties: false,
    properties: { ticket: { type: 'string' }, value: { type: 'string' } },
  };
  assert.deepEqual(await handleDeskMessage(request('tools/list')),
    response(1, { tools: TOOLS.map(name => ({ name, inputSchema: schema })) }));
});

test('notifications/initialized receives no response', async () => {
  assert.equal(await handleDeskMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  assert.equal(await handleDeskMessage(request('notifications/initialized')), undefined);
});

test('an unknown request receives JSON-RPC error -32601', async () => {
  const answer = await handleDeskMessage(request('desk/unknown', {}, 'unknown'));
  assert.deepEqual({ jsonrpc: answer.jsonrpc, id: answer.id, code: answer.error.code },
    { jsonrpc: '2.0', id: 'unknown', code: -32601 });
});

for (const [description, envelope] of [
  ['a missing jsonrpc', '"id":1,'],
  ['an object id', '"jsonrpc":"2.0","id":{},'],
  ['a 129-character id', `"jsonrpc":"2.0","id":"${'x'.repeat(129)}",`],
  ['an id nested 5000 arrays deep', `"jsonrpc":"2.0","id":${'['.repeat(5000)}0${']'.repeat(5000)},`],
  ['a non-finite numeric id', '"jsonrpc":"2.0","id":1e309,'],
  ['no id', '"jsonrpc":"2.0",'],
]) {
  test(`desk ignores hand_in with ${description} without writing and still answers the next ping`, async t => {
    const fx = fixture(t);
    const { runKey, tickets } = createProbeRun(fx.vault, 30, NOW);
    const path = recordPath(fx.vault, runKey);
    const before = runSnapshot(path);
    const log = join(fx.cwd, 'desk.jsonl');
    fx.env.RESEARCH_VAULT_DESK_LOG = log;
    writeFileSync(log, '');
    const params = { name: 'hand_in', arguments: { ticket: tickets.hand_in } };
    const line = `{${envelope}"method":"tools/call","params":${JSON.stringify(params)}}`;
    const answer = await handleDeskLine(line, fx);
    assert.equal(existsSync(receiptPath(path)), false);
    assert.equal(readFileSync(log, 'utf8'), '');
    assert.deepEqual(runSnapshot(path), before);
    assert.equal(answer, undefined);
    assert.equal(await handleDeskLine(JSON.stringify(request('ping')), fx), JSON.stringify(response(1, {})));
  });
}

test('a 128-character Unicode id is echoed', async () => {
  const id = '\u{1f9ed}'.repeat(128);
  assert.deepEqual(await handleDeskMessage(request('ping', undefined, id)), response(id, {}));
});

test('a handling failure returns the fixed internal error and leaves ping working', async () => {
  const options = { get env() { throw new Error('private error'); } };
  const line = JSON.stringify(request('tools/call', {}, 'failed'));
  assert.equal(await handleDeskLine(line, options), JSON.stringify({
    jsonrpc: '2.0', id: 'failed', error: { code: -32603, message: 'internal error' },
  }));
  assert.equal(await handleDeskLine(JSON.stringify(request('ping')), options), JSON.stringify(response(1, {})));
});

test('a failure to serialize an answer returns the fixed internal error and leaves ping working', async t => {
  const ping = JSON.stringify(request('ping'));
  const line = JSON.stringify(request('tools/list', {}, 'failed'));
  const expected = JSON.stringify({ jsonrpc: '2.0', id: 'failed', error: { code: -32603, message: 'internal error' } });
  const stringify = JSON.stringify;
  t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.id === 'failed' && value.result) throw new Error('private serialization error');
    return stringify(value, ...args);
  });
  assert.equal(await handleDeskLine(line), expected);
  assert.equal(await handleDeskLine(ping), JSON.stringify(response(1, {})));
});

test('hand_in creates a receipt containing only the value hash and leaves the record unchanged', async t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30, NOW);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  assert.deepEqual(await call(fx, 'hand_in', { ticket: tickets.hand_in, value: 'first' }), reply('accepted: hand_in'));
  assert.deepEqual(JSON.parse(readFileSync(receiptPath(path), 'utf8')), { valueSha256: sha('first') });
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['desk-run.json', 'receipt-hand_in.json']);
});

test('hand_in accepts a repeated value without rewriting any run file', async t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30, NOW);
  const args = { ticket: tickets.hand_in, value: 'first' };
  await call(fx, 'hand_in', args);
  const path = recordPath(fx.vault, runKey);
  const before = runSnapshot(path);
  const receipt = recordSnapshot(receiptPath(path));
  assert.deepEqual(await call(fx, 'hand_in', args), reply('accepted: hand_in'));
  assert.deepEqual(runSnapshot(path), before);
  assert.deepEqual(recordSnapshot(receiptPath(path)), receipt);
});

test('hand_in treats an omitted and an empty value as the same receipt', async t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30, NOW);
  const path = recordPath(fx.vault, runKey);
  assert.deepEqual(await call(fx, 'hand_in', { ticket: tickets.hand_in }), reply('accepted: hand_in'));
  const before = runSnapshot(path);
  const receipt = recordSnapshot(receiptPath(path));
  assert.deepEqual(JSON.parse(receipt.bytes), { valueSha256: sha('') });
  assert.deepEqual(await call(fx, 'hand_in', { ticket: tickets.hand_in, value: '' }), reply('accepted: hand_in'));
  assert.deepEqual(runSnapshot(path), before);
  assert.deepEqual(recordSnapshot(receiptPath(path)), receipt);
});

for (const name of ['read_evidence', 'run_step']) {
  test(`${name} accepts repeat calls with its own ticket and leaves the record unchanged`, async t => {
    const fx = fixture(t);
    const { runKey, tickets } = createProbeRun(fx.vault, 30, NOW);
    const path = recordPath(fx.vault, runKey);
    const before = readFileSync(path);
    const expected = name === 'read_evidence' ? `accepted: read_evidence run ${runKey}` : 'accepted: run_step';
    for (const value of ['first', 'second']) {
      assert.deepEqual(await call(fx, name, { ticket: tickets[name], value }), reply(expected));
    }
    assert.deepEqual(readFileSync(path), before);
  });
}

const refusals = [
  ['an already-used hand_in ticket with another value', 'already-used', async (fx, { tickets }) => {
    assert.deepEqual(await call(fx, 'hand_in', { ticket: tickets.hand_in, value: 'first' }), reply('accepted: hand_in'));
    return ['hand_in', { ticket: tickets.hand_in, value: 'second' }];
  }],
  ['an empty ticket', 'no-ticket', () => ['hand_in', { ticket: '' }]],
  ['a well-formed ticket no run has', 'bad-ticket', (_fx, { runKey }) =>
    ['hand_in', { ticket: `${runKey}.h.${'A'.repeat(43)}` }]],
  ['a valid ticket for another tool', 'wrong-tool', (_fx, { tickets }) => ['hand_in', { ticket: tickets.read_evidence }]],
  ['a valid ticket with another run key', 'bad-ticket', (fx, { runKey, tickets }) => {
    const other = createProbeRun(fx.vault, 30, NOW).runKey;
    return ['hand_in', { ticket: tickets.hand_in.replace(runKey, other) }];
  }],
  ['a ticket past expiry', 'expired', (fx, { tickets }) => {
    fx.now = new Date('2026-01-01T00:30:00.001Z');
    return ['hand_in', { ticket: tickets.hand_in }];
  }],
  ['a ticket after desk cancel', 'cancelled', (fx, { runKey, tickets }) => {
    assert.deepEqual(cli(fx, 'cancel', runKey), { status: 0, stdout: '', stderr: '' });
    return ['hand_in', { ticket: tickets.hand_in }];
  }],
  ['an unknown tool name', 'unknown-tool', (_fx, { tickets }) => ['constructor', { ticket: tickets.hand_in }]],
  ['an extra argument', 'bad-arguments', (_fx, { tickets }) => ['hand_in', { ticket: tickets.hand_in, extra: 'private' }]],
  ['a 257-character value', 'bad-arguments', (_fx, { tickets }) => ['hand_in', { ticket: tickets.hand_in, value: 'v'.repeat(257) }]],
  ['non-object arguments', 'bad-arguments', () => ['hand_in', []]],
  ['a non-string ticket', 'bad-arguments', () => ['hand_in', { ticket: 3 }]],
  ['a non-string value', 'bad-arguments', (_fx, { tickets }) => ['hand_in', { ticket: tickets.hand_in, value: null }]],
];

for (const [name, reason, prepare] of refusals) {
  test(`desk refuses ${name} without changing the vault`, async t => {
    const fx = fixture(t);
    const run = createProbeRun(fx.vault, 30, NOW);
    const [tool, args] = await prepare(fx, run);
    const names = listing(fx.vault);
    const records = names.filter(name => name.endsWith('desk-run.json') || name.endsWith('receipt-hand_in.json') || name.endsWith('cancelled'))
      .map(name => [join(fx.vault, name), recordSnapshot(join(fx.vault, name))]);
    assert.deepEqual(await call(fx, tool, args), reply(`refused: ${reason}`, true));
    assert.deepEqual(listing(fx.vault), names);
    for (const [path, before] of records) assert.deepEqual(recordSnapshot(path), before);
  });
}

test('a bad ticket is refused without echoing either the ticket or the value marker', async t => {
  const fx = fixture(t);
  const { runKey } = createProbeRun(fx.vault, 30, NOW);
  const path = recordPath(fx.vault, runKey);
  const before = runSnapshot(path);
  const marker = 'private-marker';
  const args = { ticket: `${runKey}.h.${marker.padEnd(43, 'A')}`, value: `${marker}-value` };
  const answer = await handleDeskLine(JSON.stringify(request('tools/call', { name: 'hand_in', arguments: args })), fx);
  assert.ok(!answer.includes(marker));
  assert.equal(answer, JSON.stringify(response(1, reply('refused: bad-ticket', true))));
  assert.deepEqual(runSnapshot(path), before);
});

test('a well-formed ticket for an absent run leaves the task folder untouched', async t => {
  const fx = fixture(t);
  const tasks = join(fx.vault, '.research-tasks');
  mkdirSync(tasks);
  const before = treeSnapshot(tasks);
  const ticket = `${FILE_LINK_KEY}.h.${'A'.repeat(43)}`;
  assert.deepEqual(await call(fx, 'hand_in', { ticket }), reply('refused: bad-ticket', true));
  assert.deepEqual(treeSnapshot(tasks), before);
});

test('hand_in refuses a lone surrogate in value without changing any run file', async t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30, NOW);
  const path = recordPath(fx.vault, runKey);
  const before = runSnapshot(path);
  assert.deepEqual(await call(fx, 'hand_in', { ticket: tickets.hand_in, value: '\ud800' }), reply('refused: bad-arguments', true));
  assert.deepEqual(runSnapshot(path), before);
});

test('the line reader drops a multi-chunk oversized line without buffering more than 65536 bytes', async () => {
  const limit = 65536;
  let retained;
  let peak = 0;
  function checkPull() {
    assert.equal(typeof retained, 'number', 'reader did not report the bytes held before pulling');
    assert.ok(retained <= limit, `reader pulled with ${retained} bytes still buffered`);
    peak = Math.max(peak, retained);
    retained = undefined;
  }
  async function* source() {
    for (let i = 0; i < 64; i++) {
      checkPull();
      yield Buffer.alloc(limit, 'x');
    }
    checkPull();
    yield Buffer.from('\nshort\n');
    checkPull();
  }
  const lines = [];
  for await (const line of deskLines(source(), bytes => { retained = bytes; })) lines.push(line);
  assert.deepEqual(lines, ['short']);
  assert.equal(peak, limit);
});

function paddedHandIn(ticket, byteLength) {
  const params = { name: 'hand_in', arguments: { ticket } };
  const message = { ...request('tools/call', params), padding: '' };
  const bytesNeeded = byteLength - Buffer.byteLength(JSON.stringify(message));
  message.padding = 'é'.repeat(Math.floor(bytesNeeded / 2)) + 'a'.repeat(bytesNeeded % 2);
  const line = jsonLine(message);
  assert.equal(Buffer.byteLength(line) - 1, byteLength);
  return line;
}

test('the server drops an oversized hand_in with a valid ticket without creating a receipt', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30);
  const path = recordPath(fx.vault, runKey);
  const before = runSnapshot(path);
  const input = paddedHandIn(tickets.hand_in, 65537) + jsonLine(request('ping', undefined, 2));
  const result = child(fx, SERVER, { input });
  assert.equal(existsSync(receiptPath(path)), false);
  assert.deepEqual(runSnapshot(path), before);
  assert.deepEqual(result, { status: 0, stdout: jsonLine(response(2, {})), stderr: '' });
});

test('the server creates a receipt for hand_in one byte under the line limit', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  const input = paddedHandIn(tickets.hand_in, 65535);
  assert.deepEqual(child(fx, SERVER, { input }), {
    status: 0, stdout: jsonLine(response(1, reply('accepted: hand_in'))), stderr: '',
  });
  assert.deepEqual(JSON.parse(readFileSync(receiptPath(path), 'utf8')), { valueSha256: sha('') });
  assert.deepEqual(recordSnapshot(path), before);
});

test('the server ignores invalid JSON and non-object JSON and answers the next ping', t => {
  const fx = fixture(t);
  const input = '{\nnull\n[]\n' + jsonLine(request('ping'));
  assert.deepEqual(child(fx, SERVER, { input }), { status: 0, stdout: jsonLine(response(1, {})), stderr: '' });
});

test('the server drops an answer when both serializations throw and still answers the next ping', t => {
  const fx = fixture(t);
  const nodeArgs = preloadArgs(`const stringify = JSON.stringify;
    JSON.stringify = (value, ...args) => {
      if (value?.id === 'failed') throw new Error('private serialization error');
      return stringify(value, ...args);
    };`);
  const input = jsonLine(request('tools/list', {}, 'failed')) + jsonLine(request('ping'));
  assert.deepEqual(child(fx, SERVER, { input, nodeArgs }), { status: 0, stdout: jsonLine(response(1, {})), stderr: '' });
});

test('the registered desk server answers initialize and tools/list without touching the vault or home or opening a connection', t => {
  const fx = fixture(t, { missingVault: true });
  const home = join(fx.cwd, 'home');
  mkdirSync(home);
  const network = join(fx.cwd, 'network');
  Object.assign(fx.env, {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CACHE_HOME: home, NODE_DISABLE_COMPILE_CACHE: undefined,
    RV_TEST_NET_LOG: network,
  });
  const registration = JSON.parse(readFileSync(join(REPO_ROOT, '.mcp.json'), 'utf8'));
  assert.deepEqual(registration, { mcpServers: { desk: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/mcp/desk.mjs'] } } });
  const [server] = registration.mcpServers.desk.args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', () => REPO_ROOT));
  const input = jsonLine(request('initialize')) + jsonLine(request('tools/list', {}, 2));
  const result = child(fx, server, { input, nodeArgs: [...noNetworkArgs, ...resolverTripwire({ vault: fx.vault, home })] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.stdout.trimEnd().split('\n').map(line => JSON.parse(line).id), [1, 2]);
  assert.equal(existsSync(join(fx.cwd, 'path-accessed')), false);
  assert.equal(readFileSync(network, 'utf8'), 'loaded\n');
  assert.deepEqual(listing(fx.cwd), ['home', 'network']);
  assert.equal(existsSync(fx.vault), false);
});

test('the server refuses a malformed run key before resolving the vault', t => {
  const fx = fixture(t, { missingVault: true });
  const input = jsonLine(request('tools/call', { name: 'hand_in', arguments: { ticket: `../outside.h.${'A'.repeat(43)}` } }));
  assert.deepEqual(child(fx, SERVER, { input, nodeArgs: resolverTripwire() }),
    { status: 0, stdout: jsonLine(response(1, reply('refused: bad-ticket', true))), stderr: '' });
  assert.deepEqual(listing(fx.cwd), []);
  assert.equal(existsSync(fx.vault), false);
});

test('the server exits zero without stderr when its stdout pipe reader closes', { timeout: 20000 }, async t => {
  const fx = fixture(t);
  const { tickets } = createProbeRun(fx.vault, 30);
  const { server, done } = startServer(fx);
  const firstLine = new Promise(resolve => {
    let output = '';
    server.stdout.on('data', text => {
      output += text;
      if (output.includes('\n')) resolve(output);
    });
  });
  server.stdin.write(jsonLine(request('ping')));
  try {
    assert.equal(await Promise.race([firstLine, done.then(() => undefined)]), jsonLine(response(1, {})));
  } finally {
    server.stdout.destroy();
    const params = { name: 'hand_in', arguments: { ticket: tickets.hand_in } };
    // Keep stdin open so the pipe error must end the server.
    server.stdin.write(jsonLine(request('ping', undefined, 2)) + jsonLine(request('tools/call', params, 3)));
  }
  // The stream error may arrive after a buffered input line has been handled.
  const { status, stderr, error } = await done;
  assert.ifError(error);
  assert.deepEqual({ status, stderr }, { status: 0, stderr: '' });
});

test('the server answers a call when its log diagnostic hits a closed stderr pipe', { timeout: 20000 }, async t => {
  const fx = fixture(t);
  fx.env.RESEARCH_VAULT_DESK_LOG = fx.cwd;
  const { tickets } = createProbeRun(fx.vault, 30);
  const { server, done } = startServer(fx);
  server.stderr.destroy();
  const params = { name: 'run_step', arguments: { ticket: tickets.run_step } };
  server.stdin.end(jsonLine(request('tools/call', params)));
  const { status, stdout, error } = await done;
  assert.ifError(error);
  assert.deepEqual({ status, stdout }, { status: 0, stdout: jsonLine(response(1, reply('accepted: run_step'))) });
});

test('the desk log records each call with only its cut tool name and acceptance', async t => {
  const fx = fixture(t);
  const path = join(fx.cwd, 'desk.jsonl');
  fx.env.RESEARCH_VAULT_DESK_LOG = path;
  const { runKey, tickets } = createProbeRun(fx.vault, 30, NOW);
  const name = 'x'.repeat(65);
  await call(fx, 'run_step', { ticket: tickets.run_step, value: 'private-value' });
  const record = recordPath(fx.vault, runKey);
  const before = runSnapshot(record);
  await call(fx, name, { ticket: tickets.hand_in });
  assert.deepEqual(runSnapshot(record), before);
  const log = readFileSync(path, 'utf8');
  assert.equal(log, jsonLine({ tool: 'run_step', accepted: true }) + jsonLine({ tool: 'x'.repeat(64), accepted: false }));
  assert.ok(!log.includes(tickets.run_step) && !log.includes(tickets.hand_in) && !log.includes('private-value'));
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('desk creates no log when RESEARCH_VAULT_DESK_LOG is unset', async t => {
  const fx = fixture(t);
  const { tickets } = createProbeRun(fx.vault, 30, NOW);
  const before = listing(fx.cwd);
  await call(fx, 'run_step', { ticket: tickets.run_step });
  assert.deepEqual(listing(fx.cwd), before);
});

test('a FIFO at the log path receives no write and does not block the answer', {
  skip: process.platform === 'win32' && 'mkfifo is not available on Windows',
}, t => {
  const fx = fixture(t);
  const log = join(fx.cwd, 'desk-fifo');
  const fifo = spawnSync('mkfifo', [log], {
    cwd: fx.cwd, env: testEnv(fx.env), encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
  });
  if (fifo.error || fifo.status !== 0) {
    t.skip(`mkfifo failed: ${fifo.error?.message ?? fifo.stderr.trim()}`);
    return;
  }
  fx.env.RESEARCH_VAULT_DESK_LOG = log;
  const { tickets } = createProbeRun(fx.vault, 30);
  const input = jsonLine(request('tools/call', { name: 'run_step', arguments: { ticket: tickets.run_step } }));
  const before = statSync(log, { bigint: true });
  const fd = openSync(log, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const { status, stdout } = child(fx, SERVER, { input });
    assert.equal(readSync(fd, Buffer.alloc(1)), 0, 'the FIFO received log bytes');
    assert.deepEqual({ status, stdout }, { status: 0, stdout: jsonLine(response(1, reply('accepted: run_step'))) });
  } finally {
    closeSync(fd);
  }
  const after = statSync(log, { bigint: true });
  assert.ok(after.isFIFO());
  assert.deepEqual([after.ino, after.mtimeNs, after.size], [before.ino, before.mtimeNs, before.size]);
});

test('a directory at the log path produces one diagnostic and one JSON answer', t => {
  const fx = fixture(t);
  fx.env.RESEARCH_VAULT_DESK_LOG = fx.cwd;
  const { tickets } = createProbeRun(fx.vault, 30);
  const before = treeSnapshot(fx.cwd);
  const input = jsonLine(request('tools/call', { name: 'run_step', arguments: { ticket: tickets.run_step } }));
  assert.deepEqual(child(fx, SERVER, { input }), {
    status: 0, stdout: jsonLine(response(1, reply('accepted: run_step'))), stderr: 'desk: could not append to the log\n',
  });
  assert.deepEqual(treeSnapshot(fx.cwd), before);
});

for (const [description, sink] of [
  ['desk-run.json', (_fx, path) => path],
  ['receipt-hand_in.json', (_fx, path) => receiptPath(path)],
  ['cancelled', (_fx, path) => cancelledPath(path)],
  ['a receipt through a linked parent', (fx, path) => {
    const alias = join(fx.cwd, 'linked-run');
    symlinkSync(dirname(path), alias, 'junction');
    return receiptPath(join(alias, 'desk-run.json'));
  }],
  ['a configured .research-tasks parent that links elsewhere', fx => {
    const outside = join(fx.cwd, 'outside');
    mkdirSync(outside);
    const alias = join(fx.cwd, '.research-tasks');
    symlinkSync(outside, alias, 'junction');
    return join(alias, 'desk.jsonl');
  }],
]) {
  test(`the server refuses ${description} as a log sink and answers normally`, t => {
    const fx = fixture(t);
    const { runKey, tickets } = createProbeRun(fx.vault, 30);
    const path = recordPath(fx.vault, runKey);
    fx.env.RESEARCH_VAULT_DESK_LOG = sink(fx, path);
    const before = treeSnapshot(fx.cwd);
    const record = recordSnapshot(path);
    const input = jsonLine(request('tools/call', { name: 'run_step', arguments: { ticket: tickets.run_step } }));
    const result = child(fx, SERVER, { input });
    assert.deepEqual(treeSnapshot(fx.cwd), before);
    assert.deepEqual(recordSnapshot(path), record);
    assert.deepEqual(result, {
      status: 0, stdout: jsonLine(response(1, reply('accepted: run_step'))), stderr: 'desk: could not append to the log\n',
    });
  });
}

test('a throwing hand_in logs one rejected row and returns the fixed internal error', {
  skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'requires POSIX directory permissions and a non-root process',
}, t => {
  const fx = fixture(t);
  const log = join(fx.cwd, 'desk.jsonl');
  fx.env.RESEARCH_VAULT_DESK_LOG = log;
  const { runKey, tickets } = createProbeRun(fx.vault, 30);
  const path = recordPath(fx.vault, runKey);
  const before = runSnapshot(path);
  const dir = dirname(path);
  const mode = statSync(dir).mode;
  chmodSync(dir, 0o500);
  try {
    const params = { name: 'hand_in', arguments: { ticket: tickets.hand_in } };
    const result = child(fx, SERVER, { input: jsonLine(request('tools/call', params)) });
    const error = { code: -32603, message: 'internal error' };
    assert.deepEqual(result, { status: 0, stdout: jsonLine({ jsonrpc: '2.0', id: 1, error }), stderr: '' });
    assert.equal(readFileSync(log, 'utf8'), jsonLine({ tool: 'hand_in', accepted: false }));
    assert.deepEqual(runSnapshot(path), before);
  } finally {
    chmodSync(dir, mode);
  }
});

test('the log cannot append to the regular file receiving protocol stdout', t => {
  const fx = fixture(t);
  const output = join(fx.cwd, 'protocol.jsonl');
  fx.env.RESEARCH_VAULT_DESK_LOG = output;
  const { tickets } = createProbeRun(fx.vault, 30);
  const params = { name: 'run_step', arguments: { ticket: tickets.run_step } };
  const input = jsonLine(request('tools/call', params)) + jsonLine(request('ping', undefined, 2));
  const fd = openSync(output, 'a');
  try {
    const { status, stderr } = child(fx, SERVER, { input, stdio: ['pipe', fd, 'pipe'] });
    assert.deepEqual({ status, stderr }, { status: 0, stderr: '' });
  } finally {
    closeSync(fd);
  }
  assert.equal(readFileSync(output, 'utf8'), jsonLine(response(1, reply('accepted: run_step'))) + jsonLine(response(2, {})));
});

async function raceHandIns(fx, path, ticket, values) {
  const release = join(fx.cwd, 'release');
  const attempts = values.map((value, index) => {
    const ready = join(fx.cwd, `${index}.ready`);
    // Bring both writers to publication after they have checked for an existing receipt.
    const nodeArgs = fsPreload(`const link = fs.linkSync;
      const pause = new Int32Array(new SharedArrayBuffer(4));
      fs.linkSync = (from, to) => {
        if (to === ${JSON.stringify(receiptPath(path))}) {
          fs.writeFileSync(${JSON.stringify(ready)}, '');
          const deadline = Date.now() + 10000;
          while (!fs.existsSync(${JSON.stringify(release)})) {
            if (Date.now() >= deadline) throw new Error('timed out at the receipt publication barrier');
            Atomics.wait(pause, 0, 0, 5);
          }
        }
        return link(from, to);
      };`);
    const { server, done } = startServer(fx, nodeArgs);
    const params = { name: 'hand_in', arguments: { ticket, value } };
    server.stdin.end(jsonLine(request('tools/call', params)));
    return { ready, server, done };
  });
  let results;
  try {
    const deadline = Date.now() + 10000;
    while (!attempts.every(({ ready }) => existsSync(ready))) {
      assert.ok(Date.now() < deadline, 'both writers must be ready to publish');
      await delay(5);
    }
    writeFileSync(release, '');
    results = await Promise.all(attempts.map(({ done }) => done));
  } finally {
    for (const { server } of attempts) server.kill('SIGKILL');
  }
  return results.map(({ status, error, stdout, stderr }) => {
    assert.ifError(error);
    assert.deepEqual({ status, stderr }, { status: 0, stderr: '' });
    return JSON.parse(stdout);
  });
}

test('racing hand_in processes publish only the winning value hash and leave the record unchanged', { timeout: 20000 }, async t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  const values = ['first', 'second'];
  const replies = await raceHandIns(fx, path, tickets.hand_in, values);
  const accepted = response(1, reply('accepted: hand_in'));
  const refused = response(1, reply('refused: already-used', true));
  const winner = replies.findIndex(answer => answer.result.content[0].text === 'accepted: hand_in');
  assert.ok(winner >= 0);
  assert.deepEqual(replies[winner], accepted);
  assert.deepEqual(replies[1 - winner], refused);
  assert.deepEqual(JSON.parse(readFileSync(receiptPath(path), 'utf8')), { valueSha256: sha(values[winner]) });
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['desk-run.json', 'receipt-hand_in.json']);
});

test('racing hand_in processes with the same value both succeed and leave one receipt and the original record', { timeout: 20000 }, async t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  const replies = await raceHandIns(fx, path, tickets.hand_in, ['same', 'same']);
  const accepted = response(1, reply('accepted: hand_in'));
  assert.deepEqual(replies, [accepted, accepted]);
  assert.deepEqual(JSON.parse(readFileSync(receiptPath(path), 'utf8')), { valueSha256: sha('same') });
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['desk-run.json', 'receipt-hand_in.json']);
});

for (const [value, result] of [
  ['published', reply('accepted: hand_in')],
  ['different', reply('refused: already-used', true)],
]) {
  test(`a receipt published during the child check gives ${result.content[0].text}`, t => {
    const fx = fixture(t);
    const { runKey, tickets } = createProbeRun(fx.vault, 30);
    const path = recordPath(fx.vault, runKey);
    const receipt = receiptPath(path);
    const bytes = JSON.stringify({ valueSha256: sha('published') }, null, 2) + '\n';
    const before = recordSnapshot(path);
    const nodeArgs = fsPreload(`const lstat = fs.lstatSync;
      let published = false;
      fs.lstatSync = (path, ...args) => {
        if (path === ${JSON.stringify(receipt)} && !published) {
          fs.writeFileSync(path, ${JSON.stringify(bytes)}, { flag: 'wx' });
          published = true;
        }
        return lstat(path, ...args);
      };`);
    const params = { name: 'hand_in', arguments: { ticket: tickets.hand_in, value } };
    assert.deepEqual(child(fx, SERVER, { input: jsonLine(request('tools/call', params)), nodeArgs }), {
      status: 0, stdout: jsonLine(response(1, result)), stderr: '',
    });
    assert.equal(readFileSync(receipt, 'utf8'), bytes);
    assert.deepEqual(recordSnapshot(path), before);
    assert.deepEqual(listing(dirname(path)), ['desk-run.json', 'receipt-hand_in.json']);
  });
}

function withoutReceiptLinks(receipt, code = '') {
  return fsPreload(`const receipt = ${JSON.stringify(receipt)};
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      if (to === receipt) throw Object.assign(new Error('test filesystem cannot link'), { code: 'ENOTSUP' });
      return link(from, to);
    };
    ${code}`);
}

test('exclusive-open fallback publishes a receipt and refuses a different value without rewriting it', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30);
  const path = recordPath(fx.vault, runKey);
  const receipt = receiptPath(path);
  const before = recordSnapshot(path);
  const nodeArgs = withoutReceiptLinks(receipt);
  const handIn = value => jsonLine(request('tools/call', { name: 'hand_in', arguments: { ticket: tickets.hand_in, value } }));
  assert.deepEqual(child(fx, SERVER, { input: handIn('first'), nodeArgs }), {
    status: 0, stdout: jsonLine(response(1, reply('accepted: hand_in'))), stderr: '',
  });
  const published = recordSnapshot(receipt);
  assert.deepEqual(JSON.parse(published.bytes), { valueSha256: sha('first') });
  assert.deepEqual(child(fx, SERVER, { input: handIn('second'), nodeArgs }), {
    status: 0, stdout: jsonLine(response(1, reply('refused: already-used', true))), stderr: '',
  });
  assert.deepEqual(recordSnapshot(receipt), published);
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['desk-run.json', 'receipt-hand_in.json']);
});

test('a failed fallback receipt write leaves the partial file and later calls return the fixed internal error', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30);
  const path = recordPath(fx.vault, runKey);
  const receipt = receiptPath(path);
  const before = recordSnapshot(path);
  const nodeArgs = withoutReceiptLinks(receipt, `const open = fs.openSync;
    const write = fs.writeFileSync;
    let receiptFd;
    fs.openSync = (path, ...args) => {
      const fd = open(path, ...args);
      if (path === receipt && args[0] === 'wx') receiptFd = fd;
      return fd;
    };
    fs.writeFileSync = (fd, ...args) => {
      if (fd === receiptFd) {
        write(fd, '{');
        throw Object.assign(new Error('test receipt write failed'), { code: 'EIO' });
      }
      return write(fd, ...args);
    };`);
  const handIn = value => jsonLine(request('tools/call', { name: 'hand_in', arguments: { ticket: tickets.hand_in, value } }));
  const expected = { status: 0, stdout: jsonLine(internalError(1)), stderr: '' };
  assert.deepEqual(child(fx, SERVER, { input: handIn('first'), nodeArgs }), expected);
  const partial = recordSnapshot(receipt);
  assert.equal(partial.bytes.toString(), '{');
  for (const value of ['first', 'different']) {
    assert.deepEqual(child(fx, SERVER, { input: handIn(value), nodeArgs: withoutReceiptLinks(receipt) }), expected);
    assert.deepEqual(recordSnapshot(receipt), partial);
  }
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['desk-run.json', 'receipt-hand_in.json']);
});

test('losing the fallback open with no readable receipt returns the fixed internal error', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30);
  const path = recordPath(fx.vault, runKey);
  const receipt = receiptPath(path);
  const before = runSnapshot(path);
  const nodeArgs = withoutReceiptLinks(receipt, `const open = fs.openSync;
    fs.openSync = (path, ...args) => {
      if (path === receipt && args[0] === 'wx') {
        throw Object.assign(new Error('test publication race left no receipt'), { code: 'EEXIST' });
      }
      return open(path, ...args);
    };`);
  const params = { name: 'hand_in', arguments: { ticket: tickets.hand_in } };
  assert.deepEqual(child(fx, SERVER, { input: jsonLine(request('tools/call', params)), nodeArgs }), {
    status: 0, stdout: jsonLine(internalError(1)), stderr: '',
  });
  assert.deepEqual(runSnapshot(path), before);
});

test('failure to clean up a temporary file after linking preserves the accepted hand_in', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createProbeRun(fx.vault, 30);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  const nodeArgs = fsPreload(`const unlink = fs.unlinkSync;
    fs.unlinkSync = (path, ...args) => {
      if (path.startsWith(${JSON.stringify(join(dirname(path), '.desk-'))}) && path.endsWith('.tmp')) {
        throw Object.assign(new Error('test cleanup failed'), { code: 'EACCES' });
      }
      return unlink(path, ...args);
    };`);
  const params = { name: 'hand_in', arguments: { ticket: tickets.hand_in } };
  assert.deepEqual(child(fx, SERVER, { input: jsonLine(request('tools/call', params)), nodeArgs }), {
    status: 0, stdout: jsonLine(response(1, reply('accepted: hand_in'))), stderr: '',
  });
  const [temporary, ...fixed] = listing(dirname(path));
  assert.match(temporary, /^\.desk-[a-f0-9-]+\.tmp$/);
  assert.deepEqual(fixed, ['desk-run.json', 'receipt-hand_in.json']);
  assert.deepEqual(JSON.parse(readFileSync(receiptPath(path), 'utf8')), { valueSha256: sha('') });
  assert.deepEqual(recordSnapshot(path), before);
});

test('desk cancel succeeds twice and leaves one empty marker and the original record', t => {
  const fx = fixture(t);
  const { runKey } = createProbeRun(fx.vault, 30, NOW);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  assert.deepEqual(cli(fx, 'cancel', runKey), { status: 0, stdout: '', stderr: '' });
  const marker = recordSnapshot(cancelledPath(path));
  assert.equal(marker.bytes.length, 0);
  assert.deepEqual(cli(fx, 'cancel', runKey), { status: 0, stdout: '', stderr: '' });
  assert.deepEqual(recordSnapshot(cancelledPath(path)), marker);
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['cancelled', 'desk-run.json']);
});

test('desk cancel treats a marker link as already cancelled and leaves the link and its target unchanged', t => {
  const fx = fixture(t);
  const { record, untouched } = outsideFixture(fx);
  const { runKey } = createProbeRun(fx.vault, 30, NOW);
  const path = recordPath(fx.vault, runKey);
  const marker = cancelledPath(path);
  symlinkSync(record, marker);
  const target = readlinkSync(marker);
  const before = runSnapshot(path);
  assert.deepEqual(cli(fx, 'cancel', runKey), { status: 0, stdout: '', stderr: '' });
  assert.equal(readlinkSync(marker), target);
  assert.deepEqual(runSnapshot(path), before);
  untouched();
});

test('desk probe-run prints only its JSON tickets and writes only their hashes and run state', t => {
  const fx = fixture(t, { missingVault: true });
  const explicitVault = join(fx.cwd, 'explicit-vault');
  mkdirSync(explicitVault);
  const before = Date.now();
  const result = cli(fx, 'probe-run', '--vault', explicitVault, '--minutes', '1');
  const after = Date.now();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const output = JSON.parse(result.stdout);
  const { runKey, tickets, expires } = output;
  assert.match(runKey, /^run-[a-z0-9]{12}$/);
  assert.deepEqual(Object.keys(tickets).sort(), [...TOOLS].sort());
  for (const [name, letter] of [['hand_in', 'h'], ['read_evidence', 'e'], ['run_step', 's']]) {
    assert.match(tickets[name], new RegExp(`^${runKey}\\.${letter}\\.[A-Za-z0-9_-]{43}$`));
  }
  assert.equal(new Date(expires).toISOString(), expires);
  assert.ok(Date.parse(expires) >= before + 60000 && Date.parse(expires) <= after + 60000);
  assert.deepEqual(output, { runKey, tickets, expires });
  assert.equal(result.stdout, jsonLine(output));
  const raw = readFileSync(recordPath(explicitVault, runKey), 'utf8');
  assert.deepEqual(JSON.parse(raw), {
    hashes: Object.fromEntries(TOOLS.map(name => [name, sha(tickets[name])])), expires,
  });
  for (const ticket of Object.values(tickets)) assert.ok(!raw.includes(ticket));
  assert.equal(existsSync(fx.vault), false);
  assert.deepEqual(listing(explicitVault), [
    '.research-tasks', join('.research-tasks', runKey), join('.research-tasks', runKey, 'desk-run.json'),
  ]);
});

test('desk probe-run defaults to a 30-minute lifetime', t => {
  const fx = fixture(t);
  const before = Date.now();
  const result = cli(fx, 'probe-run');
  const after = Date.now();
  assert.equal(result.status, 0, result.stderr);
  const end = Date.parse(JSON.parse(result.stdout).expires);
  assert.ok(end >= before + 1800000 && end <= after + 1800000);
});

for (const minutes of ['0', '121', '0x10', '1e1', ' 5', '2.0']) {
  test(`desk probe-run refuses --minutes ${JSON.stringify(minutes)} without writing files`, t => {
    const fx = fixture(t);
    const before = treeSnapshot(fx.cwd);
    const { status, stdout } = cli(fx, 'probe-run', '--minutes', minutes);
    assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
    assert.deepEqual(treeSnapshot(fx.cwd), before);
  });
}

test('desk probe-run refuses an absent vault without creating it or its parents', t => {
  const fx = fixture(t, { missingVault: true });
  const vault = join(fx.vault, 'parent', 'vault');
  const before = treeSnapshot(fx.cwd);
  const { status, stdout } = cli(fx, 'probe-run', '--vault', vault);
  assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
  assert.deepEqual(treeSnapshot(fx.cwd), before);
});

function outsideFixture(fx) {
  const outside = join(fx.cwd, 'outside');
  mkdirSync(outside);
  const record = join(outside, 'desk-run.json');
  const ticket = `${FILE_LINK_KEY}.e.${'A'.repeat(43)}`;
  const bytes = Buffer.from(jsonLine({ hashes: { hand_in: sha('h'), read_evidence: sha(ticket), run_step: sha('s') }, expires: END }));
  writeFileSync(record, bytes);
  const snapshot = recordSnapshot(record);
  const names = listing(outside);
  const untouched = () => {
    assert.deepEqual(listing(outside), names);
    assert.deepEqual(recordSnapshot(record), snapshot);
  };
  return { outside, record, ticket, untouched };
}

test('desk probe-run refuses a .research-tasks link without creating or changing outside files', t => {
  const fx = fixture(t);
  const { outside, untouched } = outsideFixture(fx);
  writeFileSync(join(fx.vault, 'kept'), 'inside');
  symlinkSync(outside, join(fx.vault, '.research-tasks'), 'junction');
  const before = treeSnapshot(fx.vault);
  const { status, stdout } = cli(fx, 'probe-run');
  assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
  assert.deepEqual(treeSnapshot(fx.vault), before);
  untouched();
});

test('desk probe-run refuses a .research-tasks link into the vault without writing there', t => {
  const fx = fixture(t);
  const target = join(fx.vault, 'tasks-target');
  mkdirSync(target);
  writeFileSync(join(target, 'kept'), 'inside');
  symlinkSync(target, join(fx.vault, '.research-tasks'), 'junction');
  const before = treeSnapshot(fx.vault);
  const { status, stdout } = cli(fx, 'probe-run');
  assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
  assert.deepEqual(treeSnapshot(fx.vault), before);
});

test('desk probe-run refuses a link at the generated run folder and leaves both trees unchanged', t => {
  const fx = fixture(t);
  const { outside, untouched } = outsideFixture(fx);
  const tasks = join(fx.vault, '.research-tasks');
  const key = 'run-012345abcdef';
  mkdirSync(tasks);
  symlinkSync(outside, join(tasks, key), 'junction');
  const before = treeSnapshot(fx.vault);

  const library = new URL('../bin/lib/desk.ts', import.meta.url).href;
  const replacement = `export * from ${JSON.stringify(library)};
    import { createProbeRun as create } from ${JSON.stringify(library)};
    export function createProbeRun(vault, minutes) {
      return create(vault, minutes, undefined, Buffer.from('012345abcdef', 'hex'));
    }`;
  const nodeArgs = preloadArgs(`import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      if (resolved.url === ${JSON.stringify(library)} && !context.parentURL?.startsWith('data:')) {
        return next(${JSON.stringify('data:text/javascript,' + encodeURIComponent(replacement))}, context);
      }
      return resolved;
    } });`);
  const { status, stdout, stderr } = child(fx, CLI, { nodeArgs, args: ['desk', 'probe-run'] });
  assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
  // A mkdir collision would also exit 2, so require the containment diagnostic.
  assert.match(stderr, /path is outside its workspace folder or cannot be resolved/);
  assert.deepEqual(treeSnapshot(fx.vault), before);
  untouched();
});

test('desk cancel refuses a linked run directory without creating or changing outside files', t => {
  const fx = fixture(t);
  const { outside, untouched } = outsideFixture(fx);
  const tasks = join(fx.vault, '.research-tasks');
  mkdirSync(tasks);
  writeFileSync(join(fx.vault, 'kept'), 'inside');
  symlinkSync(outside, join(tasks, FILE_LINK_KEY), 'junction');
  const before = treeSnapshot(fx.vault);
  const { status, stdout } = cli(fx, 'cancel', FILE_LINK_KEY);
  assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
  assert.deepEqual(treeSnapshot(fx.vault), before);
  untouched();
});

test('read_evidence refuses a linked record file and leaves its outside target unchanged', async t => {
  const fx = fixture(t);
  const { record, ticket, untouched } = outsideFixture(fx);
  const run = join(fx.vault, '.research-tasks', FILE_LINK_KEY);
  mkdirSync(run, { recursive: true });
  const path = join(run, 'desk-run.json');
  symlinkSync(record, path);
  const { ino, mtimeNs } = lstatSync(path, { bigint: true });
  const before = treeSnapshot(run);
  assert.deepEqual(await call(fx, 'read_evidence', { ticket }), reply('refused: bad-ticket', true));
  const after = lstatSync(path, { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs], [ino, mtimeNs]);
  assert.deepEqual(treeSnapshot(run), before);
  untouched();
});

test('a cancellation link refuses hand_in and leaves its outside target and run files unchanged', async t => {
  const fx = fixture(t);
  const { record, untouched } = outsideFixture(fx);
  const { runKey, tickets } = createProbeRun(fx.vault, 30, NOW);
  const path = recordPath(fx.vault, runKey);
  const marker = cancelledPath(path);
  symlinkSync(record, marker);
  const target = readlinkSync(marker);
  const before = runSnapshot(path);
  assert.deepEqual(await call(fx, 'hand_in', { ticket: tickets.hand_in }), reply('refused: cancelled', true));
  assert.deepEqual(runSnapshot(path), before);
  assert.equal(readlinkSync(marker), target);
  untouched();
});

test('hand_in refuses a receipt link and leaves its outside target and run files unchanged', async t => {
  const fx = fixture(t);
  const outside = join(fx.cwd, 'outside');
  mkdirSync(outside);
  const target = join(outside, 'receipt');
  writeFileSync(target, jsonLine({ valueSha256: sha('') }));
  const { runKey, tickets } = createProbeRun(fx.vault, 30, NOW);
  const path = recordPath(fx.vault, runKey);
  const receipt = receiptPath(path);
  symlinkSync(target, receipt);
  const link = readlinkSync(receipt);
  const before = runSnapshot(path);
  const outsideBefore = treeSnapshot(outside);
  const answer = await handleDeskMessage(request('tools/call', { name: 'hand_in', arguments: { ticket: tickets.hand_in } }), fx);
  assert.deepEqual(answer, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal error' } });
  assert.deepEqual(runSnapshot(path), before);
  assert.equal(readlinkSync(receipt), link);
  assert.deepEqual(treeSnapshot(outside), outsideBefore);
});

const AGENT_TOOLS = [
  ['agents/page-reader.md', 'WebSearch, WebFetch, mcp__plugin_research-vault_desk__hand_in'],
  ['agents/claim-judge.md', 'mcp__plugin_research-vault_desk__read_evidence, mcp__plugin_research-vault_desk__hand_in'],
  ['agents/run-clerk.md', 'mcp__plugin_research-vault_desk__run_step'],
];

// Guard the exact tool lists that the host enforces for these agents.
for (const [file, tools] of AGENT_TOOLS) {
  test(`${file} declares exactly its assigned tools`, () => {
    const lines = readFileSync(join(REPO_ROOT, file), 'utf8').split('\n');
    assert.deepEqual(lines.filter(line => line.startsWith('tools:')), [`tools: ${tools}`]);
  });
}

// Guard the frontmatter field the host uses to omit CLAUDE.md files from the agents' initial context.
test('the research agents omit CLAUDE.md files from their initial context', () => {
  for (const [file] of AGENT_TOOLS) {
    const frontmatter = readFileSync(join(REPO_ROOT, file), 'utf8').match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1];
    assert.ok(frontmatter?.split('\n').includes('omitClaudeMd: true'), `${file} must set omitClaudeMd: true in frontmatter`);
  }
});
