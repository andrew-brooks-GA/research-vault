import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../bin/commands/gate.ts';
import * as contract from '../bin/lib/gate-contract.ts';
import { renderRound } from '../bin/lib/gate-render.ts';
import { LEDGER_FILENAME, ledgerRows, readLedgerState } from '../bin/lib/gate-ledger.ts';
import { planRound, prepareRound, roundAttempts } from '../bin/lib/gate-round.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { captureCommandOutput, fixtureVault, parseArgs, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const ENTRY = '2026-01-01-fx-doc';
const CLI = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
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
  const plan = (options = {}) => planDraft(root, draft, vault, options);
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

function planDraft(root, draft, vault, options = {}) {
  const state = readLedgerState(root);
  const ledger = () => state;
  const prepared = prepareRound(teachGate, root, draft, vault, new Date(), { ledger });
  const attempt = 1 + roundAttempts(state.byFile.get(prepared.review.snapshot.file) ?? []);
  return planRound(prepared, { attempt, changed: true, ...options });
}

function failedRounds(fixture) {
  for (let i = 0; i < 2; i++) {
    const round = fixture.plan();
    assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:first': failing })).status, 0);
  }
}

function prepareRecordCommand(t, { root, vault, draft }, round, answer) {
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault' }));
  const reply = join(root, 'reply.json');
  writeFileSync(reply, answer);
  return async () => {
    const output = captureCommandOutput(t);
    const status = await run(parseArgs(['gate', 'record', draft, '--vault', vault, '--cwd', root,
      '--reply', reply, '--expect', round.reviewHash]));
    return { status, ...output };
  };
}

const recordCommand = (...args) => prepareRecordCommand(...args)();

const provisionalLines = text => text.split('\n').filter(line => line.startsWith('provisional:'));

test('the gate contract defines the evidence bases', () => {
  assert.deepEqual(contract.EVIDENCE_BASES, ['own', 'section', 'parent', 'whole-draft', 'none']);
});

test('the gate contract exposes readonly actions', () => {
  assert.ok(Object.isFrozen(contract.GATE_ACTIONS));
});

test('the explicit attempt changes the round hash with the other inputs held fixed', async t => {
  const fixture = setup(t);
  const prepared = prepareRound(teachGate, fixture.root, fixture.draft, fixture.vault, new Date());
  const first = planRound(prepared, { attempt: 1, changed: true });
  const second = planRound(prepared, { attempt: 2, changed: true });
  assert.deepEqual(second.asked, first.asked);
  assert.notEqual(second.reviewHash, first.reviewHash);
  const { roundHash } = await import('../bin/lib/gate-round.ts');
  assert.equal(roundHash(second), second.reviewHash);
});

test('a round renders and binds the evidence view it resolved', t => {
  const fixture = setup(t, `# First\n\nSee ${ENTRY}.\n`);
  const now = new Date('2026-01-01T00:00:00Z');
  const prepared = prepareRound(teachGate, fixture.root, fixture.draft, fixture.vault, now);
  const { evidence } = prepared.review;
  const original = readFileSync(fixture.source);
  const print = evidence.fingerprint(ENTRY);
  assert.match(print, /^[a-f0-9]{64}$/);
  const attempt = { attempt: 1, changed: true };
  const before = planRound(prepared, attempt);

  writeFileSync(fixture.source, original.toString('utf8').replace(/^status: active$/m, 'status: superseded') + '\nChanged body.\n');
  const round = planRound(prepared, attempt);
  assert.equal(round.evidence.entries.length, 1);
  assert.equal(round.evidence.entries[0].bytes, original.length);
  assert.deepEqual(round.unitEvidence.get('sec:first').entries, [{ id: ENTRY, print }]);
  assert.match(renderRound('draft.md', round), /^2026-01-01-fx-doc \[source, active[^\n]*\]\n/);
  assert.equal(round.reviewHash, before.reviewHash);
  const fresh = prepareRound(teachGate, fixture.root, fixture.draft, fixture.vault, now);
  assert.notEqual(planRound(fresh, attempt).reviewHash, round.reviewHash);
});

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

test('a reply that leaves a unit out names the unanswered unit', async t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const result = await recordCommand(t, fixture, round, fixture.bytes(round, { 'sec:second': null }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(provisionalLines(result.stdout), ['provisional: sec:second has no usable answer: the reply omits this handle']);
  const [row] = fixture.rows();
  assert.equal(row.event, 'claims-provisional');
  assert.equal(Object.hasOwn(row, 'verdict'), false);
  assert.equal(row.judged['sec:second'].state, 'unanswered');
  assert.equal(fixture.status().verdict, null);
});

test('gate record with the word PASS is refused', t => {
  const fixture = setup(t);
  assertUsageRefusal(fixture, ['PASS'], /^usage: research-vault gate /m);
});

test('gate record refuses --dispatch as an unknown option', t => {
  const fixture = setup(t);
  assertUsageRefusal(fixture, ['--dispatch', 'a'.repeat(64)], /unknown option --dispatch/);
});

function assertUsageRefusal({ draft, root, vault, path, log }, tail, message) {
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault' }));
  const before = readFileSync(log);
  const out = join(root, 'stdout.txt');
  const err = join(root, 'stderr.txt');
  const streams = [openSync(out, 'w'), openSync(err, 'w')];
  try {
    const { status, signal, error } = spawnSync(process.execPath,
      [CLI, 'gate', 'record', draft, ...tail, '--vault', vault],
      { cwd: root, env: testEnv(), stdio: ['ignore', ...streams], timeout: 10_000 });
    const stderr = readFileSync(err, 'utf8');
    assert.deepEqual({ status, signal, error }, { status: 2, signal: null, error: undefined }, stderr);
    assert.match(stderr, message);
    assert.equal(readFileSync(out, 'utf8'), '');
  } finally {
    streams.forEach(closeSync);
  }
  assert.equal(existsSync(path), false);
  assert.deepEqual(readFileSync(log), before);
}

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

test('an unread whole reply is refused without writing a ledger row', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const reply = Buffer.from(JSON.stringify({ round: round.reply.code, units: [], outside: [], unread: ['draft.md'] }));
  const result = fixture.record(round, reply);
  assert.equal(existsSync(fixture.path), false);
  assert.deepEqual(result, { status: 1, text: 'gate: draft.md: the reviewer could not read draft.md; nothing recorded' });
});

test('the recorder gives unread precedence over faulty units without changing files', async t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const reply = JSON.stringify({ round: round.reply.code, unread: ['draft.md'], units: null, outside: [] });
  const record = prepareRecordCommand(t, fixture, round, reply);
  const before = vaultSnapshot(fixture.root);
  assert.deepEqual(await record(), {
    status: 1, stdout: '', stderr: 'gate: draft.md: the reviewer could not read draft.md; nothing recorded\n',
  });
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

const REPLY_MARKER = 'private repository marker';
for (const [name, claim, fault] of [
  ['field name', { ...failing.claims[0], [REPLY_MARKER]: true }, 'units[0].claims[0] has an unknown field'],
  ['wrong value', { ...failing.claims[0], fix: { text: REPLY_MARKER } }, 'units[0].claims[0].fix must be text'],
]) {
  test(`the recorder keeps a private ${name} out of the schema diagnostic`, async t => {
    const fixture = setup(t);
    const round = fixture.plan();
    const reply = fixture.bytes(round, { 'sec:first': { ...failing, claims: [claim] } });
    const record = prepareRecordCommand(t, fixture, round, reply);
    mkdirSync(join(fixture.vault, '_index'));
    const otherFiles = () => {
      const files = vaultSnapshot(fixture.root);
      delete files[fixture.path];
      delete files[join(fixture.vault, '_index', 'usage.jsonl')];
      return files;
    };
    const before = otherFiles();
    const result = await record();
    const reason = `the reply does not match the reply schema: ${fault}`;
    assert.equal(result.status, 1);
    assert.equal(result.stderr.split('\n')[0], `unusable claims reply: ${reason}`);
    assert.ok(!(result.stdout + result.stderr).includes(REPLY_MARKER));
    const [row] = fixture.rows();
    assert.equal(row.event, 'claims-unusable');
    assert.equal(row.reason, reason);
    assert.deepEqual(otherFiles(), before);
  });
}

test('a corrected copy is recorded for the same round', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const reply = fixture.bytes(round);
  const malformed = reply.subarray(0, -1);
  assert.equal(fixture.record(round, malformed).status, 1);
  assert.equal(fixture.plan().reviewHash, round.reviewHash);
  const corrected = fixture.record(round, reply);
  assert.equal(corrected.status, 0, corrected.text);
  assert.deepEqual(fixture.rows().map(row => [row.event, row.round]), [
    ['claims-unusable', round.reviewHash], ['claims', round.reviewHash],
  ]);
  const before = readFileSync(fixture.path);
  assert.deepEqual(fixture.record(round, malformed), { status: 1, text: 'already recorded' });
  assert.deepEqual(fixture.record(round, reply), { status: 0, text: 'already recorded' });
  assert.deepEqual(readFileSync(fixture.path), before);
});

test('a new round cannot reuse a legacy round hash after an unusable row', t => {
  const fixture = setup(t);
  assert.equal(fixture.record(fixture.plan(), Buffer.from('bad JSON')).row.event, 'claims-unusable');
  // The old planner counted the unusable row. A provisional reply with no
  // answers kept the same worklist for the next round.
  const legacy = fixture.plan({ attempt: 2 });
  appendFileSync(fixture.path, JSON.stringify({
    format: 2, file: 'draft.md', event: 'claims-provisional', round: legacy.reviewHash,
  }) + '\n');
  const next = fixture.plan();
  assert.deepEqual(next.asked, legacy.asked);
  assert.notEqual(next.reviewHash, legacy.reviewHash);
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

test('a different reply after a usable reply is refused without writing', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  assert.equal(fixture.record(round, Buffer.from('bad JSON')).row.event, 'claims-unusable');
  assert.equal(fixture.record(round).status, 0);
  const ledger = readFileSync(fixture.path);
  const refused = fixture.record(round, fixture.bytes(round, { 'sec:first': failing }));
  assert.equal(refused.status, 1);
  assert.match(refused.text, /a different reply was already recorded for this round/);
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
  assert.match(result.text, /It may be that the draft or a file beside it, the evidence, the ledger or the evidence of a pin changed/);
  assert.ok(result.text.includes(current.reviewHash));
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

test('a third ordinary round on a unit is refused', t => {
  const fixture = setup(t);
  const first = fixture.plan();
  assert.equal(fixture.record(first, fixture.bytes(first, { 'sec:first': failing })).status, 0);

  // The whole-draft dispatch from attempt two is retained by the caller while
  // the recorder receives the changed-units dispatch from the same attempt.
  const earlier = fixture.plan({ changed: false });
  const second = fixture.plan();
  assert.ok(earlier.asked.includes('sec:first'));
  assert.notEqual(earlier.reviewHash, second.reviewHash);
  assert.equal(fixture.record(second, fixture.bytes(second, { 'sec:first': failing })).status, 0);
  assert.deepEqual(fixture.plan().needsDecision, ['sec:first']);
  assert.ok(!fixture.plan({ changed: false }).asked.includes('sec:first'));

  const ledger = readFileSync(fixture.path);
  const log = readFileSync(fixture.log);
  const result = fixture.record(earlier);
  assert.equal(result.status, 1, result.text);
  assert.match(result.text, /--expect is the review hash of no round/);
  assert.deepEqual(readFileSync(fixture.path), ledger);
  assert.deepEqual(readFileSync(fixture.log), log);
});

test('a clean round beside a unit that waits for a decision names that unit', async t => {
  const fixture = setup(t);
  failedRounds(fixture);
  appendFileSync(fixture.draft, '\n# Third\n\nA new section.\n');
  const round = fixture.plan();
  assert.deepEqual(round.asked, ['sec:third']);
  const recorded = await recordCommand(t, fixture, round, fixture.bytes(round));
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(provisionalLines(recorded.stdout), ['provisional: a decision is needed for sec:first']);
  const row = fixture.rows().at(-1);
  assert.equal(row.event, 'claims-provisional');
  assert.equal(Object.hasOwn(row, 'verdict'), false);
  assert.equal(fixture.status().verdict, null);
});

test('the recorder explains why a clean final reply cannot record PASS', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const round = fixture.plan({ final: true });
  const result = fixture.record(round);
  assert.equal(result.status, 0, result.text);
  assert.deepEqual(provisionalLines(result.text), ['provisional: a final round is never recorded as a PASS']);
  assert.deepEqual([fixture.rows().at(-1).event, fixture.rows().at(-1).final, fixture.status().verdict], ['claims-provisional', true, null]);
});

test('a final round with an unanswered unit reports all three provisional causes', async t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const round = fixture.plan({ final: true });
  const result = await recordCommand(t, fixture, round, fixture.bytes(round, { 'sec:first': null }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(provisionalLines(result.stdout), [
    'provisional: a final round is never recorded as a PASS',
    'provisional: sec:first has no usable answer: the reply omits this handle',
    'provisional: a decision is needed for sec:first',
  ]);
  assert.deepEqual(fixture.plan().needsDecision, ['sec:first']);
  assert.deepEqual([...fixture.plan().kept.keys()], ['sec:second']);
});

test('a failing final round records a failure without provisional causes', async t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const round = fixture.plan({ final: true });
  const result = await recordCommand(t, fixture, round, fixture.bytes(round, { 'sec:first': failing }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(provisionalLines(result.stdout), []);
  assert.deepEqual([fixture.rows().at(-1).verdict, fixture.rows().at(-1).final], ['FAIL-as-sent', true]);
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
  assert.match(result.text, /It may be that the draft or a file beside it, the evidence, the ledger or the evidence of a pin changed/);
  assert.ok(result.text.includes(fixture.plan().reviewHash));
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
  const before = vaultSnapshot(fixture.root);
  const result = fixture.record(round);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
  assert.deepEqual(result, {
    status: 1, text: 'gate: draft.md: a packet round cannot pass a draft; nothing recorded',
  });
});

test('record prints claim totals before the table and counts outside findings separately', async t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const answers = { 'sec:first': { result: 'reviewed', claims: [
    { claim: 'A supported claim.', verdict: 'supported', evidence: [{ id: ENTRY, quote: 'Fixture wording.' }] },
    ...['exceeds-evidence', 'unsupported', 'contradicted', 'contradicted'].map((verdict, index) => ({
      claim: `Claim ${index}.`, verdict, evidence: [], fix: guidance,
    })),
  ] } };
  const result = await recordCommand(t, fixture, round, fixture.bytes(round, answers, [{ line: 7, finding: 'Another contradiction.' }]));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^recorded claims FAIL-as-sent [^\n]+\nclaims: contradicted 2, unsupported 1, exceeds-evidence 1, supported 1; outside findings 1$/m);
});

test('record prioritises findings only in the printed summary', async t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const answers = { 'sec:first': { result: 'reviewed', claims: [
    { claim: 'Overstated.', verdict: 'exceeds-evidence', evidence: [], fix: guidance },
    { claim: 'Unsupported.', verdict: 'unsupported', evidence: [], fix: guidance },
    { claim: 'First contradiction.', verdict: 'contradicted', evidence: [], fix: guidance },
    { claim: 'Second contradiction.', verdict: 'contradicted', evidence: [], fix: guidance },
  ] } };
  const outside = [{ line: 7, finding: 'First outside finding.' }, { line: 7, finding: 'Second outside finding.' }];
  const result = await recordCommand(t, fixture, round, fixture.bytes(round, answers, outside));
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split('\n');
  assert.match(lines[1], /^claims: /);
  const table = lines.indexOf('| Claim | Location | Verdict | Evidence |');
  assert.deepEqual(lines.slice(2, table).map(line => line.replace(/^finding: F-[a-f0-9]{8} /, '')), [
    'sec:first: [contradicted] First contradiction. Supply evidence.',
    'sec:first: [contradicted] Second contradiction. Supply evidence.',
    'sec:second: [contradicted] First outside finding.',
    'sec:second: [contradicted] Second outside finding.',
    'sec:first: [unsupported] Unsupported. Supply evidence.',
    'sec:first: [exceeds-evidence] Overstated. Supply evidence.',
  ]);
  const [row] = fixture.rows();
  assert.equal(row.verdict, 'FAIL-as-sent');
  assert.deepEqual(row.findings.map(({ claim }) => claim), [
    'Overstated.', 'Unsupported.', 'First contradiction.', 'Second contradiction.',
    'First outside finding.', 'Second outside finding.',
  ]);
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
  assert.match(result.text, /It may be that the draft or a file beside it, the evidence, the ledger or the evidence of a pin changed/);
  assert.ok(result.text.includes(fixture.plan().reviewHash));
  assert.equal(existsSync(fixture.path), false);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('a usable row added by another recorder while this one waits refuses the reply', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const row = { format: 2, event: 'claims-provisional', file: 'draft.md', round: round.reviewHash };
  const bytes = JSON.stringify(row) + '\n';
  whileWaiting(t, fixture, () => writeFileSync(fixture.path, bytes));
  const result = fixture.record(round);
  assert.equal(result.status, 1);
  assert.match(result.text, /It may be that the draft or a file beside it, the evidence, the ledger or the evidence of a pin changed/);
  assert.ok(result.text.includes(fixture.plan().reviewHash));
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
  const plan = () => planDraft(root, draft, vault);
  const round = plan();
  whileWaiting(t, fixture, () => writeFileSync(image, Buffer.from('new image fixture')));
  const result = teachGate.record(root, draft, vault, { extra: [], reply: fixture.bytes(round), expect: round.reviewHash });
  assert.equal(result.status, 1);
  assert.match(result.text, /It may be that the draft or a file beside it, the evidence, the ledger or the evidence of a pin changed/);
  assert.ok(result.text.includes(plan().reviewHash));
  assert.equal(existsSync(fixture.path), false);
  assert.equal(readFileSync(fixture.log, 'utf8'), '## Decision\n');
});

test('a pending script is named in the provisional output without --ack-scripts', async t => {
  const fixture = setup(t);
  const { root, vault, bytes, rows } = fixture;
  mkdirSync(join(root, 'lessons'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(root, 'assets', 'custom.js'), 'console.log("fixture");\n');
  const draft = join(root, 'lessons', '0001-example.html');
  writeFileSync(draft, '<section data-block="note">A note.</section><script src="../assets/custom.js"></script>');
  const round = planDraft(root, draft, vault);
  assert.deepEqual(round.scripts, ['script:../assets/custom.js']);
  const result = await recordCommand(t, { ...fixture, draft }, round, bytes(round));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(provisionalLines(result.stdout), [
    'provisional: scripts not acknowledged: script:../assets/custom.js. Read them and add --ack-scripts',
  ]);
  assert.equal(rows()[0].event, 'claims-provisional');
  assert.equal(teachGate.gateStatus(root, draft, { vaultPath: vault }).verdict, null);
});

test('a decision log heading can contain a long run of interior spaces', t => {
  const { root, vault, draft, log, rows } = setup(t);
  const title = 'Decide' + ' '.repeat(64_000) + 'here';
  // Keep the long line in the log while passing a short heading on the command line.
  writeFileSync(log, `## ${title} #  \n   ## Decision ###  \n`);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault' }));
  const result = spawnSync(process.execPath, [CLI, 'gate', 'record', draft, 'MERIT', 'Decision', '--manual', '--vault', vault], {
    cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20_000,
  });
  const detail = `status=${result.status} signal=${result.signal} stderr=${result.stderr} error=${result.error}`;
  assert.equal(result.status, 0, detail);
  assert.equal(result.signal, null, detail);
  assert.equal(result.stderr, '', detail);
  assert.equal(rows().at(-1).note, 'Decision');
});

test('after two failures only the edited failing unit gets another review', t => {
  const fixture = setup(t);
  for (let i = 0; i < 2; i++) {
    const round = fixture.plan();
    assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:first': failing, 'sec:second': failing })).status, 0);
  }
  const text = readFileSync(fixture.draft, 'utf8');
  writeFileSync(fixture.draft, text.replace('See ', 'Clarified. See '));
  const round = fixture.plan();
  assert.deepEqual(round.asked, ['sec:first']);
  assert.deepEqual(round.needsDecision, ['sec:second']);
  assert.equal(fixture.record(round).row.event, 'claims-provisional');
  assert.equal(fixture.status().verdict, null);
});

test('a supported correction after two failed rounds can PASS', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  const text = readFileSync(fixture.draft, 'utf8');
  writeFileSync(fixture.draft, text.replace('See ', 'Clarified. See '));
  const round = fixture.plan();
  assert.deepEqual(round.asked, ['sec:first']);
  assert.equal(fixture.record(round).row.verdict, 'PASS');
  assert.equal(fixture.status().verdict, 'PASS');
});

test('after the final round only the edited unit is asked', t => {
  const fixture = setup(t);
  for (let i = 0; i < 2; i++) {
    const round = fixture.plan();
    assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:first': failing, 'sec:second': failing })).status, 0);
  }
  assert.equal(fixture.record(fixture.plan({ final: true })).status, 0);
  const text = readFileSync(fixture.draft, 'utf8');
  writeFileSync(fixture.draft, text.replace('See ', 'Clarified. See '));
  const round = fixture.plan();
  assert.deepEqual(round.asked, ['sec:first']);
  assert.deepEqual(round.needsDecision, ['sec:second']);
  assert.equal(fixture.record(round).row.event, 'claims-provisional');
  assert.equal(fixture.status().verdict, null);
});

test('MERIT refuses a unit inserted after the final round until it is reviewed', t => {
  const fixture = setup(t);
  failedRounds(fixture);
  assert.equal(fixture.record(fixture.plan({ final: true })).status, 0);
  appendFileSync(fixture.draft, '\n# New\n\nAn added section.\n');
  const round = fixture.plan();
  const ledger = readFileSync(fixture.path);
  const log = readFileSync(fixture.log);
  const refused = fixture.merit({ expect: round.reviewHash });
  assert.equal(refused.status, 1);
  assert.match(refused.text, /these units still have a round: sec:new/);
  assert.deepEqual(readFileSync(fixture.path), ledger);
  assert.deepEqual(readFileSync(fixture.log), log);
  assert.deepEqual(round.asked, ['sec:new']);
  assert.equal(fixture.record(round).row.event, 'claims-provisional');
  const accepted = fixture.merit({ expect: fixture.plan().reviewHash });
  assert.equal(accepted.row.verdict, 'MERIT');
  assert.equal(Object.hasOwn(accepted.row, 'unreviewed'), false);
});


test('a final ledger written by 0.28.0 allows review of the edited unit', t => {
  const text = '# First\n\nThe first fixture claim.\n\n# Second\n\nThe second fixture claim.\n';
  const fixture = setup(t, text);
  // These rows were recorded with the installed 0.28.0 CLI, using this draft and no extra evidence.
  const ledger = JSON.parse(readFileSync(new URL('fixtures/gate/0.28.0-final.json', import.meta.url), 'utf8'));
  writeFileSync(fixture.path, ledger.map(row => JSON.stringify(row) + '\n').join(''));
  assert.deepEqual(fixture.plan().needsDecision, ['sec:first']);
  assert.deepEqual([...fixture.plan().kept.keys()], ['sec:second']);
  writeFileSync(fixture.draft, text.replace('first fixture claim', 'corrected fixture claim'));
  const round = fixture.plan();
  assert.deepEqual(round.asked, ['sec:first']);
  assert.deepEqual([...round.kept.keys()], ['sec:second']);
  assert.equal(fixture.record(round).row.verdict, 'PASS');
});

test('a protected run approval cannot clear an ordinary claims finding unasked', t => {
  const fixture = setup(t);
  const round = fixture.plan();
  assert.equal(fixture.record(round, fixture.bytes(round, { 'sec:first': failing })).row.verdict, 'FAIL-as-sent');
  const ledger = readFileSync(fixture.path);
  const { snapshot, state } = prepareRound(teachGate, fixture.root, fixture.draft, fixture.vault, new Date()).review;
  assert.throws(() => teachGate.recordRunPass(fixture.root, fixture.draft, {
    sha256: state.sha256, run: 'run-0123456789ab', reviewer: snapshot.reviewerHashes[0], note: 'Run approval',
  }, fixture.vault), /must address the open findings/);
  assert.deepEqual(readFileSync(fixture.path), ledger);
  assert.equal(fixture.status().verdict, null);
});

test('MERIT after a final round still requires acknowledgment of a pending script', t => {
  const { root, vault, bytes, path, log } = setup(t);
  mkdirSync(join(root, 'lessons'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(root, 'assets', 'custom.js'), 'void 0;\n');
  const draft = join(root, 'lessons', '0001-example.html');
  writeFileSync(draft, '<section data-block="note">A note.</section><script src="../assets/custom.js"></script>');
  const record = (round, answers) => teachGate.record(root, draft, vault, {
    extra: [], reply: bytes(round, answers), expect: round.reviewHash,
  });
  for (let i = 0; i < 2; i++) {
    const round = planDraft(root, draft, vault);
    assert.equal(record(round, { [round.asked[0]]: failing }).row.verdict, 'FAIL-as-sent');
  }
  assert.equal(record(planDraft(root, draft, vault, { final: true })).row.final, true);
  const round = planDraft(root, draft, vault);
  const before = readFileSync(path);
  const decision = readFileSync(log);
  const request = { extra: [], note: 'Decision', expect: round.reviewHash };
  const refused = teachGate.record(root, draft, vault, request);
  assert.equal(refused.status, 1);
  assert.match(refused.text, /still have a round: script:/);
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(readFileSync(log), decision);
  assert.equal(teachGate.record(root, draft, vault, { ...request, ackScripts: true }).row.verdict, 'MERIT');
});
