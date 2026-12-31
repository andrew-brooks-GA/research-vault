import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testEnv } from './helpers.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// Configuration scans: guard release eligibility and commit identity, not GitHub execution.
const releaseConfig = () => read('.github/workflows/release.yml').replace(/#[^\n]*/g, '');

test('release configuration triggers only on ci completion on master', () => {
  const trigger = releaseConfig().match(/^on:\s*\n([\s\S]*?)(?=^\S)/m)?.[1];
  assert.ok(trigger, 'missing trigger mapping');
  const tokens = trigger.match(/[\w-]+/g);
  assert.deepEqual(tokens, 'workflow_run workflows ci types completed branches master'.split(' '));
});

// Source-scan guard: workflow_run subscribes by workflow name, not filename.
test('release workflow subscriptions name existing workflows and are exactly ci', () => {
  const subscriptions = releaseConfig().match(/^  workflow_run:\s*\n\s+workflows:\s*\[([^\]]*)\]/m)?.[1];
  assert.notEqual(subscriptions, undefined, 'missing workflow subscriptions');
  const names = subscriptions.split(',').map((name) => name.trim().replace(/^(['"])(.*)\1$/, '$2'));
  assert.deepEqual(names, ['ci']);
  const directory = new URL('../.github/workflows/', import.meta.url);
  const workflowNames = readdirSync(directory).filter((file) => /\.ya?ml$/.test(file))
    .map((file) => read(`.github/workflows/${file}`).replace(/#[^\n]*/g, '')
      .match(/^name:[ \t]*(.+)$/m)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2'));
  for (const name of names) assert.ok(workflowNames.includes(name), `no workflow named ${name}`);
});

test('release configuration job condition requires successful push CI on master in the main repository', () => {
  const condition = releaseConfig().match(/^  release:\s*\n\s+if:\s*([^\n]+)/m)?.[1];
  assert.ok(condition, 'missing release job condition');
  const clauses = condition.replace(/\$\{\{|\}\}/g, '').split('&&')
    .map((clause) => clause.match(/[\w.-]+|==|'[^']*'/g)?.join(' ')).sort();
  assert.deepEqual(clauses, [
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.event == 'push'",
    "github.event.workflow_run.head_branch == 'master'",
    "github.repository == 'andrew-brooks-GA/research-vault'",
  ].sort());
});

test('release configuration checks out and targets the CI head_sha', () => {
  const config = releaseConfig();
  assert.match(config, /uses:\s*actions\/checkout@[^\n]+\n\s+with:\s*\n\s+ref:\s*\$\{\{\s*github\.event\.workflow_run\.head_sha\s*\}\}/);
  const variable = config.match(/(\w+):\s*\$\{\{\s*github\.event\.workflow_run\.head_sha\s*\}\}/g)
    ?.find((entry) => !entry.startsWith('ref:'))?.split(':')[0];
  assert.ok(variable, 'missing CI SHA environment variable');
  assert.match(config, new RegExp(`gh release create[^\\n]*--target\\s+"\\$${variable}"`));
  assert.doesNotMatch(config, /\bGITHUB_SHA\b/);
});

test('documented Node floors agree with package engines', () => {
  const engines = JSON.parse(read('package.json')).engines.node;
  assert.match(engines, /^>=\d+(?:\.\d+){0,2}$/);
  const floor = engines.slice(2);
  for (const path of ['README.md', 'docs/CODEX.md']) {
    const matches = [...read(path).matchAll(/Node (\d+(?:\.\d+){0,2}) or newer/g)];
    assert.ok(matches.length, `${path}: missing Node floor`);
    for (const match of matches) assert.equal(match[1], floor, `${path}: Node floor`);
  }
  assert.equal(read('docs/REFERENCE.md').match(/`floor-smoke`, on Linux with Node (\d+(?:\.\d+){0,2})\b/)?.[1], floor, 'docs/REFERENCE.md: Node floor');
  const badge = read('README.md').match(/!\[Node ≥(\d+(?:\.\d+){0,2})\]\(https:\/\/img\.shields\.io\/badge\/node-%E2%89%A5(\d+(?:\.\d+){0,2})-[^)]+\)/);
  assert.ok(badge, 'README.md: missing Node badge');
  assert.equal(badge[1], floor, 'README.md: badge alt Node floor');
  assert.equal(badge[2], floor, 'README.md: badge URL Node floor');
  assert.equal(read('AGENTS.md').match(/`engines` >=(\d+(?:\.\d+){0,2})/)?.[1], floor, 'AGENTS.md: Node floor');
});

// Configuration scans guard the CI triggers, job order, suite steps and failure handling.
const ciConfig = () => read('.github/workflows/ci.yml').replace(/[ \t]*#[^\n]*/g, '');
const condition = /^(?:if|"if"|'if')[ \t]*:/m;
const conditionOrContinue = /^(?:if|continue-on-error|"if"|"continue-on-error"|'if'|'continue-on-error')[ \t]*:/m;
const runs = (step, command) => step.split('\n').includes(`run: ${command}`);

function ciJob(name) {
  const job = ciConfig().match(new RegExp(`^  ${name}:[ \\t]*\\n((?:^(?: {4}.*| *)\\n)*)`, 'm'))?.[1];
  assert.ok(job, `missing CI ${name} job`);
  return job;
}

function ciSteps(job) {
  const steps = job.split(/^    steps:[ \t]*$/m)[1] ?? '';
  return [...steps.matchAll(/^      - ([^\n]*(?:\n {8}[^\n]*)*)/gm)]
    .map(([, step]) => step.replace(/^ {8}(?=\S)/gm, '').trim());
}

function toolingInstallIndex(steps) {
  const index = steps.findIndex((step) => runs(step, 'npm ci --ignore-scripts'));
  assert.ok(index >= 0, 'missing npm ci --ignore-scripts step');
  assert.match(steps[index], /^working-directory: tooling[ \t]*$/m);
  assert.doesNotMatch(steps[index], conditionOrContinue);
  return index;
}

test('CI runs for pushes to master and for pull requests only', () => {
  const trigger = ciConfig().match(/^on:[^\n]*(?:\n(?: +\S[^\n]*| *$))*/m)?.[0];
  assert.equal(trigger?.trimEnd(), 'on:\n  push:\n    branches: [master]\n  pull_request:');
});

test('CI does not pull the retired Docker baseline image', () => {
  assert.ok(!ciSteps(ciJob('test')).some(step => runs(step, 'docker pull alpine:3')));
});

test('the CI test job waits for the checks job', () => {
  assert.match(ciJob('test'), /^    needs: checks[ \t]*$/m);
});

test('the CI checks job runs the six fast checks after installing tooling', () => {
  const steps = ciSteps(ciJob('checks'));
  const install = toolingInstallIndex(steps);
  assert.deepEqual(steps.slice(install + 1), [
    'run: npm run typecheck',
    'run: npm run lint',
    'run: node scripts/check-encoding.mjs',
    'run: node scripts/check-agentsmd-drift.mjs',
    'run: node scripts/generated-blocks.mjs',
    'run: npm run lint:self',
  ]);
});

test('neither the checks job nor a step of it has a condition or continue-on-error', () => {
  const job = ciJob('checks');
  const fields = job.replace(/^ {4}(?=\S)/gm, '');
  assert.doesNotMatch(fields, conditionOrContinue);
  for (const step of ciSteps(job)) assert.doesNotMatch(step, conditionOrContinue);
});

test('the CI test job has one suite step for Linux and one for the other systems', () => {
  const steps = ciSteps(ciJob('test'));
  for (const [command, when] of [
    ['npm run coverage', "runner.os == 'Linux'"],
    ['npm test', "runner.os != 'Linux'"],
  ]) {
    const suite = steps.filter((step) => runs(step, command));
    assert.equal(suite.length, 1, `expected exactly one ${command} step`);
    const conditions = suite[0].split('\n').filter((line) => condition.test(line));
    assert.deepEqual(conditions, [`if: ${when}`], command);
  }
});

test('CI installs the tooling before each step that runs the suite', () => {
  const steps = ciSteps(ciJob('test'));
  const install = toolingInstallIndex(steps);
  for (const command of ['npm run coverage', 'npm test']) {
    assert.ok(steps.findIndex((step) => runs(step, command)) > install, `expected the tooling install before ${command}`);
  }
});

function ciTestMatrix() {
  const matrix = ciJob('test').match(/^    strategy:[ \t]*\n(?:^(?: {6,}[^\n]*| *)\n)*?^      matrix:[ \t]*\n((?:^(?: {8,}[^\n]*| *)\n)*)/m)?.[1];
  assert.ok(matrix, 'missing CI test job matrix');
  return matrix;
}

test('the CI test job has no job-level condition', () => {
  assert.doesNotMatch(ciJob('test'), /^    (?:if|"if"|'if')[ \t]*:/m);
});

test('the CI test job matrix includes Ubuntu and macOS', () => {
  const systems = ciTestMatrix().match(/^        os:[ \t]*\[([^\]]*)\]/m)?.[1];
  assert.ok(systems, 'missing CI operating-system matrix');
  const names = systems.split(',').map((name) => name.trim().replace(/^(['"])(.*)\1$/, '$2'));
  for (const name of ['ubuntu-latest', 'macos-latest']) assert.ok(names.includes(name), `missing matrix system: ${name}`);
});

test('the CI test job selects its runner from the operating-system matrix', () => {
  assert.equal(ciJob('test').match(/^    runs-on:[ \t]*([^\n]*)/m)?.[1].trim(), '${{ matrix.os }}');
});

test('the CI test job matrix has no exclude key', () => {
  assert.doesNotMatch(ciTestMatrix(), /^        (?:exclude|"exclude"|'exclude')[ \t]*:/m);
});

test('the CI test job has no job-level continue-on-error', () => {
  assert.doesNotMatch(ciJob('test'), /^    (?:continue-on-error|"continue-on-error"|'continue-on-error')[ \t]*:/m);
});

test('no CI test job step has continue-on-error', () => {
  const steps = ciSteps(ciJob('test'));
  assert.ok(steps.length, 'missing CI test job steps');
  for (const step of steps) assert.doesNotMatch(step, /^(?:continue-on-error|"continue-on-error"|'continue-on-error')[ \t]*:/m);
});

// Source-scan guard: every external action in workflow YAML must use a full commit SHA.
test('every action a workflow uses is pinned by a full commit SHA', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.length, 'missing workflows');
  for (const file of files) {
    // Consume comments separately; accept block/flow mappings and quoted keys/values.
    const entries = read(`.github/workflows/${file}`).matchAll(
      /#[^\r\n]*|(?:^|[\s{,])(?:uses|"uses"|'uses')\s*:\s*(?:"([^"]*)"|'([^']*)'|([^\s,}#]+))/gm,
    );
    for (const match of entries) {
      const entry = match[1] ?? match[2] ?? match[3];
      if (entry === undefined || entry.startsWith('./') || entry.startsWith('docker://')) continue;
      assert.match(entry, /^[\w-]+\/[\w.-]+(?:\/[\w.-]+)*@[a-f0-9]{40}$/, `${file}: ${entry}`);
    }
  }
});

test('S-21: every actions/checkout step sets persist-credentials: false', () => {
  const directory = new URL('../.github/workflows/', import.meta.url);
  const files = readdirSync(directory).filter((name) => /\.ya?ml$/.test(name));
  for (const file of files) {
    const config = read(`.github/workflows/${file}`).replace(/#[^\n]*/g, '');
    const checkoutUses = /(?:uses|"uses"|'uses')\s*:\s*["']?actions\/checkout@/;
    const checkouts = config.matchAll(new RegExp(`(?:^|[\\s{,])${checkoutUses.source}`, 'gm'));
    let checked = 0;
    for (const [step] of config.matchAll(/^( *)-(?= |$)[^\n]*(?:\n(?: *$|\1 +\S[^\n]*))*/gm)) {
      // A step ends at the next list item or dedent. Match only its direct keys and inputs.
      const mapping = step.replace('-', ' ');
      const indent = mapping.match(/^ *(?=\S)/m)?.[0];
      if (indent === undefined) continue;
      const fields = mapping.split(new RegExp(`^${indent}(?=\\S)`, 'm')).slice(1);
      const checkout = fields.find((field) => field.search(checkoutUses) === 0);
      if (!checkout) continue;
      const inputs = fields.find((field) => /^(?:with|"with"|'with')[ \t]*:[ \t]*\n/.test(field));
      const inputIndent = inputs?.match(/\n( +)\S/)?.[1];
      const setting = /(?:persist-credentials|"persist-credentials"|'persist-credentials')[ \t]*:[ \t]*(?:false|"false"|'false')[ \t]*$/;
      assert.ok(inputIndent && new RegExp(`^${inputIndent}${setting.source}`, 'm').test(inputs),
        `${file}: ${checkout.trim()} must set with.persist-credentials to false`);
      checked++;
    }
    assert.equal(checked, [...checkouts].length, `${file}: could not verify the inputs of every checkout step`);
  }
});

// Source-scan guard: extract the version step's real heredoc so these cases execute
// the release check shipped in the workflow, rather than a duplicate implementation.
for (const { name, plugin, marketplace, status, error, notice } of [
  { name: 'accepts equal versions', plugin: '1.2.3', marketplace: { version: '1.2.3' }, status: 0 },
  { name: 'rejects a differing plugin version', plugin: '9.8.7', marketplace: { version: '1.2.3' }, status: 1,
    error: 'Release versions differ: package.json=1.2.3, plugin.json=9.8.7, marketplace.json=1.2.3' },
  { name: 'accepts a marketplace entry without a version', plugin: '1.2.3', marketplace: {}, status: 0,
    notice: 'No marketplace version to compare.' },
  { name: 'rejects a differing marketplace version', plugin: '1.2.3', marketplace: { version: '9.8.7' }, status: 1,
    error: 'Release versions differ: package.json=1.2.3, plugin.json=1.2.3, marketplace.json=9.8.7' },
]) {
  test(`release version step ${name}`, { timeout: 15000 }, (t) => {
    const script = read('.github/workflows/release.yml').match(
      /- name: Check release versions\n        run: \|\n          node --input-type=module <<'NODE'\n([\s\S]*?)^          NODE$/m,
    )?.[1];
    assert.ok(script, 'missing version step heredoc');
    const cwd = mkdtempSync(join(tmpdir(), 'rv-release-versions-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, '.claude-plugin'));
    const files = {
      'package.json': JSON.stringify({ name: 'fixture-plugin', version: '1.2.3' }),
      '.claude-plugin/plugin.json': JSON.stringify({ version: plugin }),
      '.claude-plugin/marketplace.json': JSON.stringify({ plugins: [
        { name: 'other-plugin', version: '0.0.0' }, { name: 'fixture-plugin', ...marketplace },
      ] }),
    };
    for (const [path, content] of Object.entries(files)) writeFileSync(join(cwd, path), content);
    const result = spawnSync(process.execPath, ['--input-type=module'], {
      cwd, input: script.replace(/^          /gm, ''), encoding: 'utf8', timeout: 10000, env: testEnv(),
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stderr, error ? `${error}\n` : '');
    assert.equal(result.stdout, notice ? `${notice}\n` : '');
    assert.deepEqual(readdirSync(cwd).sort(), ['.claude-plugin', 'package.json']);
    assert.deepEqual(readdirSync(join(cwd, '.claude-plugin')).sort(), ['marketplace.json', 'plugin.json']);
    for (const [path, content] of Object.entries(files)) assert.equal(readFileSync(join(cwd, path), 'utf8'), content);
  });
}

// Source-scan guard: execute the commands that produce notes.md between the two gh calls.
function releaseNotes(t, section, limit) {
  const script = read('.github/workflows/release.yml').match(
    /^          (awk .* > notes\.md\n[\s\S]*?)(?=^          # For workflow_run,)/m,
  )?.[1];
  assert.ok(script, 'missing release notes commands');
  const cwd = mkdtempSync(join(tmpdir(), 'rv-release-notes-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'CHANGELOG.md'), `## [Unreleased]\n\nUnreleased.\n\n## [1.2.3]\n${section}## [1.2.2]\n\nOlder release.\n`);
  const result = spawnSync('bash', ['-e', '-c', script.replace(/^          /gm, '')], {
    cwd, encoding: 'utf8', timeout: 10000,
    env: testEnv({ v: '1.2.3', GITHUB_REPOSITORY: 'fixture-owner/fixture-repo', RELEASE_NOTES_LIMIT: String(limit) }),
  });
  assert.ifError(result.error);
  return { status: result.status, stderr: result.stderr, notes: readFileSync(join(cwd, 'notes.md')) };
}

const releaseNotesClosing = '\nThe list was shortened to fit the release text size limit. [Read the full section in CHANGELOG.md](https://github.com/fixture-owner/fixture-repo/blob/v1.2.3/CHANGELOG.md)\n';

test('release notes preserve a section at the character limit byte for byte', { timeout: 15000 }, (t) => {
  const section = `\n### Upgrading\n\n😀${'→'.repeat(1199)}\n\n`;
  const limit = [...section].length;
  const atLimit = releaseNotes(t, section, limit);
  assert.equal(atLimit.status, 0, atLimit.stderr);
  assert.deepEqual(atLimit.notes, Buffer.from(section));
  const overLimit = releaseNotes(t, section, limit - 1);
  assert.equal(overLimit.status, 0, overLimit.stderr);
  assert.notDeepEqual(overLimit.notes, Buffer.from(section), 'the lowered character limit must take effect');
});

test('release notes over the limit keep a whole-line prefix and link to the tagged changelog', { timeout: 15000 }, (t) => {
  const prefix = '\n### Upgrading\n\n- Upgrade first.\n\n';
  const limit = 1000 + releaseNotesClosing.length + prefix.length + 1;
  const { status, stderr, notes } = releaseNotes(t, `${prefix}- Upgrade next.\n${'x'.repeat(1600)}\n`, limit);
  assert.equal(status, 0, stderr);
  assert.ok([...notes.toString('utf8')].length < limit, 'the entire release text must fit');
  assert.deepEqual(notes, Buffer.from(prefix + releaseNotesClosing));
});

test('release notes cut at a line end when a byte cutoff would split a multibyte character', { timeout: 15000 }, (t) => {
  const prefix = `\n### Upgrading\n\n- ${'😀'.repeat(80)}\n\n`;
  // A byte cutoff at this budget would split an emoji on the line that fits by character count.
  const budget = [...prefix].length + 1;
  const limit = 1000 + releaseNotesClosing.length + budget;
  const { status, stderr, notes } = releaseNotes(t, `${prefix}→${'x'.repeat(1400)}\n`, limit);
  assert.equal(status, 0, stderr);
  assert.deepEqual(notes, Buffer.from(prefix + releaseNotesClosing));
});

test('a section with no whole line that fits makes the release step fail and leaves no notes to publish', { timeout: 15000 }, (t) => {
  const longLine = `${'x'.repeat(1500)}\n`;
  for (const [form, section] of [
    ['with an initial blank line', `\n \t\n${longLine}`],
    ['without an initial blank line', longLine],
  ]) {
    const { status, stderr, notes } = releaseNotes(t, section, 1500);
    assert.equal(status, 1, form);
    assert.match(stderr, /^no whole line\b[^\r\n]*\brelease text limit\b[^\r\n]*\n$/i, form);
    assert.equal(notes.length, 0, form);
  }
});
