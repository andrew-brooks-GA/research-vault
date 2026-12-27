import { spawn } from 'node:child_process';
import { stopGroup } from './process-group.mjs';

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const FAST_TIMEOUT_MS = 2 * MINUTE_MS;
const TEST_TIMEOUT_MS = 21 * MINUTE_MS;
const FAST_GRACE_MS = SECOND_MS;
const TEST_GRACE_MS = 5 * SECOND_MS;
const PIPE_GRACE_MS = SECOND_MS;
const MAX_TIMER_MS = 2147483647;
const SECONDS_PRECISION = 2;
const USAGE_STATUS = 2;
const WINDOWS = process.platform === 'win32';
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const npm = (...args) => process.env.npm_execpath
  ? { command: process.execPath, args: [process.env.npm_execpath, ...args] }
  : { command: 'npm', args, shell: WINDOWS };
const node = (...args) => ({ command: process.execPath, args });

const FAST_CHECKS = [
  ['typecheck', npm('run', 'typecheck')],
  ['lint', npm('run', 'lint')],
  ['lint:self', npm('run', 'lint:self')],
  ['drift', node('scripts/check-agentsmd-drift.mjs')],
  ['generated blocks', node('scripts/generated-blocks.mjs')],
  ['encoding', node('scripts/check-encoding.mjs')],
  ['gate staged', node('bin/research-vault.mjs', 'gate', 'staged', '--check')],
];

const seconds = (milliseconds) => milliseconds / SECOND_MS;

function capture(stream) {
  let output = '';
  stream?.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  return () => output;
}

function runCheck([name, { command, args, shell }], running, { timeoutMs, graceMs, live = false }) {
  const began = performance.now();
  const child = spawn(command, args, {
    detached: !WINDOWS, shell, stdio: live ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  running.set(child, graceMs);
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  let reason;
  let stopping;
  let pipeDeadline;
  const deadline = setTimeout(() => {
    reason = `timed out after ${seconds(timeoutMs)} s`;
    stopping = stopGroup(child, { signal: 'SIGTERM', graceMs });
  }, timeoutMs);

  return new Promise((resolve) => {
    child.once('error', (error) => { reason ??= error.message; });
    child.once('exit', () => {
      clearTimeout(deadline);
      if (!live) {
        pipeDeadline = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, PIPE_GRACE_MS);
      }
    });
    child.once('close', async (status, signal) => {
      clearTimeout(deadline);
      clearTimeout(pipeDeadline);
      await stopping;
      running.delete(child);
      if (signal) reason ??= `ended by ${signal}`;
      resolve({
        name, elapsed: performance.now() - began, passed: status === 0 && !reason,
        reason, stdout: stdout(), stderr: stderr(),
      });
    });
  });
}

function report(result) {
  const { passed, name, elapsed, reason, stdout, stderr } = result;
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name} ${seconds(elapsed).toFixed(SECONDS_PRECISION)} s`);
  if (passed) return;
  if (reason) console.log(`  ${reason}`);
  for (const output of [stdout, stderr]) {
    if (output) process.stdout.write(output.endsWith('\n') ? output : output + '\n');
  }
}

async function check() {
  const running = new Map();
  let shutdown;
  const handlers = SIGNALS.map((signal) => [signal, () => {
    shutdown ??= Promise.all(Array.from(running, ([child, graceMs]) => stopGroup(child, { signal, graceMs })))
      .then(() => {
        removeHandlers();
        process.kill(process.pid, signal);
      });
  }]);
  function removeHandlers() {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  }

  for (const [signal, handler] of handlers) process.on(signal, handler);
  const override = Number(process.env.RV_CHECK_TIMEOUT_MS);
  const timeoutMs = Number.isSafeInteger(override) && override > 0 && override <= MAX_TIMER_MS
    ? override : FAST_TIMEOUT_MS;
  const results = await Promise.all(FAST_CHECKS.map((entry) => runCheck(entry, running, { timeoutMs, graceMs: FAST_GRACE_MS })));
  if (shutdown) return shutdown;
  for (const result of results) report(result);

  const runTests = results.every(({ passed }) => passed);
  if (runTests) {
    const result = await runCheck(['tests', npm('test')], running, {
      timeoutMs: TEST_TIMEOUT_MS, graceMs: TEST_GRACE_MS, live: true,
    });
    if (shutdown) return shutdown;
    results.push(result);
    report(result);
  } else {
    console.log('tests: not run, a fast check failed');
  }
  removeHandlers();
  const passed = results.filter((result) => result.passed).length;
  const failed = results.length - passed;
  console.log(`check: ${passed} passed, ${failed} failed${runTests ? '' : ', tests not run'}`);
  return failed ? 1 : 0;
}

const [, , ...args] = process.argv;
if (args.length) {
  console.error('usage: npm run check');
  process.exitCode = USAGE_STATUS;
} else {
  process.exitCode = await check();
}
