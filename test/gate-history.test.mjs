import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { captureExcerpt } from '../bin/lib/excerpt-capture.ts';
import { LEDGER_FILENAME } from '../bin/lib/gate-ledger.ts';
import { USAGE_LOG } from '../bin/lib/usagelog.ts';
import { gateReplyText, outsideVaultRepo, put, REPO_ROOT, testEnv, vaultSnapshot } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const PLUGIN = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version;
const jsonLines = file => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));

function setup(t) {
  const { cwd, vault, entry, draft } = outsideVaultRepo(t);
  const ledger = join(cwd, LEDGER_FILENAME);
  const usage = join(vault, USAGE_LOG);
  const stdoutPath = join(dirname(cwd), 'stdout');
  const stderrPath = join(dirname(cwd), 'stderr');
  const run = (...args) => {
    const streams = [openSync(stdoutPath, 'w'), openSync(stderrPath, 'w')];
    try {
      const { status, error } = spawnSync(process.execPath, [CLI, 'gate', ...args, '--vault', vault],
        { cwd, env: testEnv(), stdio: ['ignore', ...streams], timeout: 15_000 });
      assert.ifError(error);
      return { status, stdout: readFileSync(stdoutPath, 'utf8'), stderr: readFileSync(stderrPath, 'utf8') };
    } finally {
      streams.forEach(stream => closeSync(stream));
    }
  };
  function prepareReply({ unusable = false, file = draft } = {}) {
    const planned = run('evidence', file, '--json');
    assert.equal(planned.status, 0, planned.stderr);
    const round = JSON.parse(planned.stdout);
    const path = join(cwd, 'reply.md');
    writeFileSync(path, unusable ? 'Incomplete reply.' : gateReplyText(round));
    return () => run('record', file, '--reply', path, '--expect', round.reviewHash);
  }
  function merit() {
    writeFileSync(join(cwd, 'GATE-LOG.md'), '## Decision\n');
    return run('record', draft, 'MERIT', 'Decision', '--manual');
  }
  return { cwd, vault, entry, draft, ledger, usage, run, prepareReply, reply: options => prepareReply(options)(), merit };
}

test('two recordings note the real ledger folder and history lists it once', t => {
  const { cwd, vault, draft, ledger, usage, run, prepareReply, reply } = setup(t);
  const link = join(dirname(cwd), 'linked-repo');
  symlinkSync(cwd, link, 'junction');
  const record = prepareReply({ file: join(link, 'draft.md') });
  assert.equal(record().status, 0);
  assert.deepEqual(record(), { status: 0, stdout: 'already recorded\n', stderr: '' });
  writeFileSync(draft, 'Edited text.\n');
  assert.equal(reply().status, 0);
  const vaultLedger = join(realpathSync(vault), LEDGER_FILENAME);
  assert.deepEqual(run('history'), {
    status: 0,
    stdout: `${join(realpathSync(cwd), LEDGER_FILENAME)}\n${vaultLedger}  (no ledger there)\n`,
    stderr: '',
  });
  assert.deepEqual(jsonLines(usage), jsonLines(ledger).map(({ ts }) => ({ ts, kind: 'ledger', folder: realpathSync(cwd) })));
});

test('history locates an old vault ledger and marks a missing noted ledger', t => {
  const { cwd, vault, usage, run } = setup(t);
  mkdirSync(dirname(usage));
  writeFileSync(usage, JSON.stringify({ kind: 'ledger', folder: cwd }) + '\n');
  const vaultLedger = join(realpathSync(vault), LEDGER_FILENAME);
  writeFileSync(vaultLedger, '');
  assert.deepEqual(run('history'), {
    status: 0,
    stdout: `${join(cwd, LEDGER_FILENAME)}  (no ledger there)\n${vaultLedger}\n`,
    stderr: '',
  });
});

test('a failed usage append leaves the record output and ledger row intact', t => {
  const saved = setup(t);
  const expected = saved.reply();
  assert.equal(expected.status, 0, expected.stderr);
  const blocked = setup(t);
  const record = blocked.prepareReply();
  mkdirSync(blocked.usage, { recursive: true });
  writeFileSync(join(blocked.usage, 'sentinel'), 'Preserved.\n');
  const beforeVault = vaultSnapshot(blocked.vault);
  const beforeRepo = vaultSnapshot(blocked.cwd);

  const recorded = record();
  assert.deepEqual(recorded, expected);
  const afterRepo = vaultSnapshot(blocked.cwd);
  delete afterRepo[blocked.ledger];
  assert.deepEqual(afterRepo, beforeRepo);
  assert.deepEqual(vaultSnapshot(blocked.vault), beforeVault);
  const withoutTime = ledger => jsonLines(ledger).map(({ ts, ...row }) => row);
  assert.deepEqual(withoutTime(blocked.ledger), withoutTime(saved.ledger));
});

test('draft history shows recorded rounds and missing fields in a path-free table', t => {
  const { ledger, run } = setup(t);
  const old = { format: 2, file: 'draft.md', event: 'claims', verdict: 'FAIL-as-sent', reply: 'old',
    ts: '2026-12-29T00:00:00.000Z', asked: ['sec:one'], findings: [{}] };
  const bytes = [
    old,
    { format: 2, file: 'other.md', event: 'claims', verdict: 'PASS', reply: 'other' },
    { format: 2, file: 'draft.md', event: 'fit', verdict: 'FITS' },
    { format: 2, file: 'draft.md', event: 'claims-unusable', reply: 'second', plugin: '0.30.0', parts: 2, final: true, bytes: 200 },
    { format: 2, file: 'draft.md', event: 'claims-provisional', reply: 'third', plugin: '0.30.0', parts: 2,
      final: true, asked: ['sec:one', 'sec:two'], findings: [], bytes: 200 },
    { format: 2, file: 'draft.md', event: 'claims', verdict: 'MERIT', plugin: '0.30.0' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n';
  writeFileSync(ledger, bytes);

  assert.deepEqual(run('history', 'draft.md'), {
    status: 0,
    stdout: [
      '| Round | Time | Plugin | Parts | Units asked | Findings | Result | Evidence in bytes |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 1 | 2026-12-29T00:00:00.000Z | not kept | - | 1 | 1 | FAIL-as-sent | not kept |',
      '| - (final) | not kept | 0.30.0 | 2 | not kept | not kept | unusable | 200 |',
      '| 2 (final) | not kept | 0.30.0 | 2 | 2 | 0 | provisional | 200 |',
      '| - | not kept | 0.30.0 | - | - | - | MERIT | - |',
      '',
    ].join('\n'),
    stderr: `ledger: ${realpathSync(ledger)}\n`,
  });
  assert.equal(readFileSync(ledger, 'utf8'), bytes);
});

test('new claims rows keep the installed plugin version', t => {
  const { ledger, reply, merit } = setup(t);
  assert.equal(reply({ unusable: true }).status, 1);
  assert.equal(reply().status, 0);
  assert.equal(merit().status, 0);
  assert.deepEqual(jsonLines(ledger).map(({ plugin }) => plugin), [PLUGIN, PLUGIN, PLUGIN]);
});

test('reply rows keep evidence bytes and a MERIT has no evidence size', t => {
  const { entry, ledger, reply, merit } = setup(t);
  const bytes = readFileSync(entry).length;
  assert.equal(reply({ unusable: true }).status, 1);
  assert.equal(reply().status, 0);
  assert.equal(merit().status, 0);
  assert.deepEqual(jsonLines(ledger).map(row => row.bytes), [bytes, bytes, undefined]);
});

test('joined replies keep the evidence size from before the cut', t => {
  const { cwd, vault, draft, ledger, run } = setup(t);
  const parent = '2026-01-01-long-source';
  const quote = 'The service completes each queued action and returns a new result.';
  put(vault, 'source', parent, { source_type: 'docs', source_url: 'https://example.org/long' },
    `# Long source\n\n${quote} ${'The conditions of the operation are described here. '.repeat(3)}\n\n${'A separate detail.\n'.repeat(60_000)}`);
  const cut = captureExcerpt(vault, parent, [quote], { title: 'Short excerpt', pluginRoot: REPO_ROOT });
  assert.equal(cut.state, 'created', JSON.stringify(cut));
  const note = put(vault, 'note', '2026-01-01-excerpt-note', { sources: [cut.id], confidence: 'medium' });
  const notePath = join(vault, 'notes', note + '.md');
  const expected = readFileSync(notePath).length + readFileSync(cut.path).length;
  writeFileSync(draft, `# Note\n\n${note}\n\n# Excerpt\n\n${cut.id}\n`);
  const folder = join(cwd, 'parts');
  const planned = run('evidence', draft, '--changed', '--parts', folder, '--json');
  assert.equal(planned.status, 0, planned.stderr);
  const { parts } = JSON.parse(planned.stdout);
  assert.equal(parts.length, 2);
  assert.ok(parts[0].bytes > expected, 'the note viewed on its own adds the whole source');
  for (const { number, path } of parts) {
    const prompt = readFileSync(path, 'utf8');
    const round = /"round": "(r-[a-f0-9]{12})"/.exec(prompt)?.[1];
    assert.ok(round);
    const units = [...prompt.matchAll(/^unit .* (u\d+) evidence:/gm)].map(([, unit]) => ({ unit, result: 'no-claims', claims: [] }));
    writeFileSync(join(folder, `part-${number}-reply.md`), JSON.stringify({ round, units, outside: [] }));
  }
  const recorded = run('record', draft, '--replies', folder);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(jsonLines(ledger).map(({ bytes, parts }) => ({ bytes, parts })), [{ bytes: expected, parts: 2 }]);
});
