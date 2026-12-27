// teach replay (bin/lib/short-replay.ts): the commands of a short page are run in a container and compared with
// the output the page shows. No test starts docker: a function stands in for the container, and where the docker
// command itself is tested, a script of that name that writes down how it was called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, testEnv } from './helpers.mjs';
import { shortBlocks } from '../bin/lib/short-lesson.ts';
import { replayOutputs, replayPage, replayRoute, replayRows, replayScript, shownText } from '../bin/lib/short-replay.ts';

const HANDS_ON = readFileSync(join(REPO_ROOT, 'skills', 'research-teach', 'short-examples', 'hands-on.html'), 'utf8');
const OPTIONS = { network: false, timeoutMs: 1000 };
const page = (steps) => `<section data-step="open">${steps}</section>`;

test('shortBlocks pairs a command with the output that follows it in its step, as pasted text', () => {
  const blocks = shortBlocks(page('<pre class="run">echo &lt;a&gt; &amp;&amp; <b>ls</b></pre><pre class="out">&lt;a&gt;\nfile</pre><pre class="run" data-silent>cd x</pre>'));
  assert.deepEqual(blocks, [
    { step: 'open', command: 'echo <a> && ls', output: '<a>\nfile', silent: false, varies: false },
    { step: 'open', command: 'cd x', output: null, silent: true, varies: false },
  ]);
});

test('shortBlocks reads data-varies from the output, not from the command', () => {
  const [block] = shortBlocks(page('<pre class="run">date</pre><pre class="out" data-varies>Mon</pre>'));
  assert.equal(block.varies, true);
  const [marked] = shortBlocks(page('<pre class="run" data-varies>date</pre><pre class="out">Mon</pre>'));
  assert.equal(marked.varies, false);
});

test('shortBlocks keeps a bare < and > of a command, which are not tags', () => {
  const [block] = shortBlocks(page('<pre class="run" data-silent>sort < in > out && test 1 -lt 2</pre>'));
  assert.equal(block.command, 'sort < in > out && test 1 -lt 2');
});

test('replayRoute takes only docker run with --rm, a terminal, an image and a shell', () => {
  assert.deepEqual(replayRoute('docker run --rm -it golang:1.25 bash'), { image: 'golang:1.25', shell: 'bash' });
  for (const other of ['go version', 'docker run -it golang:1.25 bash', 'docker run --rm golang:1.25 bash', 'docker run --rm -i golang:1.25 bash', 'docker run --rm -it --network=host sh', 'docker run --rm -it -v sh', 'docker run --rm -it -v /:/host golang:1.25 sh', 'docker run --rm -it golang:1.25 sh -c "rm x"', 'sudo docker run --rm -it a sh']) {
    assert.equal(replayRoute(other), null, other);
  }
});

test('replayScript puts each block as written and a numbered marker line after it', () => {
  const script = replayScript([{ command: 'cat > f <<\'EOF\'\nhi\nEOF\n' }, { command: 'ls' }], 'M');
  assert.equal(script, "cat > f <<'EOF'\nhi\nEOF\nreplay_status=$?; printf '\\n%s %s %s\\n' 'M' '0' \"$replay_status\"; (exit $replay_status)\nls\nreplay_status=$?; printf '\\n%s %s %s\\n' 'M' '1' \"$replay_status\"; (exit $replay_status)\n");
});

test('shownText drops colour codes, carriage returns and space at line ends', () => {
  assert.equal(shownText('\r\n\x1b[1;32mhello\x1b[m     \x1b[0;0mhello.go\x1b[m  \r\n\r\n'), 'hello     hello.go');
});

test('replayOutputs gives each block the text before its marker and the exit status in it', () => {
  assert.deepEqual(replayOutputs('one\r\n\r\nM 0 0\r\n\r\nM 1 127\r\ntwo\nlines\nM 2 0\n', 'M', 3), [{ text: 'one', lineEnds: [], exit: 0 }, { text: '', lineEnds: [], exit: 127 }, { text: 'two\nlines', lineEnds: [], exit: 0 }]);
});

test('replayOutputs says which lines of an output ended in white space, counted in the text it gives', () => {
  const [first, second] = replayOutputs('\r\n  \r\nFile: \x1b[m\r\nplain\r\n   \r\nname\t \r\n \r\n\r\nM 0 0\r\nnext\r\nM 1 0\r\n', 'M', 2);
  assert.equal(first.text, 'File:\nplain\n\nname');
  assert.deepEqual(first.lineEnds, [{ line: 1, space: ' ' }, { line: 3, space: '   ' }, { line: 4, space: '\t ' }]);
  assert.deepEqual(second.lineEnds, []);
});

test('replayOutputs counts the lines of the text it gives when a carriage return stands inside a colour code', () => {
  const [output] = replayOutputs('\x1b[\r31m  \ncontent \nM 0 0\n', 'M', 1);
  assert.equal(output.text, 'content');
  assert.deepEqual(output.lineEnds, [{ line: 1, space: ' ' }]);
});

// Imported here, so that the other tests of the file load where the export is not there.
test('spaceText names each run of white space, and a character that is neither space nor tab by its number', async () => {
  const { spaceText } = await import('../bin/lib/short-replay.ts');
  assert.equal(spaceText(' \t\t\u00a0\u2003\u2003'), '1 space, 2 tabs, 1 character U+00A0, 2 characters U+2003');
});

test('replayOutputs gives nothing when a marker is absent, out of order or printed twice', () => {
  assert.equal(replayOutputs('one\nM 0 0\n', 'M', 2), null);
  assert.equal(replayOutputs('M 1 0\nM 0 0\n', 'M', 2), null);
  assert.equal(replayOutputs('M 0 0\nM 0 0\nM 1 0\n', 'M', 2), null);
});

test('replayOutputs gives nothing when something is printed after the last marker', () => {
  assert.equal(replayOutputs('hi\nM 0 0\nlate\n', 'M', 1), null);
});

test('replayPage compares nothing when the commands did not all run, so a silent command after an exit is not ok', () => {
  const blocks = shortBlocks(page('<pre class="run" data-silent>docker run --rm -it img sh</pre><pre class="run" data-silent>exit</pre><pre class="run" data-silent>touch f</pre>'));
  const result = replayPage(blocks, 'M', OPTIONS, () => ({ output: '', problem: null }));
  assert.deepEqual(result.rows, []);
  assert.match(result.problem, /did not all run/);
});

test('replayRows says ok, differs, varies and unrecorded', () => {
  const blocks = [
    { command: 'a', output: 'x', silent: false, varies: false },
    { command: 'b', output: 'x', silent: false, varies: false },
    { command: 'c', output: '0xabc', silent: false, varies: true },
    { command: 'd', output: null, silent: false, varies: false },
    { command: 'e', output: null, silent: true, varies: false },
    { command: 'f', output: null, silent: true, varies: false },
  ];
  assert.deepEqual(replayRows(blocks, ['x', 'y', '0xdef', '', '', 'noise'].map((text) => ({ text, exit: 0 }))).map(({ status }) => status), ['ok', 'differs', 'varies', 'unrecorded', 'ok', 'differs']);
});

test('replayPage runs nothing when the first command does not open a container', () => {
  let started = 0;
  const result = replayPage(shortBlocks(page('<pre class="run">go version</pre><pre class="out">go1</pre><pre class="run" data-silent>rm x</pre>')), 'M', OPTIONS, () => { started += 1; return { output: '', problem: null }; });
  assert.equal(started, 0);
  assert.equal(result.route, null);
  assert.deepEqual(result.rows, []);
  assert.match(result.problem, /nothing was run/);
});

test('replayPage leaves the opening command out of the script and hands the image, the shell and no network to the runner', () => {
  const seen = [];
  const run = (route, script, options) => { seen.push({ route, script, options }); return { output: 'go version go1.25.14 linux/amd64\nM 0 0\n', problem: null }; };
  const blocks = shortBlocks(HANDS_ON).slice(0, 2);
  const { rows } = replayPage(blocks, 'M', OPTIONS, run);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].route, { image: 'golang:1.25', shell: 'bash' });
  assert.equal(seen[0].options.network, false);
  assert.ok(!seen[0].script.includes('docker'));
  assert.deepEqual(rows.map(({ status }) => status), ['ok']);
});

test('replayPage reports the runner\'s problem and no rows', () => {
  const result = replayPage(shortBlocks(page('<pre class="run" data-silent>docker run --rm -it img sh</pre><pre class="run">ls</pre><pre class="out">f</pre>')), 'M', OPTIONS, () => ({ output: '', problem: 'No such image: img' }));
  assert.equal(result.problem, 'No such image: img');
  assert.deepEqual(result.rows, []);
});

test('replayPage runs nothing for a page with only the command that opens the container', () => {
  let started = 0;
  const result = replayPage(shortBlocks(page('<pre class="run" data-silent>docker run --rm -it img sh</pre>')), 'M', OPTIONS, () => { started += 1; return { output: '', problem: null }; });
  assert.equal(started, 0);
  assert.match(result.problem, /no command after/);
});

test('CLI teach replay takes --network, and for a page that opens no container exits 2 having run nothing', { timeout: 20000 }, (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rv-replay-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const marker = join(folder, 'ran');
  const file = join(folder, 'page.html');
  writeFileSync(file, page(`<pre class="run" data-silent>touch ${marker}</pre><pre class="run" data-silent>touch ${marker}</pre>`));
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'replay', file, '--network'], { encoding: 'utf8', env: testEnv(), timeout: 15000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /nothing was run/);
  assert.equal(result.stdout, '');
  assert.throws(() => readFileSync(marker), /ENOENT/);
});

// Runs dockerRun in a process of its own, with a docker that writes each call to a file and does `start` for a start.
function standIn(t, start, timeoutMs, { remove = 'exit 0', before = '', cleanupTimeoutMs } = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'rv-replay-docker-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const calls = join(bin, 'calls');
  writeFileSync(calls, '');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$*" >> "${calls}"\ncase "$1" in\n  start) ${start} ;;\n  rm) ${remove} ;;\nesac\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  const code = `import { dockerRun } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'bin', 'lib', 'short-replay.ts')).href)};
    ${before}
    process.stdout.write(JSON.stringify(dockerRun({ image: 'img', shell: 'sh' }, 'true', { network: false, timeoutMs: ${timeoutMs}, cleanupTimeoutMs: ${cleanupTimeoutMs} })));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: testEnv({ PATH: `${bin}:${process.env.PATH}`, TMPDIR: bin }), stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  return { bin, child, callFile: calls, calls: () => readFileSync(calls, 'utf8').trimEnd().split('\n') };
}
// Waits at most 10 seconds, so that a run in which it never comes ends too.
async function until(come) {
  for (const end = Date.now() + 10_000; !come() && Date.now() < end;) await delay(20);
  assert.ok(come(), `did not come in time: ${come}`);
}
const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const DOCKER = { timeout: 30000, skip: process.platform === 'win32' ? 'the stand-in is a shell script' : false };

test('dockerRun makes the container with a memory, a process and a privilege limit', DOCKER, async (t) => {
  const { child, calls } = standIn(t, 'exit 0', 20_000);
  await once(child, 'close');
  assert.match(calls()[0], new RegExp(`^create -t --name rv-replay-${ID} --pull never --memory 4g --pids-limit 1024 --security-opt no-new-privileges --network none -- img sh /replay\\.sh$`));
});

test('dockerRun removes the container with its volumes, once', DOCKER, async (t) => {
  const { child, calls } = standIn(t, 'exit 0', 20_000);
  await once(child, 'close');
  const [created, , , , ...removed] = calls();
  assert.deepEqual(removed, [`rm -f -v ${new RegExp(`rv-replay-${ID}`).exec(created)[0]}`]);
});

test('a replay that a signal stops leaves no container', DOCKER, async (t) => {
  const { child, calls } = standIn(t, 'sleep 5', 20_000);
  await until(() => calls().at(-1).startsWith('start '));
  child.kill('SIGTERM');
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGTERM']);
  const name = calls().at(-1).slice('start -a '.length);
  for (let tries = 0; tries < 200 && !calls().at(-1).startsWith('rm '); tries++) await delay(20);
  assert.equal(calls().at(-1), `rm -f -v ${name}`);
});

test('dockerRun ends at its time limit when the docker client ignores SIGTERM', DOCKER, async (t) => {
  const { child, calls } = standIn(t, 'trap "" TERM\ni=0\nwhile [ $i -lt 100 ]; do sleep 0.1; i=$((i + 1)); done', 1000);
  let printed = '';
  child.stdout.on('data', (chunk) => { printed += chunk; });
  const started = Date.now();
  await once(child, 'close');
  assert.ok(Date.now() - started < 6000);
  assert.match(JSON.parse(printed).problem, /^the run did not end in time/);
  assert.match(calls().at(-1), /^rm -f -v /);
});

const HANGING_REMOVAL = 'echo "$$" > "$0.pid"; exec sleep 50';
const TEST_CLEANUP_TIMEOUT_MS = 2_000;

function removalPid(bin) {
  const pidFile = join(bin, 'docker.pid');
  return existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : 0;
}

function signalRemoval(pid, signal) {
  if (pid <= 0) return false;
  try { return process.kill(pid, signal); }
  catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

test('the process that removes a stopped replay\'s container ends a docker rm that hangs', { ...DOCKER, timeout: 60000 }, async (t) => {
  const { bin, child, calls } = standIn(t, 'sleep 3', 20_000, { remove: HANGING_REMOVAL, cleanupTimeoutMs: TEST_CLEANUP_TIMEOUT_MS });
  await until(() => calls().at(-1).startsWith('start '));
  child.kill('SIGTERM');
  await once(child, 'exit');
  await until(() => removalPid(bin) > 0);
  const pid = removalPid(bin);
  for (const end = Date.now() + 20_000; signalRemoval(pid, 0) && Date.now() < end;) await delay(200);
  assert.equal(signalRemoval(pid, 'SIGKILL'), false, 'the guard did not end docker rm within 20 s');
});

test('dockerRun reports a removal that hangs past the limit it was given', { ...DOCKER, timeout: 60000 }, async (t) => {
  const { bin, child, calls } = standIn(t, 'exit 0', 20_000, { remove: HANGING_REMOVAL, cleanupTimeoutMs: TEST_CLEANUP_TIMEOUT_MS });
  let printed = '';
  child.stdout.on('data', (chunk) => { printed += chunk; });
  try {
    const result = await once(child, 'close', { signal: AbortSignal.timeout(15_000) }).catch((error) => {
      if (error.name !== 'AbortError') throw error;
      assert.fail('the run did not end within 15 s');
    });
    assert.deepEqual(result, [0, null]);
    assert.match(calls().at(-1), /^rm -f -v /);
    assert.match(JSON.parse(printed).problem, /^the container .* could not be removed \(.*ETIMEDOUT\)$/);
  } finally {
    child.kill('SIGKILL');
    signalRemoval(removalPid(bin), 'SIGKILL');
  }
});

for (const cleanupTimeoutMs of [0, -1, 1.5]) {
  test(`dockerRun refuses a cleanup limit of ${cleanupTimeoutMs} before it starts anything`, DOCKER, async (t) => {
    const before = `import { writeFileSync } from 'node:fs';
      process.execPath = process.env.TMPDIR + '/guard';
      writeFileSync(process.execPath, '#!/bin/sh\\ntouch "$0.started"\\n', { mode: 0o755 });
      // Report the error while letting a spawned guard finish and write its marker.
      process.on('uncaughtException', (error) => {
        process.stdout.write(error.message);
        process.exitCode = 1;
      });`;
    const { bin, child, callFile } = standIn(t, 'exit 0', 20_000, { before, cleanupTimeoutMs });
    let printed = '';
    child.stdout.on('data', (chunk) => { printed += chunk; });
    await once(child, 'close');
    assert.equal(existsSync(join(bin, 'guard.started')), false, 'the guard started');
    assert.equal(readFileSync(callFile).length, 0, 'docker was called');
    assert.equal(printed, 'cleanupTimeoutMs must be a whole number of milliseconds, 1 or more');
  });
}

test('dockerRun gives its result when the process that guards the container cannot be started', DOCKER, async (t) => {
  const { child, calls } = standIn(t, 'echo ran', 20_000, { before: "process.execPath = '/no/such/node';" });
  let printed = '';
  child.stdout.on('data', (chunk) => { printed += chunk; });
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.deepEqual(JSON.parse(printed), { output: 'ran\n', problem: null });
  assert.match(calls().at(-1), /^rm -f -v /);
});
