import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commandOptionTables, commandRegistry } from '../bin/command-registry.ts';
import { parseArgs } from '../bin/lib/args.ts';
import { run } from '../bin/commands/gate.ts';
import { LEDGER_FILENAME, ledgerRows } from '../bin/lib/gate-ledger.ts';
import { cutParts } from '../bin/lib/gate-parts.ts';
import { planRound, prepareRound, roundAttempts, roundHash } from '../bin/lib/gate-round.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { fixtureVault, put, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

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
  const root = realpathSync(tmpVault('rv-parts-'));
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
  return { root, vault, source, entry, draft, folder, log, command, prepare, plan, read, state, rows, readReply, replyPath, writeReply, prompts, record, fill };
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

test('each part reports its three largest entries in byte and id order', async t => {
  const fixture = setup(t);
  const early = '2026-12-27-a-shared-source';
  const late = '2026-12-27-z-shared-source';
  fixture.entry(late, 2_500);
  fixture.entry(early, 2_500);
  const result = await fixture.prompts('--extra', [late, SHARED, early].join(','));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stderr.split('\n').filter(line => line.includes('largest entries:')), [
    `gate: part 1, largest entries: ${FIRST} (620000 bytes), ${early} (2500 bytes), ${late} (2500 bytes)`,
    `gate: part 2, largest entries: ${SECOND} (650000 bytes), ${early} (2500 bytes), ${late} (2500 bytes)`,
  ]);
  assert.doesNotMatch(result.stdout, /largest entries:/);
});

test('a whole evidence list at one million bytes omits the largest-entry line', async t => {
  const fixture = setup(t, { firstBytes: 350_000 });
  const result = await fixture.command('evidence', '--changed');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^gate: evidence size: 4 units, 2 entries, 1000000 bytes$/m);
  assert.doesNotMatch(result.stderr, /largest entries:/);
});

test('a whole evidence list over one million bytes reports its largest entries on stderr', async t => {
  const fixture = setup(t, { firstBytes: 350_001 });
  for (const options of [[], ['--json']]) {
    const result = await fixture.command('evidence', '--changed', ...options);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stderr.split('\n').filter(line => line.includes('largest entries:')), [
      `gate: largest entries: ${SECOND} (650000 bytes), ${FIRST} (350001 bytes)`,
    ]);
    assert.doesNotMatch(result.stdout, /largest entries:/);
  }
});

test('complete parts record one eligible PASS with the declared host and identical resubmission changes no bytes', async t => {
  const fixture = setup(t);
  await fixture.fill();
  writeFileSync(join(fixture.folder, 'unrelated.md'), 'ignored');
  assert.equal((await fixture.record('--requested', 'opus/medium', '--observed', 'opus/high', '--host', 'codex/fresh-cli-read-only')).status, 0);
  const [recorded] = fixture.rows();
  assert.equal(recorded.verdict, 'PASS');
  assert.equal(recorded.parts, 2);
  assert.deepEqual(recorded.asked, targets);
  assert.deepEqual(recorded.reviewedBy, { requested: { model: 'opus', effort: 'medium' }, observed: { model: 'opus', effort: 'high' },
    host: 'codex', mechanism: 'fresh-cli-read-only' });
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

test('an unread part is refused without writing a ledger row', async t => {
  const fixture = setup(t);
  await fixture.fill();
  const { round } = fixture.readReply(2);
  fixture.writeReply(2, { round, units: [], outside: [], unread: [SECOND] });
  const before = fixture.read();
  const result = await fixture.record();
  assert.deepEqual(fixture.read(), before);
  assert.deepEqual(result, { status: 1, stdout: '', stderr: `gate: draft.md: the reviewer could not read ${SECOND}; nothing recorded\n` });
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
  assert.match(next.stdout, /Replace only the unusable files.*Use the same folder and extra evidence/);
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

test('the reference limits automatic parts retry advice to the first unusable set', () => {
  const reference = readFileSync(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
  const parts = reference.split('\n').find(line => line.startsWith('Save the replies verbatim as ')) ?? '';
  assert.match(parts, /After the first unusable set, when it is the latest row and its round still matches, `gate next`/);
  assert.match(parts, /After a second distinct unusable set in a row for the current draft, `gate next` gives `ask-person`/);
});

test('a long unusable parts reason accounts for the replies to replace in record and next', async t => {
  const fixture = setup(t, { text: '' });
  const partCount = 8;
  const sections = [];
  for (let number = 1; number <= partCount; number++) {
    const id = `2026-12-27-source-${number}`;
    fixture.entry(id, 520_000);
    sections.push(`# Section ${number}\n\n${statements} ${id}\n`);
  }
  writeFileSync(fixture.draft, sections.join('\n'));
  const prompts = await fixture.prompts();
  assert.equal(prompts.status, 0, prompts.stderr);
  const { parts } = JSON.parse(prompts.stdout);
  assert.equal(parts.length, partCount);
  const badParts = parts.slice(1).map(({ number }) => number);
  const round = /"round": "(r-[a-f0-9]{12})"/.exec(readFileSync(parts[0].path, 'utf8'))?.[1];
  assert.ok(round);
  fixture.writeReply(1, { round, units: [{ unit: 'u1', result: 'no-claims', claims: [] }], outside: [] });
  for (const number of badParts) writeFileSync(fixture.replyPath(number), 'bad syntax');

  const snapshot = () => readdirSync(fixture.folder).map(name => [name, readFileSync(join(fixture.folder, name))]);
  const held = snapshot();
  const recorded = await fixture.record();
  assert.equal(recorded.status, 1);
  const beforeNext = fixture.read();
  const next = await fixture.command('next');
  assert.equal(next.status, 1);
  assert.deepEqual(fixture.read(), beforeNext);
  assert.deepEqual(snapshot(), held);
  const [row] = fixture.rows();
  assert.equal(row.event, 'claims-unusable');
  assert.deepEqual(Object.keys(row.usable), ['1']);
  const nextReason = /^reason: (.*)$/m.exec(next.stdout)?.[1];
  assert.equal(nextReason, row.reason, next.stdout);
  const recordedReason = /unusable claims replies: ([^\n]*)/.exec(recorded.stderr)?.[1];
  assert.ok([...row.reason].length <= 300, row.reason);
  const named = [...row.reason.matchAll(/part-(\d+)-reply\.md/g)].map(([, number]) => Number(number));
  assert.deepEqual(named, badParts.slice(0, named.length));
  const omitted = Number(/(\d+) more to replace$/.exec(row.reason)?.[1] ?? 0);
  assert.equal(named.length + omitted, badParts.length, row.reason);
  assert.equal(recordedReason, row.reason, recorded.stderr);

  writeFileSync(fixture.replyPath(badParts.at(-1)), 'different bad syntax');
  assert.match((await fixture.record()).stderr, /next: ask-person/);
  const askPerson = await fixture.command('next');
  assert.match(askPerson.stdout, /^next: ask-person$/m);
  assert.ok(askPerson.stdout.includes(`unusable reply: ${row.reason}\n`), askPerson.stdout);
});

test('the same unusable set is a new attempt when the draft round changes', async t => {
  const fixture = setup(t);
  await fixture.fill();
  rmSync(join(fixture.folder, 'part-1-prompt.md'));
  rmSync(join(fixture.folder, 'part-2-prompt.md'));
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
      const [{ round }] = cutParts(fixture.prepare(), fixture.plan());
      const folder = join(fixture.root, 'comparison');
      const [reply] = await prepareReplies(fixture, folder, false);
      writeFileSync(reply, answer(round, new Map([
        ['sec:alpha', [comparison(reported.id, 'contradicted')]],
      ])));
      assert.equal((await fixture.command('record', '--replies', folder)).status, 0);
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

test('the recorder keeps the next unit answered when a claim beside a comparison omits evidence', async t => {
  const fixture = setup(t);
  await fixture.fill();
  await flag(fixture);
  const [reported] = open(fixture);
  appendFileSync(fixture.draft, `\n# Last\n\nSee ${SECOND}.\n`);
  const round = fixture.plan();
  assert.deepEqual(round.asked, ['sec:alpha', 'sec:last']);
  const reply = JSON.parse(answer(round));
  reply.units[0].result = 'reviewed';
  reply.units[0].claims = [comparison(reported.id), { claim: 'The switch has a setting.', verdict: 'supported' }];
  const path = join(fixture.root, 'comparison-reply.json');
  writeFileSync(path, JSON.stringify(reply));
  const result = await fixture.command('record', '--reply', path, '--expect', round.reviewHash);
  assert.equal(result.status, 0, result.stderr);
  const row = fixture.rows().at(-1);
  assert.equal(row.event, 'claims-provisional');
  assert.equal(Object.hasOwn(row, 'verdict'), false);
  assert.deepEqual(Object.entries(row.judged).map(([unit, { state, reason }]) => [unit, state, reason]), [
    ['sec:alpha', 'unanswered', 'a supported claim names no evidence'],
    ['sec:last', 'answered', undefined],
  ]);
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

test('a clean packet round that settles a finding reports why the draft still needs a review', async t => {
  const fixture = setup(t);
  await fixture.fill();
  await flag(fixture);
  const [reported] = open(fixture);
  const packet = fixture.plan({ mode: 'packet' });
  const reply = join(fixture.root, 'packet-reply.json');
  writeFileSync(reply, answer(packet, new Map([['sec:alpha', [comparison(reported.id)]]])));
  const result = await fixture.command('record', '--reply', reply, '--expect', packet.reviewHash);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('provisional:')), [
    'provisional: a packet round only settles open findings. The draft still needs a review against the vault',
  ]);
  assert.equal(fixture.rows().at(-1).event, 'claims-provisional');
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
  for (const flags of [[], ['--changed', '--packet', join(fixture.root, 'packet')]]) {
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

const disputedClaim = { claim: 'The switch position is unproved.', verdict: 'unsupported', evidence: [], fix: 'State the condition.' };

function twiceFailed(fixture) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const round = fixture.plan();
    assert.equal(whole(fixture, round, new Map([
      ['sec:zebra', [disputedClaim]], ['sec:alpha', [disputedClaim]],
    ])).row.verdict, 'FAIL-as-sent');
  }
}

const cliFile = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));

function partReviewer(fixture) {
  const bin = join(fixture.root, 'bin');
  const input = join(fixture.root, 'codex-input');
  const events = join(fixture.root, 'codex-events');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nset -e\n/bin/cat > "$RV_CODEX_INPUT"\n/bin/cat "$RV_CODEX_EVENTS"\n', { mode: 0o700 });
  function run(flags, message = '') {
    rmSync(input, { force: true });
    writeFileSync(events, JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: message } }) +
      '\n{"type":"turn.completed"}\n');
    const result = spawnSync(process.execPath, [cliFile, 'host', 'review', 'codex', '--draft', fixture.draft, '--vault', fixture.vault, ...flags], {
      cwd: fixture.root, env: testEnv({ PATH: bin, RV_CODEX_INPUT: input, RV_CODEX_EVENTS: events }), encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(result.error);
    return { ...result, input: existsSync(input) ? readFileSync(input, 'utf8') : undefined };
  }
  const flags = (number, extra) => ['--part', String(number), '--replies', fixture.folder, ...extra];
  function cleanPart(number) {
    const prompt = readFileSync(join(fixture.folder, `part-${number}-prompt.md`), 'utf8');
    const round = /"round": "(r-[a-f0-9]{12})"/.exec(prompt)?.[1];
    const units = [...prompt.matchAll(/^unit .* (u\d+) evidence:/gm)].map(([, unit]) => ({ unit, result: 'no-claims', claims: [] }));
    assert.ok(round && units.length);
    return { round, units, outside: [], unread: [] };
  }
  return { run, flags, cleanPart };
}

test('two ordinary Codex parts record one PASS from the exact last messages', async t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts()).status, 0);
  for (const number of [1, 2]) {
    const message = ' \r\n' + JSON.stringify(reviewer.cleanPart(number)) + '\n\t';
    const result = reviewer.run(reviewer.flags(number, []), message);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(fixture.replyPath(number)), Buffer.from(message));
    assert.match(result.input, /or the "contradiction only" list names it, and only to check for a contradiction\./);
    assert.equal(result.stderr.split('\n').find(line => line.startsWith('Codex verdict ')),
      `Codex verdict PASS for the ${number === 1 ? '3 units' : '1 unit'} asked in part ${number} of 2. gate record decides about the draft.`);
  }
  assert.equal(fixture.read(), undefined);
  const recorded = await fixture.record();
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(fixture.rows().map(row => [row.verdict, row.parts]), [['PASS', 2]]);
});

test('two clean final Codex parts record one provisional round and gate next says decide', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts('--final')).status, 0);
  for (const number of [1, 2]) {
    const result = reviewer.run(reviewer.flags(number, ['--final']), JSON.stringify(reviewer.cleanPart(number)));
    assert.equal(result.status, 0, result.stderr);
  }
  const recorded = await fixture.record('--final');
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(fixture.rows().slice(2).map(row => [row.event, row.final, row.parts, row.verdict]),
    [['claims-provisional', true, 2, undefined]]);
  assert.match((await fixture.command('next')).stdout, /^next: decide$/m);
});

test('a Codex part contradiction blocks the round despite the clean target part', async t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts()).status, 0);
  const first = reviewer.cleanPart(1);
  first.outside.push({ ...finding, unit: '' });
  const contradicts = reviewer.run(reviewer.flags(1, []), JSON.stringify(first));
  assert.equal(contradicts.status, 1, contradicts.stderr);
  assert.match(contradicts.input, /another passage of the draft contradicts/);
  const clean = reviewer.run(reviewer.flags(2, []), JSON.stringify(reviewer.cleanPart(2)));
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal((await fixture.record()).status, 0);
  assert.deepEqual(fixture.rows().map(row => row.verdict), ['FAIL-as-sent']);
  assert.equal(fixture.state().verdict, null);
});

test('a Codex part refuses a folder for the previous draft before starting a child', async t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts()).status, 0);
  appendFileSync(fixture.draft, '\nThis statement was edited.\n');
  const before = vaultSnapshot(fixture.folder);
  const result = reviewer.run(reviewer.flags(1, []));
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, 'error: this folder is not of the present round. Run gate evidence --parts with a new folder\n');
  assert.equal(result.input, undefined);
  assert.deepEqual(vaultSnapshot(fixture.folder), before);
  assert.equal(fixture.read(), undefined);
});

test('a Codex part refuses an empty replies folder before starting a child', t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  mkdirSync(fixture.folder);
  const before = vaultSnapshot(fixture.folder);
  const ledger = fixture.read();
  const result = reviewer.run(reviewer.flags(1, []));
  assert.equal(result.input !== undefined, false, 'Codex process started');
  assert.deepEqual(vaultSnapshot(fixture.folder), before);
  assert.deepEqual(fixture.read(), ledger);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, 'error: this folder is not of the present round. Run gate evidence --parts with a new folder\n');
});

test('a Codex part refuses an existing reply before starting a child', async t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts()).status, 0);
  writeFileSync(fixture.replyPath(1), 'Earlier reply.\n');
  const before = vaultSnapshot(fixture.folder);
  const result = reviewer.run(reviewer.flags(1, []));
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, `error: ${fixture.replyPath(1)} exists; rename the unusable reply first\n`);
  assert.equal(result.input, undefined);
  assert.deepEqual(vaultSnapshot(fixture.folder), before);
  assert.equal(fixture.read(), undefined);
});

test('reviewing only the unusable Codex part preserves its sibling and the corrected round records', async t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts()).status, 0);
  const usable = JSON.stringify(reviewer.cleanPart(1));
  const unusable = ' {\r\n';
  assert.equal(reviewer.run(reviewer.flags(1, []), usable).status, 0);
  const rejected = reviewer.run(reviewer.flags(2, []), unusable);
  assert.equal(rejected.status, 2, rejected.stderr);
  assert.deepEqual(readFileSync(fixture.replyPath(2)), Buffer.from(unusable));
  assert.equal(fixture.read(), undefined);
  assert.equal((await fixture.record()).status, 1);
  renameSync(fixture.replyPath(2), join(fixture.folder, 'unusable.md'));
  const retried = reviewer.run(reviewer.flags(2, []), JSON.stringify(reviewer.cleanPart(2)));
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual(readFileSync(fixture.replyPath(1)), Buffer.from(usable));
  assert.equal((await fixture.record()).status, 0);
  assert.deepEqual(fixture.rows().map(row => [row.event, row.verdict]), [['claims-unusable', undefined], ['claims', 'PASS']]);
});

test('a Codex part outside the cut reports its bounds without starting a child', async t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts()).status, 0);
  const before = vaultSnapshot(fixture.folder);
  const result = reviewer.run(reviewer.flags(3, []));
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, 'error: --part 3: this round has 2 parts\n');
  assert.equal(result.input, undefined);
  assert.deepEqual(vaultSnapshot(fixture.folder), before);
  assert.equal(fixture.read(), undefined);
});

test('Codex part options require a positive whole number and a folder and exclude out and the lesson reader', async t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts()).status, 0);
  const out = join(fixture.root, 'out.json');
  const before = vaultSnapshot(fixture.folder);
  for (const flags of [
    ['--part', '1'], ['--replies', fixture.folder], reviewer.flags(0, []), reviewer.flags(-1, []),
    reviewer.flags(1.5, []), reviewer.flags(1, ['--out', out]), reviewer.flags(1, ['--role', 'lesson-reader']),
  ]) {
    const result = reviewer.run(flags);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /^usage: .*--part <n> --replies <folder>/);
    assert.equal(result.input, undefined);
    assert.equal(existsSync(out), false);
    assert.deepEqual(vaultSnapshot(fixture.folder), before);
    assert.equal(fixture.read(), undefined);
  }
});

test('Codex parts only review Markdown drafts with headings', t => {
  const fixture = setup(t, { text: 'No heading.\n' });
  const reviewer = partReviewer(fixture);
  const result = reviewer.run(reviewer.flags(1, []));
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, 'error: only a Markdown draft with headings is reviewed in parts\n');
  assert.equal(result.input, undefined);
  assert.equal(existsSync(fixture.folder), false);
  assert.equal(fixture.read(), undefined);
});

test('a Codex part saves no reply with another round code', async t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts()).status, 0);
  const before = vaultSnapshot(fixture.folder);
  const result = reviewer.run(reviewer.flags(1, []), JSON.stringify(reviewer.cleanPart(2)));
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, 'error: unusable claims reply: the reply names a different round\n');
  assert.ok(result.input);
  assert.deepEqual(vaultSnapshot(fixture.folder), before);
  assert.equal(fixture.read(), undefined);
});

test('a Codex part saves no oversized reply', async t => {
  const fixture = setup(t);
  const reviewer = partReviewer(fixture);
  assert.equal((await fixture.prompts()).status, 0);
  const before = vaultSnapshot(fixture.folder);
  const result = reviewer.run(reviewer.flags(1, []), 'é'.repeat(131_072) + '!');
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, 'error: unusable claims reply: the reply exceeds 262144 bytes\n');
  assert.ok(result.input);
  assert.deepEqual(vaultSnapshot(fixture.folder), before);
  assert.equal(fixture.read(), undefined);
});

async function prepareReplies(fixture, folder, final) {
  const output = await fixture.command('evidence', '--changed', '--parts', folder, '--json', ...(final ? ['--final'] : []));
  assert.equal(output.status, 0, output.stderr);
  const { parts } = JSON.parse(output.stdout);
  return parts.map(({ number, path }) => {
    const text = readFileSync(path, 'utf8');
    const round = /"round": "(r-[a-f0-9]{12})"/.exec(text)?.[1];
    const units = [...text.matchAll(/^unit .* (u\d+) evidence:/gm)].map(([, unit]) => ({
      unit, result: 'no-claims', claims: [],
    }));
    assert.ok(round && units.length);
    const reply = join(folder, `part-${number}-reply.md`);
    writeFileSync(reply, JSON.stringify({ round, units, outside: [] }));
    return reply;
  });
}

test('a clean final parts round records one provisional row with the final and parts fields', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  await prepareReplies(fixture, fixture.folder, true);
  const result = await fixture.record('--final');
  assert.equal(result.status, 0, result.stderr);
  const rows = fixture.rows();
  assert.equal(rows.length, 3);
  assert.deepEqual([rows[2].event, rows[2].final, rows[2].parts, rows[2].verdict], ['claims-provisional', true, 2, undefined]);
  assert.equal(fixture.state().verdict, null);
});

test('the final parts output counts only the previously kept units as kept', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  await prepareReplies(fixture, fixture.folder, true);
  const result = await fixture.record('--final');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^supported and kept for the next round: sec:zebra\/z, sec:zebra\/b$/m);
});

test('record names supported units from the final round as needing a decision', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  await prepareReplies(fixture, fixture.folder, true);
  const result = await fixture.record('--final');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^supported in the final round and need a decision: sec:zebra, sec:alpha$/m);
});

test('the final parts output keeps a corrected unit beside an unchanged unit due for a decision', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  appendFileSync(fixture.draft, '\nClarify the Alpha statement.\n');
  await prepareReplies(fixture, fixture.folder, true);
  const before = fixture.read();
  const result = await fixture.record('--final');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('supported ')), [
    'supported and kept for the next round: sec:zebra/z, sec:zebra/b, sec:alpha',
    'supported in the final round and need a decision: sec:zebra',
  ]);
  assert.match(result.stdout, /^next: decide$/m);
  assert.deepEqual(fixture.read().subarray(0, before.length), before);
});

test('record omits the supported unit lines for a PASS', async t => {
  const fixture = setup(t);
  const round = fixture.plan();
  const reply = join(fixture.root, 'reply.json');
  writeFileSync(reply, answer(round));
  const result = await fixture.command('record', '--reply', reply, '--expect', round.reviewHash);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^recorded claims PASS for /m);
  assert.doesNotMatch(result.stdout, /^supported /m);
});

test('next names all final-round decision units beside MERIT, including units without findings', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  await prepareReplies(fixture, fixture.folder, true);
  assert.equal((await fixture.record('--final')).status, 0);
  const decide = await fixture.command('next');
  assert.match(decide.stdout, /^next: decide$/m);
  assert.match(decide.stdout, /^decision needed: sec:zebra, sec:alpha$/m);
  assert.match(decide.stdout, /gate record .* MERIT/);
  const json = JSON.parse((await fixture.command('next', '--json')).stdout);
  assert.deepEqual(json.findings, []);
  assert.deepEqual(json.decisionUnits, ['sec:zebra', 'sec:alpha']);
  appendFileSync(fixture.draft, '\nClarify Alpha.\n');
  const review = JSON.parse((await fixture.command('next', '--json')).stdout);
  assert.equal(review.action, 'review');
  assert.deepEqual(review.reviewUnits, ['sec:alpha']);
  assert.equal(review.decisionUnits, undefined);
  assert.ok(review.commands.every(command => !command.includes(' MERIT ')));
});

test('a final parts folder requires --final', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  appendFileSync(fixture.draft, '\nClarify the Alpha statement.\n');
  await prepareReplies(fixture, fixture.folder, true);
  const before = vaultSnapshot(fixture.root);
  const result = await fixture.record();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unexpected part|different part or round/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('a second final round in parts refuses before creating a folder', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  await prepareReplies(fixture, fixture.folder, true);
  assert.equal((await fixture.record('--final')).status, 0);
  const before = vaultSnapshot(fixture.root);
  const nextFolder = join(fixture.root, 'second-final');
  const result = await fixture.command('evidence', '--changed', '--final', '--parts', nextFolder);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the file has had its final round/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
  assert.equal(existsSync(nextFolder), false);
});

test('gate next prints parts for an oversized final list and the prompt command records with --final', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const next = JSON.parse((await fixture.command('next', '--json')).stdout);
  assert.ok(next.commands.some(command => command.includes("--changed --final --parts '<new folder>'")));
  const output = await fixture.command('evidence', '--changed', '--final', '--parts', fixture.folder);
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, /gate record .* --replies .* --final$/m);
  assert.doesNotMatch(output.stderr, /decision needed/);
});

test('correcting the unusable final part records the final round and preserves the usable reply', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const [held, broken] = await prepareReplies(fixture, fixture.folder, true);
  const good = readFileSync(held);
  const corrected = readFileSync(broken);
  writeFileSync(broken, '{');
  assert.equal((await fixture.record('--final')).status, 1);
  const next = JSON.parse((await fixture.command('next', '--json')).stdout);
  assert.match(next.commands[0], /--replies '<same folder>'.* --final$/);
  writeFileSync(broken, corrected);
  assert.equal((await fixture.record('--final')).status, 0);
  assert.deepEqual(readFileSync(held), good);
  assert.equal(fixture.rows().at(-1).event, 'claims-provisional');
  const before = vaultSnapshot(fixture.root);
  const repeated = await fixture.record('--final');
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stdout, /already recorded/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

for (const pendingFinal of [true, false]) {
  const pending = pendingFinal ? 'final' : 'ordinary';
  const other = pendingFinal ? 'an ordinary' : 'a final';
  for (const kind of ['whole reply', 'reply folder']) {
    test(`a pending ${pending} folder blocks ${other} ${kind}`, async t => {
      const fixture = setup(t);
      twiceFailed(fixture);
      appendFileSync(fixture.draft, '\nClarify the Alpha statement.\n');
      const pendingFlags = pendingFinal ? ['--final'] : [];
      const otherFlags = pendingFinal ? [] : ['--final'];
      const [broken] = await prepareReplies(fixture, fixture.folder, pendingFinal);
      const alternate = join(fixture.root, 'alternate');
      if (kind === 'reply folder') await prepareReplies(fixture, alternate, !pendingFinal);
      writeFileSync(broken, '{');
      assert.equal((await fixture.record(...pendingFlags)).status, 1);
      const before = vaultSnapshot(fixture.root);
      const result = kind === 'reply folder'
        ? await fixture.command('record', '--replies', alternate, ...otherFlags)
        : whole(fixture, fixture.plan({ final: !pendingFinal }));
      assert.equal(result.status, 1);
      const flag = pendingFinal ? ' --final' : '';
      assert.ok((result.stderr ?? result.text).includes(`use --replies${flag} to submit the corrected files`));
      assert.deepEqual(vaultSnapshot(fixture.root), before);
    });
  }
}

test('a stale final folder is refused and is no longer offered', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const [broken] = await prepareReplies(fixture, fixture.folder, true);
  const oldReply = readFileSync(broken);
  writeFileSync(broken, '{');
  assert.equal((await fixture.record('--final')).status, 1);
  appendFileSync(fixture.source(SECOND), '\nNew information.\n');
  writeFileSync(broken, oldReply);
  const before = vaultSnapshot(fixture.root);
  const next = await fixture.command('next');
  assert.doesNotMatch(next.stdout, /--replies/);
  const result = await fixture.record('--final');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /different part or round/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('an oversized section can be cut between rows with their own evidence', t => {
  const text = `# Switches\n\n| Label | Fact |\n| --- | --- |\n| Z | ${FIRST} |\n| B | ${SECOND} |\n`;
  const fixture = setup(t, { text });
  const parts = cutParts(fixture.prepare(), fixture.plan());
  assert.deepEqual(parts.map(part => part.round.asked), [['sec:switches', 'sec:switches/z'], ['sec:switches/b']]);
  assert.deepEqual(parts.map(part => part.size.bytes), [620_000, 650_000]);
});

test('the cut keeps inheriting rows with the section when a row names other evidence', t => {
  const text = `# Switches\n\n<!-- evidence: ${FIRST} -->\n\n| Label | Fact |\n| --- | --- |\n| Z | inherits |\n| B | <!-- evidence: ${SECOND} --> |\n`;
  const fixture = setup(t, { text, firstBytes: 1_000_001 });
  const parts = cutParts(fixture.prepare(), fixture.plan());
  assert.deepEqual(parts.map(part => part.round.asked), [['sec:switches', 'sec:switches/z'], ['sec:switches/b']]);
});

test('an oversized row with its own evidence can stand in a part by itself', async t => {
  const text = `# Switches\n\n| Label | Fact |\n| --- | --- |\n| Z | ${FIRST} |\n| B | ${SECOND} |\n`;
  const fixture = setup(t, { text, firstBytes: 1_000_001 });
  const result = await fixture.prompts();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).parts.map(part => part.units), [['sec:switches'], ['sec:switches/z'], ['sec:switches/b']]);
  assert.match(result.stderr, /part 2 is over 1000000 bytes: sec:switches\/z\. It may help to cite excerpts\./);
});

test('an oversized part warning names the section and how many rows inherit its evidence', async t => {
  const fixture = setup(t, { firstBytes: 1_000_001 });
  const result = await fixture.prompts();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /part 1 is over 1000000 bytes: sec:zebra and 2 rows that use its list\. It may help to name entries in the rows/);
});


test('a cut that leaves an equally large part keeps the oversized block whole', t => {
  const text = `# Switches\n\n| Label | Fact |\n| --- | --- |\n| Z | ${FIRST} |\n| B | no citation |\n`;
  const fixture = setup(t, { text, firstBytes: 1_000_001 });
  const parts = cutParts(fixture.prepare(), fixture.plan());
  assert.deepEqual(parts.map(part => part.round.asked), [['sec:switches', 'sec:switches/z', 'sec:switches/b']]);
});

test('record --final is refused for a whole reply without touching the ledger', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const round = fixture.plan({ final: true });
  const reply = join(fixture.root, 'reply.md');
  writeFileSync(reply, answer(round));
  const before = vaultSnapshot(fixture.root);
  const result = await fixture.command('record', '--reply', reply, '--expect', round.reviewHash, '--final');
  assert.equal(result.status, 2);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('a manual decision can still be recorded with unusable final part replies pending', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const [broken] = await prepareReplies(fixture, fixture.folder, true);
  writeFileSync(broken, '{');
  assert.equal((await fixture.record('--final')).status, 1);
  const accepted = await fixture.command('record', 'MERIT', 'Decision', '--manual');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(fixture.rows().at(-1).manual, true);
  assert.equal(fixture.state().verdict, 'MERIT (manual)');
});


test('a changed usable reply cannot replace the held final part', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const [held, broken] = await prepareReplies(fixture, fixture.folder, true);
  const corrected = readFileSync(broken);
  writeFileSync(broken, '{');
  assert.equal((await fixture.record('--final')).status, 1);
  appendFileSync(held, '\n');
  writeFileSync(broken, corrected);
  const before = vaultSnapshot(fixture.root);
  const result = await fixture.record('--final');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /a usable reply from this round changed/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('record explains why a second final parts round is refused without changing its folder', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  await prepareReplies(fixture, fixture.folder, true);
  assert.equal((await fixture.record('--final')).status, 0);
  appendFileSync(fixture.replyPath(2), '\n');
  const before = vaultSnapshot(fixture.root);
  const result = await fixture.record('--final');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the file has had its final round/);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});


test('next warns that pending part replies were not recorded', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const [broken] = await prepareReplies(fixture, fixture.folder, true);
  writeFileSync(broken, '{');
  assert.equal((await fixture.record('--final')).status, 1);
  const before = vaultSnapshot(fixture.root);
  const output = await fixture.command('next');
  assert.match(output.stdout, /^reason: Part replies of a round were not recorded\.$/m);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('next warns about unrecorded part replies when a later row follows them', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const [broken] = await prepareReplies(fixture, fixture.folder, true);
  writeFileSync(broken, '{');
  assert.equal((await fixture.record('--final')).status, 1);

  const reply = join(fixture.root, 'reply.md');
  writeFileSync(reply, '{');
  const later = fixture.plan({ changed: false, extra: [SHARED] });
  const result = await fixture.command('record', '--reply', reply, '--expect', later.reviewHash, '--extra', SHARED);
  assert.equal(result.status, 1);
  assert.equal(fixture.rows().at(-1).round, later.reviewHash);

  const before = vaultSnapshot(fixture.root);
  const output = await fixture.command('next');
  assert.match(output.stdout, /^reason: Part replies of a round were not recorded\.$/m);
  assert.deepEqual(vaultSnapshot(fixture.root), before);
});

test('MERIT warns that pending part replies were not recorded', async t => {
  const fixture = setup(t);
  twiceFailed(fixture);
  const [broken] = await prepareReplies(fixture, fixture.folder, true);
  writeFileSync(broken, '{');
  assert.equal((await fixture.record('--final')).status, 1);
  const ids = fixture.rows().flatMap(row => (row.findings ?? []).map(({ id }) => id));
  appendFileSync(fixture.log, ids.join(' ') + '\n');
  const accepted = await fixture.command('record', 'MERIT', 'Decision', '--expect', fixture.plan().reviewHash);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /^Part replies of a round were not recorded\.$/m);
});
