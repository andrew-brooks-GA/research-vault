import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { testEnv } from './helpers.mjs';
import { labPin, readLabs } from '../bin/lib/labs.ts';
import { createServer } from '../bin/lib/teach-server.ts';

const UP = new URL('../skills/research-teach/baseline/docker/up.sh', import.meta.url);
const DOWN = new URL('../skills/research-teach/baseline/docker/down.sh', import.meta.url);
const SHELL = new URL('../skills/research-teach/baseline/docker/shell.sh', import.meta.url);
const SETTINGS_START = '# Settings.';
const SETTINGS_END = '# End settings.';
const IMAGE_RECORD_HEADER = '# research-vault lab images v1\n';
const LABEL_KEY = 'research-vault.lab';
const PATH_LABEL_KEY = 'research-vault.lab-path';
const HELPER_LABEL = 'rv.test=b1';
const IMAGE = 'alpine:3';
const TEST_IMAGES = ['rv-b1-test-first.invalid/image:local', 'rv-b1-test-second.invalid/image:local'];
const VOLUME_IMAGE = 'rv-b1-test-volume:local';
const ABSENT_IMAGE = 'rv-b1-absent.invalid/none:none';
const COMMAND = 'exec sleep 120';
const PUBLIC_URL = 'https://example.com/';
const PROCESS_MS = 18000;
const CALL_MS = 7000;
const MAX_OUTPUT = 65536;
const TEST_LIMIT = { timeout: 45000 };
const MAKE_COMMAND = /^(?:run|create|start|pull|image pull|container (?:create|start|run)|network create|volume create)(?: |$)/;

const defaults = {
  lab_id: 'example',
  container_roles: ['main'],
  images: [IMAGE],
  container_commands: [COMMAND],
  network_mode: 'none',
  image_policy: 'local',
  host_ports: [],
  workspace_shares: [],
  named_volumes: ['main=data:/lab-data'],
  memory_mib: '64',
  pids_limit: '32',
  disk_mib: '1',
  secret_names: [],
  pull_seconds: '10',
  prepare_seconds: '10',
};
const twoRoles = {
  container_roles: ['main', 'client'],
  images: [IMAGE, IMAGE],
  container_commands: [COMMAND, COMMAND],
};

const dockerEnv = {
  HOME: process.env.HOME,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG,
  DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
  DOCKER_HOST: process.env.DOCKER_HOST,
  DOCKER_TLS_VERIFY: process.env.DOCKER_TLS_VERIFY,
  DOCKER_CERT_PATH: process.env.DOCKER_CERT_PATH,
};

function run(program, args, { env, ...options } = {}) {
  const result = spawnSync(program, args, {
    encoding: 'utf8', timeout: CALL_MS, maxBuffer: MAX_OUTPUT, ...options, env: testEnv({ ...dockerEnv, ...env }),
  });
  return {
    status: result.status,
    output: result.stdout ?? '',
    error: result.error,
    stderr: result.stderr ?? '',
  };
}

function passed(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.output + result.stderr);
  return result.output.trim();
}

function refused(result, message) {
  assert.ifError(result.error);
  assert.notEqual(result.status, null);
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, message);
}

const dockerPath = run('sh', ['-c', 'command -v docker']).output.trim();
const docker = (args, options) => run(dockerPath, args, options);
const infoFormat = '{{.Name}}{{"\\n"}}{{.MemTotal}}{{"\\n"}}{{.DockerRootDir}}';
const dockerInfo = dockerPath.startsWith('/') ? docker(['info', '--format', infoFormat]) : { status: null };
const dockerTest = {
  ...TEST_LIMIT,
  skip: dockerInfo.status !== 0 ? 'not run: Docker does not answer on this machine' :
    docker(['image', 'inspect', IMAGE]).status !== 0 && 'not run: alpine:3 is not on this machine',
};

const recorder = [
  '#!/usr/bin/env bash',
  'set -o pipefail',
  'args=("$@")',
  'context_args=()',
  'if [[ $1 == --context ]]; then context_args=("$1" "$2"); shift 2; fi',
  'size=$(wc -c < "$RV_B1_CALLS")',
  'if (( size < 65536 )); then',
  '  { printf "%q " "$@"; printf "\\n"; } | head -c "$((65536 - size))" >> "$RV_B1_CALLS"',
  'fi',
  'if [[ $RV_B1_TRACE == yes && ( $1 == run || $1 == pull || "$1 $2" == "network create" || "$1 $2" == "volume create" ) ]]; then',
  '  printf "Docker mutation begins\\n" >&2',
  'fi',
  'if [[ $RV_B1_RACE_VOLUME == yes && "$1 $2" == "volume create" ]]; then',
  '  "$RV_B1_DOCKER" "${context_args[@]}" volume create --label ' + HELPER_LABEL + ' "${@: -1}" >/dev/null || exit',
  'fi',
  // Waiting after recording lets a test act between two real daemon requests.
  // The recorder then execs Docker with every original argument.
  'if [[ -n $RV_B1_GATE && "$1 $2" == "$RV_B1_GATE" ]]; then',
  '  for ((attempt=0; attempt<120; attempt++)); do',
  '    [[ ! -e "$RV_B1_RELEASE" ]] || break',
  '    sleep 0.05',
  '  done',
  'fi',
  'exec "$RV_B1_DOCKER" "${args[@]}"',
  '',
].join('\n');

function shellString(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// The tests write copies of the baseline scripts with their lab's settings and,
// for up.sh when needed, a prepare step. They run those copies.
function install(script, workspace, settings, prepare, id = 'example', settingsComment = '') {
  const folder = join(workspace, 'labs', id);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, basename(fileURLToPath(script)));
  let source = readFileSync(script, 'utf8');
  if (settings && (script === UP || script === SHELL)) {
    const start = source.indexOf(SETTINGS_START);
    const end = source.indexOf(SETTINGS_END, start);
    assert.ok(start >= 0 && end > start, 'the script has a replaceable settings block');
    const values = script === UP ? { ...defaults, lab_id: id, ...settings } : settings;
    const block = Object.entries(values).map(([name, value]) =>
      name + '=' + (Array.isArray(value)
        ? '(' + Object.entries(value).map(([index, item]) => '[' + index + ']=' + shellString(item)).join(' ') + ')'
        : shellString(value))
    ).join('\n');
    source = source.slice(0, start) + settingsComment + block + source.slice(end + SETTINGS_END.length);
    if (prepare !== undefined) {
      const body = /^prepare\(\) \{\n[^]*?^\}$/m;
      assert.match(source, body);
      source = source.replace(body, () => 'prepare() {\n  ' + prepare + '\n}');
    }
  }
  writeFileSync(path, source, { mode: lstatSync(script).mode & 0o777 });
  return path;
}

function listings(label) {
  return [
    ['ps', '-aq'], ['network', 'ls', '-q'], ['volume', 'ls', '-q'],
  ].map(args => passed(docker([...args, '--filter', 'label=' + label])));
}

function inspect(args) {
  return JSON.parse(passed(docker([...args, '--format', '{{json .}}'])));
}

// POSIX cksum starts at zero and folds in the byte count, least significant byte first.
const crcTable = Array.from({ length: 256 }, (_, byte) => {
  let crc = byte << 24;
  for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
  return crc;
});

function posixCksum(path) {
  const bytes = Buffer.from(path);
  let crc = 0;
  for (const byte of bytes) crc = (crc << 8) ^ crcTable[(crc >>> 24) ^ byte];
  for (let length = bytes.length; length > 0; length >>>= 8) {
    crc = (crc << 8) ^ crcTable[(crc >>> 24) ^ (length & 0xff)];
  }
  return ~crc >>> 0;
}

function startGroup(program, args, cwd, env) {
  const child = spawn(program, args, {
    cwd, env: testEnv({ ...dockerEnv, ...env }),
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const signal = name => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, name);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  const group = { signal, closed: false };
  const chunks = [];
  let size = 0;
  let failure;
  const capture = chunk => {
    if (failure) return;
    chunks.push(chunk.subarray(0, MAX_OUTPUT - size));
    size += chunk.length;
    if (size > MAX_OUTPUT) {
      failure = new Error('script output exceeded the capture limit');
      signal('SIGKILL');
    }
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  const timer = setTimeout(() => {
    failure = new Error('script process group exceeded its time limit');
    signal('SIGKILL');
  }, PROCESS_MS);
  child.on('error', error => { failure = error; });
  group.done = new Promise(resolve => {
    child.once('close', (status, exitSignal) => {
      clearTimeout(timer);
      group.closed = true;
      resolve({ status, output: Buffer.concat(chunks).toString(), error: failure, stderr: exitSignal ?? '' });
    });
  });
  return group;
}

function fixture(t, settings = {}, { id = 'example', prepare, choice, requireDocker = true } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'rv-baseline-docker-'));
  const workspace = join(root, 'workspace with spaces');
  const folder = join(workspace, 'labs', id);
  const tools = join(root, 'tools');
  const log = join(root, 'docker.calls');
  const release = join(root, 'release');
  const groups = [];
  const cleanups = [];
  const label = LABEL_KEY + '=' + id + '-' + posixCksum(workspace);
  t.after(async () => {
    const failures = [];
    const verify = async action => {
      try {
        await action();
      } catch (error) {
        failures.push(error);
      }
    };
    for (const group of groups) {
      if (!group.closed) {
        group.signal('SIGTERM');
        await group.done;
      }
    }
    if (requireDocker) {
      await verify(async () => passed(await startGroup('bash', scriptArgs(down), root).done));
      await verify(() => assert.deepEqual(listings(label), ['', '', ''], label));
    }
    for (const cleanup of cleanups) await verify(cleanup);
    if (failures.length) {
      throw new AggregateError(failures, 'Could not verify Docker cleanup. Fixture kept at ' + root);
    }
    rmSync(root, { recursive: true, force: true });
  });
  const up = install(UP, workspace, settings, prepare, id);
  const down = install(DOWN, workspace, undefined, undefined, id);
  if (choice !== undefined) writeFileSync(join(folder, 'image-choice.local'), choice);
  mkdirSync(tools);
  writeFileSync(log, '');
  writeFileSync(join(tools, 'docker'), recorder, { mode: 0o755 });
  const startCommand = (program, args, env) => {
    const group = startGroup(program, args, root, {
      PATH: tools + ':' + process.env.PATH, RV_B1_DOCKER: dockerPath,
      RV_B1_CALLS: log, RV_B1_RELEASE: release, ...env,
    });
    groups.push(group);
    return group;
  };
  const start = (path = up, env) => startCommand('bash', scriptArgs(path), env);
  const calls = () => readFileSync(log, 'utf8').split('\n').map(line => line.trimEnd()).filter(Boolean);
  return {
    root, workspace, folder, up, down, label, calls, start,
    shell: role => install(SHELL, workspace, role === undefined ? undefined : { container_role: role }, undefined, id),
    lock: join(folder, '.start.lock'),
    name: suffix => label.split('=')[1] + '-' + suffix,
    release: () => writeFileSync(release, ''),
    onCleanup: action => cleanups.push(action),
    run: (path, env) => start(path, env).done,
    command: (program, args) => startCommand(program, args).done,
  };
}

function scriptArgs(path) {
  return ['-c', 'exec "$@" 2>&1', 'bash', path];
}

function workspaceFiles(workspace) {
  return readdirSync(workspace, { recursive: true }).sort().map(name => {
    const path = join(workspace, name);
    const stat = lstatSync(path);
    return [name, stat.isFile() ? readFileSync(path) : stat.isSymbolicLink() ? readlinkSync(path) : null];
  });
}

function noChanges(lab, before) {
  assert.deepEqual(lab.calls().filter(call => MAKE_COMMAND.test(call)), []);
  assert.deepEqual(workspaceFiles(lab.workspace), before);
  assert.deepEqual(listings(lab.label), ['', '', '']);
}

function context(lab, host) {
  const name = 'rv-b1-' + randomUUID();
  const config = join(lab.root, 'docker-config');
  mkdirSync(config);
  const env = { DOCKER_CONFIG: config, DOCKER_CONTEXT: undefined, DOCKER_HOST: undefined };
  passed(docker(['context', 'create', name, '--docker', 'host=' + host], { env }));
  return { ...env, DOCKER_CONTEXT: name };
}

function helper(lab, args = []) {
  const name = lab.name('helper');
  lab.onCleanup(() => {
    const filter = ['ps', '-aq', '--filter', 'label=' + HELPER_LABEL, '--filter', 'name=^/' + name + '$'];
    for (const id of passed(docker(filter)).split('\n').filter(Boolean)) removeHelper(id);
    assert.equal(passed(docker(filter)), '');
  });
  const result = docker([
    'run', '-d', '--name', name, '--label', HELPER_LABEL, '--pull', 'never',
    '--memory', '64m', '--pids-limit', '32', ...args, '--entrypoint', 'sh', IMAGE, '-c', COMMAND,
  ]);
  return passed(result);
}

function removeHelper(id) {
  const filter = ['ps', '-aq', '--filter', 'label=' + HELPER_LABEL, '--filter', 'id=' + id];
  if (passed(docker(filter))) passed(docker(['rm', '-f', '-v', id]));
  assert.equal(passed(docker(filter)), '');
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await delay(25);
  }
}

function container(lab, role = 'main') {
  return inspect(['inspect', lab.name(role)]);
}

function pulls(lab) {
  return lab.calls().filter(call => /^(?:image )?pull /.test(call));
}

test('01 prints the Docker target, internet use and label before a create or pull', dockerTest, async t => {
  const lab = fixture(t);
  const output = passed(await lab.run(lab.up, { RV_B1_TRACE: 'yes' }));
  const firstMutation = output.indexOf('Docker mutation begins');
  assert.ok(firstMutation >= 0);
  const plan = output.slice(0, firstMutation);
  const active = passed(docker(['context', 'show']));
  assert.ok(plan.includes('Docker target: context ' + active + ', daemon ' + dockerInfo.output.split('\n')[0]));
  assert.ok(plan.includes('Internet use: no route to the internet'));
  assert.ok(plan.includes('Lab label: ' + lab.label));
});

test('02 refuses failed preflight checks before creating anything', dockerTest, async t => {
  const memoryMiB = Math.floor(Number(dockerInfo.output.split('\n')[1]) / (1024 * 1024)) + 1;
  const cases = [
    ['unavailable Docker endpoint', {}, /daemon did not answer/],
    ['insufficient disk space', { disk_mib: '999999999' }, /Not enough free disk space/],
    // The absent offline image also prevents any oversized container when the memory check is removed.
    ['insufficient daemon memory', { memory_mib: String(memoryMiB), images: [ABSENT_IMAGE] }, /Not enough Docker memory/],
    ['absent offline image', { images: [ABSENT_IMAGE] }, /Image is not available locally/],
    ['unset secret', { secret_names: ['RV_B1_MISSING_SECRET'] }, /Required secret is not set/],
    ['host port with none', { host_ports: ['main=18092:8080'] }, /Host ports require/],
    ['host port with prepare', { network_mode: 'prepare', host_ports: ['main=18092:8080'] }, /Host ports require/],
  ];
  for (const [name, settings, message] of cases) {
    await t.test(name, TEST_LIMIT, async child => {
      const lab = fixture(child, settings);
      const env = name === 'unavailable Docker endpoint'
        ? context(lab, 'unix://' + join(lab.root, 'absent.sock'))
        : { RV_B1_MISSING_SECRET: undefined };
      const before = workspaceFiles(lab.workspace);
      refused(await lab.run(lab.up, env), message);
      noChanges(lab, before);
    });
  }
});

test('03 Docker records the lab labels and container limits', dockerTest, async t => {
  const lab = fixture(t, twoRoles);
  passed(await lab.run());
  const labelValue = lab.label.split('=')[1];
  for (const role of twoRoles.container_roles) {
    const object = container(lab, role);
    assert.equal(object.Config.Labels[LABEL_KEY], labelValue);
    assert.equal(object.Config.Labels[PATH_LABEL_KEY], lab.workspace);
    assert.equal(object.HostConfig.Memory, 64 * 1024 * 1024);
    assert.equal(object.HostConfig.PidsLimit, 32);
  }
  assert.equal(inspect(['network', 'inspect', lab.name('net')]).Labels[LABEL_KEY], labelValue);
  assert.equal(inspect(['volume', 'inspect', lab.name('data')]).Labels[LABEL_KEY], labelValue);
});

test('04 prepare reaches the internet and the internal client can still reach its peer', dockerTest, async t => {
  const reply = 'while :; do printf "HTTP/1.0 200 OK\\r\\n\\r\\npeer\\n" | nc -l -p 8080; done';
  const server = 'exec timeout 120 sh -c ' + shellString(reply);
  const prepare = 'if [[ "$1" == client ]]; then prepare_command=(sh -c ' +
    shellString('wget -q -T 5 -O /dev/null ' + PUBLIC_URL + ' && printf public-reached') + '); fi';
  const lab = fixture(t, {
    ...twoRoles, network_mode: 'prepare', container_commands: [server, COMMAND],
  }, { prepare });
  const probe = helper(lab);
  try {
    if (docker(['exec', probe, 'wget', '-q', '-T', '4', '-O', '/dev/null', PUBLIC_URL]).status !== 0) {
      t.skip('not run: the internet does not answer');
      return;
    }
  } finally {
    removeHelper(probe);
  }
  assert.match(passed(await lab.run()), /public-reached/);
  const client = lab.name('client');
  assert.deepEqual(Object.keys(container(lab, 'client').NetworkSettings.Networks), [lab.name('net')]);
  const publicRequest = docker(['exec', client, 'wget', '-q', '-T', '4', '-O', '/dev/null', PUBLIC_URL]);
  assert.ifError(publicRequest.error);
  assert.equal(publicRequest.status, 1);
  const ipRequest = docker(['exec', client, 'wget', '-q', '-T', '4', '-O', '/dev/null', 'http://1.1.1.1/']);
  assert.ifError(ipRequest.error);
  assert.equal(ipRequest.status, 1);
  assert.equal(passed(docker(['exec', client, 'wget', '-q', '-T', '4', '-O', '-', 'http://' +
    lab.name('main') + ':8080/'])), 'peer');
});

test('05 workspaces with the same lab id differ and a symlink keeps the physical workspace label', dockerTest, async t => {
  const first = fixture(t);
  const second = fixture(t);
  passed(await first.run());
  passed(await second.run());
  const firstContainer = container(first);
  const secondContainer = container(second);
  assert.notEqual(firstContainer.Config.Labels[LABEL_KEY], secondContainer.Config.Labels[LABEL_KEY]);
  const alias = join(first.root, 'alias');
  symlinkSync(first.workspace, alias, 'dir');
  const result = await first.run(join(alias, 'labs', 'example', 'up.sh'));
  refused(result, /Run the lab's down script first/);
  assert.ok(result.output.includes('Lab label: ' + first.label));
  assert.equal(container(first).Id, firstContainer.Id);
});

test('06 down removes the lab objects and leaves an unrelated container running', dockerTest, async t => {
  const lab = fixture(t, twoRoles);
  passed(await lab.run());
  const id = helper(lab);
  try {
    const output = passed(await lab.run(lab.down));
    assert.match(output, /Image kept: alpine:3 \(sha256:[0-9a-f]+, [0-9]+ bytes\)/);
    assert.deepEqual(listings(lab.label), ['', '', '']);
    assert.equal(inspect(['inspect', id]).State.Running, true);
    passed(await lab.run(lab.down));
  } finally {
    removeHelper(id);
  }
});

test('down reports a start lock and leaves it in place', dockerTest, async t => {
  const lab = fixture(t);
  mkdirSync(lab.lock);
  writeFileSync(join(lab.lock, 'keep'), 'lock contents\n');
  const before = workspaceFiles(lab.workspace);
  const output = passed(await lab.run(lab.down));
  assert.ok(output.includes(`A start lock folder exists at ${lab.lock}. If it is stale, delete it to let the lab start again.`), output);
  assert.deepEqual(workspaceFiles(lab.workspace), before);
});

test('07 down fails when a labelled container appears after its removal snapshot', dockerTest, async t => {
  const lab = fixture(t, { named_volumes: [] });
  passed(await lab.run());
  const stopping = lab.start(lab.down, { RV_B1_GATE: 'rm -f' });
  let late;
  try {
    await waitFor(() => lab.calls().some(call => call.startsWith('rm -f -v ')), 'down did not reach its removal');
    late = helper(lab, ['--label', lab.label]);
    lab.release();
    const result = await stopping.done;
    refused(result, /Remaining containers .*: [0-9a-f]+/);
    assert.equal(inspect(['inspect', late]).State.Running, true);
  } finally {
    lab.release();
    await stopping.done;
    if (late) removeHelper(late);
  }
});

test('08 a secret reaches the container by name and is absent from script output and Docker arguments', dockerTest, async t => {
  const name = 'RV_LAB_LICENSE';
  const value = randomUUID();
  const lab = fixture(t, { network_mode: 'prepare', secret_names: [name] }, {
    prepare: 'prepare_command=(sh -c \'printenv RV_LAB_LICENSE\')',
  });
  const result = await lab.run(lab.up, { [name]: value });
  assert.ok(!result.output.includes(value), 'start output exposed the secret');
  assert.match(passed(result), /The output of the prepare step is not shown/);
  assert.ok(lab.calls().some(call => call.includes('--env ' + name + ' ')));
  const verify = docker([
    'exec', '-i', lab.name('main'), 'sh', '-c', 'IFS= read -r expected && [ "$RV_LAB_LICENSE" = "$expected" ]',
  ], { input: value + '\n' });
  passed(verify);
  const stop = await lab.run(lab.down, { [name]: value });
  assert.ok(!stop.output.includes(value), 'stop output exposed the secret');
  passed(stop);
  assert.ok(!lab.calls().some(call => call.includes(value)), 'recorded Docker arguments exposed the secret');
});

test('09 a timed-out prepare returns failure promptly and leaves its container stopped', dockerTest, async t => {
  const lab = fixture(t, { network_mode: 'prepare', prepare_seconds: '2' }, {
    prepare: 'prepare_command=(sh -c \'sleep 30\')',
  });
  const began = performance.now();
  const result = await lab.run();
  const elapsed = performance.now() - began;
  refused(result, /Failed step: prepare containers/);
  assert.equal(result.status, 124);
  assert.ok(elapsed < 8000, 'prepare timeout took ' + Math.round(elapsed) + ' ms');
  assert.equal(container(lab).State.Running, false);
});

test('10 a real host port collision fails start and leaves previously started containers stopped', dockerTest, async t => {
  const ports = fixture(t);
  const id = helper(ports, ['--publish', '127.0.0.1::8080']);
  try {
    const [binding] = inspect(['inspect', id]).NetworkSettings.Ports['8080/tcp'];
    const lab = fixture(t, {
      ...twoRoles, network_mode: 'run', host_ports: ['client=' + binding.HostPort + ':8080'],
    });
    const result = await lab.run();
    refused(result, /Failed step: start container client/);
    assert.match(result.output, /port is already allocated|address already in use/i);
    assert.equal(container(lab).State.Running, false);
    assert.equal(passed(docker(['ps', '-q', '--filter', 'label=' + lab.label])), '');
  } finally {
    removeHelper(id);
  }
});

test('a Docker run error replaces secret values and still identifies the error', dockerTest, async t => {
  const lab = fixture(t);
  const helperId = helper(lab, ['--publish', '127.0.0.1::8080']);
  const [binding] = inspect(['inspect', helperId]).NetworkSettings.Ports['8080/tcp'];
  install(UP, lab.workspace, {
    network_mode: 'run', secret_names: ['RV_LAB_FIRST', 'RV_LAB_SECOND'],
    host_ports: ['main=' + binding.HostPort + ':8080'],
  });
  const secrets = { RV_LAB_FIRST: 'port is already allocated', RV_LAB_SECOND: 'address already in use' };
  const result = await lab.run(lab.up, secrets);
  for (const value of Object.values(secrets)) {
    assert.ok(!result.output.includes(value), 'the Docker error exposed a secret value');
  }
  refused(result, /(?:docker:|Error response from daemon:).*\[hidden\]/);
  assert.equal(container(lab).State.Running, false);
});

test('11 caller variables do not override literal lesson settings', dockerTest, async t => {
  const lab = fixture(t);
  const hostile = {
    lab_id: 'other', container_roles: 'other', images: IMAGE, container_commands: 'exit 2',
    network_mode: 'run', image_policy: 'latest', host_ports: 'other=12:34',
    workspace_shares: 'other=.:/unwanted', named_volumes: 'other=unexpected:/data',
    memory_mib: '96', pids_limit: '8', disk_mib: '999999999', secret_names: 'UNSET_LICENSE',
    pull_seconds: '1', prepare_seconds: '1',
  };
  passed(await lab.run(lab.up, hostile));
  const object = container(lab);
  assert.equal(object.Config.Image, IMAGE);
  assert.equal(object.Config.Labels[LABEL_KEY], lab.label.split('=')[1]);
  assert.equal(object.HostConfig.Memory, 64 * 1024 * 1024);
  assert.equal(object.HostConfig.PidsLimit, 32);
  assert.equal(inspect(['network', 'inspect', lab.name('net')]).Internal, true);
});

function imageId(name = IMAGE) {
  return passed(docker(['image', 'inspect', name, '--format', '{{.Id}}']));
}

function removeTestImage(name) {
  const list = ['image', 'ls', '-q', '--filter', 'reference=' + name];
  if (passed(docker(list))) passed(docker(['rmi', name]));
  assert.equal(passed(docker(list)), '');
}

function tagTestImages(lab, names) {
  for (const name of names) {
    assert.equal(passed(docker(['image', 'ls', '-q', '--filter', 'reference=' + name])), '');
    lab.onCleanup(() => removeTestImage(name));
    passed(docker(['tag', IMAGE, name]));
  }
}

test('12 the effective image choice controls pulls', dockerTest, async t => {
  const cases = [
    ['local reuses a present image', { network_mode: 'run' }, undefined, []],
    ['local pulls an absent image name', { network_mode: 'run', images: [ABSENT_IMAGE] }, undefined, [ABSENT_IMAGE]],
    ['latest pulls each distinct image name', {
      ...twoRoles, images: TEST_IMAGES, network_mode: 'run', image_policy: 'latest',
    }, undefined, TEST_IMAGES],
    ['learner file overrides latest with local', { network_mode: 'run', image_policy: 'latest' }, 'local\n', []],
    ['learner file overrides local with latest', {
      network_mode: 'run', images: [TEST_IMAGES[0]],
    }, 'latest\n', [TEST_IMAGES[0]]],
    ['none never pulls with local', { image_policy: 'local' }, undefined, []],
    ['none never pulls with latest', { image_policy: 'latest' }, undefined, []],
  ];
  for (const [name, settings, choice, expected] of cases) {
    await t.test(name, TEST_LIMIT, async child => {
      // Use a local test tag even in the no-pull cases where a regression could try to pull.
      const guardedSettings = settings.images ? settings : {
        ...settings, images: [TEST_IMAGES[0]],
      };
      const lab = fixture(child, guardedSettings, { choice });
      tagTestImages(lab, guardedSettings.images.filter(image => TEST_IMAGES.includes(image)));
      const before = imageId();
      const result = await lab.run();
      if (expected.length) {
        refused(result, /Failed step: pull image/);
        assert.deepEqual(listings(lab.label), ['', '', '']);
        assert.ok(!existsSync(lab.lock));
        assert.deepEqual(lab.calls().filter(call => MAKE_COMMAND.test(call) && !pulls(lab).includes(call)), []);
      } else {
        passed(result);
        assert.equal(imageId(TEST_IMAGES[0]), before);
      }
      if (choice) assert.ok(result.output.includes('Image choice: ' + choice.trim() + ' (from your file '));
      assert.deepEqual(pulls(lab), expected.map(image => 'pull ' + image));
      assert.equal(imageId(), before);
    });
  }
});

test('13 none and prepare use internal networks and run uses a non-internal network', dockerTest, async t => {
  for (const mode of ['none', 'prepare', 'run']) {
    const lab = fixture(t, { network_mode: mode });
    passed(await lab.run());
    assert.equal(inspect(['network', 'inspect', lab.name('net')]).Internal, mode !== 'run', mode);
  }
});

function outsideShare(lab) {
  const outside = join(lab.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep'), 'outside workspace\n');
  symlinkSync(outside, join(lab.workspace, 'link'), 'dir');
  return outside;
}

test('14 a symlink to a shared folder outside the workspace is refused without changing it', dockerTest, async t => {
  const lab = fixture(t, { workspace_shares: ['main=link:/shared'] });
  const outside = outsideShare(lab);
  const before = workspaceFiles(lab.workspace);
  const outsideBefore = workspaceFiles(outside);
  refused(await lab.run(), /Shared folder is outside the workspace/);
  noChanges(lab, before);
  assert.deepEqual(lab.calls(), []);
  assert.deepEqual(workspaceFiles(outside), outsideBefore);
});

test('15 down reports containers from the original lab folder after a move and leaves them running', dockerTest, async t => {
  const original = fixture(t, twoRoles);
  const copy = fixture(t, twoRoles);
  passed(await original.run());
  const containers = listings(original.label)[0];
  const output = passed(await copy.run(copy.down));
  for (const role of twoRoles.container_roles) {
    assert.ok(output.includes('Container ' + original.name(role) + ' was started from another folder'));
    assert.equal(container(original, role).State.Running, true);
  }
  assert.ok(output.includes('Original workspace: ' + original.workspace + ' (still exists on this computer).'));
  assert.equal(listings(original.label)[0], containers);
});

test('16 TERM during prepare stops all lab containers within the runner grace period', dockerTest, async t => {
  const lab = fixture(t, { ...twoRoles, network_mode: 'prepare', prepare_seconds: '15' }, {
    prepare: 'prepare_command=(sh -c \'touch /tmp/prepare-started; sleep 30\')',
  });
  const starting = lab.start();
  await waitFor(() => {
    if (!lab.calls().some(call => call.startsWith('exec ' + lab.name('main') + ' '))) return false;
    return docker(['exec', lab.name('main'), 'sh', '-c', 'test -f /tmp/prepare-started']).status === 0;
  }, 'prepare did not reach the container');
  const began = performance.now();
  starting.signal('SIGTERM');
  const result = await starting.done;
  assert.ifError(result.error);
  assert.equal(result.status, 143, result.output);
  const elapsed = performance.now() - began;
  assert.ok(elapsed < 5000, 'signal cleanup took ' + Math.round(elapsed) + ' ms');
  for (const role of twoRoles.container_roles) assert.equal(container(lab, role).State.Running, false);
  assert.ok(!existsSync(lab.lock));
});

test('17 concurrent starts allow one owner and the other refuses without making anything', dockerTest, async t => {
  const lab = fixture(t);
  const first = lab.start(lab.up, { RV_B1_GATE: 'network create' });
  let second;
  try {
    await waitFor(() => lab.calls().some(call => call.startsWith('network create ')), 'first start did not reach network creation');
    const before = workspaceFiles(lab.workspace);
    const callsBefore = lab.calls();
    second = await lab.run();
    assert.deepEqual(workspaceFiles(lab.workspace), before);
    assert.deepEqual(lab.calls(), callsBefore);
  } finally {
    lab.release();
    await first.done;
  }
  passed(await first.done);
  refused(second, /start lock.*delete the folder/);
  assert.equal(container(lab).State.Running, true);
  assert.ok(!existsSync(lab.lock));
});

test('18 a non-local Docker context with shared folders refuses before calling the daemon', dockerTest, async t => {
  const lab = fixture(t, { workspace_shares: ['main=.:/shared'] });
  const env = context(lab, 'ssh://nobody@127.0.0.1');
  const before = workspaceFiles(lab.workspace);
  refused(await lab.run(lab.up, env), /Shared folders require a local Docker socket/);
  noChanges(lab, before);
  assert.deepEqual(lab.calls().map(call => call.split(' ').slice(0, 2).join(' ')), ['context show', 'context inspect']);
});

test('19 both scripts report a moved lab and their commands remove only that lab', dockerTest, async t => {
  const old = fixture(t, twoRoles);
  const moved = fixture(t, twoRoles);
  passed(await old.run());
  const before = listings(old.label);
  const contextName = passed(docker(['context', 'show']));
  const expected = [
    ['ps -aq', 'rm -f -v'], ['network ls -q', 'network rm'], ['volume ls -q', 'volume rm'],
  ].map(([list, remove]) => 'docker --context ' + contextName + ' ' + list +
    ' --filter label=' + old.label + ' | while IFS= read -r object; do docker --context ' +
    contextName + ' ' + remove + ' "$object"; done');
  try {
    rmSync(moved.workspace, { recursive: true });
    renameSync(old.workspace, moved.workspace);
    const running = await moved.run(moved.up, { RV_B1_TRACE: 'yes' });
    const stopped = await moved.run(moved.down);
    let printed;
    for (const result of [running, stopped]) {
      const output = passed(result);
      for (const role of twoRoles.container_roles) assert.ok(output.includes(old.name(role)), output);
      assert.ok(output.includes('Original workspace: ' + old.workspace + ' (no longer exists on this computer).'), output);
      const commands = output.split('\n').filter(line => line.startsWith('docker --context '));
      assert.deepEqual(commands, expected);
      printed = commands;
    }
    const firstMutation = running.output.indexOf('Docker mutation begins');
    assert.ok(firstMutation > 0 && running.output.slice(0, firstMutation).includes(expected[2]));
    assert.equal(passed(docker(['ps', '-q', '--filter', 'label=' + old.label])), before[0]);
    assert.deepEqual(listings(old.label), before);
    passed(await moved.command('bash', ['-eo', 'pipefail', '-c', printed.join('\n')]));
    assert.deepEqual(listings(old.label), ['', '', '']);
    assert.deepEqual(listings(moved.label), ['', '', '']);
  } finally {
    // Old label cleanup still needs an entry point at the old path if any assertion fails.
    install(DOWN, old.workspace);
    if (!existsSync(moved.down)) install(DOWN, moved.workspace);
  }
});

test('20 a second stop reports the retained image from the image record', dockerTest, async t => {
  const lab = fixture(t, twoRoles);
  const details = passed(docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}, {{.Size}} bytes']));
  passed(await lab.run());
  passed(await lab.run(lab.down));
  assert.deepEqual(listings(lab.label), ['', '', '']);
  const output = passed(await lab.run(lab.down));
  assert.ok(output.includes('Image kept: ' + IMAGE + ' (' + details + ')'), output);
  assert.equal(readFileSync(join(lab.folder, 'lab-images.local'), 'utf8'), IMAGE_RECORD_HEADER + IMAGE + '\n');
});

test('down reports a recorded image that is absent locally', dockerTest, async t => {
  const lab = fixture(t);
  const record = join(lab.folder, 'lab-images.local');
  const missingDigest = 'rv-b1-absent.invalid/digest@sha256:' + '0'.repeat(64);
  const invalid = ['invalid image name', 'a'.repeat(256)];
  const contents = IMAGE_RECORD_HEADER + [ABSENT_IMAGE, ...invalid, missingDigest, ''].join('\n');
  writeFileSync(record, contents);
  const output = passed(await lab.run(lab.down));
  assert.ok(output.includes('Image is not on this machine: ' + ABSENT_IMAGE), output);
  assert.ok(output.includes('Image is not on this machine: ' + missingDigest), output);
  for (const name of invalid) {
    assert.ok(!output.includes(name), 'down reported an invalid image reference');
  }
  assert.equal(readFileSync(record, 'utf8'), contents);
});

test('start refuses an image record symlink and leaves its target unchanged', dockerTest, async t => {
  const lab = fixture(t);
  const record = join(lab.folder, 'lab-images.local');
  const target = join(lab.root, 'outside-record');
  writeFileSync(target, IMAGE_RECORD_HEADER + ABSENT_IMAGE + '\n');
  symlinkSync(target, record);
  const outsideBefore = readFileSync(target);
  const before = workspaceFiles(lab.workspace);
  const result = await lab.run();
  assert.deepEqual(readFileSync(target), outsideBefore);
  noChanges(lab, before);
  refused(result, /Cannot replace.*lab-images\.local/);
});

test('start refuses a foreign image record and leaves it unchanged', dockerTest, async t => {
  const lab = fixture(t);
  const record = join(lab.folder, 'lab-images.local');
  writeFileSync(record, 'unrelated contents\n' + IMAGE + '\n');
  const before = workspaceFiles(lab.workspace);
  const result = await lab.run();
  noChanges(lab, before);
  refused(result, /Cannot replace.*lab-images\.local/);
});

test('down ignores an image record without the recognised header', dockerTest, async t => {
  const lab = fixture(t);
  const record = join(lab.folder, 'lab-images.local');
  const contents = IMAGE + '\n';
  writeFileSync(record, contents);
  const output = passed(await lab.run(lab.down));
  assert.ok(!lab.calls().some(call => call.startsWith('image inspect ')), output);
  assert.match(output, /Image record is unrecognised: .*lab-images\.local/);
  assert.equal(readFileSync(record, 'utf8'), contents);
});

test('21 a setting containing a named secret value refuses before the plan', dockerTest, async t => {
  const name = 'RV_LAB_LICENSE';
  for (const [description, value] of [
    ['UUID', randomUUID()],
    ['seven ASCII characters', 'k7Zv2Qm'],
    ['four characters outside the basic multilingual plane', '🐇🦊🐀🦉'],
  ]) {
    await t.test(description, TEST_LIMIT, async child => {
      const lab = fixture(child, { secret_names: [name], container_commands: [COMMAND + ' # ' + value] });
      const before = workspaceFiles(lab.workspace);
      const result = await lab.run(lab.up, { [name]: value });
      assert.ok(!result.output.includes(value), 'the script exposed the secret');
      refused(result, /container_commands.*RV_LAB_LICENSE/);
      assert.ok(!result.output.includes('Docker target:'));
      noChanges(lab, before);
    });
  }
  await t.test('value in an image name', TEST_LIMIT, async child => {
    const value = randomUUID();
    const lab = fixture(child, { secret_names: [name], images: ['rv-b1-absent.invalid/' + value + ':local'] });
    const before = workspaceFiles(lab.workspace);
    const result = await lab.run(lab.up, { [name]: value });
    assert.ok(!result.output.includes(value), 'the script exposed the secret');
    refused(result, /images.*RV_LAB_LICENSE/);
    assert.ok(!existsSync(join(lab.folder, 'lab-images.local')));
    noChanges(lab, before);
  });
});

test('the start script disables inherited Bash verbose mode before reading the settings', TEST_LIMIT, async t => {
  const lab = fixture(t, {}, { requireDocker: false });
  const marker = 'b1-settings-comment-' + randomUUID();
  install(UP, lab.workspace, { image_policy: 'invalid' }, undefined, 'example', '# ' + marker + '\n');
  const result = await lab.run(lab.up, { SHELLOPTS: 'verbose' });
  assert.ok(!result.output.includes(marker), 'Bash echoed a comment from the settings');
  refused(result, /Image choice must be local or latest/);
  assert.deepEqual(lab.calls(), []);
});

test('a prepare argument containing a named secret value refuses before the plan', dockerTest, async t => {
  const name = 'RV_LAB_LICENSE';
  const value = randomUUID();
  const lab = fixture(t, { secret_names: [name] }, {
    prepare: 'prepare_command=(sh -c "true" "$RV_LAB_LICENSE")',
  });
  const before = workspaceFiles(lab.workspace);
  const result = await lab.run(lab.up, { [name]: value });
  assert.ok(!result.output.includes(value), 'the script exposed the secret');
  refused(result, /prepare_command.*RV_LAB_LICENSE/);
  assert.ok(!result.output.includes('Docker target:'));
  noChanges(lab, before);
});

test('22 a shared workspace folder is mounted read-only with recursion disabled', dockerTest, async t => {
  const lab = fixture(t, { workspace_shares: ['main=shared:/shared'] });
  const shared = join(lab.workspace, 'shared');
  mkdirSync(shared);
  writeFileSync(join(shared, 'keep'), 'shared contents\n');
  const before = workspaceFiles(shared);
  passed(await lab.run());
  const mount = container(lab).HostConfig.Mounts.find(entry => entry.Target === '/shared');
  assert.equal(mount.BindOptions?.NonRecursive, true);
  assert.equal(passed(docker(['exec', lab.name('main'), 'cat', '/shared/keep'])), 'shared contents');
  const write = docker(['exec', lab.name('main'), 'touch', '/shared/added']);
  assert.ifError(write.error);
  assert.equal(write.status, 1);
  assert.match(write.stderr, /Read-only file system/i);
  assert.deepEqual(workspaceFiles(shared), before);
});

test('start refuses a matching volume name without the lab label', dockerTest, async t => {
  const lab = fixture(t);
  const volume = lab.name('data');
  const filter = ['volume', 'ls', '-q', '--filter', 'label=' + HELPER_LABEL, '--filter', 'name=^' + volume + '$'];
  lab.onCleanup(() => {
    if (passed(docker(filter)) === volume) passed(docker(['volume', 'rm', volume]));
    assert.equal(passed(docker(filter)), '');
  });
  assert.equal(passed(docker(['volume', 'create', '--label', HELPER_LABEL, volume])), volume);
  const volumeBefore = inspect(['volume', 'inspect', volume]);
  const before = workspaceFiles(lab.workspace);
  refused(await lab.run(), /already exists without the lab's label/);
  noChanges(lab, before);
  assert.deepEqual(inspect(['volume', 'inspect', volume]), volumeBefore);
});

test('start fails without mounting or removing a foreign volume created after preflight', dockerTest, async t => {
  const lab = fixture(t);
  const volume = lab.name('data');
  const filter = ['volume', 'ls', '-q', '--filter', 'label=' + HELPER_LABEL, '--filter', 'name=^' + volume + '$'];
  let writer;
  lab.onCleanup(() => {
    if (writer) removeHelper(writer);
    if (passed(docker(filter)) === volume) passed(docker(['volume', 'rm', volume]));
    assert.equal(passed(docker(filter)), '');
  });
  const starting = lab.start(lab.up, { RV_B1_GATE: 'volume create', RV_B1_RACE_VOLUME: 'yes' });
  await waitFor(() => passed(docker(filter)) === volume, 'the recorder did not create the foreign volume');
  writer = helper(lab, ['--network', 'none', '--mount', 'type=volume,source=' + volume + ',target=/test-data']);
  const contents = randomUUID();
  passed(docker(['exec', writer, 'sh', '-c', 'printf "%s\\n" "$1" > /test-data/keep', 'sh', contents]));
  lab.release();
  const result = await starting.done;
  assert.equal(passed(docker(filter)), volume);
  assert.equal(passed(docker(['exec', writer, 'cat', '/test-data/keep'])), contents);
  assert.deepEqual(lab.calls().filter(call => call.startsWith('run ')), [], 'the lab tried to mount the foreign volume');
  assert.equal(listings(lab.label)[0], '');
  refused(result, /does not carry the lab's label/);
  assert.match(result.output, /Failed step: create volume/);
});

test('down removes the anonymous volume of a lab container', dockerTest, async t => {
  const lab = fixture(t, { images: [VOLUME_IMAGE], named_volumes: [] });
  assert.equal(passed(docker(['image', 'ls', '-q', '--filter', 'reference=' + VOLUME_IMAGE])), '');
  const baseImage = imageId();
  let volume;
  const volumeList = () => passed(docker(['volume', 'ls', '-q', '--filter', 'name=^' + volume + '$']));
  lab.onCleanup(() => {
    try {
      if (volume && volumeList() === volume) passed(docker(['volume', 'rm', volume]));
      if (volume) assert.equal(volumeList(), '');
    } finally {
      removeTestImage(VOLUME_IMAGE);
    }
  });
  const build = docker([
    'build', '--pull=false', '--network=none', '--memory=64m', '--memory-swap=64m',
    '--label', HELPER_LABEL, '--tag', VOLUME_IMAGE, '-',
  ], {
    env: { DOCKER_BUILDKIT: '0' }, timeout: PROCESS_MS,
    input: `FROM ${baseImage}\nVOLUME /anon\n`,
  });
  const buildOutput = build.output + build.stderr;
  const noBuilder = /no (?:compatible )?builder (?:is )?(?:available|found)/i.test(buildOutput) ||
    /\bbuilder (?:is )?(?:unavailable|disabled|not (?:available|supported|implemented)|no longer supported)\b/i.test(buildOutput) ||
    /cannot be used with the legacy builder/i.test(buildOutput);
  if (build.status && noBuilder) {
    t.skip('not run: the Docker daemon has no builder for this test image');
    return;
  }
  passed(build);
  passed(await lab.run());
  volume = container(lab).Mounts.find(mount => mount.Destination === '/anon')?.Name;
  assert.match(volume, /^[a-f0-9]+$/);
  assert.equal(volumeList(), volume);
  passed(await lab.run(lab.down));
  assert.equal(volumeList(), '');
});

test('TERM during network disconnect stops all lab containers', dockerTest, async t => {
  const lab = fixture(t, { ...twoRoles, network_mode: 'prepare' });
  const starting = lab.start(lab.up, { RV_B1_GATE: 'network disconnect' });
  await waitFor(() => lab.calls().some(call => call.startsWith('network disconnect ')), 'start did not reach disconnect');
  const began = performance.now();
  starting.signal('SIGTERM');
  const result = await starting.done;
  assert.ifError(result.error);
  assert.equal(result.status, 143, result.output);
  assert.ok(performance.now() - began < 5000, 'signal cleanup exceeded the runner grace period');
  assert.ok(!result.output.includes('my $pid = fork'), result.output);
  for (const role of twoRoles.container_roles) assert.equal(container(lab, role).State.Running, false);
  assert.ok(!existsSync(lab.lock));
});

const ptyProgram = [
  'import os, pty, subprocess, sys',
  'master, slave = pty.openpty()',
  'child = subprocess.Popen([sys.argv[1]], stdin=slave)',
  'os.close(slave)',
  'os.write(master, (sys.argv[2] + "\\n").encode() if len(sys.argv) > 2 else b"\\x04")',
  'status = child.wait()',
  'os.close(master)',
  'sys.exit(status)',
].join('\n');

const shellPtyTest = {
  ...dockerTest,
  skip: dockerTest.skip || (run('python3', ['-c', 'import pty']).status !== 0 && 'not run: Python pty is unavailable'),
};

function shellInPty(lab, script, ...input) {
  return lab.command('python3', ['-c', ptyProgram, script, ...input]);
}

test('T.1a shell.sh opens the running default container in a pseudo-terminal', shellPtyTest, async t => {
  const lab = fixture(t);
  passed(await lab.run());
  const hostname = container(lab).Config.Hostname;
  const output = passed(await shellInPty(lab, lab.shell(), 'hostname; exit'));
  assert.ok(output.split(/\r?\n/).includes(hostname), output);
});

test('T.1b typing hostname through the lesson terminal reaches the baseline lab container', shellPtyTest, async t => {
  const lab = fixture(t, { named_volumes: [] });
  const ws = lab.workspace;
  const pinScript = path => ({ script: relative(ws, path), sha256: createHash('sha256').update(readFileSync(path)).digest('hex') });
  const entry = { cost: 'none', timeout: 30, up: pinScript(lab.up), down: pinScript(lab.down), shell: pinScript(lab.shell()) };
  writeFileSync(join(ws, 'labs/labs.json'), JSON.stringify({ version: 1, labs: { example: entry } }));
  const pin = labPin('example', readLabs(ws).labs.example);
  mkdirSync(join(ws, 'lessons'));
  const lesson = '0001-lab';
  writeFileSync(join(ws, 'lessons', `${lesson}.html`), `<section data-block="lab" data-lab="example"><data class="lab-pin" value="${pin}"></data></section>\n`);
  passed(await lab.run());
  const hostname = container(lab).Config.Hostname;

  const token = randomUUID().replaceAll('-', '').repeat(2);
  const env = testEnv({ HOME: process.env.HOME });
  const { server, killShell } = createServer(ws, { terminal: true, openToken: token, env, shell: ['/bin/sh', '-i'] });
  try {
    const signal = AbortSignal.timeout(CALL_MS);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const open = await fetch(`${origin}/labs/open?t=${token}`, { redirect: 'manual', signal });
    assert.equal(open.status, 303);
    const cookie = open.headers.get('set-cookie').split(';')[0];
    const stream = await fetch(`${origin}/term/stream?lesson=${lesson}`, { signal, headers: { Cookie: cookie } });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    let next = await reader.read();
    assert.equal(next.done, false, 'the shell produced a prompt');
    const input = await fetch(`${origin}/term/input?lesson=${lesson}`, {
      method: 'POST', signal, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: 'hostname; exit\r' }),
    });
    assert.equal(input.status, 200);
    let output = '';
    while (!next.done) {
      output += Buffer.from(next.value).toString();
      assert.ok(output.length <= MAX_OUTPUT, 'terminal output exceeded the capture limit');
      next = await reader.read();
    }
    assert.ok(output.split(/\r?\n/).includes(hostname), JSON.stringify(output.slice(-600)));
  } finally {
    killShell();
    server.closeAllConnections();
    server.close();
  }
});

test('T.1a shell.sh explains how to start the absent lab', shellPtyTest, async t => {
  const lab = fixture(t, {}, { id: 'shell-test' });
  assert.deepEqual(listings(lab.label), ['', '', '']);
  const result = await shellInPty(lab, lab.shell());
  assert.deepEqual(listings(lab.label), ['', '', '']);
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.output.trimEnd(), "The lab is not started. Start it with the Run button of the lab on the lesson's page (`teach serve --labs`), or run `labs/shell-test/up.sh` from the course's folder.");
});

test('T.1a shell.sh opens the configured role', shellPtyTest, async t => {
  const role = 'client';
  const lab = fixture(t, { container_roles: [role], named_volumes: [] });
  passed(await lab.run());
  const hostname = container(lab, role).Config.Hostname;
  const output = passed(await shellInPty(lab, lab.shell(role), 'hostname; exit'));
  assert.ok(output.split(/\r?\n/).includes(hostname), output);
});

test('T.1a shell.sh refuses non-terminal input without attempting docker exec', dockerTest, async t => {
  const lab = fixture(t);
  passed(await lab.run());
  const top = () => passed(docker(['top', lab.name('main'), '-eo', 'pid,args']));
  const before = top();
  const calls = lab.calls().length;
  const result = await lab.run(lab.shell());
  assert.equal(top(), before);
  assert.deepEqual(lab.calls().slice(calls).filter(call => call.startsWith('exec ')), []);
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.output, 'Input is not a terminal.\n');
});

test('an offline start saves the learner answer before a failing check and does not ask again', dockerTest, async t => {
  if (run('python3', ['-c', 'import pty']).error?.code === 'ENOENT') {
    t.skip('not run: python3 is absent');
    return;
  }
  const lab = fixture(t, { images: [ABSENT_IMAGE], image_policy: 'latest' });
  const terminal = ['-c', ptyProgram, lab.up];
  const imageCheck = /Image is not available locally/;
  const prompt = /\[local\/latest, default: local\]/;
  const choice = join(lab.folder, 'image-choice.local');
  const before = workspaceFiles(lab.workspace);
  const eof = await lab.command('python3', terminal);
  refused(eof, imageCheck);
  assert.ok(eof.output.includes('docker pull ' + ABSENT_IMAGE), eof.output);
  assert.match(eof.output, /Image choice: latest \(from the lesson's setting\)/);
  noChanges(lab, before);

  const first = await lab.command('python3', [...terminal, 'local']);
  refused(first, imageCheck);
  const plan = first.output.indexOf('Docker target:');
  assert.ok(plan > 0, first.output);
  assert.match(first.output.slice(0, plan), prompt);
  assert.match(first.output.slice(0, plan), /neither choice pulls an image/);
  assert.match(first.output.slice(plan), /neither choice pulls an image/);
  assert.match(first.output.slice(plan), /Image choice: local \(from your file /);
  assert.equal(readFileSync(choice, 'utf8'), 'local\n');

  const after = workspaceFiles(lab.workspace);
  const second = await lab.command('python3', [...terminal, 'latest']);
  refused(second, imageCheck);
  assert.doesNotMatch(second.output, /Use the image already on this computer/);
  assert.match(second.output, /Image choice: local \(from your file /);
  noChanges(lab, after);
});

test('an invalid terminal answer does not refer to a choice file or create it', TEST_LIMIT, async t => {
  if (run('python3', ['-c', 'import pty']).error?.code === 'ENOENT') {
    t.skip('not run: python3 is absent');
    return;
  }
  // Stay offline if a regression skips the question.
  const lab = fixture(t, { images: [ABSENT_IMAGE] }, { requireDocker: false });
  const before = workspaceFiles(lab.workspace);
  const result = await lab.command('python3', ['-c', ptyProgram, lab.up, 'other']);
  refused(result, /Image choice must be local or latest/);
  assert.ok(!result.output.includes('image-choice.local'));
  assert.deepEqual(workspaceFiles(lab.workspace), before);
  assert.deepEqual(lab.calls(), []);
});

test('invalid installation paths and a mismatched lab id refuse before Docker', TEST_LIMIT, async t => {
  const lab = fixture(t, {}, { requireDocker: false });
  for (const script of [UP, DOWN]) {
    for (const path of [install(script, lab.workspace, {}, undefined, 'Bad'), realpathSync(script)]) {
      const before = workspaceFiles(lab.workspace);
      refused(await lab.run(path), /labs\/<lab id>\//);
      assert.deepEqual(workspaceFiles(lab.workspace), before);
    }
  }
  const up = install(UP, lab.workspace, { lab_id: 'different' });
  const before = workspaceFiles(lab.workspace);
  refused(await lab.run(up), /lab id setting must match/);
  assert.deepEqual(workspaceFiles(lab.workspace), before);
  assert.deepEqual(lab.calls(), []);
});

test('a shared folder reached by parent traversal refuses before Docker', TEST_LIMIT, async t => {
  const lab = fixture(t, { workspace_shares: ['main=../outside:/shared'] }, { requireDocker: false });
  const outside = outsideShare(lab);
  const before = workspaceFiles(lab.workspace);
  const outsideBefore = workspaceFiles(outside);
  refused(await lab.run(), /Shared folder is outside the workspace/);
  assert.deepEqual(workspaceFiles(lab.workspace), before);
  assert.deepEqual(workspaceFiles(outside), outsideBefore);
  assert.deepEqual(lab.calls(), []);
});

test('invalid settings refuse before Docker without altering the workspace', TEST_LIMIT, async t => {
  const cases = [
    ['empty lists', /same non-zero number/, { container_roles: [], images: [], container_commands: [] }],
    ['mismatched lists', /same non-zero number/, { images: [IMAGE, IMAGE] }],
    ['unequal index lists of the same length', /matching indices/, { images: [, IMAGE] }],
    ['matching sparse index lists', /indices must be consecutive/,
      { container_roles: [, 'main'], images: [, IMAGE], container_commands: [, COMMAND] }],
    ['invalid role', /Invalid container role/, { container_roles: ['Bad'] }],
    ['duplicate roles', /must be distinct/, { ...twoRoles, container_roles: ['main', 'main'] }],
    ['unknown port role', /must name a role/, { network_mode: 'run', host_ports: ['other=1:2'] }],
    ['unknown share role', /must name a role/, { workspace_shares: ['other=.:/share'] }],
    ['unknown volume role', /must name a role/, { named_volumes: ['other=data:/data'] }],
    ['malformed port', /Set ports as/, { network_mode: 'run', host_ports: ['main=1'] }],
    ['zero host port', /Host port must be/, { network_mode: 'run', host_ports: ['main=0:2'] }],
    ['oversize container port', /Container port must be/, { network_mode: 'run', host_ports: ['main=1:65536'] }],
    ['duplicate host port across roles', /Host ports must be distinct/,
      { ...twoRoles, network_mode: 'run', host_ports: ['main=1234:80', 'client=01234:8080'] }],
    ['duplicate share and volume target', /Mount paths must be distinct/,
      { workspace_shares: ['main=.:/nested/../lab-data/'] }],
    ['non-integer memory', /Memory must be a whole number/, { memory_mib: '1.5' }],
    ['oversize disk value', /Disk space must be a whole number/, { disk_mib: '18446744073709551617' }],
    ['overflowing prepare alarm', /Prepare time limit must be/, { prepare_seconds: '4294967296' }],
    ['prepare limit above runner maximum', /Prepare time limit must be/, { prepare_seconds: '7201' }],
    ['pull limit above runner maximum', /Pull time limit must be/, { pull_seconds: '7201' }],
    ['zero process limit', /Process limit must be/, { pids_limit: '0' }],
    ['non-integer process limit', /Process limit must be/, { pids_limit: '1.5' }],
    ['process limit above maximum', /Process limit must be/, { pids_limit: '32769' }],
    ['relative share target', /needs an absolute container path/, { workspace_shares: ['main=.:relative'] }],
    ['comma in share target', /Invalid container path/, { workspace_shares: ['main=.:/with,comma'] }],
    ['relative volume target', /needs an absolute container path/, { named_volumes: ['main=data:relative'] }],
    ['quote in volume target', /Invalid container path/, { named_volumes: ['main=data:/with"quote'] }],
    ['newline in volume target', /Invalid container path/, { named_volumes: ['main=data:/with\nnewline'] }],
  ];
  for (const [name, message, settings] of cases) {
    await t.test(name, TEST_LIMIT, async child => {
      const lab = fixture(child, settings, { requireDocker: false });
      const before = workspaceFiles(lab.workspace);
      refused(await lab.run(), message);
      assert.deepEqual(workspaceFiles(lab.workspace), before);
      assert.deepEqual(lab.calls(), []);
    });
  }
});

test('NAME=value is refused before Docker without printing the supplied value', TEST_LIMIT, async t => {
  const value = randomUUID();
  const lab = fixture(t, { secret_names: ['LAB_LICENSE=' + value] }, { requireDocker: false });
  const before = workspaceFiles(lab.workspace);
  const result = await lab.run();
  assert.ok(!result.output.includes(value), 'the script exposed the malformed entry value');
  refused(result, /Invalid secret name/);
  assert.deepEqual(workspaceFiles(lab.workspace), before);
  assert.deepEqual(lab.calls(), []);
});

test('invalid image choices refuse before Docker and leave the choice file untouched', TEST_LIMIT, async t => {
  const cases = [
    ['unknown setting', undefined, 'other'], ['unknown file choice', 'other', 'local'],
    ['file with an extra newline', 'local\n\n', 'local'], ['file with a NUL', 'local\0', 'local'],
  ];
  for (const [name, choice, image_policy] of cases) {
    await t.test(name, TEST_LIMIT, async child => {
      const lab = fixture(child, { image_policy }, { choice, requireDocker: false });
      const before = workspaceFiles(lab.workspace);
      refused(await lab.run(), /Image choice must be local or latest/);
      assert.deepEqual(workspaceFiles(lab.workspace), before);
      assert.deepEqual(lab.calls(), []);
    });
  }
});
