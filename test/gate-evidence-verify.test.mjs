import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { reviewRequest } from '../bin/lib/codex-review.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { codeRepo, put, REPO_ROOT, testEnv } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const CODE_FILE = 'src/a.lua';
const CODE = [
  '-- per 2026-01-01-fx-doc@dep=1.2.3',
  'local function show()',
  '  return 1',
  'end',
  '',
  '-- per 2026-01-01-fx-experiment@other=1.2.3',
  'local function hide()',
  '  return 2',
  'end',
  '',
].join('\n');
const ENTRIES = [
  '2026-01-01-fx-doc [source, active]',
  '2026-01-01-fx-experiment [experiment, active]',
];

function fixture(t) {
  const { root, vault, cfg } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const date = new Date().toISOString().slice(0, 10);
  const verifications = [{ date, by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }];
  put(vault, 'source', '2026-01-01-fx-doc',
    { source_type: 'article', source_url: 'https://example.org/fx', verifications },
    '# Show a value\n\nThe show function returns the number one without reading any input. ' +
    'The caller can inspect or store the returned number. The function does not print to standard output or change the value of a variable outside its body.\n');
  put(vault, 'experiment', '2026-01-01-fx-experiment',
    { provider: 'local', model_id: 'none', date_run: date, task: 'run hide', outcome: 'success', verifications },
    '# Hide a value\n\nCalling hide returned the number two.\n');
  cfg.code.versions.other = { file: 'deps.txt', pattern: '^other (\\S+)' };
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg));
  const draft = join(root, CODE_FILE);
  writeFileSync(draft, CODE);
  const writeVersions = version => writeFileSync(join(root, 'deps.txt'), `dep ${version}\nother 1.2.3\n`);
  writeVersions('1.2.3');
  return { root, vault, draft, writeVersions };
}

function gate(root, ...args) {
  const run = spawnSync(process.execPath, [CLI, 'gate', ...args], {
    cwd: root, encoding: 'utf8', timeout: 20_000, env: testEnv(),
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

function evidenceLines(output) {
  const lines = output.trimEnd().split('\n');
  assert.match(lines.pop(), /^review hash: [a-f0-9]{64}$/);
  return lines;
}

function record(root) {
  const { reviewHash } = JSON.parse(gate(root, 'evidence', CODE_FILE, '--changed', '--json'));
  gate(root, 'record', CODE_FILE, 'PASS', '--expect', reviewHash);
}

test('unrecorded fresh pins follow their ok unit lines', t => {
  const { root } = fixture(t);
  assert.deepEqual(evidenceLines(gate(root, 'evidence', CODE_FILE, '--changed')), [
    ...ENTRIES,
    'changed units: sym:show, sym:hide',
    'unit sym:show src/a.lua:1-4 ok evidence:whole-draft',
    'verify sym:show 2026-01-01-fx-doc@dep=1.2.3',
    'unit sym:hide src/a.lua:6-9 ok evidence:whole-draft',
    'verify sym:hide 2026-01-01-fx-experiment@other=1.2.3',
  ]);
});

test('recording both pins clears the changed evidence worklist', t => {
  const { root } = fixture(t);
  record(root);
  assert.deepEqual(evidenceLines(gate(root, 'evidence', CODE_FILE, '--changed')), [
    ...ENTRIES,
    'changed units: none',
  ]);
});

test('moving one pin reopens only its verification and preserves both content approvals', t => {
  const { root, draft, writeVersions } = fixture(t);
  record(root);
  writeFileSync(draft, CODE.replace('@dep=1.2.3', '@dep=2.0.0'));
  writeVersions('2.0.0');
  assert.deepEqual(evidenceLines(gate(root, 'evidence', CODE_FILE, '--changed')), [
    ...ENTRIES,
    'changed units: sym:show',
    'unit sym:show src/a.lua:1-4 ok evidence:whole-draft',
    'verify sym:show 2026-01-01-fx-doc@dep=2.0.0',
  ]);
  const { units } = JSON.parse(gate(root, 'evidence', CODE_FILE, '--changed', '--json'));
  assert.deepEqual(units, [
    { unit: 'sym:show', start: 1, end: 4, status: 'ok', basis: 'whole-draft', approval: 'approved',
      verify: [{ id: '2026-01-01-fx-doc', key: 'dep', version: '2.0.0' }] },
    { unit: 'sym:hide', start: 6, end: 9, status: 'ok', basis: 'whole-draft', approval: 'approved' },
  ]);
});

test('editing a recorded declaration body makes its evidence approval pending', t => {
  const { root, draft } = fixture(t);
  record(root);
  writeFileSync(draft, CODE.replace('return 1', 'return 3'));
  const { units } = JSON.parse(gate(root, 'evidence', CODE_FILE, '--json'));
  assert.equal(units.find(({ unit }) => unit === 'sym:show').approval, 'pending');
});

test('whole-draft evidence lists unrecorded pins between the entries and review hash', t => {
  const { root } = fixture(t);
  assert.deepEqual(evidenceLines(gate(root, 'evidence', CODE_FILE)), [
    ...ENTRIES,
    'verify sym:show 2026-01-01-fx-doc@dep=1.2.3',
    'verify sym:hide 2026-01-01-fx-experiment@other=1.2.3',
  ]);
});

test('an unrecorded stale pin follows its existing stale unit line', t => {
  const { root, writeVersions } = fixture(t);
  writeVersions('2.0.0');
  const lines = evidenceLines(gate(root, 'evidence', CODE_FILE, '--changed'));
  const stale = lines.findIndex(line => line.startsWith('unit sym:show '));
  assert.deepEqual(lines.slice(stale, stale + 2), [
    'unit sym:show src/a.lua:1-4 stale (dep 1.2.3 -> 2.0.0) evidence:whole-draft',
    'verify sym:show 2026-01-01-fx-doc@dep=1.2.3',
  ]);
});

test('Markdown evidence keeps its text and JSON byte for byte', t => {
  const { root, vault } = fixture(t);
  const bytes = statSync(join(vault, 'sources', '2026-01-01-fx-doc.md')).size;
  writeFileSync(join(root, 'docs', 'd.md'), '# Claim\n\nSee 2026-01-01-fx-doc.\n');
  assert.equal(gate(root, 'evidence', 'docs/d.md'), `2026-01-01-fx-doc [source, active]
review hash: fedbebb668c1a929e6039ee037277abf969c943bb7fe8faa633497eab869e1c3
`);
  assert.equal(gate(root, 'evidence', 'docs/d.md', '--json'), `{
  "entries": [
    {
      "id": "2026-01-01-fx-doc",
      "type": "source",
      "status": "active",
      "stale": false,
      "noBody": false,
      "bytes": ${bytes}
    }
  ],
  "uncovered": [],
  "units": [
    {
      "unit": "sec:claim",
      "start": 1,
      "end": 3,
      "status": "prose",
      "basis": "own"
    }
  ],
  "size": {
    "units": 1,
    "entries": 1,
    "bytes": ${bytes},
    "behindNotes": {
      "entries": 0,
      "bytes": 0
    },
    "wholeFileUnits": [],
    "uncitedUnits": []
  },
  "reviewHash": "fedbebb668c1a929e6039ee037277abf969c943bb7fe8faa633497eab869e1c3"
}
`);
});

test('a Codex review request accepts fresh unrecorded pins and carries their verify lines', t => {
  const { draft, vault } = fixture(t);
  const request = reviewRequest(teachGate, { draft, vault });
  const lines = request.prompt.split('Evidence (read ONLY these vault entries):\n')[1].trimEnd().split('\n');
  assert.deepEqual(lines.filter(line => line.startsWith('verify ')), [
    'verify sym:show 2026-01-01-fx-doc@dep=1.2.3',
    'verify sym:hide 2026-01-01-fx-experiment@other=1.2.3',
  ]);
});
