import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { posixCksum, testEnv } from './helpers.mjs';

const BASELINE = new URL('../skills/research-teach/baseline/kind/', import.meta.url);
const IMAGE = 'kindest/node:v1.36.1@sha256:3489c7674813ba5d8b1a9977baea8a6e553784dab7b84759d1014dbd78f7ebd5';
const ABSENT_IMAGE = 'rv-k1-absent.invalid/node:local@sha256:' + '0'.repeat(64);
const LABEL_KEY = 'research-vault.lab';
const KIND_LABEL = 'io.x-k8s.kind.cluster';
const ADMIN_CONFIG = '/etc/kubernetes/admin.conf';
const MEMORY_MIB = 3072;
const CALL_MS = 10000;
const SCRIPT_MS = 90000;
const MAX_OUTPUT = 65536;
const TEST_LIMIT = { timeout: 180000 };
const MAKE_CALL = /^(?:kind create|docker (?:network create|pull|run)) /m;

const dockerEnv = {
  HOME: process.env.HOME,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG,
  DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
  DOCKER_HOST: process.env.DOCKER_HOST,
  DOCKER_TLS_VERIFY: process.env.DOCKER_TLS_VERIFY,
  DOCKER_CERT_PATH: process.env.DOCKER_CERT_PATH,
  KIND_EXPERIMENTAL_PROVIDER: 'docker',
};

function run(command, args, { env, ...options } = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8', timeout: CALL_MS, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT,
    ...options, env: testEnv({ ...dockerEnv, ...env }),
  });
}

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
  assert.notEqual(result.status, null, output(result));
  assert.notEqual(result.status, 0, output(result));
  assert.match(output(result), message);
}

const toolPath = name => run('sh', ['-c', 'command -v "$1"', 'sh', name]).stdout.trim();
const dockerPath = toolPath('docker');
const kindPath = toolPath('kind');
// A lab script runs with the fixture's HOME, where a Docker context kept in this
// process's HOME does not exist: give every call that context's address.
if (!dockerEnv.DOCKER_HOST && dockerPath.startsWith('/')) {
  const host = run(dockerPath, ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (host.status === 0 && host.stdout.trim()) dockerEnv.DOCKER_HOST = host.stdout.trim();
}
const docker = args => run(dockerPath, args);
const daemonReady = dockerPath.startsWith('/') && docker(['info', '--format', '{{.Name}}']).status === 0;
const kindReady = kindPath.startsWith('/') && run(kindPath, ['version']).status === 0;
const clusterTest = {
  ...TEST_LIMIT,
  skip: !daemonReady ? 'not run: Docker does not answer on this machine' :
    !kindReady ? 'not run: kind is unavailable' :
      docker(['image', 'inspect', IMAGE]).status !== 0 && 'not run: the pinned kind node image is not on this machine',
};
const ptyTest = {
  ...clusterTest,
  skip: clusterTest.skip || (run('python3', ['-I', '-c', 'import pty']).status !== 0 && 'not run: Python pty is unavailable'),
};

// Block pulls from either up.sh or kind itself. Real creates only use the
// test's network and the pinned local image.
const recorder = [
  '#!/usr/bin/env bash',
  'tool=${0##*/}',
  'docker_context=()',
  'if [[ $tool == docker && $1 == --context ]]; then docker_context=("$1" "$2"); shift 2; fi',
  'if [[ $(wc -c < "$RV_K1_CALLS") -lt 65000 ]]; then',
  '  printf "%s %.512s\\n" "$tool" "$*" >> "$RV_K1_CALLS"',
  'fi',
  'case "$tool $1 $2" in',
  '  "docker pull "*|"docker image pull")',
  '    if [[ $RV_K1_MODE == pull && $2 == "$RV_K1_IMAGE" ]]; then',
  '      printf "simulated pull completed\\n"; : > "$RV_K1_PULLED"; exit 0',
  '    fi',
  '    printf "Unexpected pull blocked\\n" >&2; exit 99 ;;',
  '  "docker image inspect")',
  '    if [[ $RV_K1_MODE == pull && ! -e $RV_K1_PULLED ]]; then',
  '      printf "Error response from daemon: No such image: %s\\n" "$RV_K1_IMAGE" >&2; exit 1',
  '    fi ;;',
  '  "docker network create")',
  '    printf "First Docker mutation: network create\\n" >&2',
  '    [[ ${@: -1} == "$RV_K1_NAME-net" ]] || exit 99 ;;',
  '  "docker run "*) set -- run --pull=never "${@:2}" ;;',
  '  "kind create cluster")',
  '    [[ " $* " == *" --name $RV_K1_NAME "* && " $* " == *" --image $RV_K1_IMAGE "* ]] || exit 99',
  '    [[ $KIND_EXPERIMENTAL_DOCKER_NETWORK == "$RV_K1_NAME-net" ]] || exit 99',
  '    "$RV_K1_DOCKER" image inspect "$RV_K1_IMAGE" >/dev/null || exit 99',
  '    if [[ $RV_K1_MODE == fail ]]; then',
  '      printf "partial kubeconfig\\n" > "$RV_K1_KUBECONFIG"; exit 42',
  '    fi',
  '    if [[ $RV_K1_MODE == signal ]]; then',
  '      printf "partial kubeconfig\\n" > "$RV_K1_KUBECONFIG"',
  '      : > "$RV_K1_ENTERED"; exec sleep 30',
  '    fi',
  '    if [[ $RV_K1_MODE == pull ]]; then exit 42; fi ;;',
  '  "kind delete cluster")',
  '    [[ $* == *" --name $RV_K1_NAME" || $* == *" --name $RV_K1_NAME "* ]] || exit 99 ;;',
  'esac',
  'if [[ $tool == kind ]]; then exec "$RV_K1_KIND" "$@"; fi',
  'exec "$RV_K1_DOCKER" "${docker_context[@]}" "$@"',
  '',
].join('\n');

function install(workspace, id, script, settings) {
  const source = new URL(script + '.sh', BASELINE);
  const path = join(workspace, 'labs', id, script + '.sh');
  const sourceText = readFileSync(source, 'utf8');
  const block = /^# Settings\.\n[^]*?^# End settings\.$/m;
  assert.match(sourceText, block);
  const assignments = Object.entries({ lab_id: id, ...settings }).map(([key, value]) => key + "='" + value + "'");
  writeFileSync(path, sourceText.replace(block, () => assignments.join('\n')), { mode: statSync(source).mode & 0o777 });
  return path;
}

function inspect(args) {
  return JSON.parse(passed(docker([...args, '--format', '{{json .}}'])));
}

function snapshot(folder) {
  return readdirSync(folder).sort().map(file => [file, readFileSync(join(folder, file))]);
}

function signalGroup(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function startScript(path, env) {
  const child = spawn('bash', ['-c', 'exec "$1" 2>&1', 'bash', path], {
    detached: true, env: testEnv({ ...dockerEnv, ...env }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = [];
  let size = 0;
  let error;
  const capture = chunk => {
    chunks.push(chunk.subarray(0, Math.max(0, MAX_OUTPUT - size)));
    size += chunk.length;
    if (size > MAX_OUTPUT) {
      error = new Error('script output exceeded its capture limit');
      signalGroup(child, 'SIGKILL');
    }
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  child.on('error', cause => { error = cause; });
  const timer = setTimeout(() => {
    error = new Error('script exceeded its time limit');
    signalGroup(child, 'SIGKILL');
  }, SCRIPT_MS);
  const done = new Promise(resolve => child.once('close', status => {
    clearTimeout(timer);
    resolve({ status, error, stdout: Buffer.concat(chunks).toString() });
  }));
  return { done, signal: signal => signalGroup(child, signal) };
}

function fixture(t, settings = {}, { id = 'rv-k1-test', withoutKind = false } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'rv-baseline-kind-'));
  let workspace = join(root, 'workspace');
  let checksum = posixCksum(workspace);
  // A 40-character id exercises the name limit only with a long enough CRC.
  while (id.length === 40 && String(checksum).length < 10) {
    workspace += '-long';
    checksum = posixCksum(workspace);
  }
  const folder = join(workspace, 'labs', id);
  const home = join(root, 'home');
  const tools = join(root, 'tools');
  const log = join(root, 'calls');
  const entered = join(root, 'entered');
  const kubeconfig = join(folder, 'kubeconfig.local');
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(home, '.kube'), { recursive: true });
  mkdirSync(tools);
  writeFileSync(log, '');
  const name = id + '-' + checksum;
  const net = name + '-net';
  const label = LABEL_KEY + '=' + name;
  const node = name + '-control-plane';
  const up = install(workspace, id, 'up', { node_image: IMAGE, image_policy: 'local', pull_seconds: 10,
    memory_mib: MEMORY_MIB, wait_seconds: 60, ...settings });
  const down = install(workspace, id, 'down');
  const shell = install(workspace, id, 'shell');
  writeFileSync(join(tools, 'docker'), recorder, { mode: 0o755 });
  if (withoutKind) {
    for (const tool of ['bash', 'cksum', 'perl', 'rm', 'wc']) symlinkSync(toolPath(tool), join(tools, tool));
  } else {
    writeFileSync(join(tools, 'kind'), recorder, { mode: 0o755 });
  }
  const normalPath = tools + ':' + process.env.PATH;
  const env = {
    HOME: home, PATH: withoutKind ? tools : normalPath, RV_K1_CALLS: log,
    RV_K1_DOCKER: dockerPath, RV_K1_KIND: kindPath, RV_K1_IMAGE: IMAGE, RV_K1_NAME: name,
    RV_K1_PULLED: join(root, 'pulled'), RV_K1_ENTERED: entered, RV_K1_KUBECONFIG: kubeconfig,
  };
  const calls = () => readFileSync(log, 'utf8').trimEnd();
  const netList = filter => passed(docker(['network', 'ls', '-q', '--filter', filter]));
  const clusterList = () => passed(docker(['ps', '-aq', '--filter', 'label=' + KIND_LABEL + '=' + name]));
  const listings = () => [clusterList(), netList('name=^' + net + '$'), netList('label=' + label)];
  assert.deepEqual(daemonReady ? listings() : ['', '', ''], ['', '', ''], 'fixture names must be unused');
  const ownedNetworks = [];
  t.after(async context => {
    try {
      const result = kindReady && daemonReady
        ? await startScript(down, { ...env, PATH: normalPath }).done
        : undefined;
      if (daemonReady) {
        for (const id of ownedNetworks) {
          if (netList('id=' + id)) passed(docker(['network', 'rm', id]));
        }
        const [cluster, named, labelled] = listings();
        context.diagnostic(name + ' remaining by cluster name, network name and lab label: ' +
          [cluster, named, labelled].map(value => value || 'none').join(', '));
        // The fixture reserves unused names. Recover those objects even if a
        // temporarily mutated down.sh left one behind.
        if (cluster) passed(run(kindPath, ['delete', 'cluster', '--name', name, '--kubeconfig', kubeconfig], { env }));
        const remaining = [named, labelled].flatMap(list => list.split('\n').filter(Boolean));
        for (const id of new Set(remaining)) {
          if (netList('id=' + id)) passed(docker(['network', 'rm', id]));
        }
        assert.deepEqual(listings(), ['', '', '']);
      }
      if (result) passed(result);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { id, folder, home, name, net, label, node, up, down, shell, kubeconfig, env, calls, listings, entered,
    run: (path = up, extra = {}) => startScript(path, { ...env, ...extra }).done,
    start: extra => startScript(up, { ...env, ...extra }),
    addNetwork: (network, networkLabel) => {
      const id = passed(docker(['network', 'create', '--label', networkLabel, network]));
      ownedNetworks.push(id);
      return id;
    },
  };
}

function noChanges(lab, before) {
  assert.doesNotMatch(lab.calls(), MAKE_CALL);
  assert.deepEqual(snapshot(lab.folder), before);
  if (daemonReady) assert.deepEqual(lab.listings(), ['', '', '']);
}

let cleanRunning;
after(t => cleanRunning?.(t));

let running;
function runningLab() {
  running ??= (async () => {
    const lab = fixture({ after: cleanup => { cleanRunning = cleanup; } });
    lab.startOutput = passed(await lab.run());
    return lab;
  })();
  return running;
}

test('up starts a Ready kind node on only the labelled lab network', clusterTest, async () => {
  const lab = await runningLab();
  const node = inspect(['container', 'inspect', lab.node]);
  assert.equal(node.Config.Labels[KIND_LABEL], lab.name);
  assert.deepEqual(Object.keys(node.NetworkSettings.Networks), [lab.net]);
  assert.equal(inspect(['network', 'inspect', lab.net]).Labels[LABEL_KEY], lab.name);
  const nodes = JSON.parse(passed(docker(['exec', lab.node, 'kubectl', '--kubeconfig', ADMIN_CONFIG, 'get', 'nodes', '-o', 'json'])));
  assert.deepEqual(nodes.items.map(item => item.metadata.name), [lab.node]);
  assert.equal(nodes.items[0].status.conditions.find(condition => condition.type === 'Ready').status, 'True');
});

test('start, failed start and stop preserve the HOME kubeconfig bytes', clusterTest, async t => {
  const lab = fixture(t);
  const homeConfig = join(lab.home, '.kube', 'config');
  const entry = 'kind-' + lab.name;
  const contents = Buffer.from([
    'apiVersion: v1', 'kind: Config', 'clusters:', '- name: ' + entry,
    '  cluster:', '    server: https://127.0.0.1:1', 'contexts: []', 'users: []', '',
  ].join('\n'));
  writeFileSync(homeConfig, contents);
  passed(await lab.run());
  assert.deepEqual(readFileSync(homeConfig), contents);
  assert.match(readFileSync(lab.kubeconfig, 'utf8'), new RegExp(entry));
  passed(await lab.run(lab.down));
  assert.deepEqual(readFileSync(homeConfig), contents);
  for (const call of lab.calls().split('\n').filter(call => call.startsWith('kind '))) {
    assert.ok(call.endsWith(' --kubeconfig ' + lab.kubeconfig), call);
  }
  const callsBefore = lab.calls();
  refused(await lab.run(lab.up, { RV_K1_MODE: 'fail' }), /Failed step: create the kind cluster/);
  const failedCalls = lab.calls().slice(callsBefore.length).split('\n');
  assert.ok(failedCalls.some(call => call.startsWith('kind create cluster ')), failedCalls.join('\n'));
  assert.ok(failedCalls.includes(`kind delete cluster --name ${lab.name} --kubeconfig ${lab.kubeconfig}`),
    failedCalls.join('\n'));
  assert.deepEqual(readFileSync(homeConfig), contents);
});

test('the running node has the configured memory and swap limits', clusterTest, async () => {
  const lab = await runningLab();
  const config = inspect(['container', 'inspect', lab.node]).HostConfig;
  assert.equal(config.Memory, MEMORY_MIB * 1024 * 1024);
  assert.equal(config.MemorySwap, config.Memory);
});

test('up prints the cluster plan before its first mutation', clusterTest, async () => {
  const lab = await runningLab();
  const firstMutation = lab.startOutput.indexOf('First Docker mutation: network create');
  assert.ok(firstMutation > 0, lab.startOutput);
  const plan = lab.startOutput.slice(0, firstMutation);
  assert.match(plan, /privileged Docker container/);
  assert.match(plan, /node and its shell as root on this machine/);
  assert.match(plan, /no process limit/);
  const lines = plan.split('\n');
  for (const line of [`Cluster: ${lab.name}`, `Node container: ${lab.node}`,
    `Network: ${lab.net}`, `Kubeconfig file: ${lab.kubeconfig}`, `Node image: ${IMAGE}`]) {
    assert.ok(lines.includes(line), 'Missing plan line: ' + line);
  }
  assert.match(lab.calls(), /^docker network create /m);
  assert.match(lab.calls(), /^kind create cluster /m);
});

test('up refuses a missing kind without creating a network', TEST_LIMIT, async t => {
  const lab = fixture(t, {}, { withoutKind: true });
  const before = snapshot(lab.folder);
  const result = await lab.run();
  noChanges(lab, before);
  refused(result, /kind is not on the PATH/);
});

test('up refuses a lab name longer than 49 characters before creating anything', TEST_LIMIT, async t => {
  const lab = fixture(t, {}, { id: 'rv-k1-test-' + 'a'.repeat(29) });
  assert.ok(lab.name.length > 49, lab.name);
  const before = snapshot(lab.folder);
  const result = await lab.run();
  noChanges(lab, before);
  refused(result, /lab name must be at most 49 characters/);
});

test('up refuses 4 MiB of memory before creating anything', TEST_LIMIT, async t => {
  const lab = fixture(t, { memory_mib: 4 });
  const before = snapshot(lab.folder);
  const result = await lab.run();
  noChanges(lab, before);
  refused(result, /Memory must be a whole number from 6 to 999999999 MiB/);
});

test('local policy reports the pull command for an absent image without creating anything', clusterTest, async t => {
  const lab = fixture(t, { node_image: ABSENT_IMAGE });
  const before = snapshot(lab.folder);
  const result = await lab.run();
  noChanges(lab, before);
  refused(result, /Image is not available locally/);
  assert.ok(output(result).includes('docker pull ' + ABSENT_IMAGE), output(result));
});

test('a second up names the stop script and leaves the running node unchanged', clusterTest, async () => {
  const lab = await runningLab();
  const before = inspect(['container', 'inspect', lab.node]).Id;
  const beforeFiles = snapshot(lab.folder);
  const callsBefore = lab.calls();
  const result = await lab.run();
  assert.doesNotMatch(lab.calls().slice(callsBefore.length), MAKE_CALL);
  assert.equal(inspect(['container', 'inspect', lab.node]).Id, before);
  assert.deepEqual(snapshot(lab.folder), beforeFiles);
  refused(result, /Run the lab's down script first/);
});

const ptyProgram = [
  'import os, pty, subprocess, sys',
  'master, slave = pty.openpty()',
  'child = subprocess.Popen([sys.argv[1]], stdin=slave)',
  'os.close(slave)',
  'os.write(master, (sys.argv[2] + "\\n").encode() if len(sys.argv) > 2 else b"\\x04")',
  'try:',
  '    status = child.wait(timeout=7)',
  'finally:',
  '    os.close(master)',
  '    if child.poll() is None: child.kill()',
  'sys.exit(status)',
].join('\n');

function shellInPty(lab, ...input) {
  return run('python3', ['-I', '-c', ptyProgram, lab.shell, ...input], { env: lab.env });
}

test('shell runs kubectl in a pseudo-terminal with the node admin kubeconfig', ptyTest, async () => {
  const lab = await runningLab();
  const result = shellInPty(lab, 'kubectl get nodes; exit');
  assert.match(passed(result), new RegExp('^' + lab.node + '\\s+Ready\\b', 'm'));
  assert.ok(lab.calls().includes('docker exec -it --env KUBECONFIG=' + ADMIN_CONFIG + ' ' + lab.node + ' bash'));
});

test('shell reports how to start an absent lab without opening a container shell', ptyTest, t => {
  const lab = fixture(t);
  const before = snapshot(lab.folder);
  const result = shellInPty(lab);
  noChanges(lab, before);
  assert.doesNotMatch(lab.calls(), /^docker exec /m);
  assert.ifError(result.error);
  assert.equal(result.status, 1, output(result));
  const expected = "The lab is not started. Start it with the Run button of the lab on the lesson's page";
  assert.ok(output(result).startsWith(expected), output(result));
  assert.ok(output(result).includes('labs/' + lab.id + '/up.sh'), output(result));
});

test('shell refuses non-terminal input without attempting docker exec', clusterTest, async () => {
  const lab = await runningLab();
  const callsBefore = lab.calls();
  const before = snapshot(lab.folder);
  const result = await lab.run(lab.shell);
  assert.doesNotMatch(lab.calls().slice(callsBefore.length), /^docker exec /m);
  assert.deepEqual(snapshot(lab.folder), before);
  assert.ifError(result.error);
  assert.equal(result.status, 1, output(result));
  assert.equal(output(result), 'Input is not a terminal.\n');
});

test('down removes the cluster, its network and the kubeconfig and can run twice', clusterTest, async t => {
  const lab = fixture(t);
  passed(await lab.run());
  passed(await lab.run(lab.down));
  assert.deepEqual(lab.listings(), ['', '', '']);
  assert.ok(!existsSync(lab.kubeconfig));
  passed(await lab.run(lab.down));
  assert.deepEqual(lab.listings(), ['', '', '']);
  assert.ok(!existsSync(lab.kubeconfig));
});

test('down reports no resources remaining and names the kept node image', clusterTest, async t => {
  const lab = fixture(t);
  passed(await lab.run());
  const node = inspect(['container', 'inspect', lab.node]);
  const image = inspect(['image', 'inspect', IMAGE]);
  const report = passed(await lab.run(lab.down)).split('\n');
  for (const line of [`Remaining clusters with ${KIND_LABEL}=${lab.name}: none`, `Remaining networks with ${lab.label}: none`,
    'Remaining kubeconfig: none', `Image kept: ${node.Config.Image} (${image.Id}, ${image.Size} bytes)`]) {
    assert.ok(report.includes(line), 'Missing stop report line: ' + line);
  }
});

test('down reports no resources or known image on an empty lab', clusterTest, async t => {
  const lab = fixture(t);
  const before = snapshot(lab.folder);
  const report = passed(await lab.run(lab.down)).split('\n');
  noChanges(lab, before);
  for (const line of [`Remaining clusters with ${KIND_LABEL}=${lab.name}: none`, `Remaining networks with ${lab.label}: none`,
    'Remaining kubeconfig: none', 'The stop script removes no image.']) {
    assert.ok(report.includes(line), 'Missing stop report line: ' + line);
  }
});

test('down reports a lab network that is still attached to a container and exits 1', clusterTest, async t => {
  const lab = fixture(t);
  const network = lab.addNetwork(lab.net, lab.label);
  const blockerName = lab.name + '-blocker';
  const containers = () => passed(docker(['ps', '-aq', '--no-trunc', '--filter', 'name=^/' + blockerName + '$',
    '--filter', 'label=' + lab.label]));
  assert.equal(containers(), '');
  try {
    const blocker = passed(docker(['create', '--pull=never', '--name', blockerName, '--label', lab.label,
      '--network', network, '--entrypoint', 'sleep', IMAGE, '180']));
    passed(docker(['start', blocker]));
    const before = snapshot(lab.folder);
    const beforeNetworks = lab.listings();
    const [, listedNetwork] = beforeNetworks;
    assert.ok(listedNetwork && network.startsWith(listedNetwork), listedNetwork);
    const callsBefore = lab.calls();
    const result = await lab.run(lab.down);
    assert.ifError(result.error);
    assert.equal(result.status, 1, output(result));
    assert.deepEqual(lab.listings(), beforeNetworks);
    assert.equal(containers(), blocker);
    assert.equal(inspect(['container', 'inspect', blocker]).State.Running, true);
    assert.doesNotMatch(lab.calls().slice(callsBefore.length), MAKE_CALL);
    assert.deepEqual(snapshot(lab.folder), before);
    const report = output(result).trimEnd().split('\n');
    assert.ok(report.includes(`Remaining networks with ${lab.label}: ${listedNetwork}`), output(result));
  } finally {
    const blocker = containers();
    if (blocker) passed(docker(['rm', '-f', '-v', blocker]));
  }
});

test('down leaves networks that lack the exact lab name and label', clusterTest, async t => {
  const lab = fixture(t);
  const otherLabel = LABEL_KEY + '=' + lab.name + '-other';
  const ids = [
    lab.addNetwork(lab.net + '-other', otherLabel),
    lab.addNetwork(lab.net + '-same-label', lab.label),
    lab.addNetwork(lab.net, otherLabel),
  ];
  const before = ids.map(id => inspect(['network', 'inspect', id]));
  passed(await lab.run(lab.down));
  assert.deepEqual(ids.map(id => inspect(['network', 'inspect', id])), before);
});

test('a one-second Ready timeout fails start and removes its artifacts', clusterTest, async t => {
  const lab = fixture(t, { wait_seconds: 1 });
  const result = await lab.run();
  refused(result, /Failed step: wait for the node to be Ready/);
  assert.deepEqual(lab.listings(), ['', '', '']);
  assert.ok(!existsSync(lab.kubeconfig));
});

test('pull policy finishes its explicit pull before invoking kind', clusterTest, async t => {
  const lab = fixture(t, { image_policy: 'pull' });
  const result = await lab.run(lab.up, { RV_K1_MODE: 'pull' });
  refused(result, /Failed step: create the kind cluster/);
  const calls = lab.calls().split('\n');
  const pulling = calls.indexOf('docker pull ' + IMAGE);
  const creating = calls.findIndex(call => call.startsWith('kind create cluster '));
  assert.ok(pulling >= 0 && creating > pulling, lab.calls());
  assert.match(output(result), /simulated pull completed/);
  assert.match(output(result), /^Image policy: pull\n[\s\S]*^simulated pull completed$/m);
});

test('a failed kind create removes the lab network and partial kubeconfig', clusterTest, async t => {
  const lab = fixture(t);
  refused(await lab.run(lab.up, { RV_K1_MODE: 'fail' }), /Failed step: create the kind cluster/);
  assert.deepEqual(lab.listings(), ['', '', '']);
  assert.ok(!existsSync(lab.kubeconfig));
});

test('TERM during kind create cleans up and exits nonzero', clusterTest, async t => {
  const lab = fixture(t);
  const start = lab.start({ RV_K1_MODE: 'signal' });
  try {
    const deadline = Date.now() + CALL_MS;
    while (!existsSync(lab.entered)) {
      assert.ok(Date.now() < deadline, 'kind did not reach the recorder');
      await delay(20);
    }
    start.signal('SIGTERM');
    const result = await start.done;
    assert.ifError(result.error);
    assert.equal(result.status, 143, output(result));
    assert.deepEqual(lab.listings(), ['', '', '']);
    assert.ok(!existsSync(lab.kubeconfig));
  } finally {
    start.signal('SIGKILL');
    await start.done;
  }
});
