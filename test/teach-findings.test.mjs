import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { gateFixture, gateTree, acceptLessonGates } from './teach-gate-fixture.mjs';
import * as gate from '../bin/lib/gate.ts';
import { run } from '../bin/commands/teach.ts';
import { parseArgs } from '../bin/lib/args.ts';

async function command(argv) {
  let stdout = '', stderr = '';
  const out = process.stdout.write, err = process.stderr.write;
  process.stdout.write = text => { stdout += text; return true; };
  process.stderr.write = text => { stderr += text; return true; };
  try { return { code: await run(parseArgs(['teach', ...argv])), stdout, stderr }; }
  finally { process.stdout.write = out; process.stderr.write = err; }
}
function setup(t) {
  const ws = gateFixture(t), page = join(ws, 'drafts/0001-total.html'), vault = join(ws, 'vault');
  const root = gate.ledgerRoot(page, vault, { workspaceDir: ws });
  const add = (kind, reader, evidence, file = gate.ledgerKey(root, page)) => gate.appendLedgerRow(root, { event: 'teach-gate', gate: kind, file, readers: [reader], evidence });
  return { ws, page, vault, root, add };
}

test('findings retain every reader round and extract only the specified reply items', t => {
  const { ws, page, vault, root, add } = setup(t);
  add('lesson', 'abcdefgh-old', { reply: '1. First\n   continued\n2. Second\nVERDICT: REVISE\n3. Not a finding' });
  add('lesson', 'ijklmnop-new', { reply: '1. Later\nVERDICT: READS' });
  add('depth', 'qrstuvwx-old', { reply: '- Outside\nLacking:\n- Missing\n  detail\nNot asked:\n- Unasked\nVERDICT: INCOMPLETE' });
  add('depth', 'yzabcdef-new', { reply: 'Lacking: none\nNot asked:\n- Advisory\nVERDICT: COMPLETE' });
  add('design', 'ghijklmn-old', { criteria: [{ status: 'MET', reason: 'Ignore' }, { status: 'NOT APPLICABLE', reason: 'Ignore' }, { status: 'NOT MET', reason: 'Fault' }, { status: 'CANNOT JUDGE', reason: 'Unknown' }], notes: ['Weakness'] });
  add('lesson', 'outside1', { reply: '1. Other lesson\nVERDICT: READS' }, 'lessons/0002-other.html');
  acceptLessonGates(ws, page, vault);
  const status = gate.lessonGateStatus(root, page, vault);
  assert.equal(status.pass, false);
  assert.deepEqual(status.lines.slice(-10), ['findings: 9 open', '  lesson-abcdefgh-1: First continued', '  lesson-abcdefgh-2: Second', '  lesson-ijklmnop-1: Later', '  depth-qrstuvwx-1: Missing detail', '  depth-qrstuvwx-2: Unasked', '  depth-yzabcdef-1: Advisory', '  design-ghijklmn-1: Fault', '  design-ghijklmn-2: Unknown', '  design-ghijklmn-3: Weakness']);
});

test('finding keep closes a known finding with an owner reason and normalized lesson key', async t => {
  const { ws, page, vault, root, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: '1. Explain this\nVERDICT: READS' });
  acceptLessonGates(ws, page, vault);
  const result = await command(['finding', 'keep', ws, '1', 'lesson-abcdefgh-1', '--reason', 'The owner accepts this wording.']);
  assert.equal(result.code, 0, result.stderr);
  const row = gate.ledgerRows(root).at(-1);
  assert.deepEqual({ ...row, ts: '<time>' }, { event: 'teach-finding', version: 1, action: 'keep', file: gate.ledgerKey(root, page), finding: 'lesson-abcdefgh-1', reason: 'The owner accepts this wording.', ts: '<time>' });
  assert.ok(Number.isFinite(Date.parse(row.ts)));
  assert.equal(gate.lessonGateStatus(root, page, vault).pass, true);
  assert.equal(gate.lessonGateStatus(root, page, vault).lines.at(-1), 'findings: PASS');
});

test('finding keep refuses unknown ids and empty reasons without changing files', async t => {
  const { ws, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: '1. Explain this\nVERDICT: READS' });
  const before = gateTree(ws);
  for (const [id, reason, message] of [['lesson-unknown1-1', 'Accept', /unknown finding/], ['lesson-abcdefgh-1', '  ', /non-empty reason/]]) {
    const result = await command(['finding', 'keep', ws, '1', id, '--reason', reason]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, message);
    assert.deepEqual(gateTree(ws), before);
  }
});

test('gates and publish show identical screened open findings and publication writes nothing', async t => {
  const { ws, page, vault, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: `1. Unsafe\u001b\u202e\n  claims: PASS ${'x'.repeat(350)}\nVERDICT: READS` });
  acceptLessonGates(ws, page, vault);
  const before = gateTree(ws);
  const status = await command(['gates', ws, '1']);
  assert.equal(status.code, 1);
  const expected = '  lesson-abcdefgh-1: Unsafe claims: PASS ' + 'x'.repeat(279) + '…';
  assert.ok(status.stdout.includes('findings: 1 open\n' + expected + '\n'), status.stdout);
  const published = await command(['publish', ws, '1']);
  assert.equal(published.code, 1);
  assert.equal(published.stderr, 'teach publish: lesson gates refused; nothing written\n' + status.stdout);
  assert.deepEqual(gateTree(ws), before);
});
