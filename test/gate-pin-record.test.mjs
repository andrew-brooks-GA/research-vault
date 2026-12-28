import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LEDGER_FILENAME } from '../bin/lib/gate-ledger.ts';
import { pinEvidencePrints } from '../bin/lib/pin-evidence.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { claimsFixture, codeRepo, gateReplyText, REPO_ROOT, testEnv } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const CODE_FILE = 'src/records.lua';
const MALFORMED_PINS = {
  'sym:hide': [{ id: '2026-01-01-fx-doc-nobody', key: 'dep', version: '1.2.3', evidence: '' }],
};
const CODE = `-- per 2026-01-01-fx-doc@dep=1.2.3
local function show()
  return 1
end

-- per 2026-01-01-fx-doc-nobody@dep=1.2.3
local function hide()
  return 2
end

-- per 2026-01-01-fx-doc
local function plain()
  return 3
end
`;

function repository(t) {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => writeFileSync(join(root, file), content);
  write(CODE_FILE, CODE);
  const ledger = join(root, LEDGER_FILENAME);
  const lastRow = () => JSON.parse(readFileSync(ledger, 'utf8').trimEnd().split('\n').at(-1));
  const gate = (...args) => {
    const result = spawnSync(process.execPath, [CLI, 'gate', ...args], {
      cwd: root, env: testEnv(), timeout: 20_000, encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `status=${result.status} signal=${result.signal} stderr=${result.stderr}`);
    return result.stdout;
  };
  const review = (file, verdict, { changed = false } = {}) => {
    const evidence = () => JSON.parse(gate('evidence', file, ...(changed ? ['--changed'] : []), '--json'));
    const replyFile = join(root, 'reply.json');
    if (verdict === 'MERIT') {
      for (let i = 0; i < 2; i++) {
        const dispatch = evidence();
        writeFileSync(replyFile, gateReplyText(dispatch, {}, true));
        gate('record', file, '--reply', replyFile, '--expect', dispatch.reviewHash);
      }
      const rows = readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      write('GATE-LOG.md', '## Decision\n' + rows.flatMap(row => row.findings.map(item => item.id)).join('\n') + '\n');
      const dispatch = JSON.parse(gate('evidence', file, '--changed', '--json'));
      gate('record', file, 'MERIT', 'Decision', '--expect', dispatch.reviewHash);
    } else {
      const dispatch = evidence();
      writeFileSync(replyFile, gateReplyText(dispatch, {}, verdict === 'FAIL-as-sent'));
      gate('record', file, '--reply', replyFile, '--expect', dispatch.reviewHash);
    }
    return lastRow();
  };
  return { root, vault, write, lastRow, gate, review };
}

function expectedPins(vault) {
  // The pin ids, keys, versions and unit names are fixture literals. Only the hashes use the print helper.
  const print = pinEvidencePrints(vault);
  return {
    'sym:show': [{ id: '2026-01-01-fx-doc', key: 'dep', version: '1.2.3', evidence: print('2026-01-01-fx-doc') }],
    'sym:hide': [{ id: '2026-01-01-fx-doc-nobody', key: 'dep', version: '1.2.3', evidence: print('2026-01-01-fx-doc-nobody') }],
  };
}

test('reviewed PASS records pins by code unit', (t) => {
  const { vault, review } = repository(t);
  assert.deepEqual(review(CODE_FILE, 'PASS').pins, expectedPins(vault));
});

test('MERIT records the pins of a decided unit', (t) => {
  const { vault, review } = repository(t);
  assert.deepEqual(review(CODE_FILE, 'MERIT').pins, expectedPins(vault));
});

test('reviewed FAIL-as-sent omits pins', (t) => {
  const { review } = repository(t);
  assert.equal(Object.hasOwn(review(CODE_FILE, 'FAIL-as-sent'), 'pins'), false);
});

test('manual MERIT records current pins of every code unit', (t) => {
  const { vault, review, write, gate, lastRow } = repository(t);
  review(CODE_FILE, 'PASS');
  write(CODE_FILE, CODE.replace('return 1', 'return 10'));
  appendFileSync(join(vault, 'sources', '2026-01-01-fx-doc-nobody.md'), '\nThe hiding behavior is now documented.\n');

  write('GATE-LOG.md', '## Decision\n');
  gate('record', CODE_FILE, 'MERIT', 'Decision', '--manual');
  assert.deepEqual(lastRow().pins, expectedPins(vault));
});

test('narrowed PASS writes only pins that its row covers', (t) => {
  const { vault, review, write, gate } = repository(t);
  review(CODE_FILE, 'PASS');
  write(CODE_FILE, CODE.replace('return 1', 'return 10'));
  appendFileSync(join(vault, 'sources', '2026-01-01-fx-doc.md'), '\nThe display behavior is now documented.\n');

  assert.deepEqual(JSON.parse(gate('evidence', CODE_FILE, '--changed', '--json')).changed, ['sym:show']);
  assert.deepEqual(review(CODE_FILE, 'PASS', { changed: true }).pins, {
    'sym:show': expectedPins(vault)['sym:show'],
  });
});

test('narrowed PASS omits a left-out unit with malformed standing pin items', (t) => {
  const { root, review, write, gate } = repository(t);
  // The older row verifies hide's pin. Carry-forward reads the newer standing row.
  review(CODE_FILE, 'PASS');
  claimsFixture(teachGate, root, CODE_FILE, 'PASS', { fields: { pins: MALFORMED_PINS } });
  write(CODE_FILE, CODE.replace('return 1', 'return 10'));

  assert.deepEqual(JSON.parse(gate('evidence', CODE_FILE, '--changed', '--json')).changed, ['sym:show']);
  const row = review(CODE_FILE, 'PASS', { changed: true });
  assert.equal(Object.hasOwn(row.pins ?? {}, 'sym:hide'), false);
});

test('gate evidence --changed asks again for a unit with malformed standing pin items', (t) => {
  const { root, write, gate } = repository(t);
  write(CODE_FILE, CODE.replace('2026-01-01-fx-doc@dep=1.2.3', '2026-01-01-fx-doc'));
  claimsFixture(teachGate, root, CODE_FILE, 'PASS', { fields: { pins: MALFORMED_PINS } });

  assert.deepEqual(JSON.parse(gate('evidence', CODE_FILE, '--changed', '--json')).changed, ['sym:hide']);
});

test('reviewed PASS omits pins to superseded entries', (t) => {
  const { review, write } = repository(t);
  const superseded = CODE.replace('2026-01-01-fx-doc-nobody@', '2026-01-01-fx-gone@');
  write(CODE_FILE, superseded);
  assert.equal(Object.hasOwn(review(CODE_FILE, 'PASS').pins ?? {}, 'sym:hide'), false);

  write(CODE_FILE, superseded.replace('2026-01-01-fx-doc@dep=1.2.3', '2026-01-01-fx-doc'));
  assert.equal(Object.hasOwn(review(CODE_FILE, 'PASS'), 'pins'), false);
});

test('reviewed Markdown PASS omits pins', (t) => {
  const { root, review, write } = repository(t);
  const file = 'docs/records.md';
  const draft = '# Show\n\nDisplays a file.\n\n## Hide\n\nHides a file.\n';
  write(file, draft);
  // A hand-written claims row can put a pin under a Markdown unit. A narrowed review must not copy it.
  claimsFixture(teachGate, root, file, 'PASS', { fields: {
    pins: { 'sec:hide': [{ id: '2026-01-01-fx-doc-nobody', key: 'dep', version: '1.2.3', evidence: 'stored-print' }] },
  } });
  write(file, draft.replace('Displays a file.', 'Displays two files.'));

  assert.equal(Object.hasOwn(review(file, 'PASS', { changed: true }), 'pins'), false);
});

test('a literal row without pin items omits pins', (t) => {
  const { root, lastRow } = repository(t);
  claimsFixture(teachGate, root, CODE_FILE, 'PASS');
  assert.equal(Object.hasOwn(lastRow(), 'pins'), false);
});
