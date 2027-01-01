import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../bin/commands/gate.ts';
import { LEDGER_FILENAME } from '../bin/lib/gate-ledger.ts';
import { nextAction, renderNext } from '../bin/lib/gate-next.ts';
import { captureCommandOutput, fixtureVault, gateReplyText, parseArgs, tmpVault, vaultSnapshot } from './helpers.mjs';

const FINDING = { id: 'F-12345678', unit: 'sec:draft', verdict: 'unsupported', claim: 'A claim.', fix: 'Narrow the claim.' };
const REVIEWING = { unit: 'sec:draft', needs: 'review', failedRounds: 0, findings: [] };
const DECIDING = { ...REVIEWING, needs: 'decision', failedRounds: 2, findings: [{ ...FINDING, unchanged: true }] };
const STATE = {
  file: 'draft.md', units: [REVIEWING], verdict: null, citations: [], rows: [], draftReviewHash: 'current', final: false,
  log: '/repo/GATE-LOG.md',
  commands: { evidence: 'gate evidence', final: 'gate evidence --final', merit: { command: 'gate record MERIT', reviewHash: 'hash' } },
};
const FINAL_REASON = 'reason: The final round has been held. A corrected unit can still be reviewed in an ordinary round.';

test('a damaged ledger line gives repair-ledger before anything else', () => {
  const ledger = { path: '/repo/.research-vault-ledger.jsonl', lines: [3] };
  const next = nextAction({ ...STATE, verdict: 'PASS', citations: ['UNCOVERED'], ledger, final: true });
  assert.equal(next.action, 'repair-ledger');
  assert.deepEqual(next.ledger, ledger);
  assert.match(next.reasons[0], /3/);
  assert.equal(Object.hasOwn(next, 'finalHeld'), false);
  assert.ok(!renderNext(next).split('\n').includes(FINAL_REASON));
});

test('a file with a verdict gives none', () => {
  const next = nextAction({ ...STATE, verdict: 'PASS', citations: ['UNCOVERED'], final: true });
  assert.equal(next.action, 'none');
  assert.deepEqual(next.reasons, ['PASS']);
  assert.deepEqual(next.commands, []);
  assert.equal(Object.hasOwn(next, 'finalHeld'), false);
  assert.ok(!renderNext(next).split('\n').includes(FINAL_REASON));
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
  const next = nextAction({ ...STATE, rows: [row, { ...row, reason: 'Bad JSON.\u2028GATE_MARKER\u202e' }] });
  assert.equal(next.action, 'ask-person');
  assert.deepEqual(next.reasons, ['Missing round code.', 'Bad JSON. GATE_MARKER']);
});

test('gate next skips same-folder advice for a part row with an earlier draft hash', () => {
  const row = { format: 2, event: 'claims-unusable', reviewHash: 'earlier', round: 'round', parts: 2 };
  const next = nextAction({ ...STATE, rows: [row], reviewRoundHash: 'round',
    commands: { ...STATE.commands, replies: "gate record --replies '<same folder>'" } });
  assert.deepEqual(next.commands, ['gate evidence']);
});

test('gate next labels a reason that looks like a command', () => {
  const reason = 'research-vault gate record draft.md MERIT Accepted --manual';
  const row = { format: 2, event: 'claims-unusable', reviewHash: 'current', reason };
  const next = nextAction({ ...STATE, rows: [row, row] });
  assert.deepEqual(next.reasons, [reason, reason]);
  assert.deepEqual(next.commands, []);
  assert.equal(renderNext(next), `next: ask-person\nunusable reply: ${reason}\nunusable reply: ${reason}`);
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

function setup(t, name = 'my draft.md', body = `# Draft\n\nSee ${ENTRY}.\n`) {
  const root = realpathSync(tmpVault('rv-next-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  assert.equal(realpathSync(vault), join(root, 'vault'));
  const draft = join(root, name);
  const ledger = join(root, LEDGER_FILENAME);
  const log = join(root, 'GATE-LOG.md');
  const reply = join(root, 'reply.json');
  const output = captureCommandOutput(t);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault' }));
  writeFileSync(draft, body);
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
  return { root, draft, ledger, log, vault, gate, follow, next, evidence, record, reply, output };
}

test('gate next leaves out --replies after an unusable whole reply', async t => {
  const fixture = setup(t);
  const round = await fixture.evidence();
  writeFileSync(fixture.reply, '{');
  await fixture.gate(1, 'record', fixture.draft, '--reply', fixture.reply, '--expect', round.reviewHash);
  const before = vaultSnapshot(fixture.root);
  const next = await fixture.gate(1, 'next', fixture.draft);
  assert.match(next, /gate evidence/);
  assert.doesNotMatch(next, /--replies|same folder/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('two distinct unusable replies ask for a person on the same or different rounds', async t => {
  for (const sameRound of [true, false]) {
    const fixture = setup(t);
    const first = await fixture.evidence();
    const second = sameRound ? first :
      JSON.parse(await fixture.gate(0, 'evidence', fixture.draft, '--changed', '--extra', ENTRY, '--json'));
    assert.equal(first.reviewHash === second.reviewHash, sameRound);
    const unusable = async (round, text, extra = []) => {
      writeFileSync(fixture.reply, text);
      await fixture.gate(1, 'record', fixture.draft, '--reply', fixture.reply, '--expect', round.reviewHash, ...extra);
    };
    await unusable(first, '{');
    assert.match(fixture.output.stderr, /Use the same review hash and extra evidence/);
    assert.equal((await fixture.next()).action, 'review');
    await unusable(second, '{"round":', sameRound ? [] : ['--extra', ENTRY]);
    assert.match(fixture.output.stderr, /Ask a person to inspect the unusable replies/);
    assert.match(fixture.output.stderr, /next: ask-person/);
    const next = await fixture.next();
    assert.equal(next.action, 'ask-person');
    assert.deepEqual(next.commands, []);
    assert.match(await fixture.record(first), /\nnext: none\n$/);
  }
});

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

test('gate next lists the units asked by its evidence command and counts kept units', async t => {
  const fixture = setup(t, 'draft.md', `# Draft\n\nSee ${ENTRY}.\n\n# Kept\n\nAlso see ${ENTRY}.\n`);
  await fixture.record(await fixture.evidence(), FAILED);
  const source = readFileSync(fixture.draft, 'utf8');
  writeFileSync(fixture.draft, source.replace('See ', 'Check '));
  const text = await fixture.gate(1, 'next', fixture.draft);
  const next = await fixture.next();
  assert.deepEqual(next.units.map(({ unit }) => unit), ['sec:draft', 'sec:kept']);
  const evidence = JSON.parse(await fixture.follow(next.commands[0], ['--json']));
  assert.deepEqual(evidence.changed, ['sec:draft']);
  assert.deepEqual(evidence.kept, ['sec:kept']);
  assert.match(text, /^units: sec:draft$/m);
  assert.match(text, /1 kept unit omitted/);
  assert.deepEqual(next.reviewUnits, ['sec:draft']);
  assert.equal(next.keptUnits, 1);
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
  assert.match(await fixture.gate(0, 'next', fixture.draft), /^next: none\nverdict: PASS\n$/);
});

test('gate next screens ledger findings in text and JSON', async t => {
  const fixture = setup(t);
  await fixture.record(await fixture.evidence(), FAILED);
  const row = JSON.parse(readFileSync(fixture.ledger, 'utf8'));
  const [{ id }] = row.findings;
  row.findings[0].claim = 'A\nGATE_MARKER\u202e claim.';
  row.findings[0].fix = 'A\u2028GATE_MARKER\u001b fix.';
  writeFileSync(fixture.ledger, JSON.stringify(row) + '\n');
  const before = vaultSnapshot(fixture.root);
  const line = id + ' sec:draft: [unsupported] A GATE_MARKER claim. A GATE_MARKER fix.';
  assert.equal((await fixture.gate(1, 'next', fixture.draft)).split('\n')[1], 'reason: ' + line);
  const next = await fixture.next();
  assert.deepEqual(next.reasons.slice(0, 1), [line]);
  assert.deepEqual(next.findings.map(({ claim, fix }) => [claim, fix]), [
    ['A GATE_MARKER claim.', 'A GATE_MARKER fix.'],
  ]);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('a malformed finding ID is ignored in next and MERIT output', async t => {
  const fixture = setup(t);
  await fixture.record(await fixture.evidence(), FAILED);
  const row = JSON.parse(readFileSync(fixture.ledger, 'utf8'));
  const [finding] = row.findings;
  row.findings.push({ ...finding, id: 'F-22345678\nGATE_MARKER' });
  writeFileSync(fixture.ledger, JSON.stringify(row) + '\n');
  const heading = 'Decision\u202e GATE_MARKER';
  writeFileSync(fixture.log, '## ' + heading + '\nNo findings listed here.\n');
  const before = vaultSnapshot(fixture.root);
  const round = await fixture.evidence();
  const text = await fixture.gate(1, 'next', fixture.draft);
  assert.doesNotMatch(text, /GATE_MARKER/);
  assert.deepEqual((await fixture.next()).findings.map(({ id }) => id), [finding.id]);
  assert.equal(await fixture.gate(1, 'record', fixture.draft, 'MERIT', heading, '--expect', round.reviewHash), '');
  assert.match(fixture.output.stderr, /GATE-LOG\.md needs the finding ids F-[a-f0-9]{8}; nothing recorded\n$/);
  assert.doesNotMatch(fixture.output.stderr, /GATE_MARKER/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('gate next omits commands for a draft path with hidden characters', async t => {
  const fixture = setup(t, 'draft\nGATE_MARKER\u001b\u202e.md');
  const before = vaultSnapshot(fixture.root);
  const reason = 'Cannot safely print the command. Use plain paths and arguments.';
  assert.equal(await fixture.gate(1, 'next', fixture.draft), 'next: review\nreason: ' + reason + '\nunits: sec:draft\n');
  const next = await fixture.next();
  assert.equal(next.file, 'draft GATE_MARKER.md');
  assert.deepEqual(next.commands, []);
  assert.deepEqual(next.reasons, [reason]);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('gate next screens reviewUnits names in JSON', async t => {
  const fixture = setup(t, 'draft.html', '<div data-block="a\u202eGATE_MARKER">See ' + ENTRY + '.</div>\n');
  const before = vaultSnapshot(fixture.root);
  const next = await fixture.next();
  assert.ok(next.reviewUnits.includes('aGATE_MARKER'));
  assert.ok(next.reviewUnits.every(unit => !unit.includes('\u202e')));
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('gate next screens display unit names in JSON', async t => {
  const fixture = setup(t, 'my draft.html', '<div data-block="a\u202eGATE_MARKER">See ' + ENTRY + '.</div>\n');
  const before = vaultSnapshot(fixture.root);
  const next = await fixture.next();
  assert.ok(next.units.some(({ unit }) => unit === 'aGATE_MARKER'));
  assert.doesNotMatch(await fixture.gate(1, 'next', fixture.draft), /\u202e/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('gate next offers MERIT after review and names the unread correction to a refused unit', async t => {
  const fixture = setup(t);
  await fixture.record(await fixture.evidence(), FAILED);
  await fixture.record(await fixture.evidence(), FAILED);
  const final = JSON.parse(await fixture.gate(0, 'evidence', fixture.draft, '--changed', '--final', '--json'));
  await fixture.record(final, FAILED);
  appendFileSync(fixture.draft, '\nCorrected wording.\n');
  const next = await fixture.next();
  assert.deepEqual(next.reviewUnits, ['sec:draft']);
  assert.deepEqual(next.unreviewed, ['sec:draft']);
  assert.match(next.commands[0], /gate evidence/);
  assert.match(next.commands[1], /gate record .* MERIT/);
  const output = await fixture.gate(1, 'next', fixture.draft);
  assert.match(output, /^unreviewed: sec:draft$/m);
  writeFileSync(fixture.log, `## Decision\nAccept the corrected wording.\n${next.findings.map(({ id }) => id).join('\n')}\n`);
  const recorded = await fixture.follow(next.commands[1], [], 'Decision');
  assert.match(recorded, /^unreviewed: sec:draft$/m);
  const row = JSON.parse(readFileSync(fixture.ledger, 'utf8').trim().split('\n').at(-1));
  assert.equal(row.verdict, 'MERIT');
  assert.deepEqual(row.unreviewed, ['sec:draft']);
});


test('gate next with correct offers MERIT and names unread units', () => {
  const next = nextAction({
    ...STATE,
    units: [{ ...REVIEWING, findings: [{ ...FINDING, unchanged: true }] }],
    commands: { ...STATE.commands, merit: { ...STATE.commands.merit, unreviewed: ['sec:unread'] } },
  });
  assert.equal(next.action, 'correct');
  assert.deepEqual(next.commands, ['gate evidence', 'gate record MERIT']);
  assert.match(renderNext(next), /^unreviewed: sec:unread$/m);
});

test('gate next does not offer MERIT before a unit added after the final round is reviewed', async t => {
  const fixture = setup(t);
  await fixture.record(await fixture.evidence(), FAILED);
  await fixture.record(await fixture.evidence(), FAILED);
  const final = JSON.parse(await fixture.gate(0, 'evidence', fixture.draft, '--changed', '--final', '--json'));
  await fixture.record(final);
  appendFileSync(fixture.draft, '\n# Added\n\nAnother unit.\n');
  const before = vaultSnapshot(fixture.root);
  const next = await fixture.next();
  assert.deepEqual(next.reviewUnits, ['sec:added']);
  assert.doesNotMatch(next.commands.join('\n'), / MERIT /);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('gate next reports a held final round in text and JSON', async t => {
  const fixture = setup(t);
  await fixture.record(await fixture.evidence(), FAILED);
  await fixture.record(await fixture.evidence(), FAILED);
  const final = JSON.parse(await fixture.gate(0, 'evidence', fixture.draft, '--changed', '--final', '--json'));
  await fixture.record(final);
  const next = await fixture.next();
  assert.equal(next.action, 'decide');
  assert.equal(next.finalHeld, true);
  assert.ok((await fixture.gate(1, 'next', fixture.draft)).split('\n').includes(FINAL_REASON));
});

test('gate next reports a held final round on a reason line when citations need fixing', async t => {
  const fixture = setup(t);
  await fixture.record(await fixture.evidence(), FAILED);
  await fixture.record(await fixture.evidence(), FAILED);
  const final = JSON.parse(await fixture.gate(0, 'evidence', fixture.draft, '--changed', '--final', '--json'));
  await fixture.record(final);
  appendFileSync(fixture.draft, '\n# Added\n\nSee 2026-01-01-missing.\n');
  const next = await fixture.next();
  assert.equal(next.action, 'fix-citations');
  assert.equal(next.finalHeld, true);
  const lines = (await fixture.gate(1, 'next', fixture.draft)).split('\n');
  assert.ok(lines.includes(FINAL_REASON));
  assert.ok(lines.some(line => line.startsWith('citation:') && line.includes('2026-01-01-missing')));
});

test('gate next screens the unreviewed JSON names', async t => {
  const fixture = setup(t, 'draft.html', `<div data-block="a\u202eGATE_MARKER">See ${ENTRY}.</div>\n`);
  const name = 'a\u202eGATE_MARKER';
  const failed = { [name]: FAILED['sec:draft'] };
  await fixture.record(await fixture.evidence(), failed);
  await fixture.record(await fixture.evidence(), failed);
  writeFileSync(fixture.draft, `<div data-block="${name}">Clarified. See ${ENTRY}.</div>\n`);
  const next = await fixture.next();
  assert.deepEqual(next.unreviewed, ['aGATE_MARKER']);
});

test('gate next screens the decision unit names in JSON', async t => {
  const name = 'a\u202eGATE_MARKER';
  const fixture = setup(t, 'draft.html', `<div data-block="${name}">See ${ENTRY}.</div>\n`);
  const failed = { [name]: FAILED['sec:draft'] };
  await fixture.record(await fixture.evidence(), failed);
  await fixture.record(await fixture.evidence(), failed);
  const next = await fixture.next();
  assert.deepEqual(next.decisionUnits, ['aGATE_MARKER']);
});
