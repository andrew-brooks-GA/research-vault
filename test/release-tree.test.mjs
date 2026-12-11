import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { listTrackedFiles } from './guard-type-helper.mjs';
import { REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const scratch = realpathSync(tmpVault('rv-release-tree-'));
const release = join(scratch, 'release');
const cli = join(release, 'bin/research-vault.mjs');

before(() => {
  for (const file of listTrackedFiles().filter(Boolean)) {
    const source = join(REPO_ROOT, file);
    const dest = join(release, file);
    const stat = lstatSync(source);
    mkdirSync(dirname(dest), { recursive: true });
    if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), dest);
    else {
      copyFileSync(source, dest);
      chmodSync(dest, stat.mode & 0o7777);
    }
  }
});

after(() => rmSync(scratch, { recursive: true, force: true }));

function runNode(cwd, args, { input, vault = join(scratch, 'empty-vault') } = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd, env: testEnv({ RESEARCH_VAULT_PATH: vault }), input, encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr}`);
  return result;
}

test('the tracked copy omits Git metadata and installed development tools', () => {
  assert.ok(!readdirSync(release).includes('.git'), 'the release copy contains .git');
  assert.ok(!readdirSync(join(release, 'tooling')).includes('node_modules'), 'the release copy contains tooling/node_modules');
});

test('the CLI prints usage and initializes a vault from the tracked copy', () => {
  const usage = runNode(release, [cli]);
  assert.ok(usage.stdout.split(/\r?\n/).includes('research-vault <command> [options]'));

  const vault = join(scratch, 'vault');
  runNode(release, [cli, 'init'], { vault });
  assert.ok(lstatSync(join(vault, 'AGENTS.md'), { throwIfNoEntry: false })?.isFile(), 'init did not create AGENTS.md');
});

test('the Claude hook commands resolve and start from the tracked copy', () => {
  // Read the copied registration so this checks that its actual commands resolve.
  const { hooks } = JSON.parse(readFileSync(join(release, 'hooks/hooks.json'), 'utf8'));
  const commands = Object.values(hooks).flat().flatMap((entry) => entry.hooks);
  assert.equal(commands.length, 7);
  for (const { command, args } of commands) {
    assert.equal(command, 'node');
    const resolved = args.map((arg) => arg.replace('${CLAUDE_PLUGIN_ROOT}', () => release));
    const result = runNode(release, resolved, { input: '{}' });
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND|Cannot find/, resolved[0]);
  }
});

test('the tracked copy installs a runnable Codex payload without development files', () => {
  const project = join(scratch, "codex $' project");
  mkdirSync(project);
  runNode(project, [cli, 'host', 'install', 'codex', '--at', project]);

  const launcher = join(project, '.research-vault-host/codex/run.mjs');
  const payload = join(project, '.research-vault-host/codex/package');
  const paths = runNode(project, [launcher, 'host', 'paths']);
  assert.equal(JSON.parse(paths.stdout).package, payload);
  const developmentFiles = readdirSync(payload, { recursive: true })
    .filter((file) => file === 'test' || /^tooling[\\/]node_modules/.test(file));
  assert.deepEqual(developmentFiles, [], 'the Codex payload contains development files');
});
