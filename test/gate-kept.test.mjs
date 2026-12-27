// What a failed claims round keeps (bin/lib/gate-round.ts): which units a reviewer's reply settles, when they are left
// out of the next round, and that they never stand in for a passing verdict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../bin/commands/gate.ts';
import { coreGate } from '../bin/lib/gate.ts';
import { LEDGER_FILENAME, runReviewerHash } from '../bin/lib/gate-ledger.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { dispatchHash, roundOf } from '../bin/lib/gate-round.ts';
import { readReply } from '../bin/lib/gate-reply.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { shortRefusal, shortSubject } from '../bin/lib/short-checks.ts';
import { codeRepo, fixtureVault, put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const DOC = '2026-01-01-fx-doc', EXPERIMENT = '2026-01-01-fx-experiment', SNIPPET = '2026-01-01-fx-snippet';
const section = (name, cite, text) => `## ${name}\n${cite ? `<!-- evidence: ${cite} -->\n` : ''}\n${text}\n`;
const MARKDOWN = ['# Ref\n', section('Alpha', DOC, 'Alpha text.'), section('Beta', EXPERIMENT, 'Beta text.'),
  section('Gamma', SNIPPET, 'Gamma text.\n\n| k | v |\n|---|---|\n| x | y |')].join('\n');
const UNITS = ['sec:ref', 'sec:alpha', 'sec:beta', 'sec:gamma', 'sec:gamma/x'];

// A reviewer's reply: rows of [location, verdict, evidence], then the findings.
const reply = (rows, findings = ['1. Beta text: narrow it.'], verdict = 'VERDICT: FAIL-as-sent') =>
  ['| Claim | Location | Verdict | Evidence |', '|---|---|---|---|', ...rows.map(([location, says, evidence = DOC]) => `| a claim | ${location} | ${says} | ${evidence}: "text" |`), '', verdict, '', ...findings, ''].join('\n');
const BETA_FAILS = reply([['sec:alpha', 'supported'], ['sec:beta', '**exceeds-evidence**', EXPERIMENT], ['sec:gamma/x', 'supported', SNIPPET]]);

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
  const evidence = async (flags = {}) => JSON.parse((await gate(['evidence', file], { changed: true, json: true, ...flags })).out);
  // Records a failed round as the skill does: the dispatch, then the reviewer's reply as a file.
  const fail = async (text, { extra, dispatch } = {}) => {
    const sent = dispatch ?? (await evidence(extra && { extra })).dispatchHash;
    writeFileSync(join(root, 'reply.md'), text);
    return gate(['record', file, 'FAIL-as-sent'], { reply: 'reply.md', dispatch: sent, ...(extra && { extra }) });
  };
  const edit = (from, to) => {
    const before = readFileSync(file, 'utf8');
    assert.ok(before.includes(from), 'the edit changed nothing');
    writeFileSync(file, before.replace(from, to));
  };
  return { root, vault, file, ledger, gate, evidence, fail, edit, rows: () => readFileSync(ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) };
}

test('a kept-support round uses the supplied core gate for a lesson page', (t) => {
  const { root, vault, file } = repo(t, {
    name: 'lessons/0001-total.html',
    text: '<section data-block="note">Add the numbers.</section>',
  });
  assert.deepEqual(roundOf(coreGate, root, file, vault, new Date(), false).asked, ['all']);
});

test('the supported units of a failed Markdown round are not asked again, and their evidence is not listed', async (t) => {
  const { fail, edit, evidence } = repo(t);
  assert.deepEqual((await evidence()).changed, UNITS);
  assert.equal((await fail(BETA_FAILS)).code, 0);
  edit('Beta text.', 'Beta text, narrowed.');
  edit('# Ref\n', '# Ref\n<!-- evidence: 2026-01-01-fx-experiment -->\n');
  const next = await evidence();
  assert.deepEqual(next.changed, ['sec:ref', 'sec:beta', 'sec:gamma']);
  assert.deepEqual(next.kept, ['sec:alpha', 'sec:gamma/x']);
  assert.deepEqual(next.entries.map(({ id }) => id), [EXPERIMENT, SNIPPET]);
});

test('gate status finds no verdict in kept support, and every unit open', async (t) => {
  const { root, vault, file, fail } = repo(t);
  await fail(BETA_FAILS);
  assert.deepEqual(teachGate.gateStatus(root, file).units, UNITS);
  assert.equal(teachGate.hasVerdict(file, vault), false);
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
  teachGate.recordVerdict(root, file, 'PASS');
  edit('Alpha text.', 'Alpha text, longer.');
  edit('Beta text.', 'Beta text, longer.');
  assert.match((await fail(reply([['sec:alpha', 'supported'], ['sec:beta', 'unsupported']]))).out, /next round: sec:alpha\n/);
  edit('Beta text, longer.', 'Beta text.');
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
  assert.deepEqual((await evidence()).changed, ['sec:alpha'], 'the one unit left without a pass is asked about');
});

test('a pass after a round that left units out names them in its row', async (t) => {
  const { root, file, fail, edit, evidence, gate, rows } = repo(t);
  await fail(BETA_FAILS);
  edit('Beta text.', 'Beta text, narrowed.');
  const { reviewHash } = await evidence();
  assert.equal((await gate(['record', file, 'PASS'], { expect: reviewHash })).code, 0);
  assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
  assert.deepEqual(rows().at(-1).kept, ['sec:alpha', 'sec:gamma/x']);
});

test('a pass is refused when the evidence of a unit left out changed after the dispatch', async (t) => {
  const { vault, file, ledger, fail, edit, evidence, gate } = repo(t);
  await fail(BETA_FAILS);
  edit('Beta text.', 'Beta text, narrowed.');
  const { reviewHash } = await evidence();
  appendFileSync(join(vault, 'sources', `${DOC}.md`), 'One more line.\n');
  const before = readFileSync(ledger);
  assert.equal((await gate(['record', file, 'PASS'], { expect: reviewHash })).code, 1);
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
  const [first] = rows();
  appendFileSync(ledger, JSON.stringify({ ...first, asked: ['sec:alpha'], supported: {} }) + '\n');
  edit('Beta text.', 'Beta text, narrowed.');
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('a later failed round recorded without its reply ends all kept support', async (t) => {
  const { root, file, fail, evidence } = repo(t);
  await fail(BETA_FAILS);
  teachGate.recordVerdict(root, file, 'FAIL-as-sent');
  assert.deepEqual((await evidence()).changed, UNITS);
});

test('a finding against a unit that was not asked about ends its kept support', async (t) => {
  const { fail, edit, evidence } = repo(t);
  await fail(BETA_FAILS);
  edit('Beta text.', 'Beta text, narrowed.');
  await fail(reply([['sec:beta', 'unsupported']], ['1. The same words stand in sec:alpha.']));
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('a later reply that cannot be read ends all kept support', async (t) => {
  const { fail, edit, evidence } = repo(t);
  await fail(BETA_FAILS);
  edit('Beta text.', 'Beta text, narrowed.');
  assert.match((await fail('No table.')).out, /none \(the reply has no table\)/);
  assert.deepEqual((await evidence()).changed, UNITS);
});

test('a kept unit is asked again when the draft gains another unit of its name', async (t) => {
  const { file, fail, evidence } = repo(t);
  await fail(BETA_FAILS);
  appendFileSync(file, `\n${section('Alpha', DOC, 'Another.')}`);
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('a failed round on an evidence packet does not narrow the next full round', async (t) => {
  const { vault, file, gate, fail, evidence, edit, rows, root } = repo(t);
  const body = `# 2026-01-01-big\n\n${Array.from({ length: 160 }, (_, i) => `Line ${i} of a long stored page, with enough words to count as text.`).join('\n')}\n`;
  put(vault, 'source', '2026-01-01-big', { source_type: 'article', source_url: 'https://example.org/big' }, body);
  edit(`evidence: ${DOC}`, `evidence: ${DOC} 2026-01-01-big`);
  await checkQuotes(vault, '2026-01-01-big', ['Line 40 of a long stored page, with enough words to count as text.'], { now: '2026-06-12', pluginRoot: REPO_ROOT, runKey: 'run-abc123' });
  const packet = await gate(['evidence', file], { changed: true, packet: join(root, 'packet'), run: 'run-abc123' });
  assert.equal(packet.code, 0, packet.err);
  assert.doesNotMatch(packet.out, /dispatch hash/);
  const recorded = await fail(BETA_FAILS);
  assert.match(recorded.out, /kept for the next round: none \(an evidence packet/);
  assert.equal(rows().at(-1).supported, undefined);
  edit('Beta text.', 'Beta text, narrowed.');
  assert.deepEqual((await evidence()).changed, UNITS);
});

test('a packet whose ledger row cannot be written is not left behind', async (t) => {
  const { root, vault, file, ledger, gate, edit } = repo(t);
  put(vault, 'source', '2026-01-01-big', { source_type: 'article', source_url: 'https://example.org/big' }, `# 2026-01-01-big\n\n${'A line of a long stored page.\n'.repeat(400)}The checked sentence of this page.\n`);
  edit(`evidence: ${DOC}`, `evidence: ${DOC} 2026-01-01-big`);
  await checkQuotes(vault, '2026-01-01-big', ['The checked sentence of this page.'], { now: '2026-06-12', pluginRoot: REPO_ROOT, runKey: 'run-abc123' });
  mkdirSync(ledger);
  assert.equal((await gate(['evidence', file], { packet: join(root, 'packet'), run: 'run-abc123' })).code, 1);
  assert.equal(existsSync(join(root, 'packet')), false);
});

test('a packet made for a draft counts for a copy of it under another name', async (t) => {
  const { root, vault, file, ledger } = repo(t);
  const copy = join(root, 'docs/copy.md');
  writeFileSync(copy, MARKDOWN);
  writeFileSync(ledger, JSON.stringify({ event: 'packet', file: 'docs/ref.md', sha256: teachGate.draftState(root, file).sha256 }) + '\n');
  assert.match((await at({ root, vault, file: copy }).fail(BETA_FAILS)).out, /none \(an evidence packet/);
});

test('a dispatch hash does not count for a copy of the draft under another name', async (t) => {
  const { root, vault, evidence, ledger } = repo(t);
  const copy = join(root, 'docs/copy.md');
  writeFileSync(copy, MARKDOWN);
  assert.equal((await at({ root, vault, file: copy }).fail(BETA_FAILS, { dispatch: (await evidence()).dispatchHash })).code, 1);
  assert.equal(existsSync(ledger), false);
});

test('a reply that is a folder or larger than a reply can be is refused and writes nothing', async (t) => {
  const { root, file, gate, evidence, ledger } = repo(t);
  const { dispatchHash: dispatch } = await evidence();
  writeFileSync(join(root, 'large.md'), 'x'.repeat(300_000));
  for (const name of ['docs', 'large.md', 'missing.md']) assert.equal((await gate(['record', file, 'FAIL-as-sent'], { reply: name, dispatch })).code, 1, name);
  assert.equal(existsSync(ledger), false);
});

test('a reply recorded with other --extra ids than its dispatch is refused and writes nothing', async (t) => {
  const { fail, evidence, ledger } = repo(t);
  const { dispatchHash } = await evidence({ extra: SNIPPET });
  assert.equal((await fail(BETA_FAILS, { dispatch: dispatchHash })).code, 1);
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
  await fail(BETA_FAILS.replace(`| ${DOC}:`, '| 2026-01-01-old:'));
  assert.deepEqual((await evidence()).kept, ['sec:gamma/x']);
});

test('a unit that cites something with no entry keeps nothing', async (t) => {
  const { fail, edit } = repo(t);
  edit('Alpha text.', 'Alpha text, per https://nowhere.example/x.');
  assert.match((await fail(BETA_FAILS)).out, /next round: sec:gamma\/x\n/);
});

test('a unit whose support shortens its entry ids rests on the whole list of the round', async (t) => {
  const { vault, fail, evidence } = repo(t);
  await fail(BETA_FAILS.replace(`| ${DOC}:`, '| fx-doc:'));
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
  const { fail, edit, evidence } = repo(t, { name: 'docs/lesson.html', text: `<body>\n${block('model', `m ${DOC}`)}${block('example', 'e')}${block('sources', 's')}</body>\n` });
  await fail(reply([['model p1', 'supported'], ['example', 'unsupported'], ['sources', 'supported']]));
  edit('<p>e</p>', `<p>e ${EXPERIMENT}</p>`);
  const next = await evidence();
  assert.deepEqual([next.changed, next.kept], [['example', 'rest'], ['model', 'sources']]);
});

test('a code file has no dispatch hash, and a reply for one is refused and writes nothing', async (t) => {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { evidence, fail, ledger } = at({ root, vault, file: join(root, 'src', 'a.lua') });
  const dispatch = await evidence();
  assert.deepEqual([dispatch.changed, dispatch.units[0].status, dispatch.dispatchHash], [['sym:f'], 'ok', undefined]);
  const file = join(root, 'src', 'a.lua');
  const made = dispatchHash('src/a.lua', teachGate.draftState(root, file).reviewHash, teachGate.changedUnits(root, file), [], teachGate.unitEvidence(file, vault, new Date()));
  assert.equal((await fail(reply([['sym:f', 'supported'], ['sym:f', 'unsupported']]), { dispatch: made })).code, 1);
  assert.equal(existsSync(ledger), false);
});

test('a short page with kept steps is still refused to a learner', async (t) => {
  const html = readFileSync(join(REPO_ROOT, 'skills/research-teach/short-examples/reading.html'), 'utf8').replaceAll(/data-cite="[^"]*"/g, `data-cite="${DOC}"`).replaceAll(/https:[^"]*/g, 'https://example.org/fx');
  const { root, vault, file, fail, evidence } = repo(t, { name: 'short/0001-page.html', text: html });
  writeFileSync(join(root, 'MISSION.md'), '# Mission\n');
  const { changed } = await evidence();
  await fail(reply(changed.map((unit, index) => [unit, index ? 'supported' : 'unsupported'])));
  assert.deepEqual((await evidence()).changed, changed.slice(0, 1));
  assert.match(shortRefusal(shortSubject(file), vault, readFileSync(file)), /PASS or MERIT/);
});

test('gate record takes --reply only for a failed round with a dispatch hash, and writes nothing otherwise', async (t) => {
  const { file, gate, ledger } = repo(t);
  for (const [verdict, flags] of [['PASS', { reply: 'r', dispatch: 'a'.repeat(64) }], ['FAIL-as-sent', { reply: 'r' }], ['FAIL-as-sent', { dispatch: 'a'.repeat(64) }]]) {
    assert.equal((await gate(['record', file, verdict], flags)).code, 2);
  }
  assert.equal(existsSync(ledger), false);
});

// The reviewer has the line range of each unit; the rows below are in the forms real replies had.
const RANGES = [{ unit: 'rest', start: 1, end: 9 }, { unit: 'sec:flag-stringvar-fills', start: 10, end: 20 }, { unit: 'sec:flag-intvar-does', start: 22, end: 30 },
  { unit: 'sec:table', start: 32, end: 40 }, { unit: 'sec:table/x', start: 36, end: 36, row: true }, { unit: 'rest', start: 42, end: 44 }];
const NAMES = [...new Set(RANGES.map(({ unit }) => unit))];
const FAILS = ['sec:flag-intvar-does', 'unsupported'];
const settles = (rows, { asked = NAMES, findings, verdict } = {}) => {
  const read = readReply(typeof rows === 'string' ? rows : reply(rows, findings, verdict), asked, NAMES, RANGES);
  return 'problem' in read ? null : read.supported;
};
const cases = [
  ['a full unit name', [['`sec:flag-stringvar-fills`, heading', 'supported'], FAILS], ['sec:flag-stringvar-fills']],
  ['a shortened name with its lines', [['flag-stringvar, 12-14', 'supported'], ['same, 25', 'unsupported']], ['sec:flag-stringvar-fills']],
  ['lines alone', [['line 12, code 13–14', 'supported'], FAILS], ['sec:flag-stringvar-fills']],
  ['the line of a table row as the row alone', [['36', 'supported'], FAILS], ['sec:table/x']],
  ['a unit with a supported and a failing row as failed', [['sec:flag-stringvar-fills', 'supported'], ['sec:flag-stringvar-fills', 'contradicted (not on evidence list)'], ['sec:table', 'supported']], ['sec:table']],
  ['a section whose table row fails as failed', [['sec:table', 'supported'], ['sec:table/x', 'unsupported']], []],
  ['a unit with a row that is neither supported nor failing as not supported', [['sec:table', 'no factual claim'], ['sec:flag-stringvar-fills', 'supported'], FAILS], ['sec:flag-stringvar-fills']],
  ['a unit a finding names as not supported', [['sec:flag-stringvar-fills', 'supported'], FAILS], [], { findings: ['1. Also sec:flag-stringvar-fills.'] }],
  ['a failing row that also points elsewhere as nothing', [['sec:flag-stringvar-fills', 'supported'], ['sec:flag-intvar-does, also the turn', 'unsupported']], null],
  ['a shortened name with no lines as nothing', [['flag-stringvar', 'supported'], FAILS], null],
  ['a name and lines that disagree as nothing', [['sec:flag-stringvar-fills, 25', 'supported'], FAILS], null],
  ['a name and lines that go into another unit as nothing', [['sec:table, 34-36', 'supported'], FAILS], null],
  ['a failing name and lines that disagree as nothing', [['sec:flag-stringvar-fills', 'supported'], ['sec:flag-intvar-does, 33', 'unsupported']], null],
  ['lines in a form it does not know as nothing', [['sec:flag-stringvar-fills, line 25 (heading)', 'supported'], FAILS], null],
  ['a line of no unit as nothing', [['lines 19-21', 'supported'], FAILS], null],
  ['a unit on a line a finding names as not supported', [['sec:flag-stringvar-fills', 'supported'], FAILS], [], { findings: ['1. Narrow it, and line 12 too.'] }],
  ['a unit on a line range a finding gives, partly outside the units, as not supported', [['sec:flag-stringvar-fills', 'supported'], FAILS], [], { findings: ['1. Narrow lines 20-21.'] }],
  ['a unit on the second line of a finding as not supported', [['sec:flag-stringvar-fills', 'supported'], FAILS], [], { findings: ['1. Narrow lines 25 and 12.'] }],
  ['indented findings counted', [['sec:flag-stringvar-fills', 'supported'], FAILS], null, { findings: ['  1. One.', '  2. Two.'] }],
  ['the fixes offered under a finding not counted', [['sec:flag-stringvar-fills', 'supported'], FAILS], ['sec:flag-stringvar-fills'], { findings: ['1. One:', '   - cut it, or', '   - probe it.'] }],
  ['words after the verdict as nothing', [['sec:flag-stringvar-fills', 'supported'], FAILS], null, { verdict: 'VERDICT: FAIL-as-sent, now PASS' }],
  ['a numbered table', reply([['sec:flag-stringvar-fills', 'supported'], FAILS]).replaceAll(/^\| (?=Claim|a claim)/gm, '| # | ').replace('|---|', '|---|---|'), ['sec:flag-stringvar-fills']],
  ['another column as nothing', reply([['sec:flag-stringvar-fills', 'supported'], FAILS]).replaceAll(/^\| (?=Claim|a claim)/gm, '| Note | ').replace('|---|', '|---|---|'), null],
  ['a row without its outer pipes as nothing', reply([['sec:flag-stringvar-fills', 'supported'], FAILS]).replace('\n\nVERDICT', '\nThird | 12 | contradicted | x\n\nVERDICT'), null],
  ['a line past the draft as nothing', [['4000', 'supported'], FAILS], null],
  ['a unit that was not asked about as nothing', [['sec:table', 'supported'], ['12', 'unsupported']], null, { asked: ['sec:table', 'sec:flag-intvar-does'] }],
  ['more findings than failing rows as nothing', [['sec:flag-stringvar-fills', 'supported'], FAILS], null, { findings: ['1. One.', '2. Two.'] }],
  ['no failing row as nothing', [['sec:flag-stringvar-fills', 'supported']], null, { findings: [] }],
  ['a verdict line other than FAIL-as-sent as nothing', [['sec:flag-stringvar-fills', 'supported'], FAILS], null, { verdict: 'VERDICT: PASS' }],
  ['a row with a cell too many as nothing', reply([['sec:flag-stringvar-fills', 'supported', 'a | b'], FAILS]), null],
  ['two tables as nothing', `${reply([['sec:flag-stringvar-fills', 'supported'], FAILS])}\n| Other |\n|---|\n`, null],
  ['no table as nothing', 'VERDICT: FAIL-as-sent\n', null],
];
for (const [name, rows, expected, options] of cases) test(`a reviewer's reply is read with ${name}`, () => assert.deepEqual(settles(rows, options), expected));

test('a line that two steps share gives neither', () => {
  const read = readReply(reply([['line 1', 'supported'], ['line 2', 'unsupported']]), ['sec:a', 'sec:b', 'sec:c'], ['sec:a', 'sec:b', 'sec:c'],
    [{ unit: 'sec:a', start: 1, end: 1 }, { unit: 'sec:b', start: 1, end: 1 }, { unit: 'sec:c', start: 2, end: 2 }]);
  assert.match(read.problem, /row 1/);
});

test('two units that share a name but for its suffix keep nothing', () => {
  const read = readReply(reply([['sec:a', 'supported'], ['sec:b', 'unsupported']]), ['sec:a', 'sec:a#', 'sec:b'], ['sec:a', 'sec:a#', 'sec:b'], []);
  assert.deepEqual(read.supported, []);
});
