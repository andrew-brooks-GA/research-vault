import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { testEnv, tmpVault } from './helpers.mjs';

const SCRIPT = new URL('../scripts/check.mjs', import.meta.url);
const WINDOWS = process.platform === 'win32';
const TEST_LIMIT_MS = 30000;
const FIXTURE_WAIT_MS = 10000;
const CHECK_LIMIT_MS = 5000;
const POLL_MS = 20;
const ORDERING_HOLD_MS = 2000;
const DESCENDANT_PULSE_MS = 1000;
const TIMED_OUT_DESCENDANT_WAIT_MS = 1000;
const SIGNALLED_DESCENDANT_WAIT_MS = 4000;
const USAGE_STATUS = 2;
const NUMERIC_STATUS = '\\d+\\.\\d+ s';
const NPM_SCRIPTS = ['typecheck', 'lint', 'lint:self'];
const NODE_SCRIPTS = {
  'drift': 'scripts/check-agentsmd-drift.mjs',
  'generated blocks': 'scripts/generated-blocks.mjs',
  'encoding': 'scripts/check-encoding.mjs',
  'gate staged': 'bin/research-vault.mjs',
};
const FAST_CHECKS = [...NPM_SCRIPTS, ...Object.keys(NODE_SCRIPTS)];
const markerName = (name) => name.replaceAll(/[^a-z]/g, '-');

function fixture(context, bodies = {}) {
  const cwd = tmpVault('rv-check-');
  const markers = join(cwd, 'markers');
  mkdirSync(markers);
  const kill = (pid) => {
    if (pid && !gone(pid)) {
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  };
  context.after(() => {
    try {
      for (const file of readdirSync(markers).filter((name) => name.endsWith('.pid'))) {
        kill(Number(readFileSync(join(markers, file), 'utf8')));
      }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  function writeStub(file, name) {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    const marker = markerName(name);
    writeFileSync(path, `
import { writeFileSync, existsSync, renameSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const marker = ${JSON.stringify(marker)};
const mark = (suffix) => {
  const path = 'markers/' + marker + '.' + suffix;
  writeFileSync(path + '.tmp', String(process.pid));
  renameSync(path + '.tmp', path);
};
mark('pid');
process.on('exit', () => mark('ended'));
${bodies[name] ?? ''}
`);
    return `node ${file}`;
  }

  const scripts = { check: `node "${fileURLToPath(SCRIPT)}"` };
  for (const name of [...NPM_SCRIPTS, 'test']) scripts[name] = writeStub(`fixtures/${name.replace(':', '-')}.mjs`, name);
  for (const [name, file] of Object.entries(NODE_SCRIPTS)) writeStub(file, name);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts }));
  return { cwd, markers };
}

function gone(pid) {
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code === 'ESRCH' || error.code === 'EPERM') return true;
    throw error;
  }
  // A container's init may delay reaping an orphan after it has stopped executing.
  if (process.platform === 'linux') {
    try { return /\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return true; throw error; }
  }
  return false;
}

async function waitFor(predicate, description, limit = FIXTURE_WAIT_MS) {
  const until = performance.now() + limit;
  while (!predicate()) {
    assert.ok(performance.now() < until, description);
    await delay(POLL_MS);
  }
}

function start(context, cwd, { args = [], overrides = {}, throughNpm = false } = {}) {
  const command = throughNpm ? 'npm' : process.execPath;
  const commandArgs = throughNpm ? ['run', 'check', ...args] : [fileURLToPath(SCRIPT), ...args];
  const child = spawn(command, commandArgs, {
    cwd, env: testEnv({ npm_config_update_notifier: 'false', ...overrides }),
    detached: !WINDOWS, shell: WINDOWS && throughNpm,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
  const deadline = setTimeout(() => {
    if (child.pid && !gone(child.pid)) process.kill(WINDOWS ? child.pid : -child.pid, 'SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  }, TEST_LIMIT_MS - FIXTURE_WAIT_MS);
  context.after(() => {
    clearTimeout(deadline);
    if (child.pid && !gone(child.pid)) process.kill(WINDOWS ? child.pid : -child.pid, 'SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  });
  return { child, done: done.finally(() => clearTimeout(deadline)) };
}

function reportLine(status, name) {
  return new RegExp(`^${status} ${name} ${NUMERIC_STATUS}$`, 'm');
}

const waitForMarkers = (condition, limit = FIXTURE_WAIT_MS, onLimit = 'process.exit(1);') => `
const until = Date.now() + ${limit};
while (${condition}) {
  if (Date.now() >= until) { ${onLimit} }
  await delay(${POLL_MS});
}
`;

test('npm run check starts its seven fast checks together', { timeout: TEST_LIMIT_MS }, async (context) => {
  const markers = FAST_CHECKS.map(markerName);
  const bodies = Object.fromEntries(FAST_CHECKS.map((name) => [name, waitForMarkers(
    `${JSON.stringify(markers)}.some((other) => other !== marker && !existsSync('markers/' + other + '.pid'))`,
  )]));
  const { cwd } = fixture(context, bodies);
  const { stdout } = await start(context, cwd).done;
  for (const name of FAST_CHECKS) assert.match(stdout, reportLine('PASS', name));
});

test('npm run check starts the tests after all seven fast checks have ended', { timeout: TEST_LIMIT_MS }, async (context) => {
  const bodies = Object.fromEntries(FAST_CHECKS.map((name) => [name,
    waitForMarkers("!existsSync('markers/test.pid')", ORDERING_HOLD_MS, 'break;')]));
  const markers = FAST_CHECKS.map(markerName);
  bodies.test = `
const ended = ${JSON.stringify(markers)}.filter((name) => existsSync('markers/' + name + '.ended'));
writeFileSync('markers/ended-before-test', JSON.stringify(ended));
`;
  const { cwd, markers: directory } = fixture(context, bodies);
  await start(context, cwd).done;
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'ended-before-test'), 'utf8')), markers);
});

test('npm run check reports eight passes and exits 0', { timeout: TEST_LIMIT_MS }, async (context) => {
  const { cwd } = fixture(context);
  const { status, stdout, stderr } = await start(context, cwd, { throughNpm: true }).done;
  assert.equal(status, 0, stdout + stderr);
  const passed = Array.from(stdout.matchAll(/^PASS (.+) \d+\.\d+ s$/gm), ([, name]) => name);
  assert.deepEqual(passed, [...FAST_CHECKS, 'tests']);
  assert.match(stdout, /check: 8 passed, 0 failed\s*$/);
});

const FAST_FAILURE = "console.log('fixture standard output'); console.error('fixture standard error'); process.exitCode = 1;";

test('a failed fast check is reported with its output', { timeout: TEST_LIMIT_MS }, async (context) => {
  const { cwd, markers } = fixture(context, { typecheck: FAST_FAILURE });
  const { status, stdout } = await start(context, cwd).done;
  assert.equal(status, 1);
  assert.ok(existsSync(join(markers, 'typecheck.ended')));
  assert.match(stdout, /^FAIL typecheck .* s\n[\s\S]*?fixture standard output\nfixture standard error\n/m);
});

test('the other fast checks still report when one fails', { timeout: TEST_LIMIT_MS }, async (context) => {
  const { cwd, markers } = fixture(context, { typecheck: FAST_FAILURE });
  const { status, stdout } = await start(context, cwd).done;
  assert.equal(status, 1);
  assert.ok(existsSync(join(markers, 'typecheck.ended')));
  assert.match(stdout, reportLine('FAIL', 'typecheck'));
  for (const name of FAST_CHECKS.slice(1)) assert.match(stdout, reportLine('PASS', name));
  assert.match(stdout, /check: 6 passed, 1 failed, tests not run\s*$/);
});

test('no test starts when a fast check fails', { timeout: TEST_LIMIT_MS }, async (context) => {
  const { cwd, markers } = fixture(context, { typecheck: FAST_FAILURE });
  const { status, stdout } = await start(context, cwd).done;
  assert.equal(status, 1);
  assert.match(stdout, reportLine('FAIL', 'typecheck'));
  assert.ok(existsSync(join(markers, 'typecheck.pid')));
  assert.equal(existsSync(join(markers, 'test.pid')), false);
  assert.match(stdout, /^tests: not run, a fast check failed$/m);
});

test('a failed test run is reported and makes the exit status 1', { timeout: TEST_LIMIT_MS }, async (context) => {
  const { cwd, markers } = fixture(context, { test: 'process.exitCode = 1;' });
  const { status, stdout } = await start(context, cwd).done;
  assert.ok(existsSync(join(markers, 'test.ended')));
  assert.match(stdout, reportLine('FAIL', 'tests'));
  assert.match(stdout, /check: 7 passed, 1 failed\s*$/);
  assert.equal(status, 1);
});

test('a check that a signal ended counts as failed', { timeout: TEST_LIMIT_MS }, async (context) => {
  const { cwd, markers } = fixture(context, { drift: "process.kill(process.pid, 'SIGTERM');" });
  const { status, stdout } = await start(context, cwd).done;
  assert.ok(existsSync(join(markers, 'drift.pid')));
  assert.match(stdout, reportLine('FAIL', 'drift'));
  if (!WINDOWS) assert.match(stdout, /^FAIL drift .* s\n\s*ended by SIGTERM$/m);
  assert.equal(status, 1);
});

const descendant = `
import { spawn } from 'node:child_process';
const source = ${JSON.stringify(`
import { writeFileSync, renameSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync('markers/descendant.pid.tmp', String(process.pid));
renameSync('markers/descendant.pid.tmp', 'markers/descendant.pid');
setInterval(() => {}, ${DESCENDANT_PULSE_MS});
`)};
spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: 'inherit' });
`;

function descendantPid(markers) {
  return Number(readFileSync(join(markers, 'descendant.pid'), 'utf8'));
}

test('a check past its limit is stopped with its descendants and reported', { timeout: TEST_LIMIT_MS, skip: WINDOWS }, async (context) => {
  const { cwd, markers } = fixture(context, { drift: descendant });
  const began = performance.now();
  const { status, stdout } = await start(context, cwd, { overrides: { RV_CHECK_TIMEOUT_MS: String(CHECK_LIMIT_MS) } }).done;
  assert.equal(status, 1);
  assert.match(stdout, /^FAIL drift .* s\n\s*timed out after 5 s$/m);
  assert.ok(performance.now() - began < CHECK_LIMIT_MS + FIXTURE_WAIT_MS, 'the report must close within ten seconds of the limit');
  const pid = descendantPid(markers);
  await waitFor(() => gone(pid), 'the timed-out descendant is still running', TIMED_OUT_DESCENDANT_WAIT_MS);
});

test('a signal to the group of npm run check reaches the descendants of a running check', { timeout: TEST_LIMIT_MS, skip: WINDOWS }, async (context) => {
  const { cwd, markers } = fixture(context, { drift: descendant });
  const { child, done } = start(context, cwd, { throughNpm: true });
  await waitFor(() => existsSync(join(markers, 'descendant.pid')), 'the descendant must be ready before signalling npm');
  const pid = descendantPid(markers);
  process.kill(-child.pid, 'SIGTERM');
  await waitFor(() => gone(pid), 'the signalled descendant is still running', SIGNALLED_DESCENDANT_WAIT_MS);
  const { signal } = await done;
  assert.equal(signal, 'SIGTERM');
});

test('npm run check refuses an argument and starts nothing', { timeout: TEST_LIMIT_MS }, async (context) => {
  const { cwd, markers } = fixture(context);
  const { status, stderr } = await start(context, cwd, { throughNpm: true, args: ['--', 'extra'] }).done;
  assert.equal(status, USAGE_STATUS, stderr);
  assert.match(stderr, /^usage: npm run check$/m);
  assert.deepEqual(readdirSync(markers), []);
});

// Guard the contributor checklist against commands being added to one list without the other.
test('npm run check runs every command that AGENTS.md lists before a commit', () => {
  const agents = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  const checklist = agents.split('## Before you commit\n')[1].split('\n## ')[0];
  const expected = Array.from(checklist.matchAll(/^- `([^`]+)`/gm), ([, command]) => command).sort();
  const source = readFileSync(SCRIPT, 'utf8');
  const table = source.split('const FAST_CHECKS = [\n')[1].split('\n];')[0];
  const actual = Array.from(table.matchAll(/^  \['[^']+', (npm|node)\((.*)\)\],$/gm), ([, kind, args]) => {
    const words = args.match(/'[^']+'/g).map((word) => word.slice(1, -1));
    return [kind === 'npm' ? 'npm' : 'node', ...words].join(' ');
  });
  assert.match(source, /\bnpm\('test'\)/);
  assert.deepEqual([...actual, 'npm test'].sort(), expected);
});
