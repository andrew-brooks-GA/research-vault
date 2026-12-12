import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { posixCksum, testEnv } from './helpers.mjs';

const TOOL = new URL('../skills/research-teach/baseline/docker/tool.sh', import.meta.url);
const skip = process.platform === 'win32' ? 'needs bash' : false;

// A docker that records each call's arguments, one call per line with the arguments tab-separated, answers
// inspect with FAKE_RUNNING, keeps what is piped to tar, and ends the tool's own run with FAKE_EXIT.
const FAKE_DOCKER = `#!/usr/bin/env bash
( IFS=$'\\t'; printf '%s\\n' "$*" ) >> "$FAKE_DOCKER_LOG"
case "$1" in
  inspect) [[ "$FAKE_RUNNING" == absent ]] && exit 1; printf '%s\\n' "$FAKE_RUNNING" ;;
  exec)
    for argument in "$@"; do
      if [[ "$argument" == tar ]]; then cat > "$FAKE_DOCKER_LOG.tar"; exit 0; fi
      if [[ "$argument" == --workdir ]]; then printf 'tool output\\n'; exit "$FAKE_EXIT"; fi
    done ;;
esac
`;

// A course folder with the stand-in installed as ./odin for the lab labs/odin, a learner folder and a fake docker.
function course(t, { settings = (s) => s } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-tool-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'course');
  const bin = join(root, 'bin');
  for (const dir of [join(ws, 'labs', 'odin'), join(ws, 'teach-0001'), join(root, 'outside'), bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(ws, 'teach-0001', 'main.odin'), 'package main\n');
  writeFileSync(join(ws, 'MISSION.md'), 'not sent\n');
  const template = readFileSync(TOOL, 'utf8');
  assert.match(template, /# Settings\.[\s\S]+# End settings\./);
  const script = settings(template.replace(/^tool=.*$/m, 'tool=odin').replace(/^lab_id=.*$/m, 'lab_id=odin'));
  writeFileSync(join(ws, 'odin'), script, { mode: 0o755 });
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
  chmodSync(join(bin, 'docker'), 0o755);
  const log = join(root, 'docker.log');
  const run = (args, { cwd = ws, running = 'true', exit = '0', command = './odin' } = {}) => {
    rmSync(log, { force: true });
    const r = spawnSync(command, args, {
      cwd, encoding: 'utf8', timeout: 10000,
      env: testEnv({ PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_DOCKER_LOG: log, FAKE_RUNNING: running, FAKE_EXIT: exit }),
    });
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n').map((line) => line.split('\t')) : [];
    return { ...r, calls };
  };
  const container = `odin-${posixCksum(ws)}-main`;
  return { root, ws, run, container, sent: () => spawnSync('tar', ['-tf', `${log}.tar`], { encoding: 'utf8', env: testEnv() }).stdout.trim().split('\n') };
}

test('tool.sh copies the named folder into the lab and runs the tool there with the same arguments', { skip }, (t) => {
  const { run, container, sent } = course(t);
  const r = run(['run', 'teach-0001', '-vet', 'two words'], { exit: '7' });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(r.stdout, 'tool output\n');
  assert.deepEqual(r.calls[0].slice(0, 1).concat(r.calls[0].at(-1)), ['inspect', container]);
  // The last call is the tool itself: same arguments, in the copy of the folder the learner stood in.
  assert.deepEqual(r.calls.at(-1), ['exec', '-i', '--workdir', '/course', container, 'odin', 'run', 'teach-0001', '-vet', 'two words']);
  assert.deepEqual(sent().filter((name) => !name.endsWith('/')), ['teach-0001/main.odin'], 'only the named folder is sent');
  assert.ok(r.calls.every((call) => call[0] === 'inspect' || call.includes(container)), 'every call names this workspace\'s lab container');
});

test('tool.sh sends the folder of a named file and runs from the matching folder inside the lab', { skip }, (t) => {
  const { ws, run, container, sent } = course(t);
  const r = run(['check', 'main.odin', '-file'], { cwd: join(ws, 'teach-0001'), command: '../odin' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls.at(-1), ['exec', '-i', '--workdir', '/course/teach-0001', container, 'odin', 'check', 'main.odin', '-file']);
  assert.deepEqual(sent().filter((name) => !name.endsWith('/')), ['teach-0001/main.odin']);
});

test('tool.sh refuses a path outside the workspace before it sends or runs anything', { skip }, (t) => {
  const { root, ws, run } = course(t);
  for (const [args, cwd] of [[['run', '../outside'], ws], [['run', join(root, 'outside')], ws], [['run', '.'], ws], [['version'], join(root, 'outside')]]) {
    const r = run(args, { cwd, command: join(ws, 'odin') });
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.match(r.stderr, /^\.\/odin: .*course folder/);
    assert.equal(r.stdout, '');
    assert.equal(r.calls.filter((call) => call[0] !== 'inspect').length, 0, 'docker exec is never called');
  }
});

test('tool.sh says the lab is not running and exits non-zero', { skip }, (t) => {
  const { run } = course(t);
  for (const running of ['false', 'absent']) {
    const r = run(['run', 'teach-0001'], { running });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^\.\/odin: the lab is not running\b.*Run.*labs\/odin\/up\.sh/);
    assert.equal(r.stdout, '');
    assert.deepEqual(r.calls.map((call) => call[0]), ['inspect']);
  }
});

test('tool.sh refuses settings it cannot use safely, and the reference copy outside a course', { skip }, (t) => {
  const { run } = course(t, { settings: (s) => s.replace(/^lab_folder=.*$/m, 'lab_folder=/') });
  const r = run(['run', 'teach-0001']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /lab_folder/);
  assert.deepEqual(r.calls, []);
  const reference = spawnSync('bash', [TOOL.pathname, 'version'], { encoding: 'utf8', env: testEnv(), timeout: 10000 });
  assert.equal(reference.status, 1);
  assert.match(reference.stderr, /Copy this script/);
});

test('tool.sh follows the baseline conventions: settings block, option reset, no eval', { skip }, () => {
  const src = readFileSync(TOOL, 'utf8');
  assert.ok(src.startsWith('#!/usr/bin/env bash\n'));
  assert.ok(src.includes('set +x +v\nset +u\nset +C +a +k\nshopt -u nocasematch\nset -eo pipefail'));
  assert.ok(src.includes('export LC_ALL=C\nunset CDPATH'));
  const settings = /# Settings\.[^\n]*\n([\s\S]+?)# End settings\./.exec(src)[1];
  assert.deepEqual([...settings.matchAll(/^([a-z_]+)=/gm)].map((m) => m[1]), ['tool', 'lab_id', 'container_role', 'lab_folder']);
  assert.doesNotMatch(src, /\beval\b/);
});
