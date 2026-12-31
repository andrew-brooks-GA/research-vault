import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, tmpVault, put, testEnv } from './helpers.mjs';
import { commandOptionTables, commandRegistry, commandUsage } from '../bin/command-registry.ts';
import { commandFlagNames, parseArgs } from '../bin/lib/args.ts';
import { context } from '../scripts/deps.ts';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');

test('CLI prints usage and exits 0 with no args', () => {
  const out = execFileSync(process.execPath, [CLI, '--help'], { env: testEnv(), encoding: 'utf8' });
  assert.match(out, /research-vault/);
  assert.match(out, /init\|lint\|capture\|verify\|search\|related\|manifest/);
});

const usageText = 'research-vault <command> [options]\n' +
  'commands: init|lint|capture|verify|search|related|manifest|compile|advise|doctor|obsidian|refresh|export|check|gate|teach|embed|host|trust|research|api\n';

test('CLI usage lists the registry commands in their original order', (t) => {
  const cwd = tmpVault('rv-no-command-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [CLI], { cwd, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(r.error);
  assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, { status: 0, stdout: usageText, stderr: '' });
  assert.deepEqual(commandRegistry.map(({ name }) => name), usageText.trimEnd().split('\n')[1].slice('commands: '.length).split('|'));
});

test('every registry entry supplies options and loads a command that exports run', async () => {
  for (const { name, load, options } of commandRegistry) {
    assert.ok(Array.isArray(options) && options.length === 2, `${name} must supply an option table`);
    const [stringOptions, booleanOptions] = options;
    assert.equal(typeof stringOptions, 'string', `${name} string options`);
    assert.equal(typeof booleanOptions, 'string', `${name} boolean options`);
    assert.equal(typeof (await load()).run, 'function', `${name} loader must export run`);
  }
});

test('registering a fixture command once adds it to usage and enables its options', () => {
  const registry = [...commandRegistry, { name: 'fixture', load: async () => ({ run() {} }), options: ['fixture-value', 'fixture-flag'] }];
  assert.equal(`${commandUsage(registry)}\n`, usageText.trimEnd() + '|fixture\n');
  assert.deepEqual(parseArgs(['--fixture-value', 'sample', 'fixture', '--fixture-flag'], commandOptionTables(registry)), {
    _: ['fixture'], 'fixture-value': 'sample', 'fixture-flag': true,
  });
});

test('asking for command help loads no command module', (t) => {
  const cwd = tmpVault('rv-help-load-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const preload = join(cwd, 'observe-command-load.mjs');
  const commands = new URL('../bin/commands/', import.meta.url).href;
  writeFileSync(preload, `import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({ load(url, context, next) {
  if (url.startsWith(${JSON.stringify(commands)})) appendFileSync('command-loads.log', url + '\\n');
  return next(url, context);
} });
`);
  for (const flag of ['--help', '-h']) {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, 'init', flag], {
      cwd, env: testEnv(), encoding: 'utf8', timeout: 20000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(cwd), ['observe-command-load.mjs'], flag);
  }
});

for (const [name, line] of [
  ['constructor', 'unknown command: constructor\n'],
  ['toString', 'unknown command: toString\n'],
  ['__proto__', 'unknown command: __proto__\n'],
]) {
  test(`the CLI refuses ${name} as an unknown command and exits 1`, (t) => {
    const cwd = tmpVault('rv-unknown-command-');
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const r = spawnSync(process.execPath, [CLI, name], { cwd, env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(r.error);
    assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, { status: 1, stdout: '', stderr: line + usageText });
    assert.deepEqual(readdirSync(cwd), []);
  });
}

test('CLI does not truncate large piped stdout (process.exit after write)', () => {
  const dir = tmpVault('rv-pipe-');
  for (let i = 0; i < 400; i++) put(dir, 'source', `2026-01-01-s${i}`, { source_type: 'article', source_url: `https://example.com/${i}` });
  const out = execFileSync(process.execPath, [CLI, 'manifest', '--vault', dir], { env: testEnv(), maxBuffer: 1 << 26 });
  assert.ok(out.length > 65536, `expected > 64 KB, got ${out.length}`);
  assert.doesNotThrow(() => JSON.parse(out.toString()));
});

test('the CLI escapes non-ASCII and control code points when its error screen cannot load', (t) => {
  const cwd = tmpVault('rv-error-fallback-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '.capture-operations'));
  const preload = join(cwd, 'no-error-screen.mjs');
  const source = new URL('../bin/research-vault.ts', import.meta.url);
  writeFileSync(preload, `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === ${JSON.stringify(source.href)} && specifier === './lib/screen.ts') {
    throw new Error('error screen unavailable');
  }
  return next(specifier, context);
} });
`);
  const r = spawnSync(process.execPath, [
    '--import', pathToFileURL(preload).href, CLI, 'capture', '--vault', cwd, '--type', 'bad\n\x1bé😀', '--title', 'x',
  ], { cwd, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(r.error);
  assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, {
    status: 2, stdout: '', stderr: 'error: invalid type: bad\\u{a}\\u{1b}\\u{e9}\\u{1f600}\n',
  });
  assert.deepEqual(readdirSync(cwd).sort(), ['.capture-operations', 'no-error-screen.mjs']);
});

function referenceRows(reference = readFileSync(join(REPO_ROOT, 'docs', 'REFERENCE.md'), 'utf8')) {
  return reference.split(/^## Commands\n/m)[1].split(/^## /m)[0].split('\n');
}

// Guard the reference table against the registered CLI commands.
test('source scan: every CLI command has a reference table row', () => {
  const rows = referenceRows();
  for (const cmd of context().commands) {
    assert.ok(rows.some(row => row.startsWith(`| \`${cmd}\` | `)), `missing command table row for ${cmd}`);
  }
});

// This checks that each flag's name is present, not that the words about it are true.
test('every command option is named in its reference row or section', () => {
  const reference = readFileSync(join(REPO_ROOT, 'docs', 'REFERENCE.md'), 'utf8');
  const rows = referenceRows(reference);
  const sections = reference.split(/^## /m);
  for (const [cmd, flags] of commandFlagNames(commandOptionTables(commandRegistry))) {
    const row = rows.find(line => line.startsWith(`| \`${cmd}\` | `)) ?? '';
    const section = sections.find(text => text.startsWith(`${cmd}\n`)) ?? '';
    for (const flag of flags) {
      const named = new RegExp(`--${RegExp.escape(flag)}(?![\\p{L}-])`, 'u');
      assert.ok(named.test(row) || named.test(section), `missing --${flag} in the ${cmd} reference row or section`);
    }
  }
});

// Issue 72 item 9: --help or -h after a command prints usage and runs nothing, even with no vault yet.
test('a command given --help or -h prints its row of the command table and writes nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'rv-help-'));
  const overrides = { HOME: root, USERPROFILE: root, APPDATA: join(root, 'AppData', 'Roaming'), LOCALAPPDATA: join(root, 'AppData', 'Local'), XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), RESEARCH_VAULT_PATH: join(root, 'vault') };
  const run = (...argv) => spawnSync(process.execPath, [CLI, ...argv], { cwd: root, env: testEnv(overrides), encoding: 'utf8', timeout: 20000 });
  const usage = run('--help');
  assert.equal(usage.status, 0, usage.stderr);
  const names = usage.stdout.match(/commands: ([\w|-]+)/)[1].split('|');
  const rows = referenceRows();
  for (const [cmd, flag] of [...names.map((c) => [c, '--help']), ['init', '-h']]) {
    const head = `| \`${cmd}\` | `;
    const row = rows.find(line => line.startsWith(head));
    assert.ok(row, `missing command table row for ${cmd}`);
    const expected = row.slice(head.length, -2).replace(/ *<!--.*?-->/g, '').replaceAll('\\|', '|');
    const r = run(cmd, flag);
    assert.equal(r.status, 0, `${cmd} ${flag}: ${r.stderr}`);
    assert.equal(r.stdout, `research-vault ${cmd}: ${expected}\n`, `${cmd} ${flag}`);
    assert.deepEqual(readdirSync(root), [], `${cmd} ${flag} wrote nothing`);
  }
  const unknown = run('nosuch', '--help');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unknown command: nosuch/);
  // -h given as the value of a flag is that value, not a request for help.
  const text = run('search', '--vault', mkdtempSync(join(tmpdir(), 'rv-help-vault-')), '--text', '-h');
  assert.ok(!text.stdout.startsWith('research-vault search:'), text.stdout);
});

test('the Node version check accepts the floor and every newer release', async () => {
  const { nodeTooOld } = await import('../bin/lib/node-floor.mjs');
  assert.equal(nodeTooOld('24.12.0'), null);
  assert.equal(nodeTooOld('24.12.1'), null);
  assert.equal(nodeTooOld('24.22.3'), null);
  assert.equal(nodeTooOld('25.0.0'), null);
  assert.equal(nodeTooOld('26.13.1'), null);
});

test('the Node version check refuses the floor major below the floor minor', async () => {
  const { nodeTooOld } = await import('../bin/lib/node-floor.mjs');
  assert.equal(nodeTooOld('24.11.1'), 'research-vault: Node.js 24.12.0 or newer is required (this is 24.11.1)');
  assert.equal(nodeTooOld('24.0.0'), 'research-vault: Node.js 24.12.0 or newer is required (this is 24.0.0)');
});

test('the Node version check compares the minor numerically', async () => {
  const { nodeTooOld } = await import('../bin/lib/node-floor.mjs');
  assert.equal(nodeTooOld('24.9.0'), 'research-vault: Node.js 24.12.0 or newer is required (this is 24.9.0)');
});

test('the Node version check refuses an older major regardless of its minor', async () => {
  const { nodeTooOld } = await import('../bin/lib/node-floor.mjs');
  assert.equal(nodeTooOld('22.23.5'), 'research-vault: Node.js 24.12.0 or newer is required (this is 22.23.5)');
  assert.equal(nodeTooOld('23.99.0'), 'research-vault: Node.js 24.12.0 or newer is required (this is 23.99.0)');
});

// The patch number and the handling of its suffix can affect the result only when the floor's patch is above 0. The test beginning 'the floor declared in package engines' checks the release just below the floor and covers the patch comparison when engines names a non-zero patch.
test('the Node version check uses the major and minor for suffixed versions at the current floor', async () => {
  const { nodeTooOld } = await import('../bin/lib/node-floor.mjs');
  assert.equal(nodeTooOld('24.12.0-rc.1'), null);
  assert.equal(nodeTooOld('24.11.0-nightly20250101abcdef'), 'research-vault: Node.js 24.12.0 or newer is required (this is 24.11.0-nightly20250101abcdef)');
});

test('the floor declared in package engines is accepted and a release just below it is refused', async () => {
  const { nodeTooOld } = await import('../bin/lib/node-floor.mjs');
  const { engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const floor = engines.node.slice(2);
  const [major, minor = 0, patch = 0] = floor.split('.').map(Number);
  assert.equal(nodeTooOld(floor), null);
  const below = patch > 0 ? `${major}.${minor}.${patch - 1}`
    : minor > 0 ? `${major}.${minor - 1}.999` : `${major - 1}.999.999`;
  assert.match(nodeTooOld(below), / or newer is required /);
});

// R-18: a preload fakes the version and fails the load of every bin/ module but the entry and the check, so a static
// import of one (which ESM loads before any module body runs) makes the run fail with that error instead.
function runWithNodeVersion(t, version) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-old-node-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = join(dir, 'old-node.mjs');
  const bin = pathToFileURL(join(REPO_ROOT, 'bin')).href + '/';
  writeFileSync(preload, `import { registerHooks } from 'node:module';
Object.defineProperty(process, 'versions', { value: { ...process.versions, node: ${JSON.stringify(version)} } });
const allowed = new Set([${JSON.stringify(bin + 'research-vault.mjs')}, ${JSON.stringify(bin + 'lib/node-floor.mjs')}]);
registerHooks({ load(url, context, next) {
  if (url.startsWith(${JSON.stringify(bin)}) && !allowed.has(url)) throw new Error('loaded before the version check: ' + url);
  return next(url, context);
} });
`);
  return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, '--help'], { cwd: dir, env: testEnv(), encoding: 'utf8', timeout: 20000 });
}

test('the CLI entry refuses an older Node before it loads any other module of the plugin', (t) => {
  const r = runWithNodeVersion(t, '22.0.0');
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr, 'research-vault: Node.js 24.12.0 or newer is required (this is 22.0.0)\n');
  assert.equal(r.stdout, '', 'no usage');
});

test('the CLI entry refuses Node 24.11.1 before loading any command', (t) => {
  const r = runWithNodeVersion(t, '24.11.1');
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr, 'research-vault: Node.js 24.12.0 or newer is required (this is 24.11.1)\n');
  assert.equal(r.stdout, '', 'no usage');
});
