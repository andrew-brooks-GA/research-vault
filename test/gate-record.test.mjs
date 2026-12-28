import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGateRequest } from '../bin/commands/gate.ts';
import { LEDGER_FILENAME, ledgerRows } from '../bin/lib/gate-ledger.ts';
import { planRound, prepareRound } from '../bin/lib/gate-round.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { fixtureVault, parseArgs, tmpVault } from './helpers.mjs';

const ENTRY = '2026-01-01-fx-doc';
const guidance = 'Supply evidence.';
const failing = { result: 'reviewed', claims: [{ claim: 'A disputed fact.', verdict: 'unsupported', evidence: [], fix: guidance }] };

function setup(t, text = `# First\n\nSee ${ENTRY}.\n\n# Second\n\nSee ${ENTRY}.\n`) {
  const root = tmpVault('rv-record-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  assert.equal(realpathSync(vault), join(realpathSync(root), 'vault'));
  const draft = join(root, 'draft.md');
  const path = join(root, LEDGER_FILENAME);
  const log = join(root, 'GATE-LOG.md');
  const source = join(vault, 'sources', ENTRY + '.md');
  writeFileSync(draft, text);
  writeFileSync(log, '## Decision\n');
  const plan = (options = {}) => planRound(prepareRound(teachGate, root, draft, vault, new Date()), { changed: true, ...options });
  const bytes = (round, answers = {}, outside = []) => Buffer.from(JSON.stringify({
    round: round.reply.code,
    units: round.reply.units.flatMap(({ handle, unit }) => answers[unit] === null ? [] : [{
      unit: handle, ...(answers[unit] ?? { result: 'no-claims', claims: [] }),
    }]),
    outside,
  }));
  const record = (round, answer = bytes(round), options = {}) => teachGate.record(root, draft, vault, {
    extra: [], expect: round.reviewHash, reply: answer, ...options,
  });
  const merit = (options = {}) => teachGate.record(root, draft, vault, { extra: [], note: 'Decision', ...options });
  return { root, vault, draft, path, log, source, plan, bytes, record, merit,
    rows: () => ledgerRows(root), status: () => teachGate.gateStatus(root, draft, { vaultPath: vault }) };
}

function failedRounds(fixture) {
  for (let i = 0; i < 2; i++) {
    const round = fixture.plan();
    assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:first': failing })).status, 0);
  }
}

test('a clean reply records PASS', t => {
  const fixture = setup(t);
  assert.equal(fixture.record(fixture.plan()).status, 0);
  const [row] = fixture.rows();
  assert.deepEqual([row.format, row.event, row.verdict, row.covers], [2, 'claims', 'PASS', ['sec:first', 'sec:second']]);
  assert.equal(fixture.status().verdict, 'PASS');
});

test('a failing reply records FAIL-as-sent with its findings', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:first': failing })).status, 0);
  const [row] = fixture.rows();
  assert.equal(row.verdict, 'FAIL-as-sent');
  assert.match(row.findings[0].id, /^F-[a-f0-9]{8}$/);
  assert.deepEqual([row.findings[0].unit, row.findings[0].fix], ['sec:first', guidance]);
  assert.deepEqual(fixture.plan().asked, ['sec:first']);
});

test('a reply that leaves a unit out records a provisional row and gives no verdict', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:second': null })).status, 0);
  const [row] = fixture.rows();
  assert.equal(row.event, 'claims-provisional');
  assert.equal(Object.hasOwn(row, 'verdict'), false);
  assert.equal(row.judged['sec:second'].state, 'unanswered');
  assert.equal(fixture.status().verdict, null);
});

test('gate record with the word PASS is refused', t => {
  const fixture = setup(t);
  const names = readFileSync(fixture.log);
  assert.deepEqual(parseGateRequest(parseArgs(['gate', 'record', fixture.draft, 'PASS'])), { subcommand: 'usage' });
  assert.equal(existsSync(fixture.path), false);
  assert.deepEqual(readFileSync(fixture.log), names);
});

test('gate record refuses --dispatch as an unknown option', t => {
  const fixture = setup(t);
  assert.throws(() => parseArgs(['gate', 'record', fixture.draft, '--dispatch', 'a'.repeat(64)]), /unknown option --dispatch/);
  assert.equal(existsSync(fixture.path), false);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('an unusable reply records its reason and uses up no round', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  assert.equal(fixture.record(round, Buffer.from('not a reply')).status, 1);
  const [row] = fixture.rows();
  assert.equal(row.event, 'claims-unusable');
  assert.equal(typeof row.reason, 'string');
  assert.equal(Object.hasOwn(row, 'asked'), false);
  assert.deepEqual(fixture.plan().asked, ['sec:first', 'sec:second']);
});

test('two unusable replies from two dispatches are two rows', t => {
  const fixture = setup(t);
  const first = fixture.plan();
  const reply = Buffer.from('not a reply');
  assert.equal(fixture.record(first, reply).status, 1);
  const second = fixture.plan();
  assert.notEqual(first.reviewHash, second.reviewHash);
  assert.equal(fixture.record(second, reply).status, 1);
  assert.deepEqual(fixture.rows().map(row => row.event), ['claims-unusable', 'claims-unusable']);
});

test('the same reply recorded twice leaves one row', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const reply = fixture.bytes(round);
  assert.equal(fixture.record(round, reply).status, 0);
  const before = readFileSync(fixture.path);
  const repeated = fixture.record(round, reply);
  assert.equal(repeated.status, 0, repeated.text);
  assert.equal(repeated.text, 'already recorded');
  assert.deepEqual(readFileSync(fixture.path), before);
});

test('a second reviewer with the same findings uses up a second round', t => {
  const fixture = setup(t);
  const answers = { 'sec:first': failing, 'sec:second': failing };
  const first = fixture.plan();
  const firstResult = fixture.record(first, fixture.bytes(first, answers));
  assert.equal(firstResult.status, 0, firstResult.text);
  const second = fixture.plan();
  assert.deepEqual(second.asked, first.asked);
  assert.notEqual(second.reviewHash, first.reviewHash);
  const secondResult = fixture.record(second, fixture.bytes(second, answers));
  assert.equal(secondResult.status, 0, secondResult.text);
  assert.deepEqual(fixture.plan().needsDecision, ['sec:first', 'sec:second']);
});

test('a second reply to one dispatch is refused', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  assert.equal(fixture.record(round).status, 0);
  const ledger = readFileSync(fixture.path);
  assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:first': failing })).status, 1);
  assert.deepEqual(readFileSync(fixture.path), ledger);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('a changed entry refuses the dispatched reply without changing the ledger or log', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  appendFileSync(fixture.source, '\nThe evidence changed.\n');
  const current = fixture.plan();
  const result = fixture.record(round);
  assert.equal(result.status, 1);
  assert.match(result.text, /draft, a file beside it, the evidence, the ledger/);
  assert.ok(result.text.includes(current.reviewHash.slice(0, 12)));
  assert.equal(existsSync(fixture.path), false);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('a third ordinary round leaves out the unit that used both rounds', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const round = fixture.plan({ changed: false });
  assert.ok(!round.asked.includes('sec:first'));
  const before = readFileSync(fixture.path);
  const result = fixture.record(round, fixture.bytes(round, { 'sec:first': failing }));
  assert.equal(result.status, 0);
  assert.equal(fixture.rows().at(-1).event, 'claims-provisional');
  assert.ok(readFileSync(fixture.path).subarray(0, before.length).equals(before));
});

test('a clean round beside a unit that waits for a decision records a provisional row', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  appendFileSync(fixture.draft, '\n# Third\n\nA new section.\n');
  const round = fixture.plan();
  assert.deepEqual(round.asked, ['sec:third']);
  const recorded = fixture.record(round);
  assert.equal(recorded.status, 0, recorded.text);
  const row = fixture.rows().at(-1);
  assert.equal(row.event, 'claims-provisional');
  assert.equal(Object.hasOwn(row, 'verdict'), false);
  assert.equal(fixture.status().verdict, null);
});

test('a clean final round records no PASS', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const round = fixture.plan({ final: true });
  assert.equal(fixture.record(round).status, 0);
  assert.deepEqual([fixture.rows().at(-1).event, fixture.rows().at(-1).final, fixture.status().verdict], ['claims-provisional', true, null]);
});

test('a final round with an unanswered unit leaves every pending unit to a decision', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const round = fixture.plan({ final: true });
  assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:first': null })).status, 0);
  assert.deepEqual(fixture.plan().needsDecision, ['sec:first', 'sec:second']);
});

test('a second final round is refused', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  assert.equal(fixture.record(fixture.plan({ final: true })).status, 0);
  const final = fixture.plan({ final: true });
  assert.match(final.finalProblem, /has had its final round/);
  const before = readFileSync(fixture.path);
  assert.equal(fixture.record(final).status, 1);
  assert.deepEqual(readFileSync(fixture.path), before);
});

test('MERIT is refused when no log has the heading', t => {
  const fixture = setup(t);
  const result = fixture.merit({ manual: true, note: 'Absent' });
  assert.equal(result.status, 1);
  assert.match(result.text, /GATE-LOG.md has no such heading/);
  assert.equal(existsSync(fixture.path), false);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('MERIT is refused when the section leaves out a finding id', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const before = readFileSync(fixture.path);
  const log = fixture.rows().flatMap(row => row.findings.map(item => item.id)).join('\n');
  writeFileSync(fixture.log, '## Decision\n## Another section\n' + log);
  const result = fixture.merit({ expect: fixture.plan().reviewHash });
  assert.equal(result.status, 1);
  assert.match(result.text, /needs the finding ids/);
  assert.deepEqual(readFileSync(fixture.path), before);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n## Another section\n' + log);
});

test('MERIT is refused while a unit has a round left', t => {
  const fixture = setup(t);
  const result = fixture.merit({ expect: fixture.plan().reviewHash });
  assert.equal(result.status, 1);
  assert.match(result.text, /sec:first, sec:second/);
  assert.equal(existsSync(fixture.path), false);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('MERIT is refused with a hash from before the last edit', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const before = readFileSync(fixture.path);
  const round = fixture.plan();
  appendFileSync(fixture.draft, '\nAnother line.\n');
  const result = fixture.merit({ expect: round.reviewHash });
  assert.equal(result.status, 1);
  assert.match(result.text, /draft, a file beside it, the evidence, the ledger/);
  assert.ok(result.text.includes(fixture.plan().reviewHash.slice(0, 12)));
  assert.deepEqual(readFileSync(fixture.path), before);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('MERIT with every id in the section approves the draft', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const ids = fixture.rows().flatMap(row => row.findings.map(item => item.id));
  appendFileSync(fixture.log, ids.join('\n') + '\n');
  assert.equal(fixture.merit({ expect: fixture.plan().reviewHash }).status, 0);
  assert.deepEqual(fixture.rows().at(-1).merit, ids);
  assert.equal(fixture.status().verdict, 'MERIT');
});

test('a manual MERIT is shown as manual', t => {
  const fixture = setup(t);
  assert.equal(fixture.merit({ manual: true }).status, 0);
  assert.equal(fixture.rows()[0].manual, true);
  assert.equal(fixture.status().verdict, 'MERIT (manual)');
});

test('a clean packet reply records nothing', t => {
  const fixture = setup(t);
  const round = fixture.plan({ mode: 'packet' });
  assert.equal(fixture.record(round).status, 1);
  assert.equal(existsSync(fixture.path), false);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('a failing packet reply keeps no unit', t => {
  const fixture = setup(t);
  const round = fixture.plan({ mode: 'packet' });
  assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:first': failing })).status, 0);
  assert.equal(fixture.rows()[0].mode, 'packet');
  assert.deepEqual(fixture.plan().asked, ['sec:first', 'sec:second']);
});

test('a missing quote is printed and the verdict stays PASS', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const answer = { result: 'reviewed', claims: [{
    claim: 'The entry details the feature.', verdict: 'supported', evidence: [{ id: ENTRY, quote: 'Missing fixture phrase.' }],
  }] };
  const result = fixture.record(round, fixture.bytes(round, { 'sec:first': answer }));
  assert.equal(result.status, 0);
  assert.match(result.text, /quote missing: sec:first/);
  assert.equal(fixture.rows()[0].quotes.missing, 1);
  assert.equal(fixture.status().verdict, 'PASS');
});

test('the requested model is stored and the observed one is unknown', t => {
  const fixture = setup(t);
  assert.equal(fixture.record(fixture.plan(), undefined, { requested: 'test-model/high' }).status, 0);
  assert.deepEqual(fixture.rows()[0].reviewedBy, {
    requested: { model: 'test-model', effort: 'high' }, observed: { model: 'unknown', effort: 'unknown' },
  });
});

function whileWaiting(t, fixture, change) {
  const lock = join(fixture.root, '.research-vault-ledger.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner.json'), '{}');
  t.mock.method(Atomics, 'wait', () => {
    change();
    rmSync(lock, { recursive: true });
    return 'timed-out';
  });
}

test('an entry changed while the recorder waits for the lock refuses the reply', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  whileWaiting(t, fixture, () => appendFileSync(fixture.source, '\nChanged while waiting.\n'));
  const result = fixture.record(round);
  assert.equal(result.status, 1);
  assert.match(result.text, /draft, a file beside it, the evidence, the ledger/);
  assert.ok(result.text.includes(fixture.plan().reviewHash.slice(0, 12)));
  assert.equal(existsSync(fixture.path), false);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('a row added by another recorder while this one waits refuses the reply', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const row = { format: 2, event: 'claims-unusable', file: 'draft.md', reason: 'fixture' };
  const bytes = JSON.stringify(row) + '\n';
  whileWaiting(t, fixture, () => writeFileSync(fixture.path, bytes));
  const result = fixture.record(round);
  assert.equal(result.status, 1);
  assert.match(result.text, /draft, a file beside it, the evidence, the ledger/);
  assert.ok(result.text.includes(fixture.plan().reviewHash.slice(0, 12)));
  assert.equal(readFileSync(fixture.path, 'utf8'), bytes);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('an image changed while the recorder waits for the lock refuses the reply', t => {
  const fixture = setup(t);
  const { root, vault } = fixture;
  const draft = join(root, 'lessons', '0001-example.html');
  const image = join(root, 'assets', 'example.png');
  mkdirSync(join(root, 'lessons'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'MISSION.md'), '# Mission\n');
  writeFileSync(draft, '<section data-block="note"><img src="../assets/example.png"></section>');
  writeFileSync(image, Buffer.from('old image fixture'));
  const plan = () => planRound(prepareRound(teachGate, root, draft, vault, new Date()), { changed: true });
  const round = plan();
  whileWaiting(t, fixture, () => writeFileSync(image, Buffer.from('new image fixture')));
  const result = teachGate.record(root, draft, vault, { extra: [], reply: fixture.bytes(round), expect: round.reviewHash });
  assert.equal(result.status, 1);
  assert.match(result.text, /draft, a file beside it, the evidence, the ledger/);
  assert.ok(result.text.includes(plan().reviewHash.slice(0, 12)));
  assert.equal(existsSync(fixture.path), false);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('a pending script makes a clean reply provisional without --ack-scripts', t => {
  const { root, vault, bytes, rows } = setup(t);
  mkdirSync(join(root, 'lessons'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(root, 'assets', 'custom.js'), 'console.log("fixture");\n');
  const draft = join(root, 'lessons', '0001-example.html');
  writeFileSync(draft, '<section data-block="note">A note.</section><script src="../assets/custom.js"></script>');
  const round = planRound(prepareRound(teachGate, root, draft, vault, new Date()), { changed: true });
  assert.deepEqual(round.scripts, ['script:../assets/custom.js']);
  const result = teachGate.record(root, draft, vault, { extra: [], reply: bytes(round), expect: round.reviewHash });
  assert.equal(result.status, 0, result.text);
  assert.equal(rows()[0].event, 'claims-provisional');
  assert.equal(teachGate.gateStatus(root, draft, { vaultPath: vault }).verdict, null);
});
