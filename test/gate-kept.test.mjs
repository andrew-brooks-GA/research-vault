// What a failed claims round keeps (bin/lib/gate-round.ts): which units a reviewer's reply settles, when they are left
// out of the next round, and that they never stand in for a passing verdict.
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../bin/commands/gate.ts';
import { coreGate } from '../bin/lib/gate.ts';
import { LEDGER_FILENAME, runReviewerHash } from '../bin/lib/gate-ledger.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { planRound, prepareRound } from '../bin/lib/gate-round.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { shortRefusal, shortSubject } from '../bin/lib/short-checks.ts';
import { claimsFixture, codeRepo, fixtureVault, gateReplyText, put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const DOC = '2026-01-01-fx-doc', EXPERIMENT = '2026-01-01-fx-experiment', SNIPPET = '2026-01-01-fx-snippet';
const section = (name, cite, text) => `## ${name}\n${cite ? `<!-- evidence: ${cite} -->\n` : ''}\n${text}\n`;
const MARKDOWN = ['# Ref\n', section('Alpha', DOC, 'Alpha text.'), section('Beta', EXPERIMENT, 'Beta text.'),
  section('Gamma', SNIPPET, 'Gamma text.\n\n| k | v |\n|---|---|\n| x | y |')].join('\n');
const UNITS = ['sec:ref', 'sec:alpha', 'sec:beta', 'sec:gamma', 'sec:gamma/x'];

const reply = (rows, outside = []) => ({ rows, outside });
const BETA_FAILS = reply([['sec:alpha', 'supported'], ['sec:beta', 'exceeds-evidence', EXPERIMENT], ['sec:gamma/x', 'supported', SNIPPET]]);

function failureText(dispatch, { rows, outside }) {
  const grouped = Map.groupBy(rows, ([unit]) => unit);
  const units = dispatch.units.filter(unit => unit.handle && grouped.has(unit.unit)).map(unit => ({
    unit: unit.handle,
    result: unit.basis === 'none' ? 'needs-evidence' : 'reviewed',
    claims: grouped.get(unit.unit).map(([, verdict, id = DOC]) => ({
      claim: 'Fixture claim', verdict, evidence: verdict === 'supported' ? [{ id, quote: '' }] : [],
      ...(verdict === 'supported' ? {} : { fix: 'Narrow it.' }),
    })),
  }));
  return JSON.stringify({ round: 'r-' + dispatch.reviewHash.slice(0, 12), units, outside });
}

// A bound repo holding one draft, with the gate command run in this process.
function repo(t, { name = 'docs/ref.md', text = MARKDOWN, globs } = {}) {
  const root = tmpVault('rv-kept-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'research'));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', ...(globs && { gates: { globs } }) }) + '\n');
  const file = join(root, name);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
  return at({ root, vault, file });
}
function at({ root, vault, file }) {
  const ledger = join(root, LEDGER_FILENAME);
  const gate = async (words, flags = {}) => {
    const out = [], err = [], { stdout, stderr } = process, writes = [stdout.write, stderr.write];
    stdout.write = (text) => { out.push(text); return true; };
    stderr.write = (text) => { err.push(text); return true; };
    try { return { code: await run({ _: ['gate', ...words], cwd: root, vault, ...flags }), out: out.join(''), err: err.join('') }; }
    finally { [stdout.write, stderr.write] = writes; }
  };
  const evidence = async (flags = {}) => {
    const result = await gate(['evidence', file], { changed: true, json: true, ...flags });
    assert.equal(result.code, 0, result.err);
    return JSON.parse(result.out);
  };
  const record = (text, expect, extra) => {
    writeFileSync(join(root, 'reply.md'), text);
    return gate(['record', file], { reply: 'reply.md', expect, ...(extra && { extra }) });
  };
  const fail = async (answer, { extra, expect, listed } = {}) => {
    const dispatch = listed ?? await evidence(extra && { extra });
    return record(typeof answer === 'string' ? answer : failureText(dispatch, answer), expect ?? dispatch.reviewHash, extra);
  };
  const pass = async (dispatch) => record(gateReplyText(dispatch), dispatch.reviewHash);
  const edit = (from, to) => {
    const before = readFileSync(file, 'utf8');
    assert.ok(before.includes(from), 'the edit changed nothing');
    writeFileSync(file, before.replace(from, to));
  };
  return { root, vault, file, ledger, gate, evidence, fail, pass, edit, rows: () => readFileSync(ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) };
}

test('a kept-support round uses the supplied core gate for a lesson page', (t) => {
  const { root, vault, file } = repo(t, {
    name: 'lessons/0001-total.html',
    text: '<section data-block="note">Add the numbers.</section>',
  });
  assert.deepEqual(planRound(prepareRound(coreGate, root, file, vault, new Date()), { attempt: 1 }).asked, ['all']);
});

test('the supported units of a failed Markdown round are not asked again, and their evidence is not listed', async (t) => {
  const { fail, edit, evidence } = repo(t);
  assert.deepEqual((await evidence()).changed, UNITS);
  assert.equal((await fail(BETA_FAILS)).code, 0);
  edit('Beta text.', 'Beta text, narrowed.');
  const next = await evidence();
  assert.deepEqual(next.changed, ['sec:ref', 'sec:beta', 'sec:gamma']);
  assert.deepEqual(next.kept, ['sec:alpha', 'sec:gamma/x']);
  assert.deepEqual(next.entries.map(({ id }) => id), [EXPERIMENT, SNIPPET]);
});

test('a 0.29.0 failed row still supplies its finding and kept support', async t => {
  const text = '# Accepted\n\nReview notes.\n\n# Disputed\n\nThe tool always works.\n';
  const { file, ledger, gate, evidence } = repo(t, { text });
  // Hand-written in the 0.29.0 format. The unit hashes cover the two Markdown sections above.
  const units = {
    'sec:accepted': '64aec8f577bac64e753adfe1b4e9bf8c59f54352c51b165515bdd78b48bbcc47',
    'sec:disputed': '78dd797fb58e3d0d81f5c5d0624f5c24cb5a093a02c397830f07740d2306ae5d',
  };
  const finding = { id: 'F-12345678', unit: 'sec:disputed', claim: 'The tool always works.', fix: 'Name a supported case.', verdict: 'unsupported' };
  writeFileSync(ledger, JSON.stringify({
    format: 2, event: 'claims', verdict: 'FAIL-as-sent', file: 'docs/ref.md', ts: '2026-12-30T00:00:00.000Z',
    sha256: '11737c3e6c5d845390de499bb00fb51071d51b4808a338b38f2ae35791e657ec',
    reviewer: createHash('sha256').update(readFileSync(new URL('../agents/claims-reviewer.md', import.meta.url))).digest('hex'),
    units, asked: ['sec:accepted', 'sec:disputed'], mode: 'vault', extra: [], findings: [finding],
    judged: {
      'sec:accepted': { hash: units['sec:accepted'], state: 'answered', entries: [], uncovered: [], pins: [] },
      'sec:disputed': { hash: units['sec:disputed'], state: 'failing', entries: [], uncovered: [], pins: [] },
    },
  }) + '\n');
  const next = await gate(['next', file], { json: true });
  assert.equal(next.code, 1, next.err);
  assert.deepEqual(JSON.parse(next.out).findings.map(({ id, unit }) => ({ id, unit })), [{ id: 'F-12345678', unit: 'sec:disputed' }]);
  const work = await evidence();
  assert.deepEqual(work.changed, ['sec:disputed']);
  assert.deepEqual(work.kept, ['sec:accepted']);
});

test('gate status finds no verdict in kept support, and every unit open', async (t) => {
  const { root, vault, file, fail } = repo(t);
  await fail(BETA_FAILS);
  const status = teachGate.gateStatus(root, file, { vaultPath: vault });
  assert.equal(status.verdict, null);
  assert.deepEqual(status.units, UNITS);
});

test('a protected run finds no pass in a failed row that keeps units', async (t) => {
  const { root, file, ledger, fail, rows } = repo(t);
  await fail(BETA_FAILS);
  const [row] = rows();
  writeFileSync(ledger, JSON.stringify({ ...row, run: 'run-abcdef012345', reviewer: runReviewerHash() }) + '\n');
  assert.equal(teachGate.hasRecordedPass(root, file, row.sha256, 'run-abcdef012345', runReviewerHash()), false);
});

test('gate staged finds no verdict in kept support for a gates.globs document', async (t) => {
  const { root, fail, gate } = repo(t, { globs: ['docs/*.md'] });
  await fail(BETA_FAILS);
  for (const words of [['init', '-q'], ['add', 'docs/ref.md']]) assert.equal(spawnSync('git', words, { cwd: root, env: testEnv(), timeout: 20000 }).status, 0);
  const staged = await gate(['staged'], { check: true });
  assert.deepEqual([staged.code, staged.out], [1, 'docs/ref.md: none\n']);
});

test('kept support and passing rows never add up to a pass by unit', async (t) => {
  const { root, file, fail, edit, evidence } = repo(t);
  claimsFixture(teachGate, root, file, 'PASS', { fields: { format: 2, covers: UNITS } });
  edit('Alpha text.', 'Alpha text, longer.');
  edit('Beta text.', 'Beta text, longer.');
  assert.match((await fail(reply([['sec:alpha', 'supported'], ['sec:beta', 'unsupported']]))).out, /next round: sec:alpha\n/);
  edit('Beta text, longer.', 'Beta text.');
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
  assert.deepEqual((await evidence()).changed, ['sec:beta'], 'the finding reopens the earlier passing text');
});

test('a pass after a round that left units out names them in its row', async (t) => {
  const { root, file, fail, edit, evidence, pass, rows } = repo(t);
  await fail(BETA_FAILS);
  edit('Beta text.', 'Beta text, narrowed.');
  const listed = await evidence();
  assert.equal((await pass(listed)).code, 0);
  assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
  assert.deepEqual(rows().at(-1).kept, ['sec:alpha', 'sec:gamma/x']);
});

test('a pass is refused when the evidence of a unit left out changed after the dispatch', async (t) => {
  const { vault, ledger, fail, edit, evidence, pass } = repo(t);
  await fail(BETA_FAILS);
  edit('Beta text.', 'Beta text, narrowed.');
  const listed = await evidence();
  appendFileSync(join(vault, 'sources', `${DOC}.md`), 'One more line.\n');
  const before = readFileSync(ledger);
  assert.equal((await pass(listed)).code, 1);
  assert.deepEqual(readFileSync(ledger), before);
});

test('a kept unit is asked again when an entry it was judged on changes, and the others are not', async (t) => {
  const { vault, fail, evidence } = repo(t);
  await fail(BETA_FAILS);
  appendFileSync(join(vault, 'sources', `${DOC}.md`), 'One more line.\n');
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('a kept table row is asked again when the section it takes its citations from cites another entry', async (t) => {
  const { fail, edit, evidence } = repo(t);
  await fail(BETA_FAILS);
  edit(`evidence: ${SNIPPET}`, `evidence: ${EXPERIMENT}`);
  assert.deepEqual((await evidence()).kept, ['sec:alpha']);
});

test('support given under another reviewer file keeps nothing', async (t) => {
  const { ledger, fail, evidence, rows } = repo(t);
  await fail(BETA_FAILS);
  writeFileSync(ledger, rows().map((row) => JSON.stringify({ ...row, reviewer: 'a'.repeat(64) })).join('\n') + '\n');
  assert.deepEqual((await evidence()).changed, UNITS);
});

test('a later failed round that does not support a unit ends its kept support', async (t) => {
  const { fail, edit, evidence, ledger, rows } = repo(t);
  await fail(BETA_FAILS);
  edit('Alpha text.', 'Alpha text, revised.');
  await fail(reply([['sec:alpha', 'unsupported']]));
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('a legacy failed row does not end structured support', async (t) => {
  const { root, file, fail, evidence } = repo(t);
  await fail(BETA_FAILS);
  claimsFixture(teachGate, root, file, 'FAIL-as-sent');
  assert.deepEqual((await evidence()).kept, ['sec:alpha', 'sec:gamma/x']);
});

test('a finding against a unit that was not asked about ends its kept support', async (t) => {
  const { fail, edit, evidence } = repo(t);
  await fail(BETA_FAILS);
  edit('Beta text.', 'Beta text, narrowed.');
  await fail(reply([['sec:beta', 'unsupported']], [{ line: 5, finding: 'The same words stand in Alpha.' }]));
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('an unusable reply leaves earlier support in place', async (t) => {
  const { fail, edit, evidence } = repo(t);
  await fail(BETA_FAILS);
  edit('Beta text.', 'Beta text, narrowed.');
  assert.match((await fail('No JSON.')).err, /unusable/);
  assert.deepEqual((await evidence()).kept, ['sec:alpha', 'sec:gamma/x']);
});

test('a kept unit stays covered when the draft gains another unit of its name', async (t) => {
  const { file, fail, evidence } = repo(t);
  await fail(BETA_FAILS);
  appendFileSync(file, `\n${section('Alpha', DOC, 'Another.')}`);
  assert.deepEqual((await evidence()).kept, ['sec:alpha', 'sec:gamma/x']);
});

test('a failed round on an evidence packet does not narrow the next full round', async (t) => {
  const { vault, file, gate, fail, evidence, edit, rows, root } = repo(t);
  const body = `# 2026-01-01-big\n\n${Array.from({ length: 160 }, (_, i) => `Line ${i} of a long stored page, with enough words to count as text.`).join('\n')}\n`;
  put(vault, 'source', '2026-01-01-big', { source_type: 'article', source_url: 'https://example.org/big' }, body);
  edit(`evidence: ${DOC}`, `evidence: ${DOC} 2026-01-01-big`);
  await checkQuotes(vault, '2026-01-01-big', ['Line 40 of a long stored page, with enough words to count as text.'], { now: '2026-06-12', pluginRoot: REPO_ROOT, runKey: 'run-abc123' });
  const packet = await gate(['evidence', file], { changed: true, json: true, packet: join(root, 'packet'), run: 'run-abc123' });
  assert.equal(packet.code, 0, packet.err);
  const recorded = await fail(BETA_FAILS, { listed: JSON.parse(packet.out) });
  assert.match(recorded.out, /kept for the next round: none/);
  assert.deepEqual(rows().at(-1).kept, []);
  edit('Beta text.', 'Beta text, narrowed.');
  assert.deepEqual((await evidence()).changed, UNITS);
});

test('gate evidence with --packet leaves the ledger as it was', async (t) => {
  const { root, vault, file, ledger, gate, edit } = repo(t);
  put(vault, 'source', '2026-01-01-big', { source_type: 'article', source_url: 'https://example.org/big' }, `# 2026-01-01-big\n\n${'A line of a long stored page.\n'.repeat(400)}The checked sentence of this page.\n`);
  edit(`evidence: ${DOC}`, `evidence: ${DOC} 2026-01-01-big`);
  await checkQuotes(vault, '2026-01-01-big', ['The checked sentence of this page.'], { now: '2026-06-12', pluginRoot: REPO_ROOT, runKey: 'run-abc123' });
  writeFileSync(ledger, '{}\n');
  const before = readFileSync(ledger);
  assert.equal((await gate(['evidence', file], { packet: join(root, 'packet'), run: 'run-abc123' })).code, 0);
  assert.deepEqual(readFileSync(ledger), before);
});

test('a review hash does not count for a copy of the draft under another name', async (t) => {
  const { root, vault, evidence, ledger } = repo(t);
  const copy = join(root, 'docs/copy.md');
  writeFileSync(copy, MARKDOWN);
  assert.equal((await at({ root, vault, file: copy }).fail(BETA_FAILS, { expect: (await evidence()).reviewHash })).code, 1);
  assert.equal(existsSync(ledger), false);
});

test('a reply that is a folder or larger than a reply can be is refused and writes nothing', async (t) => {
  const { root, file, gate, evidence, ledger } = repo(t);
  const { reviewHash: expect } = await evidence();
  writeFileSync(join(root, 'large.md'), 'x'.repeat(300_000));
  for (const name of ['docs', 'large.md', 'missing.md']) assert.equal((await gate(['record', file], { reply: name, expect })).code, 1, name);
  assert.equal(existsSync(ledger), false);
});

test('a reply recorded with other --extra ids than its dispatch is refused and writes nothing', async (t) => {
  const { fail, evidence, ledger } = repo(t);
  const { reviewHash } = await evidence({ extra: SNIPPET });
  assert.equal((await fail(BETA_FAILS, { expect: reviewHash })).code, 1);
  assert.equal(existsSync(ledger), false);
});

test('an --extra id is part of the evidence kept with a unit', async (t) => {
  const { vault, fail, evidence } = repo(t);
  await fail(BETA_FAILS, { extra: '2026-01-01-old' });
  assert.deepEqual((await evidence()).kept, ['sec:alpha', 'sec:gamma/x']);
  appendFileSync(join(vault, 'notes', '2026-01-01-old.md'), 'One more line.\n');
  assert.deepEqual((await evidence()).changed, UNITS);
});

test('a unit whose support quotes an entry off the evidence list keeps nothing', async (t) => {
  const { fail, evidence } = repo(t);
  await fail(reply(BETA_FAILS.rows.map(([unit, verdict, id]) => [unit, verdict, unit === 'sec:alpha' ? '2026-01-01-old' : id])));
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('a kept unit is asked again when it adds an uncovered citation', async (t) => {
  const { fail, edit, evidence } = repo(t);
  await fail(BETA_FAILS);
  edit('Alpha text.', 'Alpha text, per https://nowhere.example/x.');
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('a unit whose support shortens its entry ids is unanswered', async (t) => {
  const { vault, fail, evidence } = repo(t);
  await fail(reply(BETA_FAILS.rows.map(([unit, verdict, id]) => [unit, verdict, unit === 'sec:alpha' ? 'fx-doc' : id])));
  appendFileSync(join(vault, 'experiments', `${EXPERIMENT}.md`), 'One more line.\n');
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('a Markdown draft without headings is one unit, and a failed round keeps nothing of it', async (t) => {
  const { fail, evidence } = repo(t, { text: `Two sentences on ${DOC}.\n` });
  await fail(reply([['all', 'supported'], ['all', 'unsupported']]));
  assert.deepEqual((await evidence()).changed, ['all']);
});

const block = (name, text) => `<section data-block="${name}"><p>${text}</p></section>\n`;
test('the supported blocks of a failed long lesson are kept, also when another block then cites a new entry', async (t) => {
  const { fail, edit, evidence } = repo(t, { name: 'docs/lesson.html', text: `<body>\n${block('model', `m ${DOC}`)}${block('example', 'e')}${block('sources', `s ${EXPERIMENT}`)}</body>\n` });
  await fail(reply([['model', 'supported'], ['example', 'unsupported'], ['sources', 'supported']]));
  edit('<p>e</p>', `<p>e ${EXPERIMENT}</p>`);
  const next = await evidence();
  assert.deepEqual([next.changed, next.kept], [['example', 'rest'], ['model', 'sources']]);
});

test('a code file accepts a failed structured reply', async (t) => {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { evidence, fail, rows } = at({ root, vault, file: join(root, 'src', 'a.lua') });
  assert.deepEqual((await evidence()).changed, ['sym:f']);
  assert.equal((await fail(reply([['sym:f', 'unsupported']]))).code, 0);
  assert.equal(rows()[0].verdict, 'FAIL-as-sent');
});

test('a short page with kept steps is still refused to a learner', async (t) => {
  const html = readFileSync(join(REPO_ROOT, 'skills/research-teach/short-examples/reading.html'), 'utf8').replaceAll(/data-cite="[^"]*"/g, `data-cite="${DOC}"`).replaceAll(/https:[^"]*/g, 'https://example.org/fx');
  const { root, vault, file, fail, evidence } = repo(t, { name: 'short/0001-page.html', text: html });
  writeFileSync(join(root, 'MISSION.md'), '# Mission\n');
  const { changed } = await evidence();
  const listing = await evidence();
  const answers = Object.fromEntries(changed.map((name, index) => [name, index
    ? { result: 'no-claims', claims: [] }
    : { result: 'needs-evidence', claims: [{ claim: 'Fixture claim', verdict: 'unsupported', evidence: [], fix: 'Narrow it.' }] },
  ]));
  const text = gateReplyText(listing, answers).replace('"needs-evidence"', '"reviewed"');
  await fail(text);
  assert.deepEqual((await evidence()).changed, changed.slice(0, 1));
  assert.match(shortRefusal(shortSubject(file), vault, readFileSync(file)), /PASS or MERIT/);
});

test('gate record rejects positional verdicts with or without reply flags', async (t) => {
  const { file, gate, ledger } = repo(t);
  for (const [verdict, flags] of [['PASS', { reply: 'r', dispatch: 'a'.repeat(64) }], ['FAIL-as-sent', { reply: 'r' }], ['FAIL-as-sent', { dispatch: 'a'.repeat(64) }]]) {
    assert.equal((await gate(['record', file, verdict], flags)).code, 2);
  }
  assert.equal(existsSync(ledger), false);
});
