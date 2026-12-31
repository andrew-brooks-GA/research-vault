import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import * as gate from '../bin/commands/gate.ts';
import { gateReplyText, outsideVaultRepo, REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const hash = 'A'.repeat(64);
const dispatch = 'b'.repeat(64);
const draft = 'missing/draft.md';

const gateModule = new URL('../bin/commands/gate.ts', import.meta.url).href;
const helpersModule = new URL('./helpers.mjs', import.meta.url).href;

// Capture actual process streams without intercepting the test runner's own streams.
function runSeam(script, input) {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script, JSON.stringify(input)], {
    encoding: 'utf8',
    env: testEnv(),
    timeout: 10_000,
  });
  assert.ifError(child.error);
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

const invalidRequests = [
  ['a missing subcommand', [], {}],
  ['an unknown subcommand', ['unknown', draft], {}],
  ...['evidence', 'changed', 'record', 'status'].map((subcommand) =>
    [`a missing ${subcommand} file`, [subcommand], {}]),
  ['a missing record verdict', ['record', draft], {}],
  ['--bare without --changed', ['evidence', draft], { bare: true }],
  ['--bare with --json', ['evidence', draft], { changed: true, bare: true, json: true }],
  ['--bare with --parts', ['evidence', draft], { changed: true, bare: true, parts: 'parts' }],
  ['--bare with --packet', ['evidence', draft], { changed: true, bare: true, packet: 'packet', run: 'key' }],
  ['an unknown record verdict', ['record', draft, 'FITS'], {}],
  ['a non-hex --expect hash', ['record', draft, 'PASS'], { expect: 'z'.repeat(64) }],
  ['a short --expect hash', ['record', draft, 'PASS'], { expect: hash.slice(1) }],
  ['--reply without --expect', ['record', draft], { reply: 'missing/reply.md' }],
  ['--dispatch without --reply', ['record', draft, 'FAIL-as-sent'], { dispatch }],
  ['--reply and --dispatch with a passing verdict', ['record', draft, 'PASS'], { reply: 'missing/reply.md', dispatch }],
  ['an invalid --dispatch hash', ['record', draft, 'FAIL-as-sent'], { reply: 'missing/reply.md', dispatch: 'bad' }],
  ['a rubric verdict', ['rubric', draft, 'PASS'], {}],
  ['a fit verdict', ['fit', draft, 'PASS'], {}],
];

for (const [description, positionals, flags] of invalidRequests) {
  test(`gate parser refuses ${description} without filesystem access or output`, () => {
    const captured = runSeam(`
      import { mock } from 'node:test';
      import * as gate from ${JSON.stringify(gateModule)};
      import { watchFs } from ${JSON.stringify(helpersModule)};
      let refusal;
      const filesystem = await watchFs({ mock }, ['accessSync', 'existsSync', 'lstatSync', 'statSync', 'realpathSync',
        'readdirSync', 'openSync', 'readFileSync', 'writeFileSync', 'appendFileSync'], () => {
        refusal = gate.parseGateRequest(JSON.parse(process.argv[1]));
      });
      process.stdout.write(JSON.stringify({ refusal, filesystem }));
    `, { _: ['gate', ...positionals], ...flags });
    assert.deepEqual(captured, {
      status: 0,
      stdout: '{"refusal":{"subcommand":"usage"},"filesystem":[]}',
      stderr: '',
    });
  });
}

const validRequests = [
  ['evidence', [draft], { changed: true, json: true, extra: ' id-one, ,id-two ', packet: 'packet', run: 'run-key', check: true },
    { file: draft, changed: true, final: false, json: true, extra: ['id-one', 'id-two'], packet: { directory: 'packet', run: 'run-key' } }],
  ['changed', [draft, 'ignored'], { json: true }, { file: draft }],
  ['record', [draft], { expect: hash, reply: 'reply.md', extra: 'id-one', requested: 'test/high' },
    { file: draft, note: undefined, expect: hash, reply: 'reply.md', extra: ['id-one'], requested: 'test/high', observed: undefined, manual: false, ackScripts: false }],
  ['status', [draft], { check: true, changed: true }, { file: draft, check: true }],
  ['staged', ['ignored'], { check: true, json: true }, { check: true }],
];

for (const [subcommand, positionals, flags, fields] of validRequests) {
  test(`gate parser returns the ${subcommand} request with only its fields`, () => {
    const parsed = gate.parseGateRequest({ _: ['gate', subcommand, ...positionals], cwd: 'workspace', vault: 'vault', ...flags });
    assert.deepEqual(parsed, { subcommand, cwd: 'workspace', vault: 'vault', ...fields });
  });
}

const render = `
  import * as gate from ${JSON.stringify(gateModule)};
  process.exitCode = gate.renderGateResult(JSON.parse(process.argv[1]));
`;

test('gate renderer writes text and diagnostics to their streams and returns the exit code', () => {
  const captured = runSeam(render, {
    exitCode: 1,
    output: [
      { stream: 'stdout', text: 'first line\nsecond line\n' },
      { stream: 'stderr', text: 'diagnostic\n' },
      { stream: 'stdout', text: 'last line\n' },
    ],
  });
  assert.deepEqual(captured, { status: 1, stdout: 'first line\nsecond line\nlast line\n', stderr: 'diagnostic\n' });
});

test('gate renderer writes indented JSON and diagnostics to their streams and returns the exit code', () => {
  const captured = runSeam(render, {
    exitCode: 2,
    output: [
      { stream: 'json', value: { entries: ['source-id'] } },
      { stream: 'stderr', text: 'diagnostic\n' },
    ],
  });
  assert.deepEqual(captured, { status: 2, stdout: '{\n  "entries": [\n    "source-id"\n  ]\n}\n', stderr: 'diagnostic\n' });
});

const CLI = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
test('gate evidence refuses a packet for a repository evidence draft without making a folder', async t => {
  const { cwd, vault, draft } = outsideVaultRepo(t);
  writeFileSync(draft, '# Claim\n\n<!-- evidence-file: source facts.md -->\n');
  writeFileSync(join(cwd, 'facts.md'), 'Repository facts.\n');
  const parent = join(cwd, '..');
  const folder = join(parent, 'parts');
  const before = vaultSnapshot(parent);
  let stdout = '', stderr = '';
  const out = t.mock.method(process.stdout, 'write', text => { stdout += text; return true; });
  const err = t.mock.method(process.stderr, 'write', text => { stderr += text; return true; });
  let result;
  try { result = gate.run({ _: ['gate', 'evidence', draft], cwd, vault, changed: true, packet: folder, run: 'fixture' }); }
  finally { out.mock.restore(); err.mock.restore(); }
  const status = await result;
  assert.deepEqual(vaultSnapshot(parent), before);
  assert.deepEqual([status, stdout, stderr], [1, '', "gate: this draft names files of its repository; add --parts '<new folder>'\n"]);
});

const REPLY_LIMIT = 262_144;

function reportFixture(t) {
  const { cwd, vault } = outsideVaultRepo(t);
  const ledger = join(cwd, '.research-vault-ledger.jsonl');
  const run = (command, ...options) => {
    const { status, stdout, stderr, error } = spawnSync(process.execPath,
      [CLI, 'gate', command, 'draft.md', '--vault', vault, ...options],
      { cwd, env: testEnv(), encoding: 'utf8', timeout: 10_000 });
    assert.ifError(error);
    return { status, stdout, stderr };
  };
  const evidence = run('evidence', '--changed', '--json');
  assert.equal(evidence.status, 0, evidence.stderr);
  const round = JSON.parse(evidence.stdout);
  return {
    ledger, vault, answer: gateReplyText(round),
    writeReport(fields) {
      const bytes = Buffer.from(JSON.stringify({ host: 'codex', reviewHash: round.reviewHash, ...fields }));
      writeFileSync(join(cwd, 'report.json'), bytes);
      return bytes;
    },
    record: (...options) => run('record', '--reply', 'report.json', '--expect', round.reviewHash, ...options),
  };
}

test('gate record keeps the host and settings and deduplicates a large Codex report with a small response', t => {
  const { ledger, vault, answer, writeReport, record } = reportFixture(t);
  const dependencies = Object.fromEntries(Array.from({ length: 4096 }, (_, index) =>
    [join(vault, 'sources', `2026-01-01-dependency-${index}.md`), dispatch]));
  const report = writeReport({ mechanism: 'fresh-cli-read-only', configuredModel: 'fixture-model', configuredEffort: 'high', dependencies, response: answer });
  assert.ok(Buffer.byteLength(answer) < REPLY_LIMIT && report.length > REPLY_LIMIT);

  const first = record();
  assert.equal(first.status, 0, first.stderr);
  const saved = readFileSync(ledger, 'utf8');
  const row = JSON.parse(saved);
  assert.equal(row.verdict, 'PASS');
  assert.deepEqual(row.reviewedBy, { host: 'codex', mechanism: 'fresh-cli-read-only',
    requested: { model: 'fixture-model', effort: 'high' }, observed: { model: 'unknown', effort: 'unknown' } });
  assert.equal(row.reply, createHash('sha256').update(report).digest('hex'));
  assert.deepEqual(record(), { status: 0, stdout: 'already recorded\n', stderr: '' });
  assert.equal(readFileSync(ledger, 'utf8'), saved);
});

for (const [flag, value, fromReport] of [
  ['--requested', 'fixture-model/medium', 'fixture-model/high'],
  ['--host', 'codex/native-agent', 'codex/fresh-cli-read-only'],
]) {
  test(`gate record refuses ${flag} that contradicts a Codex report without adding a row`, t => {
    const { ledger, answer, writeReport, record } = reportFixture(t);
    writeReport({ mechanism: 'fresh-cli-read-only', configuredModel: 'fixture-model', configuredEffort: 'high', response: answer });
    const checkRefusal = () => {
      const refused = record(flag, value);
      assert.equal(refused.status, 1, refused.stderr);
      assert.equal(refused.stderr, `${flag} ${value} contradicts the report (${fromReport})\n`);
    };
    checkRefusal();
    assert.equal(existsSync(ledger), false);
    const accepted = record(flag, fromReport);
    assert.equal(accepted.status, 0, accepted.stderr);
    const before = readFileSync(ledger);
    checkRefusal();
    assert.deepEqual(readFileSync(ledger), before);
  });
}

test('gate record requires the host flag to have two names separated by a slash', t => {
  const { ledger, answer, writeReport, record } = reportFixture(t);
  writeReport({ response: answer });
  const result = record('--host', 'codex/fresh cli');
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^usage: .*\[--host <host>\/<mechanism>\]/);
  assert.equal(existsSync(ledger), false);
});

test('gate record refuses a Codex report whose response exceeds the UTF-8 byte limit', t => {
  const { ledger, writeReport, record } = reportFixture(t);
  const response = 'é'.repeat(REPLY_LIMIT / 2 + 1);
  assert.ok(response.length < REPLY_LIMIT && Buffer.byteLength(response) > REPLY_LIMIT);
  writeReport({ response });

  const refused = record();
  assert.equal(existsSync(ledger), false);
  assert.deepEqual(refused, {
    status: 1, stdout: '',
    stderr: 'gate: draft.md: the response in the --reply report is over 262144 bytes; nothing recorded\n',
  });
});

for (const verb of ['rubric', 'fit']) {
  test(`gate ${verb} exits 2 with the gate usage and writes nothing`, { timeout: 10000 }, async (t) => {
    const cwd = tmpVault('rv-removed-gate-');
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, 'lessons'));
    mkdirSync(join(cwd, 'research'));
    writeFileSync(join(cwd, '.research-vault.json'), '{"vault":"research"}\n');
    writeFileSync(join(cwd, 'MISSION.md'), '# Mission\n\n## Success looks like\n\n- Read the lesson.\n');
    writeFileSync(join(cwd, 'PATH.md'), '1. Read the lesson | after: floor | lesson: 0001-lesson\n');
    writeFileSync(join(cwd, 'lessons/0001-lesson.html'), '<p>Lesson.</p>\n');
    const before = vaultSnapshot(cwd);
    const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin/research-vault.mjs'), 'gate', verb, 'lessons/0001-lesson.html'], {
      cwd, env: testEnv(), encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    assert.deepEqual([result.status, result.stdout], [2, '']);
    assert.match(result.stderr, /^usage: research-vault gate evidence/);
    assert.doesNotMatch(result.stderr, /\| (?:rubric|fit) /);
    assert.deepEqual(vaultSnapshot(cwd), before);
  });
}
