import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { posixCksum, testEnv } from './helpers.mjs';

const BASELINE = new URL('../skills/research-teach/baseline/lima/', import.meta.url);
const CACHE_KEY = '7183b45545d20deeb5b00c3660f2b6aac66d1a226cc050a526b2409aa5712e2b';
const DIGEST = 'sha256:117816726abbdefc5ef3e38902e81a76f1c76c3610e709999d0885f9d5d9b477';
const ARM_URL = 'https://cloud-images.ubuntu.com/releases/resolute/release-20260720/ubuntu-26.04-server-cloudimg-arm64.img';
const ARM_DIGEST = 'sha256:7bcf159e29ad0000bfed9c57875908c39268f5ed1257f4958fa6a9f5f60edd54';
const PROXY = 'http://127.0.0.1:9';
const CALL_MS = 10000;
const START_MS = 90000;
const COPY_MS = 60000;
const MAX_OUTPUT = 65536;
const TEST_LIMIT = { timeout: 145000 };
const MAKE_CALL = /^(?:create|start|stop|delete|shell)$/m;

const home = mkdtempSync('/tmp/rvl1-tests-');
const lessons = join(home, '.lima-labs');
const usual = join(home, '.lima');
const tools = join(home, 'tools');
const callsFile = join(home, 'calls');
mkdirSync(tools);
writeFileSync(callsFile, '');
const homes = [home];

const cachePath = (base, xdg) => process.platform === 'darwin' ? join(base, 'Library', 'Caches', 'lima') :
  join(xdg || join(base, '.cache'), 'lima');
const cacheEntry = cache => join(cache, 'download', 'by-url-sha256', CACHE_KEY);
const source = cacheEntry(cachePath(userInfo().homedir));
const entry = cacheEntry(cachePath(home));
const data = join(entry, 'data');

function runnerEnv(base = home, path = process.env.PATH) {
  const user = process.env.USER || 'rvtest';
  return { PATH: path, HOME: base, USER: user, LOGNAME: user, SHELL: '/bin/bash',
    TMPDIR: base, LANG: 'C', LC_ALL: 'C' };
}

// Model the lesson runner's exact environment and isolate tool calls from the npm runner.
const unsetEnv = Object.fromEntries(Object.keys(testEnv()).map(name => [name, undefined]));

function signalGroup(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function start(command, args, { env = runnerEnv(), cwd, input, timeout = CALL_MS } = {}) {
  const child = spawn(command, args, {
    cwd, detached: true, env: testEnv({ ...unsetEnv, ...env }),
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  const chunks = { stdout: [], stderr: [] };
  let size = 0;
  let error;
  let sshWait = false;
  let readyText = '';
  let exited = false;
  function abort(message) {
    error ??= new Error(message);
    signalGroup(child, 'SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  }
  for (const [stream, buffers] of Object.entries(chunks)) {
    child[stream].on('data', chunk => {
      const kept = chunk.subarray(0, Math.max(0, MAX_OUTPUT - size));
      buffers.push(kept);
      size += chunk.length;
      if (stream === 'stdout' && !sshWait) {
        const text = readyText + kept.toString();
        sshWait = text.includes('Waiting for the essential requirement 1 of 2');
        readyText = text.slice(-64);
      }
      if (size > MAX_OUTPUT) abort('process exceeded its output limit');
    });
  }
  child.on('error', cause => { error ??= cause; });
  if (child.stdin) {
    child.stdin.on('error', cause => {
      if (cause.code !== 'EPIPE') error ??= cause;
    });
    child.stdin.end(input);
  }
  const timer = setTimeout(() => abort('process exceeded its time limit'), timeout);
  const done = new Promise(resolve => child.once('close', (status, signal) => {
    exited = true;
    clearTimeout(timer);
    resolve({ status, signal, error, stdout: Buffer.concat(chunks.stdout).toString(),
      stderr: Buffer.concat(chunks.stderr).toString() });
  }));
  return { done, sshWait: () => sshWait, exited: () => exited, signal: sig => signalGroup(child, sig) };
}

const run = (command, args, options) => start(command, args, options).done;

function output(result) {
  return (result.stdout ?? '') + (result.stderr ?? '');
}

function passed(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, output(result));
  return result.stdout.trim();
}

function refused(result, message) {
  assert.ifError(result.error);
  assert.equal(result.status, 1, output(result));
  assert.match(output(result), message);
}

const toolPath = async name => (await run('sh', ['-c', 'command -v "$1"', 'sh', name])).stdout.trim();
const [limaPath, bashPath, pythonPath] = await Promise.all(['limactl', 'bash', 'python3'].map(toolPath));
const limaTest = { ...TEST_LIMIT, skip: !limaPath && 'not run: limactl is unavailable' };
const imageTest = { ...limaTest, skip: limaTest.skip ||
  process.arch !== 'x64' && 'not run: the cached fixture is for x86_64' ||
  (!existsSync(join(source, 'data')) || !existsSync(join(source, 'url'))) &&
  'not run: the pinned Lima image entry is not on this machine' };

function lima(args, { base = home, folder = join(base, '.lima-labs'), ...options } = {}) {
  const env = { ...runnerEnv(base), XDG_CONFIG_HOME: join(folder, '_config') };
  if (folder !== join(base, '.lima')) env.LIMA_HOME = folder;
  return run(limaPath, args, { env, ...options });
}

async function clearInstance(name, folder, base = home) {
  const instance = join(folder, name);
  if (!existsSync(instance)) return;
  await lima(['stop', '--force', name], { base, folder });
  await lima(['delete', '--force', name], { base, folder });
  if (!existsSync(instance)) return;

  const pids = new Set();
  for (const filename of ['ha.pid', 'qemu.pid']) {
    const file = join(instance, filename);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const pid = Number(readFileSync(file, 'utf8').trim());
    if (Number.isSafeInteger(pid) && pid > 1) pids.add(pid);
  }
  for (const line of await matchingProcesses(instance)) pids.add(pidOf(line));
  throw new Error('Leaving ' + base + ': could not remove Lima instance ' + instance +
    ' with forced stop and delete. PIDs seen: ' + ([...pids].join(', ') || '(none)'));
}

const pidOf = line => Number(line.trimStart().split(/\s+/, 1)[0]);
const processLines = text => text ? text.split('\n') : [];

async function matchingProcesses(path) {
  // Filter before Node captures the output, so unrelated processes cannot fill the cap.
  return processLines(passed(await run(bashPath, ['-o', 'pipefail', '-c', String.raw`
    ps -ww -eo pid=,stat=,args= | awk -v path="$1" '
      $2 !~ /^Z/ && $3 ~ /(^|\/)(qemu-system-[^[:space:]]+|limactl)$/ && index($0, path "/")
    '
  `, 'bash', path])));
}

const children = folder => existsSync(folder) ? readdirSync(folder) : [];
const limaFolders = base => [join(base, '.lima-labs'), join(base, '.lima')];

async function report(t, check) {
  for (const base of homes) {
    await check(async () => {
      const matching = await matchingProcesses(base);
      t.diagnostic('QEMU and Lima processes under ' + base + ': ' + (matching.join('\n') || '(none)'));
      assert.deepEqual(matching, []);
    }, base);
    for (const folder of limaFolders(base)) {
      await check(async () => {
        const list = limaPath ? await lima(['list', '-q'], { base, folder }) : undefined;
        t.diagnostic('limactl list -q under ' + folder + ': ' +
          (list ? list.stdout.trim() || '(empty)' : 'limactl unavailable'));
        if (list) assert.equal(passed(list), '');
      });
    }
  }
}

after(async t => {
  const errors = [];
  const retained = new Set();
  async function check(action, base) {
    try {
      await action();
    } catch (error) {
      if (base) retained.add(base);
      errors.push(error);
    }
  }
  try {
    for (const base of homes) {
      for (const folder of limaFolders(base)) {
        await check(async () => {
          for (const name of children(folder)) {
            if (name.startsWith('rvtest-')) await check(() => clearInstance(name, folder, base), base);
          }
        }, base);
      }
    }
    await delay(200);
    await report(t, check);
  } finally {
    for (const base of homes) {
      if (!retained.has(base)) await check(() => rmSync(base, { recursive: true }));
      t.diagnostic(base + (existsSync(base) ? ' still exists' : ' removed'));
    }
  }
  if (errors.length) throw new AggregateError(errors,
    'Lima teardown failed\n' + errors.map(error => error.message).join('\n'));
});

before(async () => {
  if (imageTest.skip) return;
  mkdirSync(join(entry, '..'), { recursive: true });
  passed(await run('cp', ['-R', source, entry], { timeout: COPY_MS }));
}, { timeout: COPY_MS + CALL_MS });

function createStopped(name, folder = lessons) {
  const template = [
    'images:',
    '- location: ' + JSON.stringify('file://' + data),
    '  arch: x86_64',
    '  digest: ' + DIGEST,
    'param: {internal_netplanOptional: "true"}',
    'cpus: 2',
    'memory: "2GiB"',
    'disk: "8GiB"',
    'plain: true',
    'mounts: []',
    'containerd: {system: false, user: false}',
  ].join('\n');
  return lima(['create', '--name', name, '--tty=false', '--log-level', 'warn', '-'], { folder, input: template });
}

function requireVM(t) {
  if (process.platform === 'linux') {
    try {
      accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
    } catch {
      t.skip('not run: KVM is unavailable');
      return false;
    }
  }
  return true;
}

// The shim records invocations and permits only local templates for test VMs.
// All permitted commands execute the installed limactl.
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
if (limaPath) {
  const shim = [
    '#!/usr/bin/env bash',
    'set -e',
    'unset RESEARCH_VAULT_PATH XDG_CACHE_HOME SSH_AUTH_SOCK',
    'export NODE_DISABLE_COMPILE_CACHE=1',
    '[[ "$HOME" == /tmp/rvl1-* ]] || exit 99',
    'folder=${LIMA_HOME:-$HOME/.lima}',
    '[[ "$folder" == "$HOME/.lima-labs" || "$folder" == "$HOME/.lima" ]] || exit 99',
    'if [[ $(wc -c < ' + quote(callsFile) + ') -lt ' + MAX_OUTPUT + ' ]]; then',
    '  printf "%s\\n" "$1" >> ' + quote(callsFile),
    'fi',
    'case "$1" in',
    '  create)',
    '    [[ "$2" == --name && "$3" == rvtest-* && "${@: -1}" == - ]] || exit 99',
    '    if IFS= read -r -d "" -n 8193 template; then exit 99; fi',
    '    [[ $(grep -c "location:" <<< "$template") == 1 && "$template" != *"base:"* ]] || exit 99',
    '    grep -Fxq -- ' + quote('- location: ' + JSON.stringify('file://' + data)) + ' <<< "$template" || exit 99',
    '    grep -Fxq "cpus: 2" <<< "$template" || exit 99',
    '    grep -Fxq \'memory: "2048MiB"\' <<< "$template" || exit 99',
    '    printf "Lima create sees %s: " "$3" >&8',
    '    if [[ -e "$folder/$3" ]]; then printf "present\\n" >&8; else printf "absent\\n" >&8; fi',
    '    exec ' + quote(limaPath) + ' "$@" 8>&- <<< "$template" ;;',
    '  start)',
    '    [[ "${@: -1}" == rvtest-* && -f "$folder/${@: -1}/lima.yaml" ]] || exit 99 ;;',
    '  stop|delete|shell) [[ "${@: -1}" == rvtest-* ]] || exit 99 ;;',
    '  list|--version) ;;',
    '  *) exit 99 ;;',
    'esac',
    'exec ' + quote(limaPath) + ' "$@" 8>&-',
    '',
  ].join('\n');
  writeFileSync(join(tools, 'limactl'), shim, { mode: 0o755 });
}

function fixture(id, base = home, workspaceName = id) {
  const workspace = join(base, workspaceName);
  const folder = join(workspace, 'labs', id);
  mkdirSync(folder, { recursive: true });
  const scripts = {};
  for (const script of ['up', 'down', 'shell']) {
    scripts[script] = join(folder, script + '.sh');
    copyFileSync(new URL(script + '.sh', BASELINE), scripts[script]);
  }
  const checksum = posixCksum(realpathSync(workspace));
  const name = id + '-' + checksum;
  const env = runnerEnv(base, tools + ':' + process.env.PATH);
  return { ...scripts, workspace, folder, name, env, expectedDir: join(base, '.lima-labs', name) };
}

function launch(lab, script = lab.up, env = lab.env) {
  // FD 8 puts the shim's pre-create observation on the same stream as the plan.
  return start(bashPath, ['-c', 'exec 8>&1; exec "$1" 2>&1', 'bash', script],
    { cwd: lab.workspace, env, timeout: START_MS });
}

const calls = () => readFileSync(callsFile, 'utf8');
const names = async (folder = lessons, base = home) => passed(await lima(['list', '-q'], { folder, base }));
const statOf = async (name, folder = lessons) =>
  JSON.parse(passed(await lima(['list', '--format', 'json', name], { folder })));
const bytes = folder => readdirSync(folder).sort().map(file => [file, readFileSync(join(folder, file))]);

async function interruptStart(lab, signal) {
  const start = launch(lab);
  const deadline = Date.now() + CALL_MS;
  try {
    while (!start.sshWait() && !start.exited() && Date.now() < deadline) await delay(20);
    assert.ok(start.sshWait(), start.exited() ? output(await start.done) : 'Lima did not reach the SSH readiness wait');
    assert.ok(existsSync(lab.expectedDir));
    start.signal(signal);
    return await start.done;
  } finally {
    if (!start.sshWait()) {
      start.signal('SIGKILL');
      await start.done;
    }
  }
}

test('TERM while Lima is starting leaves no instance', imageTest, async t => {
  if (!requireVM(t)) return;
  const lab = fixture('rvtest-term');
  t.after(() => clearInstance(lab.name, lessons));
  const result = await interruptStart(lab, 'SIGTERM');
  assert.ifError(result.error);
  assert.equal(result.status, 143, output(result));
  assert.ok(!existsSync(lab.expectedDir));
  assert.ok(!(await names()).split('\n').includes(lab.name));
});

test('down removes the instance left by a start killed with SIGKILL', imageTest, async t => {
  if (!requireVM(t)) return;
  const lab = fixture('rvtest-kill');
  t.after(() => clearInstance(lab.name, lessons));
  const result = await interruptStart(lab, 'SIGKILL');
  assert.ifError(result.error);
  assert.equal(result.signal, 'SIGKILL');
  assert.ok(existsSync(lab.expectedDir));
  passed(await launch(lab, lab.down).done);
  assert.ok(!existsSync(lab.expectedDir));
  assert.ok(!(await names()).split('\n').includes(lab.name));
});

let running;
async function runningLab() {
  if (!running) {
    const lab = fixture('rvtest-running', home, 'course with spaces');
    const startOutput = passed(await launch(lab, lab.up, { ...lab.env, LIMA_HOME: usual, HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY }).done);
    running = { ...lab, startOutput };
  }
  return running;
}

test('up prints its Lima plan before any instance exists', imageTest, async t => {
  if (!requireVM(t)) return;
  const lab = await runningLab();
  const beforeCreate = lab.startOutput.indexOf('Lima create sees ' + lab.name + ': absent');
  assert.ok(beforeCreate > 0, lab.startOutput);
  const plan = lab.startOutput.slice(0, beforeCreate);
  assert.match(plan, /Lima lessons folder:/);
  assert.match(plan, /Image cache:/);
  assert.match(plan, /internet and services on this computer/);
  assert.match(plan, /No host folder is shared/);
  assert.match(plan, /not forwarded/);
  assert.match(plan, /no guest process limit/);
  assert.match(plan, /sudo without a password/);
});

test('up leaves a Running instance only in the lessons folder with no shares', imageTest, async t => {
  if (!requireVM(t)) return;
  const lab = await runningLab();
  assert.equal(await names(usual), '');
  const state = await statOf(lab.name);
  assert.equal(state.status, 'Running');
  assert.equal(state.config.mounts?.length ?? 0, 0);
  assert.equal(state.config.images.length, 1);
  assert.equal(state.config.images[0].digest, DIGEST);
  assert.match(state.config.message, new RegExp('research-vault.lab=' + lab.name));
  assert.ok(state.config.message.includes('course\\ with\\ spaces'), state.config.message);
  const mounts = await lima(['shell', lab.name, '--', 'awk', '$3 ~ /^(9p|virtiofs|fuse\\.sshfs)$/ { print $3 }', '/proc/mounts']);
  assert.equal(passed(mounts), '');
});

test('up does not propagate the caller’s proxy to the Lima guest', imageTest, async t => {
  if (!requireVM(t)) return;
  const lab = await runningLab();
  const config = (await statOf(lab.name)).config;
  const guest = passed(await lima(['shell', lab.name, '--', 'env']));
  const proxyNames = /\b(?:http|https)_proxy\b/i;
  assert.equal(config.propagateProxyEnv, false);
  assert.doesNotMatch(JSON.stringify(config.env ?? {}), proxyNames);
  assert.doesNotMatch(guest, /^(?:http|https)_proxy=/im);
  assert.doesNotMatch(lab.startOutput, /Replacing `(?:http|https)_proxy`/i);
});

test('a second up is refused without changing the first instance', imageTest, async t => {
  if (!requireVM(t)) return;
  const lab = await runningLab();
  const before = bytes(lab.folder);
  const retained = ['lima.yaml', 'ha.pid'].map(file => readFileSync(join(lab.expectedDir, file)));
  const previousCalls = calls().length;
  const result = await launch(lab).done;
  assert.doesNotMatch(calls().slice(previousCalls), MAKE_CALL);
  assert.deepEqual(bytes(lab.folder), before);
  assert.deepEqual(['lima.yaml', 'ha.pid'].map(file => readFileSync(join(lab.expectedDir, file))), retained);
  assert.equal(await names(), lab.name);
  refused(result, /Run the lab's down script first/);
});

test('local with an empty cache refuses before creating or downloading', limaTest, async () => {
  const empty = mkdtempSync('/tmp/rvl1-empty-');
  homes.push(empty);
  const lab = fixture('rvtest-empty', empty);
  writeFileSync(join(lab.folder, 'image-choice.local'), 'local\n');
  const before = bytes(lab.folder);
  const beforeHome = readdirSync(empty).sort();
  const previousCalls = calls().length;
  const result = await launch(lab).done;
  assert.doesNotMatch(calls().slice(previousCalls), MAKE_CALL);
  assert.deepEqual(bytes(lab.folder), before);
  assert.deepEqual(readdirSync(empty).sort(), beforeHome);
  assert.equal(await names(join(empty, '.lima-labs'), empty), '');
  refused(result, /The image is not in Lima's cache.*821 MiB/);
  assert.ok(output(result).includes(cachePath(empty)), output(result));
  assert.ok(output(result).includes("printf '%s\\n' download > labs/rvtest-empty/image-choice.local"), output(result));
});

function withArch(lab, arch) {
  const path = join(lab.workspace, 'tools');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'uname'), '#!/bin/bash\n' +
    'if [[ "$1" == -m ]]; then printf "%s\\n" ' + quote(arch) + '; else exec uname-system "$@"; fi\n',
  { mode: 0o755 });
  return { ...lab.env, PATH: path + ':' + lab.env.PATH };
}

test('up refuses an unsupported architecture before looking in the cache', limaTest, async () => {
  const base = mkdtempSync('/tmp/rvl1-arch-');
  homes.push(base);
  const lab = fixture('rvtest-unsupported', base);
  const path = join(lab.workspace, 'tools');
  const env = withArch(lab, 'riscv64');
  symlinkSync(await toolPath('uname'), join(path, 'uname-system'));
  const before = bytes(lab.folder);
  const beforeHome = children(base).sort();
  const previousCalls = calls().length;
  const result = await launch(lab, lab.up, env).done;
  assert.doesNotMatch(calls().slice(previousCalls), MAKE_CALL);
  assert.deepEqual(bytes(lab.folder), before);
  assert.deepEqual(children(base).sort(), beforeHome);
  refused(result, /This lesson has no Lima image for this computer's architecture \(riscv64\)/);
});

test('up passes a single pinned aarch64 image for either ARM architecture name', limaTest, async () => {
  const lab = fixture('rvtest-arm');
  writeFileSync(join(lab.folder, 'image-choice.local'), 'download\n');
  for (const arch of ['arm64', 'aarch64']) {
    const env = withArch(lab, arch);
    const path = join(lab.workspace, 'tools');
    if (arch === 'arm64') {
      symlinkSync(await toolPath('uname'), join(path, 'uname-system'));
      // Only capture create's input. Never pass the ARM template to Lima.
      writeFileSync(join(path, 'limactl'), '#!/bin/bash\n' +
        'case "$1" in create) cat; exit 1;; list|--version) exit 0;; *) exit 99;; esac\n',
      { mode: 0o755 });
    }
    const result = await launch(lab, lab.up, env).done;
    refused(result, /^Failed step: create the Lima instance$/m);
    const templateImages = output(result).match(/^images:\n([\s\S]*?)^param:/m)?.[1];
    assert.equal(templateImages, [
      '- location: ' + JSON.stringify(ARM_URL),
      '  arch: aarch64',
      '  digest: ' + ARM_DIGEST,
      '',
    ].join('\n'));
    assert.ok(!existsSync(lab.expectedDir));
  }
});

test('up reports the socket path limit and leaves the long name uncreated', imageTest, async () => {
  const id = 'rvtest-' + 'a'.repeat(33);
  let workspace = id;
  let lab = fixture(id, home, workspace);
  while (lab.name.length < 51) {
    workspace += 'a';
    lab = fixture(id, home, workspace);
  }
  const before = bytes(lab.folder);
  const beforeNames = await names();
  const previousCalls = calls().length;
  const result = await launch(lab).done;
  assert.deepEqual(bytes(lab.folder), before);
  assert.equal(await names(), beforeNames);
  assert.ok(!existsSync(lab.expectedDir));
  assert.equal(calls().slice(previousCalls).match(MAKE_CALL)?.[0], 'create');
  assert.doesNotMatch(calls().slice(previousCalls), /^(start|stop|delete)$/m);
  refused(result, /The lab's name is too long for Lima's socket path under this home folder/);
  assert.match(output(result), /The lesson's author must shorten the lab id/);
});

test('up without limactl on PATH says so and leaves everything untouched', TEST_LIMIT, async () => {
  const lab = fixture('rvtest-nolima');
  const path = join(lab.workspace, 'tools-without-lima');
  mkdirSync(path);
  for (const name of ['bash', 'cksum', 'uname', 'perl', 'grep']) {
    symlinkSync(await toolPath(name), join(path, name));
  }
  const before = bytes(lab.folder);
  const beforeHome = readdirSync(home).sort();
  const previousCalls = calls().length;
  const result = await launch(lab, lab.up, { ...lab.env, PATH: path }).done;
  assert.deepEqual(bytes(lab.folder), before);
  assert.deepEqual(readdirSync(home).sort(), beforeHome);
  assert.equal(calls().length, previousCalls);
  assert.ok(!existsSync(lab.expectedDir));
  refused(result, /limactl is not on the PATH/);
});

const ptyProgram = `
import errno, os, pty, subprocess, sys
master, slave = pty.openpty()
# Keep the shell in the process group Node kills on a timeout or output cap.
child = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
os.write(master, (sys.argv[2] + "\\n").encode())
while True:
    try:
        buf = os.read(master, 4096)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        break
    if not buf:
        break
    os.write(1, buf)
os.close(master)
sys.exit(child.wait())
`;

function shellInPty(lab, command, env = { ...lab.env, TERM: 'xterm' }) {
  return run(pythonPath, ['-I', '-c', ptyProgram, lab.shell, command],
    { env, cwd: lab.workspace, timeout: 20000 });
}

const ptySkip = !pythonPath && 'not run: Python pty is unavailable';
const shellTest = { ...imageTest, skip: imageTest.skip || ptySkip };

test('shell opens a guest home in a PTY', shellTest, async t => {
  if (!requireVM(t)) return;
  const lab = await runningLab();
  const result = await shellInPty(lab, 'test -t 0 && test "$PWD" = "$HOME" && printf "\\n%s\\n" RVTEST-GUEST-HOME; exit');
  assert.match(passed(result), /^RVTEST-GUEST-HOME\r?$/m);
});

test('shell gives start instructions when the lab is absent', { ...limaTest, skip: limaTest.skip || ptySkip }, async () => {
  const absent = fixture('rvtest-absent');
  const before = bytes(absent.folder);
  const beforeNames = await names();
  const previousCalls = calls().length;
  const refusal = await shellInPty(absent, 'exit');
  assert.deepEqual(bytes(absent.folder), before);
  assert.equal(await names(), beforeNames);
  assert.doesNotMatch(calls().slice(previousCalls), MAKE_CALL);
  refused(refusal, /The lab is not started. Start it with the Run button/);
});

test('down keeps the image cache when removing the lab', imageTest, async t => {
  if (!requireVM(t)) return;
  const lab = await runningLab();
  const cacheBefore = statSync(data);
  const done = passed(await launch(lab, lab.down).done);
  assert.match(done, /Kept the Lima lessons folder .* image cache at/);
  assert.ok(!existsSync(lab.expectedDir));
  const cacheAfter = statSync(data);
  assert.deepEqual([cacheAfter.ino, cacheAfter.size, cacheAfter.mtimeMs],
    [cacheBefore.ino, cacheBefore.size, cacheBefore.mtimeMs]);
});

test('down can run twice for a lab', imageTest, async () => {
  const lab = fixture('rvtest-repeat');
  passed(await createStopped(lab.name));
  passed(await launch(lab, lab.down).done);
  passed(await launch(lab, lab.down).done);
  assert.ok(!existsSync(lab.expectedDir));
});

test('down reports an empty lessons folder without Lima’s create hint', limaTest, async () => {
  const base = mkdtempSync('/tmp/rvl1-list-');
  homes.push(base);
  const lab = fixture('rvtest-list', base);
  const result = await run(bashPath, [lab.down], { cwd: lab.workspace, env: lab.env });
  assert.equal(passed(result).split('\n').at(-1), 'No lesson machines are in ' + join(base, '.lima-labs') + '.');
  assert.equal(result.stderr, '');
});

test('down reports a failed Lima listing after removing the instance', limaTest, async () => {
  const lab = fixture('rvtest-list-fail');
  mkdirSync(lab.expectedDir, { recursive: true });
  const path = join(lab.workspace, 'tools');
  mkdirSync(path);
  writeFileSync(join(path, 'limactl'), '#!/bin/bash\n' +
    'if [[ "$1" == list ]]; then printf "%s\\n" "Lima could not read the listing" >&2; exit 1; fi\n' +
    'exec ' + quote(join(tools, 'limactl')) + ' "$@"\n', { mode: 0o755 });
  const result = await run(bashPath, [lab.down], { cwd: lab.workspace, env: { ...lab.env, PATH: path + ':' + lab.env.PATH } });
  assert.ok(!existsSync(lab.expectedDir));
  assert.doesNotMatch(passed(result), /No lesson machines are in /);
  assert.equal(result.stderr, 'Lima could not read the listing\nCould not list the Lima lessons folder.\n');
});

test('down leaves an instance with another name alone', imageTest, async () => {
  const lab = fixture('rvtest-neighbor-target');
  const neighbor = 'rvtest-neighbor';
  passed(await createStopped(neighbor));
  await checkOtherInstance(lab, neighbor, lessons);
  await clearInstance(neighbor, lessons);
});

test('down leaves a same-name instance in usual Lima alone', imageTest, async () => {
  const lab = fixture('rvtest-same');
  passed(await createStopped(lab.name, usual));
  await checkOtherInstance(lab, lab.name, usual);
  await clearInstance(lab.name, usual);
});

async function checkOtherInstance(lab, name, folder) {
  passed(await createStopped(lab.name));
  const other = await statOf(name, folder);
  passed(await launch(lab, lab.down, { ...lab.env, LIMA_HOME: folder }).done);
  assert.ok(!existsSync(lab.expectedDir));
  assert.deepEqual(await statOf(name, folder), other);
}

test('the scripts work with the eight names passed by the runner', shellTest, async t => {
  if (!requireVM(t)) return;
  const lab = fixture('rvtest-runner');
  assert.deepEqual(Object.keys(lab.env), ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL']);
  passed(await launch(lab).done);
  assert.equal((await statOf(lab.name)).status, 'Running');
  assert.match(passed(await shellInPty(lab, 'printf "\\n%s\\n" RVTEST-RUNNER; exit', lab.env)), /^RVTEST-RUNNER\r?$/m);
  passed(await launch(lab, lab.down).done);
  assert.ok(!existsSync(lab.expectedDir));
});
