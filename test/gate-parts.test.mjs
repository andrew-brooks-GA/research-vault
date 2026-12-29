import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandOptionTables, commandRegistry } from '../bin/command-registry.ts';
import { parseArgs } from '../bin/lib/args.ts';
import { run } from '../bin/commands/gate.ts';
import { LEDGER_FILENAME, ledgerRows } from '../bin/lib/gate-ledger.ts';
import { cutParts } from '../bin/lib/gate-parts.ts';
import { planRound, prepareRound, roundAttempts, roundHash } from '../bin/lib/gate-round.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { fixtureVault, put, tmpVault, vaultSnapshot } from './helpers.mjs';

const FIRST = '2026-12-27-first-source';
const SECOND = '2026-12-27-second-source';
const SHARED = '2026-12-27-shared-source';
const EXTRA = '2026-01-01-fx-experiment';
const statements = 'The switch is on in this scenario.';
const firstText = `# Zebra\n\n${statements} ${FIRST}\n\n| Label | Fact |\n| --- | --- |\n| Z | one |\n| B | two |\n`;
const secondText = `\n# Alpha\n\nThe switch is off in this scenario. ${SECOND}\n`;
const finding = { line: 12, finding: 'Line 3 says on and line 12 says off in the same scenario.' };
const targets = ['sec:zebra', 'sec:zebra/z', 'sec:zebra/b', 'sec:alpha'];
const options = commandOptionTables(commandRegistry);

async function cli(t, ...argv) {
  const args = parseArgs(['gate', ...argv], options);
  let stdout = '', stderr = '';
  const out = t.mock.method(process.stdout, 'write', text => { stdout += text; return true; });
  const err = t.mock.method(process.stderr, 'write', text => { stderr += text; return true; });
  let pending;
  try { pending = run(args); }
  finally { out.mock.restore(); err.mock.restore(); }
  const status = await pending;
  return { status, stdout, stderr };
}

function setup(t, { firstBytes = 620_000, secondBytes = 650_000, text = firstText + secondText } = {}) {
  const root = tmpVault('rv-parts-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  const source = id => join(vault, 'sources', `${id}.md`);
  function entry(id, size) {
    put(vault, 'source', id, {
      source_type: 'article', source_url: `https://example.org/${id}`,
      verifications: [{ date: new Date().toISOString().slice(0, 10), by_type: 'human', by_id: '',
        method: 'human-spot-check', result: 'confirmed', notes: '' }],
    }, `# ${id}\n\n${statements}\n`);
    const path = source(id);
    appendFileSync(path, ' A fixture sentence.\n'.repeat(Math.ceil(size / 20)).slice(0, size - readFileSync(path).length));
  }
  entry(FIRST, firstBytes);
  entry(SECOND, secondBytes);
  entry(SHARED, 1_000);
  const draft = join(root, 'draft.md');
  const ledger = join(root, LEDGER_FILENAME);
  const folder = join(root, 'prompts');
  const log = join(root, 'GATE-LOG.md');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault', code: { globs: ['*.lua'], languages: {}, versions: {} } }));
  writeFileSync(draft, text);
  writeFileSync(log, '## Decision\n');
  const command = (subcommand, ...argv) => cli(t, subcommand, draft, '--vault', vault, ...argv);
  const prepare = () => prepareRound(teachGate, root, draft, vault, new Date());
  const plan = opts => {
    const prepared = prepare();
    return planRound(prepared, { attempt: 1 + roundAttempts(prepared.rows), changed: true, ...opts });
  };
  const read = () => existsSync(ledger) ? readFileSync(ledger) : undefined;
  const state = () => teachGate.gateStatus(root, draft, { vaultPath: vault });
  const rows = () => ledgerRows(root);
  const replyPath = number => join(folder, `part-${number}-reply.md`);
  const readReply = number => JSON.parse(readFileSync(replyPath(number), 'utf8'));
  const writeReply = (number, answer) => writeFileSync(replyPath(number), JSON.stringify(answer));
  const prompts = (...extra) => command('evidence', '--changed', '--parts', folder, '--json', ...extra);
  const record = (...extra) => command('record', '--replies', folder, ...extra);
  async function fill(...extra) {
    const output = await prompts(...extra);
    assert.equal(output.status, 0, output.stderr);
    const { parts } = JSON.parse(output.stdout);
    assert.equal(parts.length, 2);
    for (const { number, path } of parts) {
      const text = readFileSync(path, 'utf8');
      const round = /"round": "(r-[a-f0-9]{12})"/.exec(text)?.[1];
      assert.ok(round);
      const units = [...text.matchAll(/^unit .* (u\d+) evidence:/gm)].map(([, unit]) => ({
        unit, result: 'no-claims', claims: [],
      }));
      assert.ok(units.length);
      writeReply(number, { round, units, outside: [] });
    }
  }
  return { root, vault, source, draft, folder, log, command, prepare, plan, read, state, rows, readReply, replyPath, writeReply, prompts, record, fill };
}

async function flag(fixture) {
  const first = fixture.readReply(1);
  fixture.writeReply(1, { ...first, outside: [finding] });
  assert.equal((await fixture.record()).status, 0);
}

function answer(round, claims = new Map()) {
  return Buffer.from(JSON.stringify({
    round: round.reply.code,
    units: round.reply.units.map(({ unit, handle }) => ({
      unit: handle, result: 'no-claims', claims: claims.get(unit) ?? [],
    })),
    outside: [],
  }));
}

function whole(fixture, round, claims) {
  return teachGate.record(fixture.root, fixture.draft, fixture.vault, {
    reply: answer(round, claims), expect: round.reviewHash, extra: [],
  });
}

function open(fixture) {
  return fixture.prepare().review.reduced.units.get('sec:alpha').findings.filter(item => item.compare);
}

function comparison(pin, verdict = 'supported') {
  return { pin, claim: 'I compared the two passages.', verdict, evidence: [],
    ...(verdict === 'contradicted' && { fix: 'Correct the switch state.' }) };
}

test('parts keep neighbouring table rows with their section, including an oversized section', t => {
  const fixture = setup(t, { firstBytes: 1_000_001 });
  const cut = () => {
    const prepared = fixture.prepare();
    return cutParts(prepared, planRound(prepared, { attempt: 1, changed: true, extra: [SHARED] }));
  };
  const parts = cut();
  assert.deepEqual(parts, cut());
  assert.deepEqual(parts.map(({ round }) => round.asked), [targets.slice(0, 3), targets.slice(3)]);
  assert.equal(parts[0].size.bytes, 1_001_001);
  assert.equal(parts[1].size.bytes, 651_000);
  assert.deepEqual([...parts[0].round.reply.part.contradictionOnly], [SECOND]);
  assert.deepEqual([...parts[1].round.reply.part.contradictionOnly], [FIRST]);
});

test('complete parts record one eligible PASS and identical resubmission changes no bytes', async t => {
  const fixture = setup(t);
  await fixture.fill();
  writeFileSync(join(fixture.folder, 'unrelated.md'), 'ignored');
  assert.equal((await fixture.record('--requested', 'opus/medium', '--observed', 'opus/high')).status, 0);
  const [recorded] = fixture.rows();
  assert.equal(recorded.verdict, 'PASS');
  assert.equal(recorded.parts, 2);
  assert.deepEqual(recorded.asked, targets);
  assert.deepEqual(recorded.reviewedBy, { requested: { model: 'opus', effort: 'medium' }, observed: { model: 'opus', effort: 'high' } });
  assert.equal(fixture.state().verdict, 'PASS');
  const held = fixture.read();
  assert.match((await fixture.record()).stdout, /already recorded/);
  assert.deepEqual(fixture.read(), held);
});

for (const [name, alter, diagnostic, args = []] of [
  ['missing', fixture => rmSync(fixture.replyPath(2)), /part-2-reply\.md: missing/],
  ['extra numbered', fixture => writeFileSync(fixture.replyPath(3), 'unexpected'), /part-3-reply\.md: unexpected/],
  ['swapped', fixture => {
    const first = fixture.readReply(1), second = fixture.readReply(2);
    fixture.writeReply(1, second);
    fixture.writeReply(2, first);
  }, /part-1-reply\.md:.*different.*part-2-reply\.md:.*different/],
  ['linked', fixture => {
    const target = join(fixture.root, 'outside.md');
    renameSync(fixture.replyPath(2), target);
    symlinkSync(target, fixture.replyPath(2));
  }, /part-2-reply\.md:.*regular file/],
  ['stale after draft changes', fixture => appendFileSync(fixture.draft, '\nAnother sentence.\n'), /part-2-reply\.md:.*different/],
  ['stale after entry changes', fixture => appendFileSync(fixture.source(SECOND), '\nAnother sentence.\n'), /part-1-reply\.md:.*different/],
  ['from different extra evidence', () => {}, /part-2-reply\.md:.*different/, ['--extra', EXTRA]],
]) {
  test(`${name} replies are refused without a ledger write`, async t => {
    const fixture = setup(t);
    await fixture.fill();
    const before = fixture.read();
    alter(fixture);
    const target = join(fixture.root, 'outside.md');
    const outside = existsSync(target) ? readFileSync(target) : undefined;
    const result = await fixture.record(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
    assert.deepEqual(fixture.read(), before);
    if (outside) assert.deepEqual(readFileSync(target), outside);
  });
}


test('a linked replies directory cannot publish a verdict', async t => {
  const fixture = setup(t);
  await fixture.fill();
  const link = join(fixture.root, 'replies-link');
  symlinkSync(fixture.folder, link, 'dir');
  const held = [1, 2].map(number => readFileSync(fixture.replyPath(number)));
  const result = await fixture.command('record', '--replies', link);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must be a real directory/);
  assert.equal(fixture.read(), undefined);
  assert.deepEqual([1, 2].map(number => readFileSync(fixture.replyPath(number))), held);
});

test('an unusable part preserves valid parts and accepts a corrected copy for the same round', async t => {
  const fixture = setup(t);
  await fixture.fill();
  const good = fixture.readReply(2), first = fixture.readReply(1);
  writeFileSync(fixture.replyPath(2), 'not an object');
  const firstFailure = await fixture.record();
  assert.equal(firstFailure.status, 1);
  assert.match(firstFailure.stderr, /unusable claims replies: part-2-reply\.md/);
  const [unusable] = fixture.rows();
  assert.equal(unusable.event, 'claims-unusable');
  assert.deepEqual(Object.keys(unusable.usable), ['1']);
  assert.equal(fixture.plan().reviewHash, unusable.round);
  const held = fixture.read();
  const again = await fixture.record();
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already recorded/);
  assert.deepEqual(fixture.read(), held);
  fixture.writeReply(1, { ...first, outside: [finding] });
  fixture.writeReply(2, good);
  assert.match((await fixture.record()).stderr, /part-1-reply\.md: a usable reply from this round changed/);
  assert.deepEqual(fixture.read(), held);
  assert.match(whole(fixture, fixture.plan()).text, /use --replies/);
  assert.deepEqual(fixture.read(), held);
  fixture.writeReply(1, first);
  assert.equal((await fixture.record()).status, 0);
  assert.deepEqual(fixture.rows().map(row => row.verdict ?? row.event), ['claims-unusable', 'PASS']);
});

test('gate next resubmits corrected part replies from the same folder', async t => {
  const fixture = setup(t);
  await fixture.fill('--extra', EXTRA);
  const good = fixture.readReply(2);
  writeFileSync(fixture.replyPath(2), 'bad JSON');
  assert.equal((await fixture.record('--extra', EXTRA)).status, 1);
  const before = fixture.read();
  const replyFiles = [1, 2].map(number => readFileSync(fixture.replyPath(number)));
  const names = readdirSync(fixture.folder);
  const next = await fixture.command('next', '--extra', EXTRA);
  assert.deepEqual(fixture.read(), before);
  assert.deepEqual(readdirSync(fixture.folder), names);
  assert.deepEqual([1, 2].map(number => readFileSync(fixture.replyPath(number))), replyFiles);
  assert.match(next.stdout, /part-2-reply\.md/);
  assert.match(next.stdout, /Replace only the named files.*Use the same folder and extra evidence/);
  assert.doesNotMatch(next.stdout, /new folder|gate evidence/);
  const structured = JSON.parse((await fixture.command('next', '--extra', EXTRA, '--json')).stdout);
  assert.equal(structured.action, 'review');
  assert.equal(structured.commands.length, 1);
  const [command] = structured.commands;
  assert.match(command, /gate record .* --replies '<same folder>'/);
  fixture.writeReply(2, good);
  const [subcommand, ...args] = [...command.matchAll(/'([^']*)'|([^ ]+)/g)].slice(2)
    .map(([, quoted, word]) => quoted ?? word);
  const corrected = await cli(t, subcommand, ...args.map(arg => arg === '<same folder>' ? fixture.folder : arg));
  assert.equal(corrected.status, 0, corrected.stderr);
  assert.equal(fixture.rows().at(-1).verdict, 'PASS');
});

test('gate next skips same-folder advice after the evidence changes the part round', async t => {
  const fixture = setup(t);
  await fixture.fill();
  writeFileSync(fixture.replyPath(2), 'bad JSON');
  assert.equal((await fixture.record()).status, 1);
  const [unusable] = fixture.rows();
  assert.equal(unusable.parts, 2);
  assert.equal(unusable.round, fixture.plan().reviewHash);
  appendFileSync(fixture.source(FIRST), '\nThe evidence changed.\n');
  assert.equal(fixture.prepare().review.state.reviewHash, unusable.reviewHash);
  assert.notEqual(fixture.plan().reviewHash, unusable.round);
  const before = vaultSnapshot(fixture.root);
  const next = await fixture.command('next');
  assert.equal(next.status, 1);
  assert.match(next.stdout, /gate evidence .* --parts '<new folder>'/);
  assert.doesNotMatch(next.stdout, /--replies|same folder/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('the round hash with an open comparison matches 0.28.0', () => {
  // Computed with the roundHash implementation at 591161a before the prompt carried the verdict.
  const hash = roundHash({
    file: 'draft.md', draftHash: 'draft', reviewer: 'reviewer', attempt: 2, mode: 'vault', final: false,
    asked: ['sec:claim'], kept: new Map(), needsDecision: [], scripts: [], extra: [],
    evidence: { uncovered: [], entries: [], images: [] }, entryPrints: [], unitEvidence: new Map(),
    excerpts: new Map(), pins: new Map(),
    compare: new Map([['sec:claim', [{ id: 'F-12345678', claim: 'The passages disagree.', verdict: 'contradicted' }]]]),
  });
  assert.equal(hash, '39166fcea9c7a30d39e6da3433baf4857807a8c4eff3230977be94bfe551ee02');
});

test('findings print the stored verdict in record, next and open comparison prompts', async t => {
  const fixture = setup(t);
  await fixture.fill();
  const reply = fixture.readReply(2);
  const claim = 'Line 3 agrees with line 12.';
  reply.units[0] = { unit: 'u1', result: 'reviewed', claims: [{
    claim, verdict: 'contradicted', evidence: [{ id: FIRST, quote: statements }], fix: 'Correct the switch state.',
  }] };
  fixture.writeReply(2, reply);
  const recorded = await fixture.record();
  assert.equal(recorded.status, 0, recorded.stderr);
  const [finding] = fixture.rows()[0].findings;
  const beforePrompt = fixture.read();
  const prompt = await fixture.command('evidence', '--changed');
  assert.equal(finding.verdict, 'contradicted');
  assert.ok(finding.claim.includes(claim));
  const displayed = `[contradicted] ${finding.claim}`;
  assert.ok(recorded.stdout.includes(`finding: ${finding.id} sec:alpha: ${displayed}`));
  assert.ok(prompt.stdout.includes(`open finding sec:alpha ${finding.id}: ${displayed}`));
  assert.deepEqual(fixture.read(), beforePrompt);

  const compared = whole(fixture, fixture.plan(), new Map([
    ['sec:alpha', [{ ...comparison(finding.id, 'contradicted'), claim }]],
  ]));
  assert.equal(compared.row?.verdict, 'FAIL-as-sent', compared.text);
  const [comparisonFinding] = compared.row.findings;
  assert.equal(comparisonFinding.claim, claim);
  const beforeNext = fixture.read();
  const next = await fixture.command('next');
  assert.ok(next.stdout.includes(`reason: ${comparisonFinding.id} sec:alpha: [contradicted] ${claim}`), next.stdout);
  assert.deepEqual(fixture.read(), beforeNext);
});

test('a second different unusable set asks for a person', async t => {
  const fixture = setup(t);
  await fixture.fill();
  writeFileSync(fixture.replyPath(2), 'bad syntax');
  assert.match((await fixture.record()).stderr, /next: review/);
  writeFileSync(fixture.replyPath(2), 'different bad syntax');
  assert.match((await fixture.record()).stderr, /next: ask-person/);
  assert.deepEqual(fixture.rows().map(row => row.event), ['claims-unusable', 'claims-unusable']);
  assert.equal(fixture.state().verdict, null);
});

test('the same unusable set is a new attempt when the draft round changes', async t => {
  const fixture = setup(t);
  await fixture.fill();
  writeFileSync(fixture.replyPath(1), 'bad syntax first');
  writeFileSync(fixture.replyPath(2), 'bad syntax second');
  assert.match((await fixture.record()).stderr, /unusable claims replies/);
  appendFileSync(fixture.draft, '\nA changed passage.\n');
  assert.match((await fixture.record()).stderr, /unusable claims replies/);
  const [first, second] = fixture.rows();
  assert.equal(first.reply, second.reply);
  assert.notEqual(first.round, second.round);
  assert.equal(fixture.state().verdict, null);
});

test('an omitted part handle records a provisional row', async t => {
  const fixture = setup(t);
  await fixture.fill();
  fixture.writeReply(2, { ...fixture.readReply(2), units: [] });
  assert.equal((await fixture.record()).status, 0);
  assert.equal(fixture.rows()[0].event, 'claims-provisional');
  assert.equal(fixture.state().verdict, null);
});

test('a cross-part flag overrides the supported unit and a pinned whole reply closes it', async t => {
  const fixture = setup(t);
  await fixture.fill();
  const draft = readFileSync(fixture.draft);
  await flag(fixture);
  const [failed] = fixture.rows();
  assert.equal(failed.verdict, 'FAIL-as-sent');
  assert.equal(failed.judged['sec:alpha'].state, 'failing');
  assert.equal(failed.judged['sec:zebra'].state, 'answered');
  const [reported] = open(fixture);
  assert.equal(reported.claim, finding.finding);
  const plan = fixture.plan();
  assert.deepEqual(plan.asked, ['sec:alpha']);
  const next = await fixture.command('evidence', '--changed');
  assert.match(next.stdout, new RegExp(`open finding sec:alpha ${reported.id}`));
  assert.equal(whole(fixture, plan).row.event, 'claims-provisional');
  assert.equal(fixture.state().verdict, null);
  assert.deepEqual(open(fixture).map(item => item.id), [reported.id]);
  assert.equal(whole(fixture, fixture.plan(), new Map([['sec:alpha', [comparison(reported.id)]]])).row.verdict, 'PASS');
  assert.deepEqual(open(fixture), []);
  assert.deepEqual(readFileSync(fixture.draft), draft);
});

test('a contradicted part claim stays open for comparison', async t => {
  for (const id of [FIRST, SECOND]) {
    const fixture = setup(t);
    await fixture.fill();
    const reply = fixture.readReply(2);
    reply.units[0] = { unit: 'u1', result: 'reviewed', claims: [{
      claim: 'The switch is off.\n\u202e' + 'detail '.repeat(100), verdict: 'contradicted',
      evidence: [{ id, quote: statements }], fix: 'The switch is on.',
    }] };
    fixture.writeReply(2, reply);
    assert.equal((await fixture.record()).status, 0);
    assert.equal(fixture.rows()[0].verdict, 'FAIL-as-sent');
    const [reported] = open(fixture);
    assert.ok(reported, 'the part claim must leave an open comparison');
    const next = await fixture.command('evidence', '--changed');
    const line = next.stdout.split('\n').find(line => line.startsWith(`open finding sec:alpha ${reported.id}: `));
    assert.ok(line?.includes(`Contradicted by ${id}:`));
    assert.ok(!line.includes('\u202e'));
    assert.ok(reported.claim.length <= 300);
    if (id === SECOND) {
      writeFileSync(fixture.draft, firstText + secondText.replace('off', 'on'));
      const round = fixture.plan();
      const reply = JSON.parse(answer(round));
      reply.units[0] = { unit: 'u1', result: 'reviewed', claims: [comparison(reported.id), {
        claim: statements, verdict: 'supported', evidence: [{ id: SECOND, quote: statements }],
      }] };
      const result = teachGate.record(fixture.root, fixture.draft, fixture.vault, {
        reply: Buffer.from(JSON.stringify(reply)), expect: round.reviewHash, extra: [],
      });
      assert.equal(result.row.verdict, 'PASS');
      assert.deepEqual(open(fixture), []);
    } else {
      assert.equal(whole(fixture, fixture.plan()).row.event, 'claims-provisional');
      assert.deepEqual(open(fixture).map(item => item.id), [reported.id]);
      const [{ number, round }] = cutParts(fixture.prepare(), fixture.plan());
      rmSync(fixture.replyPath(2));
      fixture.writeReply(number, JSON.parse(answer(round, new Map([
        ['sec:alpha', [comparison(reported.id, 'contradicted')]],
      ]))));
      assert.equal((await fixture.record()).status, 0);
      assert.equal(fixture.rows().at(-1).verdict, 'FAIL-as-sent');
      assert.deepEqual(open(fixture).map(item => item.id), [reported.id]);
      const next = JSON.parse((await fixture.command('next', '--json')).stdout);
      assert.equal(next.action, 'decide');
      assert.ok(next.commands.some(command => command.includes(' MERIT ')));
      appendFileSync(fixture.log, next.findings.map(({ id }) => `${id} accepted for this draft.\n`).join(''));
      const merit = await fixture.command('record', 'MERIT', 'Decision', '--expect', next.reviewHash);
      assert.equal(merit.status, 0, merit.stderr);
      assert.equal(fixture.state().verdict, 'MERIT');
    }
  }
});

test('a failing claim with the same text cannot replace an open comparison', async t => {
  const fixture = setup(t);
  await fixture.fill();
  const reply = fixture.readReply(2);
  const claim = 'The switch is off in this scenario.';
  reply.units[0] = { unit: 'u1', result: 'reviewed', claims: [
    { claim, verdict: 'contradicted', evidence: [{ id: FIRST, quote: statements }], fix: 'Say the switch is on.' },
    { claim, verdict: 'unsupported', evidence: [], fix: 'Cite supporting evidence.' },
  ] };
  fixture.writeReply(2, reply);
  const recorded = await fixture.record();
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(fixture.rows()[0].verdict, 'FAIL-as-sent');

  const [reported] = open(fixture);
  assert.equal(whole(fixture, fixture.plan()).row.event, 'claims-provisional');
  assert.equal(fixture.state().verdict, null);
  assert.ok(fixture.rows().every(row => row.verdict !== 'PASS'));
  assert.deepEqual(open(fixture), [reported]);
  const comparisonText = `Contradicted by ${FIRST}: "${claim}". Say the switch is on.`;
  assert.equal(reported.claim, comparisonText);
  const findingLine = recorded.stdout.split('\n').find(line => line.includes(`${reported.id} sec:alpha:`));
  assert.ok(findingLine?.endsWith(comparisonText));
});

test('a reviewed unit needs a claim beyond its open comparison', async t => {
  const fixture = setup(t);
  await fixture.fill();
  await flag(fixture);
  const [reported] = open(fixture);
  const round = fixture.plan();
  const reply = JSON.parse(answer(round));
  reply.units[0] = { unit: 'u1', result: 'reviewed', claims: [comparison(reported.id)] };
  const result = teachGate.record(fixture.root, fixture.draft, fixture.vault, {
    reply: Buffer.from(JSON.stringify(reply)), expect: round.reviewHash, extra: [],
  });
  assert.equal(result.row.event, 'claims-provisional');
  assert.equal(result.row.judged['sec:alpha'].state, 'unanswered');
  assert.deepEqual(open(fixture).map(item => item.id), [reported.id]);
  assert.equal(fixture.state().verdict, null);
});

test('a final reply closes a cross-part finding only with its comparison pin', async t => {
  for (const pinned of [false, true]) {
    const fixture = setup(t);
    await fixture.fill();
    await flag(fixture);
    const [reported] = open(fixture);
    assert.equal(whole(fixture, fixture.plan(), new Map([
      ['sec:alpha', [comparison(reported.id, 'contradicted')]],
    ])).row.verdict, 'FAIL-as-sent');
    const final = fixture.plan({ final: true });
    assert.equal(final.finalProblem, false);
    const result = whole(fixture, final, pinned ? new Map([['sec:alpha', [comparison(reported.id)]]]) : undefined);
    assert.equal(result.row.final, true);
    assert.deepEqual(open(fixture).map(item => item.id), pinned ? [] : [reported.id]);
    assert.equal(fixture.state().verdict, null);
  }
});

test('a clean packet reply closes a cross-part finding only with its comparison pin', async t => {
  const fixture = setup(t);
  await fixture.fill();
  await flag(fixture);
  const [reported] = open(fixture);
  const before = fixture.read();
  const packet = fixture.plan({ mode: 'packet' });
  assert.match(whole(fixture, packet).text, /a packet round cannot pass/);
  assert.deepEqual(fixture.read(), before);
  assert.deepEqual(open(fixture).map(item => item.id), [reported.id]);
  const result = whole(fixture, packet, new Map([['sec:alpha', [comparison(reported.id)]]]));
  assert.equal(result.row.mode, 'packet');
  assert.equal(result.row.event, 'claims-provisional');
  assert.deepEqual(open(fixture), []);
  assert.equal(fixture.state().verdict, null);
});

test('a run approval cannot bypass a cross-part finding', async t => {
  const fixture = setup(t);
  await fixture.fill();
  await flag(fixture);
  const before = fixture.read();
  const { snapshot, state } = fixture.prepare().review;
  assert.throws(() => teachGate.recordRunPass(fixture.root, fixture.draft, {
    sha256: state.sha256, run: 'run-0123456789ab', reviewer: snapshot.reviewerHashes[0], note: 'Run approval',
  }, fixture.vault), /claims review must address the open findings/);
  assert.deepEqual(fixture.read(), before);
  assert.equal(fixture.state().verdict, null);
});

test('a contradiction-only entry cannot support a claim', async t => {
  const fixture = setup(t);
  await fixture.fill();
  const answer = fixture.readReply(2);
  answer.units[0] = { unit: 'u1', result: 'reviewed', claims: [
    { claim: statements, verdict: 'supported', evidence: [{ id: FIRST, quote: statements }] },
  ] };
  fixture.writeReply(2, answer);
  assert.equal((await fixture.record()).status, 0);
  assert.equal(fixture.rows()[0].event, 'claims-provisional');
  assert.equal(fixture.state().verdict, null);
});

test('parts refuse existing, linked, screened and in-vault destinations without touching their contents', async t => {
  const fixture = setup(t);
  const existing = join(fixture.root, 'existing');
  mkdirSync(existing);
  writeFileSync(join(existing, 'held'), 'held');
  const link = join(fixture.root, 'link');
  symlinkSync(existing, link, 'dir');
  const vaultLink = join(fixture.root, 'vault-link');
  symlinkSync(fixture.vault, vaultLink, 'dir');
  const within = join(fixture.vault, 'new');
  const throughLink = join(vaultLink, 'new');
  const hidden = join(fixture.root, 'hidden\nname');
  const vaultNames = readdirSync(fixture.vault);
  for (const destination of [existing, link, within, throughLink, hidden]) {
    const result = await fixture.command('evidence', '--changed', '--parts', destination);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^gate: --parts:/);
  }
  assert.deepEqual(readdirSync(existing), ['held']);
  assert.equal(readFileSync(join(existing, 'held'), 'utf8'), 'held');
  assert.deepEqual(readdirSync(fixture.vault), vaultNames);
  assert.equal(existsSync(hidden), false);
  assert.equal(fixture.read(), undefined);
});

test('parts require a changed Markdown round with headings and make no folder on refusal', async t => {
  const fixture = setup(t);
  for (const [name, text] of [['code.lua', '-- source\n'], ['page.html', '<h1>Page</h1>\n'], ['plain.md', 'No heading\n']]) {
    const file = join(fixture.root, name);
    writeFileSync(file, text);
    const result = await cli(t, 'evidence', file, '--vault', fixture.vault, '--changed', '--parts', fixture.folder);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /only a Markdown draft with headings/);
    assert.equal(existsSync(fixture.folder), false);
  }
  for (const flags of [[], ['--changed', '--final'], ['--changed', '--packet', join(fixture.root, 'packet')]]) {
    assert.equal((await fixture.command('evidence', '--parts', fixture.folder, ...flags)).status, 2);
    assert.equal(existsSync(fixture.folder), false);
    assert.equal(existsSync(join(fixture.root, 'packet')), false);
  }
  assert.equal(fixture.read(), undefined);
});

test('record parts refuse whole-reply options without writing the ledger', async t => {
  const fixture = setup(t);
  await fixture.fill();
  for (const flags of [['--expect', 'f'.repeat(64)], ['--reply', fixture.replyPath(1)], ['--manual'], ['--ack-scripts'], ['PASS']]) {
    assert.equal((await fixture.record(...flags)).status, 2);
    assert.equal(fixture.read(), undefined);
  }
});

test('gate next recommends parts strictly above a million evidence bytes', async t => {
  const fixture = setup(t, { firstBytes: 1_000_000, text: firstText });
  const before = await fixture.command('next');
  assert.match(before.stdout, /^next: review/m);
  assert.doesNotMatch(before.stdout, /--parts/);
  appendFileSync(fixture.source(FIRST), 'a');
  const above = await fixture.command('next');
  assert.match(above.stdout, /--changed --parts '<new folder>'/);
  assert.equal(existsSync(fixture.folder), false);
});
