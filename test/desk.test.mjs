import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { REPO_ROOT, noNetworkArgs, testEnv, tmpVault } from './helpers.mjs';
import { resolverTripwire } from './resolver-tripwire.mjs';
import { deskLines, handleDeskLine, handleDeskMessage } from '../bin/lib/desk.ts';
import { createRun } from '../bin/lib/research-run.ts';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';

const CLI = join(REPO_ROOT, 'bin/research-vault.mjs');
const SERVER = join(REPO_ROOT, 'mcp/desk.mjs');
const NOW = new Date('2026-01-01T00:00:00.000Z');
const RUN_LIFETIME_MS = 6 * 60 * 60 * 1000;
const choices = { question: 'Why?', slots: 1, storeText: false, liveCheck: false };
const resultFor = title => ({ pages: title === undefined ? [] : [{
  url: 'address', title, domain: 'domain', topics: 'topics', authorityTier: 'tier', authorityBasis: 'basis',
  summary: 'summary', claims: [],
}] });
const slotData = title => {
  const result = resultFor(title);
  return { kind: 'hand-in', resultSha256: sha(JSON.stringify(result)), result };
};
const jsonLine = value => JSON.stringify(value) + '\n';
const request = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const response = (id, result) => ({ jsonrpc: '2.0', id, result });
const reply = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
const sha = value => createHash('sha256').update(value).digest('hex');
const recordPath = (vault, key) => join(vault, '.research-tasks', key, 'run.json');
const FILE_LINK_KEY = 'run-abcdefgh1234';
const slotPath = path => join(dirname(path), 'slot-1.json');
const cancelledPath = path => join(dirname(path), 'cancelled');
const preloadArgs = code => ['--import', 'data:text/javascript,' + encodeURIComponent(code)];
const fsPreload = code => preloadArgs(`import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  ${code}
  syncBuiltinESMExports();`);
const internalError = id => ({ jsonrpc: '2.0', id, error: { code: -32603, message: 'internal error' } });

function fixture(t, { missingVault = false } = {}) {
  const cwd = realpathSync.native(tmpVault('rv-desk-'));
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

function cli(fx, action, ...args) {
  const defaults = action === 'start' ? ['--question', 'Why?', '--slots', '1', '--store-text', 'no', '--live-check', 'no'] : [];
  return child(fx, CLI, { args: ['research', action, ...defaults, ...args] });
}
const call = async (fx, name, args) => (await handleDeskMessage(request('tools/call', { name, arguments: args }), fx)).result;
const listing = path => readdirSync(path, { recursive: true }).sort();

function recordSnapshot(path) {
  const { ino, mtimeNs } = statSync(path, { bigint: true });
  return { ino, mtimeNs, bytes: readFileSync(path) };
}

function runSnapshot(path) {
  return { tree: treeSnapshot(dirname(path)), record: recordSnapshot(path) };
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

// At most 8 reader slots.
test('tools/list exposes exactly the three desk tools and their argument schemas', async () => {
  const ticket = { type: 'string' };
  const schema = { type: 'object', required: ['ticket'], additionalProperties: false, properties: { ticket } };
  assert.deepEqual(await handleDeskMessage(request('tools/list')), response(1, { tools: [
    { name: 'hand_in', inputSchema: { ...schema, required: ['ticket', 'result'], properties: { ticket, result: { type: 'object' } } } },
    { name: 'read_evidence', inputSchema: { ...schema, required: ['ticket', 'view'], properties: {
      ticket, view: { type: 'string', enum: ['list', 'page', 'text', 'search', 'draft', 'vault', 'entry', 'correction'] },
      page: { type: 'integer' }, from: { type: 'integer' }, lines: { type: 'integer' },
      words: { type: 'array', items: { type: 'string' } },
      kind: { type: 'string', enum: ['question', 'note', 'synthesis'] }, index: { type: 'integer' }, handle: { type: 'string' },
    } } },
    { name: 'run_step', inputSchema: { ...schema, properties: { ticket, giveUp: {
      type: 'array', minItems: 0, maxItems: 8, uniqueItems: true, items: { type: 'integer', minimum: 1, maximum: 8 },
    } } } },
  ] }));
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
    const { runKey, tickets } = createRun(fx.vault, choices, NOW);
    const path = recordPath(fx.vault, runKey);
    const before = runSnapshot(path);
    const log = join(fx.cwd, 'desk.jsonl');
    fx.env.RESEARCH_VAULT_DESK_LOG = log;
    writeFileSync(log, '');
    const params = { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: resultFor() } };
    const line = `{${envelope}"method":"tools/call","params":${JSON.stringify(params)}}`;
    const answer = await handleDeskLine(line, fx);
    assert.equal(existsSync(slotPath(path)), false);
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

test('the line reader drops a multi-chunk oversized line without buffering more than 1048576 bytes', async () => {
  const limit = 1048576;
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
  const params = { name: 'hand_in', arguments: { ticket, result: resultFor() } };
  const message = { ...request('tools/call', params), padding: '' };
  const bytesNeeded = byteLength - Buffer.byteLength(JSON.stringify(message));
  message.padding = 'é'.repeat(Math.floor(bytesNeeded / 2)) + 'a'.repeat(bytesNeeded % 2);
  const line = jsonLine(message);
  assert.equal(Buffer.byteLength(line) - 1, byteLength);
  return line;
}

test('the server drops an oversized hand_in with a valid ticket without creating a slot file', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const before = runSnapshot(path);
  const input = paddedHandIn(tickets.readers[0], 1048577) + jsonLine(request('ping', undefined, 2));
  const result = child(fx, SERVER, { input });
  assert.equal(existsSync(slotPath(path)), false);
  assert.deepEqual(runSnapshot(path), before);
  assert.deepEqual(result, { status: 0, stdout: jsonLine(response(2, {})), stderr: '' });
});

test('the server creates a slot file for hand_in at the 1048576-byte line limit', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  const input = paddedHandIn(tickets.readers[0], 1048576);
  assert.deepEqual(child(fx, SERVER, { input }), {
    status: 0, stdout: jsonLine(response(1, reply('accepted: hand_in'))), stderr: '',
  });
  assert.deepEqual(JSON.parse(readFileSync(slotPath(path), 'utf8')), slotData());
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
  const input = jsonLine(request('tools/call', { name: 'hand_in', arguments: { ticket: `../outside.r1.${'A'.repeat(43)}`, result: resultFor() } }));
  assert.deepEqual(child(fx, SERVER, { input, nodeArgs: resolverTripwire() }),
    { status: 0, stdout: jsonLine(response(1, reply('refused: bad-ticket', true))), stderr: '' });
  assert.deepEqual(listing(fx.cwd), []);
  assert.equal(existsSync(fx.vault), false);
});

test('the server exits zero without stderr when its stdout pipe reader closes', { timeout: 20000 }, async t => {
  const fx = fixture(t);
  const { tickets } = createRun(fx.vault, choices);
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
    const params = { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: resultFor() } };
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
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const before = runSnapshot(path);
  const { server, done } = startServer(fx);
  server.stderr.destroy();
  const params = { name: 'read_evidence', arguments: { ticket: tickets.step, view: 'list' } };
  server.stdin.end(jsonLine(request('tools/call', params)));
  const { status, stdout, error } = await done;
  assert.ifError(error);
  assert.deepEqual({ status, stdout }, { status: 0, stdout: jsonLine(response(1, reply('refused: wrong-tool', true))) });
  assert.deepEqual(runSnapshot(path), before);
});

test('the desk log records known calls and unknown calls with fixed names and acceptance', async t => {
  const fx = fixture(t);
  const path = join(fx.cwd, 'desk.jsonl');
  fx.env.RESEARCH_VAULT_DESK_LOG = path;
  const { runKey, tickets } = createRun(fx.vault, choices, NOW);
  const name = 'x'.repeat(65);
  await call(fx, 'hand_in', { ticket: tickets.readers[0], result: resultFor('private-value') });
  const record = recordPath(fx.vault, runKey);
  const before = runSnapshot(record);
  await call(fx, name, { ticket: tickets.step });
  assert.deepEqual(runSnapshot(record), before);
  const log = readFileSync(path, 'utf8');
  assert.equal(log, jsonLine({ tool: 'hand_in', accepted: true }) + jsonLine({ tool: 'unknown', accepted: false }));
  assert.ok(!log.includes(tickets.step) && !log.includes(tickets.readers[0]) && !log.includes('private-value'));
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('the desk log replaces a tool name containing a Desk ticket with unknown', async t => {
  const fx = fixture(t);
  const path = join(fx.cwd, 'desk.jsonl');
  fx.env.RESEARCH_VAULT_DESK_LOG = path;
  const before = treeSnapshot(fx.vault);
  const name = `run-012345abcdef.r1.${'A'.repeat(43)}`;
  assert.deepEqual(await call(fx, name, { ticket: '' }), reply('refused: unknown-tool', true));
  assert.equal(readFileSync(path, 'utf8'), jsonLine({ tool: 'unknown', accepted: false }));
  assert.deepEqual(treeSnapshot(fx.vault), before);
});

test('desk writes no log when RESEARCH_VAULT_DESK_LOG is unset', async t => {
  const fx = fixture(t);
  const { tickets } = createRun(fx.vault, choices, NOW);
  writeFileSync(join(fx.cwd, 'desk.jsonl'), 'existing bytes\n');
  const before = treeSnapshot(fx.cwd);
  await call(fx, 'run_step', { ticket: tickets.step });
  assert.deepEqual(treeSnapshot(fx.cwd), before);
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
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const runBefore = runSnapshot(path);
  const input = jsonLine(request('tools/call', { name: 'read_evidence', arguments: { ticket: tickets.step, view: 'list' } }));
  const before = statSync(log, { bigint: true });
  const fd = openSync(log, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const { status, stdout } = child(fx, SERVER, { input });
    assert.equal(readSync(fd, Buffer.alloc(1)), 0, 'the FIFO received log bytes');
    assert.deepEqual({ status, stdout }, { status: 0, stdout: jsonLine(response(1, reply('refused: wrong-tool', true))) });
  } finally {
    closeSync(fd);
  }
  const after = statSync(log, { bigint: true });
  assert.ok(after.isFIFO());
  assert.deepEqual([after.ino, after.mtimeNs, after.size], [before.ino, before.mtimeNs, before.size]);
  assert.deepEqual(runSnapshot(path), runBefore);
});

test('a directory at the log path produces one diagnostic and one JSON answer', t => {
  const fx = fixture(t);
  fx.env.RESEARCH_VAULT_DESK_LOG = fx.cwd;
  const { tickets } = createRun(fx.vault, choices);
  const before = treeSnapshot(fx.cwd);
  const input = jsonLine(request('tools/call', { name: 'read_evidence', arguments: { ticket: tickets.step, view: 'list' } }));
  assert.deepEqual(child(fx, SERVER, { input }), {
    status: 0, stdout: jsonLine(response(1, reply('refused: wrong-tool', true))), stderr: 'desk: could not append to the log\n',
  });
  assert.deepEqual(treeSnapshot(fx.cwd), before);
});

for (const [description, sink] of [
  ['run.json', (_fx, path) => path],
  ['slot-1.json', (_fx, path) => slotPath(path)],
  ['cancelled', (_fx, path) => cancelledPath(path)],
  ['a slot file through a linked parent', (fx, path) => {
    const alias = join(fx.cwd, 'linked-run');
    symlinkSync(dirname(path), alias, 'junction');
    return slotPath(join(alias, 'run.json'));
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
    const { runKey, tickets } = createRun(fx.vault, choices);
    const path = recordPath(fx.vault, runKey);
    fx.env.RESEARCH_VAULT_DESK_LOG = sink(fx, path);
    const before = treeSnapshot(fx.cwd);
    const record = recordSnapshot(path);
    const input = jsonLine(request('tools/call', { name: 'read_evidence', arguments: { ticket: tickets.step, view: 'list' } }));
    const result = child(fx, SERVER, { input });
    assert.deepEqual(treeSnapshot(fx.cwd), before);
    assert.deepEqual(recordSnapshot(path), record);
    assert.deepEqual(result, {
      status: 0, stdout: jsonLine(response(1, reply('refused: wrong-tool', true))), stderr: 'desk: could not append to the log\n',
    });
  });
}

test('a throwing hand_in logs one rejected row and returns the fixed internal error', {
  skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'requires POSIX directory permissions and a non-root process',
}, t => {
  const fx = fixture(t);
  const log = join(fx.cwd, 'desk.jsonl');
  fx.env.RESEARCH_VAULT_DESK_LOG = log;
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const before = runSnapshot(path);
  const dir = dirname(path);
  const mode = statSync(dir).mode;
  chmodSync(dir, 0o500);
  try {
    const params = { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: resultFor() } };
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
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const before = runSnapshot(path);
  const params = { name: 'read_evidence', arguments: { ticket: tickets.step, view: 'list' } };
  const input = jsonLine(request('tools/call', params)) + jsonLine(request('ping', undefined, 2));
  const fd = openSync(output, 'a');
  try {
    const { status, stderr } = child(fx, SERVER, { input, stdio: ['pipe', fd, 'pipe'] });
    assert.deepEqual({ status, stderr }, { status: 0, stderr: '' });
  } finally {
    closeSync(fd);
  }
  assert.equal(readFileSync(output, 'utf8'), jsonLine(response(1, reply('refused: wrong-tool', true))) + jsonLine(response(2, {})));
  assert.deepEqual(runSnapshot(path), before);
});

async function raceHandIns(fx, ticket, values) {
  const lock = takeWriterLock(fx.vault, 'test-racing-hand-ins', fx.now);
  assert.equal(lock.stage, undefined);
  const attempts = [];
  try {
    for (const [index, value] of values.entries()) {
      const ready = join(fx.cwd, `${index}.ready`);
      // Each server signals when its hand-in attempts the held writer lock.
      const nodeArgs = fsPreload(`const mkdir = fs.mkdirSync;
        fs.mkdirSync = (path, options) => {
          try { return mkdir(path, options); }
          catch (error) {
            if (path === ${JSON.stringify(lock.lock)} && error.code === 'EEXIST') {
              fs.writeFileSync(${JSON.stringify(ready)}, '');
            }
            throw error;
          }
        };`);
      const input = join(fx.cwd, `${index}.input`);
      const stdout = join(fx.cwd, `${index}.out`);
      const stderr = join(fx.cwd, `${index}.err`);
      const params = { name: 'hand_in', arguments: { ticket, result: resultFor(value) } };
      writeFileSync(input, jsonLine(request('tools/call', params)));
      const stdio = [openSync(input, 'r'), openSync(stdout, 'w'), openSync(stderr, 'w')];
      try {
        const server = spawn(process.execPath, [...nodeArgs, SERVER], {
          cwd: fx.cwd, env: testEnv(fx.env), stdio, timeout: 15000, killSignal: 'SIGKILL',
        });
        attempts.push({ ready, server, done: once(server, 'close'), stdout, stderr });
      } finally {
        for (const fd of stdio) closeSync(fd);
      }
    }
    const deadline = Date.now() + 4000;
    while (!attempts.every(({ ready }) => existsSync(ready))) {
      assert.ok(Date.now() < deadline, 'both hand-ins must be waiting for the writer lock');
      await delay(5);
    }
    lock.release();
    return await Promise.all(attempts.map(async ({ done, stdout, stderr }) => {
      const [status, signal] = await done;
      assert.deepEqual({ status, signal, stderr: readFileSync(stderr, 'utf8') }, { status: 0, signal: null, stderr: '' });
      return JSON.parse(readFileSync(stdout, 'utf8'));
    }));
  } finally {
    lock.release();
    for (const { server } of attempts) server.kill('SIGKILL');
  }
}

test('racing hand_in processes publish only the winning result and leave the record unchanged', { timeout: 20000 }, async t => {
  const fx = fixture(t);
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  const values = ['first', 'second'];
  const replies = await raceHandIns(fx, tickets.readers[0], values);
  const accepted = response(1, reply('accepted: hand_in'));
  const refused = response(1, reply('refused: already-used', true));
  const winner = replies.findIndex(answer => answer.result.content[0].text === 'accepted: hand_in');
  assert.ok(winner >= 0);
  assert.deepEqual(replies[winner], accepted);
  assert.deepEqual(replies[1 - winner], refused);
  assert.deepEqual(JSON.parse(readFileSync(slotPath(path), 'utf8')), slotData(values[winner]));
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['run.json', 'slot-1.json']);
});

test('racing hand_in processes with the same result both succeed and leave one slot file and the original record', { timeout: 20000 }, async t => {
  const fx = fixture(t);
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  const replies = await raceHandIns(fx, tickets.readers[0], ['same', 'same']);
  const accepted = response(1, reply('accepted: hand_in'));
  assert.deepEqual(replies, [accepted, accepted]);
  assert.deepEqual(JSON.parse(readFileSync(slotPath(path), 'utf8')), slotData('same'));
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['run.json', 'slot-1.json']);
});

for (const [value, result] of [
  ['published', reply('accepted: hand_in')],
  ['different', reply('refused: already-used', true)],
]) {
  test(`a slot file published during the child check gives ${result.content[0].text}`, t => {
    const fx = fixture(t);
    const { runKey, tickets } = createRun(fx.vault, choices);
    const path = recordPath(fx.vault, runKey);
    const slot = slotPath(path);
    const bytes = JSON.stringify(slotData('published'), null, 2) + '\n';
    const before = recordSnapshot(path);
    const nodeArgs = fsPreload(`const lstat = fs.lstatSync;
      let published = false;
      fs.lstatSync = (path, ...args) => {
        if (path === ${JSON.stringify(slot)} && !published) {
          fs.writeFileSync(path, ${JSON.stringify(bytes)}, { flag: 'wx' });
          published = true;
        }
        return lstat(path, ...args);
      };`);
    const params = { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: resultFor(value) } };
    assert.deepEqual(child(fx, SERVER, { input: jsonLine(request('tools/call', params)), nodeArgs }), {
      status: 0, stdout: jsonLine(response(1, result)), stderr: '',
    });
    assert.equal(readFileSync(slot, 'utf8'), bytes);
    assert.deepEqual(recordSnapshot(path), before);
    assert.deepEqual(listing(dirname(path)), ['run.json', 'slot-1.json']);
  });
}

function withoutSlotLinks(slot, code = '') {
  return fsPreload(`const slot = ${JSON.stringify(slot)};
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      if (to === slot) throw Object.assign(new Error('test filesystem cannot link'), { code: 'ENOTSUP' });
      return link(from, to);
    };
    ${code}`);
}

test('exclusive-open fallback publishes a slot file and refuses a different result without rewriting it', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const slot = slotPath(path);
  const before = recordSnapshot(path);
  const nodeArgs = withoutSlotLinks(slot);
  const handIn = value => jsonLine(request('tools/call', { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: resultFor(value) } }));
  assert.deepEqual(child(fx, SERVER, { input: handIn('first'), nodeArgs }), {
    status: 0, stdout: jsonLine(response(1, reply('accepted: hand_in'))), stderr: '',
  });
  const published = recordSnapshot(slot);
  assert.deepEqual(JSON.parse(published.bytes), slotData('first'));
  assert.deepEqual(child(fx, SERVER, { input: handIn('second'), nodeArgs }), {
    status: 0, stdout: jsonLine(response(1, reply('refused: already-used', true))), stderr: '',
  });
  assert.deepEqual(recordSnapshot(slot), published);
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['run.json', 'slot-1.json']);
});

test('a failed fallback slot file write leaves the partial file and later calls return the fixed internal error', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const slot = slotPath(path);
  const before = recordSnapshot(path);
  const nodeArgs = withoutSlotLinks(slot, `const open = fs.openSync;
    const write = fs.writeFileSync;
    let slotFd;
    fs.openSync = (path, ...args) => {
      const fd = open(path, ...args);
      if (path === slot && args[0] === 'wx') slotFd = fd;
      return fd;
    };
    fs.writeFileSync = (fd, ...args) => {
      if (fd === slotFd) {
        write(fd, '{');
        throw Object.assign(new Error('test slot file write failed'), { code: 'EIO' });
      }
      return write(fd, ...args);
    };`);
  const handIn = value => jsonLine(request('tools/call', { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: resultFor(value) } }));
  const expected = { status: 0, stdout: jsonLine(internalError(1)), stderr: '' };
  assert.deepEqual(child(fx, SERVER, { input: handIn('first'), nodeArgs }), expected);
  const partial = recordSnapshot(slot);
  assert.equal(partial.bytes.toString(), '{');
  for (const value of ['first', 'different']) {
    assert.deepEqual(child(fx, SERVER, { input: handIn(value), nodeArgs: withoutSlotLinks(slot) }), expected);
    assert.deepEqual(recordSnapshot(slot), partial);
  }
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['run.json', 'slot-1.json']);
});

test('losing the fallback open with no readable slot file returns the fixed internal error', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const slot = slotPath(path);
  const before = runSnapshot(path);
  const nodeArgs = withoutSlotLinks(slot, `const open = fs.openSync;
    fs.openSync = (path, ...args) => {
      if (path === slot && args[0] === 'wx') {
        throw Object.assign(new Error('test publication race left no slot file'), { code: 'EEXIST' });
      }
      return open(path, ...args);
    };`);
  const params = { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: resultFor() } };
  assert.deepEqual(child(fx, SERVER, { input: jsonLine(request('tools/call', params)), nodeArgs }), {
    status: 0, stdout: jsonLine(internalError(1)), stderr: '',
  });
  assert.deepEqual(runSnapshot(path), before);
});

test('failure to clean up a temporary file after linking preserves the accepted hand_in', t => {
  const fx = fixture(t);
  const { runKey, tickets } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  const nodeArgs = fsPreload(`const unlink = fs.unlinkSync;
    fs.unlinkSync = (path, ...args) => {
      if (path.startsWith(${JSON.stringify(join(dirname(path), '.desk-'))}) && path.endsWith('.tmp')) {
        throw Object.assign(new Error('test cleanup failed'), { code: 'EACCES' });
      }
      return unlink(path, ...args);
    };`);
  const params = { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: resultFor() } };
  assert.deepEqual(child(fx, SERVER, { input: jsonLine(request('tools/call', params)), nodeArgs }), {
    status: 0, stdout: jsonLine(response(1, reply('accepted: hand_in'))), stderr: '',
  });
  const [temporary, ...fixed] = listing(dirname(path));
  assert.match(temporary, /^\.desk-[a-f0-9-]+\.tmp$/);
  assert.deepEqual(fixed, ['run.json', 'slot-1.json']);
  assert.deepEqual(JSON.parse(readFileSync(slotPath(path), 'utf8')), slotData());
  assert.deepEqual(recordSnapshot(path), before);
});

test('research cancel succeeds twice and leaves one empty marker and the original record', t => {
  const fx = fixture(t);
  const { runKey } = createRun(fx.vault, choices);
  const path = recordPath(fx.vault, runKey);
  const before = recordSnapshot(path);
  assert.deepEqual(cli(fx, 'cancel', runKey), { status: 0, stdout: '', stderr: '' });
  const marker = recordSnapshot(cancelledPath(path));
  assert.equal(marker.bytes.length, 0);
  assert.deepEqual(cli(fx, 'cancel', runKey), { status: 0, stdout: '', stderr: '' });
  assert.deepEqual(recordSnapshot(cancelledPath(path)), marker);
  assert.deepEqual(recordSnapshot(path), before);
  assert.deepEqual(listing(dirname(path)), ['cancelled', 'run.json']);
});

test('research cancel treats a marker link as already cancelled and leaves the link and its target unchanged', t => {
  const fx = fixture(t);
  const { record, untouched } = outsideFixture(fx, new Date());
  const { runKey } = createRun(fx.vault, choices);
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

test('research start refuses an absent vault without creating it or its parents', t => {
  const fx = fixture(t, { missingVault: true });
  const vault = join(fx.vault, 'parent', 'vault');
  const before = treeSnapshot(fx.cwd);
  const { status, stdout } = cli(fx, 'start', '--vault', vault);
  assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
  assert.deepEqual(treeSnapshot(fx.cwd), before);
});

function outsideFixture(fx, now = NOW) {
  const outside = join(fx.cwd, 'outside');
  mkdirSync(outside);
  const record = join(outside, 'run.json');
  const ticket = `${FILE_LINK_KEY}.r1.${'A'.repeat(43)}`;
  const { question, storeText, liveCheck } = choices;
  const bytes = Buffer.from(jsonLine({
    schemaVersion: 1, vault: fx.vault, created: now.toISOString(),
    expires: new Date(now.getTime() + RUN_LIFETIME_MS).toISOString(), question, storeText, liveCheck,
    slots: [{ ticketSha256: sha(ticket) }], step: { ticketSha256: sha('step') },
  }));
  writeFileSync(record, bytes);
  const snapshot = recordSnapshot(record);
  const names = listing(outside);
  const untouched = () => {
    assert.deepEqual(listing(outside), names);
    assert.deepEqual(recordSnapshot(record), snapshot);
  };
  return { outside, record, ticket, untouched };
}

test('research start refuses a .research-tasks link into the vault without writing there', t => {
  const fx = fixture(t);
  const target = join(fx.vault, 'tasks-target');
  mkdirSync(target);
  writeFileSync(join(target, 'kept'), 'inside');
  symlinkSync(target, join(fx.vault, '.research-tasks'), 'junction');
  const before = treeSnapshot(fx.vault);
  const { status, stdout } = cli(fx, 'start');
  assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
  assert.deepEqual(treeSnapshot(fx.vault), before);
});

test('research cancel refuses a linked run directory without creating or changing outside files', t => {
  const fx = fixture(t);
  const { outside, untouched } = outsideFixture(fx, new Date());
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

test('hand_in refuses a linked record file and leaves its outside target unchanged', async t => {
  const fx = fixture(t);
  const { record, ticket, untouched } = outsideFixture(fx);
  const run = join(fx.vault, '.research-tasks', FILE_LINK_KEY);
  mkdirSync(run, { recursive: true });
  const path = join(run, 'run.json');
  symlinkSync(record, path);
  const { ino, mtimeNs } = lstatSync(path, { bigint: true });
  const before = treeSnapshot(run);
  assert.deepEqual(await call(fx, 'hand_in', { ticket, result: resultFor() }), reply('refused: bad-ticket', true));
  const after = lstatSync(path, { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs], [ino, mtimeNs]);
  assert.deepEqual(treeSnapshot(run), before);
  untouched();
});

test('a cancellation link refuses hand_in and leaves its outside target and run files unchanged', async t => {
  const fx = fixture(t);
  const { record, untouched } = outsideFixture(fx);
  const { runKey, tickets } = createRun(fx.vault, choices, NOW);
  const path = recordPath(fx.vault, runKey);
  const marker = cancelledPath(path);
  symlinkSync(record, marker);
  const target = readlinkSync(marker);
  const before = runSnapshot(path);
  const refusal = { reason: 'cancelled' };
  assert.deepEqual(await call(fx, 'hand_in', { ticket: tickets.readers[0], result: resultFor() }), reply('refused: ' + refusal.reason, true));
  assert.deepEqual(runSnapshot(path), before);
  assert.equal(readlinkSync(marker), target);
  untouched();
});

test('hand_in refuses a slot file link and leaves its outside target and run files unchanged', async t => {
  const fx = fixture(t);
  const outside = join(fx.cwd, 'outside');
  mkdirSync(outside);
  const target = join(outside, 'slot file');
  writeFileSync(target, jsonLine(slotData()));
  const { runKey, tickets } = createRun(fx.vault, choices, NOW);
  const path = recordPath(fx.vault, runKey);
  const slot = slotPath(path);
  symlinkSync(target, slot);
  const link = readlinkSync(slot);
  const before = runSnapshot(path);
  const outsideBefore = treeSnapshot(outside);
  const answer = await handleDeskMessage(request('tools/call', { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: resultFor() } }), fx);
  assert.deepEqual(answer, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal error' } });
  assert.deepEqual(runSnapshot(path), before);
  assert.equal(readlinkSync(slot), link);
  assert.deepEqual(treeSnapshot(outside), outsideBefore);
});

const AGENT_TOOLS = [
  ['agents/page-reader.md', 'WebSearch, WebFetch, mcp__plugin_research-vault_desk__hand_in'],
  ['agents/claim-judge.md', 'mcp__plugin_research-vault_desk__read_evidence, mcp__plugin_research-vault_desk__hand_in'],
  ['agents/run-reviewer.md', 'mcp__plugin_research-vault_desk__read_evidence, mcp__plugin_research-vault_desk__hand_in'],
  ['agents/run-clerk.md', 'mcp__plugin_research-vault_desk__run_step'],
];

function agentFrontmatter(file) {
  return readFileSync(join(REPO_ROOT, file), 'utf8').match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1].split('\n');
}

// Guard the exact tool lists and model selection on the run agents.
for (const [file, tools] of AGENT_TOOLS) {
  test(`${file} declares exactly its assigned tools in frontmatter`, () => {
    assert.deepEqual(agentFrontmatter(file)?.filter(line => line.startsWith('tools:')), [`tools: ${tools}`]);
  });
  test(`${file} pins model opus in frontmatter`, () => {
    assert.deepEqual(agentFrontmatter(file)?.filter(line => line.startsWith('model:')), ['model: opus']);
  });
}

// Guard the frontmatter field the host uses to omit CLAUDE.md files from the agents' initial context.
test('the research agents omit CLAUDE.md files from their initial context', () => {
  for (const [file] of AGENT_TOOLS) {
    assert.ok(agentFrontmatter(file)?.includes('omitClaudeMd: true'), `${file} must set omitClaudeMd: true in frontmatter`);
  }
});

test('run_step answers the workflow with its six fields and no page, id or count', async t => {
  const fx = fixture(t);
  const { tickets } = createRun(fx.vault, choices, NOW);
  const pages = [{ url: 'https://docs.example.org/private-page-marker', title: 'Private page marker',
    domain: 'security', topics: 'http', summary: 'Private summary marker.', authorityTier: 'primary',
    authorityBasis: 'official-docs', claims: [] }];
  assert.deepEqual(await call(fx, 'hand_in', { ticket: tickets.readers[0], result: { pages } }), reply('accepted: hand_in'));
  const result = await call(fx, 'run_step', { ticket: tickets.step });
  assert.deepEqual(JSON.parse(result.content[0].text), {
    status: 'complete', next: 'judge', stage: 'plan', handIns: 0, items: [], slots: ['handed-in'],
  });
});
