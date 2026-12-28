import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../bin/commands/gate.ts';
import { LEDGER_FILENAME } from '../bin/lib/gate-ledger.ts';
import { nextAction } from '../bin/lib/gate-next.ts';
import { captureCommandOutput, fixtureVault, gateReplyText, parseArgs, tmpVault } from './helpers.mjs';

const FINDING = { id: 'F-12345678', unit: 'sec:draft', verdict: 'unsupported', claim: 'A claim.', fix: 'Narrow the claim.' };
const REVIEWING = { unit: 'sec:draft', needs: 'review', failedRounds: 0, findings: [] };
const DECIDING = { ...REVIEWING, needs: 'decision', failedRounds: 2, findings: [{ ...FINDING, unchanged: true }] };
const STATE = {
  file: 'draft.md', units: [REVIEWING], verdict: null, citations: [], rows: [], draftReviewHash: 'current', final: false,
  log: '/repo/GATE-LOG.md',
  commands: { evidence: 'gate evidence', final: 'gate evidence --final', merit: { command: 'gate record MERIT', reviewHash: 'hash' } },
};

test('a damaged ledger line gives repair-ledger before anything else', () => {
  const ledger = { path: '/repo/.research-vault-ledger.jsonl', lines: [3] };
  const next = nextAction({ ...STATE, verdict: 'PASS', citations: ['UNCOVERED'], ledger });
  assert.equal(next.action, 'repair-ledger');
  assert.deepEqual(next.ledger, ledger);
  assert.match(next.reasons[0], /3/);
});

test('a file with a verdict gives none', () => {
  const next = nextAction({ ...STATE, verdict: 'PASS', citations: ['UNCOVERED'] });
  assert.equal(next.action, 'none');
  assert.deepEqual(next.reasons, ['PASS']);
  assert.deepEqual(next.commands, []);
});

test('an uncovered citation gives fix-citations', () => {
  const citations = ['UNCOVERED draft.md  2026-01-01-missing'];
  const next = nextAction({ ...STATE, citations });
  assert.equal(next.action, 'fix-citations');
  assert.deepEqual(next.reasons, citations);
});

test('two unusable replies in a row give ask-person', () => {
  const row = { format: 2, event: 'claims-unusable', reviewHash: 'current', reason: 'Missing round code.' };
  assert.equal(nextAction({ ...STATE, rows: [row] }).action, 'review');
  assert.equal(nextAction({ ...STATE, rows: [row, { ...row, reviewHash: 'earlier' }] }).action, 'review');
  const next = nextAction({ ...STATE, rows: [row, { ...row, reason: 'Bad JSON.' }] });
  assert.equal(next.action, 'ask-person');
  assert.deepEqual(next.reasons, ['Missing round code.', 'Bad JSON.']);
});

test('an unchanged failing unit gives correct', () => {
  const next = nextAction({ ...STATE, units: [{ ...REVIEWING, failedRounds: 1, findings: [{ ...FINDING, unchanged: true }] }] });
  assert.equal(next.action, 'correct');
  assert.deepEqual(next.findings, [FINDING]);
  assert.match(next.reasons[0], /F-12345678.*Narrow the claim/);
  assert.deepEqual(next.commands, ['gate evidence']);
});

test('a changed failing unit gives review', () => {
  const next = nextAction({ ...STATE, units: [{ ...REVIEWING, failedRounds: 1, findings: [{ ...FINDING, unchanged: false }] }] });
  assert.equal(next.action, 'review');
  assert.deepEqual(next.commands, ['gate evidence']);
});

test('a unit with no verdict gives review', () => {
  const next = nextAction(STATE);
  assert.equal(next.action, 'review');
  assert.deepEqual(next.units, [{ unit: 'sec:draft', needs: 'review', failedRounds: 0 }]);
  assert.deepEqual(next.commands, ['gate evidence']);
  assert.equal(next.reviewHash, null);
});

test('a unit with two failed rounds gives decide', () => {
  const next = nextAction({ ...STATE, units: [DECIDING] });
  assert.equal(next.action, 'decide');
  assert.deepEqual(next.commands, ['gate record MERIT', 'gate evidence --final']);
  assert.deepEqual(next.findings, [FINDING]);
  assert.equal(next.reviewHash, 'hash');
});

test('decide after a final round offers no further round', () => {
  const next = nextAction({ ...STATE, units: [DECIDING], final: true });
  assert.equal(next.action, 'decide');
  assert.deepEqual(next.commands, ['gate record MERIT']);
});

test('a pending script alone gives read-scripts', () => {
  const next = nextAction({ ...STATE, units: [{ ...REVIEWING, unit: 'script:proof.js', needs: 'controller' }] });
  assert.equal(next.action, 'read-scripts');
  assert.deepEqual(next.commands, ['gate record MERIT --ack-scripts']);
  assert.deepEqual(next.units, [{ unit: 'script:proof.js', needs: 'controller', failedRounds: 0 }]);
});

const ENTRY = '2026-01-01-fx-doc';
const FAILED = { 'sec:draft': {
  result: 'reviewed', claims: [{ claim: 'A disputed fact.', verdict: 'unsupported', evidence: [], fix: 'Narrow the claim.' }],
} };

function setup(t) {
  const root = realpathSync(tmpVault('rv-next-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  assert.equal(realpathSync(vault), join(root, 'vault'));
  const draft = join(root, 'my draft.md');
  const ledger = join(root, LEDGER_FILENAME);
  const log = join(root, 'GATE-LOG.md');
  const reply = join(root, 'reply.json');
  const output = captureCommandOutput(t);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault' }));
  writeFileSync(draft, `# Draft\n\nSee ${ENTRY}.\n`);
  const gate = async (status, ...words) => {
    output.stdout = output.stderr = '';
    const code = await run(parseArgs(['gate', ...words, '--cwd', root]));
    assert.equal(code, status, `gate ${words[0]} exited ${code}: ${output.stderr}`);
    return output.stdout;
  };
  const follow = async (command, options = [], heading) => {
    assert.match(command, /^research-vault gate /);
    const words = [...command.matchAll(/'((?:[^']|'\\'')*)'|([^ ]+)/g)].slice(2)
      .map(([, quoted, unquoted]) => quoted?.replaceAll("'\\''", "'") ?? unquoted);
    return gate(0, ...words.map(word => word === '<heading>' ? heading : word), ...options);
  };
  const next = async (status = 1, ...options) => JSON.parse(await gate(status, 'next', draft, '--json', ...options));
  const record = async (round, answers) => {
    writeFileSync(reply, gateReplyText(round, answers));
    return gate(0, 'record', draft, '--reply', reply, '--expect', round.reviewHash);
  };
  const evidence = async () => JSON.parse(await gate(0, 'evidence', draft, '--changed', '--json'));
  return { root, draft, ledger, log, vault, gate, follow, next, evidence, record };
}

test('a failing unit gives review after its cited entry was changed in the vault', async t => {
  const fixture = setup(t);
  await fixture.record(await fixture.evidence(), FAILED);
  assert.equal((await fixture.next()).action, 'correct');
  appendFileSync(join(fixture.vault, 'sources', ENTRY + '.md'), '\nThe evidence changed.\n');
  const next = await fixture.next();
  assert.equal(next.action, 'review');
  assert.equal(next.units[0].failedRounds, 1);
  assert.equal(next.findings.length, 1);
});

test('gate next leaves the ledger as it was', async t => {
  const fixture = setup(t);
  await fixture.record(await fixture.evidence(), FAILED);
  const snapshot = () => ({
    names: readdirSync(fixture.root, { recursive: true }).sort(),
    ledger: readFileSync(fixture.ledger),
  });
  const before = snapshot();
  assert.equal((await fixture.next()).action, 'correct');
  assert.deepEqual(snapshot(), before);
});

test('the MERIT command that gate next prints is accepted', async t => {
  const fixture = setup(t);
  await fixture.record(await fixture.evidence(), FAILED);
  await fixture.record(await fixture.evidence(), FAILED);
  const next = await fixture.next();
  assert.equal(next.action, 'decide');
  const heading = 'Decide the claim';
  writeFileSync(fixture.log, `## ${heading}\n${next.findings.map(({ id }) => id).join(' ')}: accept the revised wording.\n`);
  assert.match(await fixture.follow(next.commands[0], [], heading), /^recorded claims MERIT /);
  assert.deepEqual((await fixture.next(0)).reasons, ['MERIT']);
});

test('a scripted reviewer that follows gate next through one failed round ends at next: none', async t => {
  const fixture = setup(t);
  const start = await fixture.next();
  assert.equal(start.action, 'review');
  const first = JSON.parse(await fixture.follow(start.commands[0], ['--json']));
  assert.match(await fixture.record(first, FAILED), /\nnext: correct\n$/);
  const correction = await fixture.next();
  assert.equal(correction.action, 'correct');
  appendFileSync(fixture.draft, '\nClarified the claim.\n');
  const next = await fixture.next();
  assert.equal(next.action, 'review');
  const second = JSON.parse(await fixture.follow(next.commands[0], ['--json']));
  assert.match(await fixture.record(second), /\nnext: none\n$/);
  assert.match(await fixture.gate(0, 'next', fixture.draft), /^next: none\nPASS\n$/);
});
