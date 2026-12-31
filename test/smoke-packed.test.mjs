import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { testEnv } from './helpers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = join(root, 'scripts', 'smoke-packed.mjs');
const source = new URL('../scripts/smoke-packed.ts', import.meta.url).href;
const limit = 30_000;
const fixtureLimit = 1_000;

function temp(t) {
  const folder = mkdtempSync(join(tmpdir(), 'rv-smoke-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function write(folder, path, content) {
  const file = join(folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function run(args, overrides) {
  const result = spawnSync(process.execPath, args, {
    cwd: root, env: testEnv(overrides), encoding: 'utf8', timeout: limit, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  return result;
}

const initializeServer = `
  import { createInterface } from 'node:readline';
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.method === 'initialize') console.log(JSON.stringify({
      jsonrpc: '2.0', id: request.id, result: {
        protocolVersion: request.params.protocolVersion, capabilities: {},
        serverInfo: { name: 'fixture', version: '1.0.0' },
      },
    }));
  }
`;

function runFixture(folder, {
  hook = '', server = initializeServer, servers = { desk: ['${CLAUDE_PLUGIN_ROOT}/fixture-server.mjs'] }, hookArgs = ['${CLAUDE_PLUGIN_ROOT}/fixture-hook.mjs'],
} = {}) {
  const packed = join(folder, 'package');
  write(packed, 'bin/research-vault.mjs', '');
  write(packed, 'fixture-hook.mjs', hook);
  write(packed, 'hooks/codex.mjs', '');
  write(packed, 'hooks/hooks.json', JSON.stringify({
    hooks: { SessionStart: [{ hooks: [
      { type: 'command', command: 'node', args: hookArgs },
    ] }] },
  }));
  write(packed, '.claude-plugin/plugin.json', JSON.stringify({
    mcpServers: Object.fromEntries(Object.entries(servers).map(([name, args]) => [name, { command: 'node', args }])),
  }));
  write(packed, 'fixture-server.mjs', server);
  return run(['--input-type=module', '--eval', `
    import { runChecks } from ${JSON.stringify(source)};
    process.exitCode = (await runChecks(...process.argv.slice(1, 3), Number(process.argv[3]))) ? 0 : 1;
  `, packed, folder, String(fixtureLimit)]);
}

function runWithFakeNpm(folder, args, exitStatus = 0) {
  // The marker records a pack attempt even if the script cleans up its temporary tree.
  writeFileSync(join(folder, 'npm'),
    `#!/bin/sh\nprintf '%s\\n' "$1" >> "\${0%/*}/npm-started"\nexit ${exitStatus}\n`, { mode: 0o755 });
  return run([entry, ...args], {
    TMPDIR: folder, TMP: folder, TEMP: folder,
    PATH: [folder, process.env.PATH].join(delimiter),
  });
}

function assertPackingDidNotStart(folder) {
  assert.equal(existsSync(join(folder, 'npm-started')), false);
  assert.deepEqual(readdirSync(folder), ['npm']);
}

test('the packed repository starts the CLI, hooks and MCP server', { timeout: limit }, () => {
  const result = run([entry]);
  assert.equal(result.status, 0, result.stderr);
  for (const name of [
    'CLI --help', 'CLI init', 'CLI lint', 'hooks/session-start.mjs', 'hooks/codex.mjs', 'MCP initialize desk', 'MCP initialize vault',
  ]) {
    assert.ok(result.stdout.split('\n').includes(`${name}: PASS`), `missing passing check for ${name}`);
  }
});

test('the smoke check starts the MCP server that plugin.json names', { timeout: limit }, t => {
  const folder = temp(t);
  const marker = join(folder, 'mcp-started');
  const result = runFixture(folder, { server: `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(marker)}, 'started');
    ${initializeServer}
  ` });
  assert.match(result.stdout, /^MCP initialize desk: PASS$/m, result.stderr);
  assert.equal(readFileSync(marker, 'utf8'), 'started');
});

test('the smoke check starts each registered MCP server with its arguments and reports one that fails', { timeout: limit }, t => {
  const file = '${CLAUDE_PLUGIN_ROOT}/fixture-server.mjs';
  const result = runFixture(temp(t), {
    servers: { first: [file, 'v1'], second: [file] },
    server: `if (process.argv[2] !== 'v1') process.exit(7);\n${initializeServer}`,
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^MCP initialize first: PASS$/m, result.stderr);
  assert.match(result.stderr, /^MCP initialize second: FAIL .*exit status 7/m);
});

test('a failed hook is reported and later checks still run', { timeout: limit }, t => {
  const result = runFixture(temp(t), { hook: 'process.exit(7);' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^fixture-hook\.mjs: FAIL .*exit status 7/m);
  assert.match(result.stdout, /^hooks\/codex\.mjs: PASS$/m);
  assert.match(result.stdout, /^MCP initialize desk: PASS$/m);
});

test('a malformed hook manifest fails by filename and later checks still run', { timeout: limit }, t => {
  const folder = temp(t);
  const marker = join(folder, 'hook-started');
  const result = runFixture(folder, {
    hookArgs: ['fixture-hook.mjs'],
    hook: `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'started');`,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^hooks\/hooks\.json: FAIL \(expected a Node entry under the plugin root\)$/m);
  assert.equal(existsSync(marker), false);
  assert.match(result.stdout, /^hooks\/codex\.mjs: PASS$/m);
  assert.match(result.stdout, /^MCP initialize desk: PASS$/m);
});

test('a timed-out hook is stopped before the smoke check returns', { timeout: limit }, t => {
  const folder = temp(t);
  const pidFile = join(folder, 'hook.pid');
  const result = runFixture(folder, { hook: `
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 100);
  ` });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^fixture-hook\.mjs: FAIL .*timed out after 1000 ms/m);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('an MCP server that leaves initialize unanswered times out', { timeout: limit }, t => {
  const result = runFixture(temp(t), { server: 'process.stdin.resume();' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^MCP initialize desk: FAIL .*timed out after 1000 ms/m);
});

test('a Node version mismatch refuses before packing or running checks', { timeout: limit }, t => {
  const folder = temp(t);
  const result = runWithFakeNpm(folder, ['--expect-node', '0.0.0']);
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes('0.0.0'));
  assert.ok(result.stderr.includes(process.version));
  assert.doesNotMatch(result.stderr, /: (?:PASS|FAIL)\b/);
  assert.equal(result.stdout, '');
  assertPackingDidNotStart(folder);
});

test('an unsupported argument prints usage and exits before starting a child', { timeout: limit }, t => {
  const folder = temp(t);
  const result = runWithFakeNpm(folder, ['--unknown', process.version]);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, 'usage: node scripts/smoke-packed.mjs [--expect-node <version>]\n');
  assert.equal(result.stdout, '');
  assertPackingDidNotStart(folder);
});

test('a failed npm pack stops the smoke check and removes its temporary folder', { timeout: limit }, t => {
  const folder = temp(t);
  const result = runWithFakeNpm(folder, [], 7);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'pack and unpack: FAIL (exit status 7)\n');
  assert.equal(result.stdout, '');
  assert.equal(readFileSync(join(folder, 'npm-started'), 'utf8'), 'pack\n');
  assert.deepEqual(readdirSync(folder).sort(), ['npm', 'npm-started']);
});

// Source-scan guard: floor-smoke must select the exact supported Node and check that it got it.
test('floor-smoke selects and expects the Node version in package engines', { timeout: limit }, () => {
  const engines = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).engines.node;
  const floor = engines.match(/^>=(\d+\.\d+\.\d+)$/)?.[1];
  assert.ok(floor, 'missing exact floor in package engines');
  const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  const job = workflow.match(/^  floor-smoke:\s*\n((?:^ {4}[^\n]*\n?)*)/m)?.[1];
  assert.ok(job, 'missing floor-smoke job');
  assert.equal(job.match(/^          node-version: (\S+)$/m)?.[1], floor);
  assert.equal(job.match(/^      - run: node scripts\/smoke-packed\.mjs --expect-node (\S+)$/m)?.[1], floor);
});
