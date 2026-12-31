import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { markdownIdentities } from '../bin/lib/gate-markdown.ts';
import { reduceGate } from '../bin/lib/gate-state.ts';

const hash = text => createHash('sha256').update(text).digest('hex');
const item = (id, hashInput = id, fields = {}) => ({ id, hashInput, invalidatesExactPass: 'never', ...fields });
const unitMap = (...units) => Object.fromEntries(units.map(({ id, hashInput }) => [id, hash(hashInput)]));
const first = item('first');
const second = item('second');
const unit = (state, name = first.id) => state.units.get(name);
const empty = { entries: [], uncovered: [], pins: [] };
const file = 'draft.md';
const reviewer = 'installed-reviewer';
const reduce = (rows, units = [first, second], fields = {}) => reduceGate({
  file, sha256: 'current-draft', cut: { units, ranges: [] }, rows,
  reviewer, reviewerHashes: [reviewer], excerptPrints: new Map(), entryPrints: new Map(),
  pinEvidence: new Map(), basis: new Map(), evidence: () => empty,
  acceptsLegacyWholePass: false, versions: null, ...fields,
});
const row = (fields = {}) => ({
  file, format: 2, event: 'claims', reviewer, sha256: 'current-draft',
  units: unitMap(first, second), ...fields,
});
const pass = (fields = {}) => row({ verdict: 'PASS', covers: [first.id, second.id], ...fields });
const finding = (name = first.id) => ({
  unit: name, id: 'F-12345678', verdict: 'contradicted', claim: 'The claim', fix: 'Narrow it.',
});
const judged = (target, state, evidence = empty) => ({ hash: hash(target.hashInput), state, ...evidence });
const fail = (fields = {}) => row({
  verdict: 'FAIL-as-sent', asked: [first.id], judged: { first: judged(first, 'failing') },
  findings: [finding()], ...fields,
});
const answer = (fields = {}) => row({
  event: 'claims-provisional', asked: [first.id], judged: { first: judged(first, 'answered') }, ...fields,
});

test('a finding on a passed unit ends its approval', () => {
  assert.equal(unit(reduce([pass(), fail()])).approval, undefined);
});

test('an outside report ends the approval of its unit and of no other', () => {
  const approved = pass();
  const outside = fail({
    judged: { first: judged(first, 'answered'), second: judged(second, 'outside') },
    findings: [finding(second.id)],
  });
  const state = reduce([approved, outside]);
  assert.equal(unit(state, second.id).approval, undefined);
  assert.equal(unit(state).approval, approved);
});

test('a later PASS that covers the unit approves it again', () => {
  const later = pass({ covers: [first.id] });
  assert.equal(unit(reduce([fail(), later])).approval, later);
});

test('a file shows MERIT after a later PASS that did not ask about the unit approved on the merits', () => {
  const merit = pass({ verdict: 'MERIT', covers: [first.id] });
  const later = pass({ asked: [second.id], covers: [second.id] });
  assert.equal(reduce([merit, later]).verdict, 'MERIT (by unit)');
});

test('a PASS row with the draft\'s content hash does not approve a unit it does not cover', () => {
  assert.equal(unit(reduce([pass({ covers: [first.id] })]), second.id).approval, undefined);
});

const intro = item('intro');
const editedFirst = item('first', 'edited');
const renamed = item('renamed');
const failureWithNeighbours = fail({ units: unitMap(intro, first, second) });
test('failed rounds follow a unit whose text changed under the same name', () => {
  assert.equal(unit(reduce([failureWithNeighbours], [intro, second, editedFirst, renamed])).failedRounds, 1);
});

test('failed rounds follow a unit renamed in its place', () => {
  assert.equal(unit(reduce([failureWithNeighbours], [intro, renamed, second]), renamed.id).failedRounds, 1);
});

test('a new section elsewhere has no failed round', () => {
  assert.equal(unit(reduce([failureWithNeighbours], [intro, second, renamed]), renamed.id).failedRounds, 0);
});

test('a passing row sets the failed rounds back', () => {
  assert.equal(unit(reduce([fail(), pass({ reviewer: 'no-longer-installed' })])).failedRounds, 0);
});

test('a clean final judgment alone keeps the unit as supported', () => {
  assert.equal(unit(reduce([answer({ final: true })])).needs, 'nothing');
});

test('a clean final judgment before a fitting failure still leaves a decision due', () => {
  assert.equal(unit(reduce([answer({ final: true }), fail()])).needs, 'decision');
});

test('a clean final judgment after a fitting failure still leaves a decision due', () => {
  assert.equal(unit(reduce([fail(), answer({ final: true })])).needs, 'decision');
});

test('a clean final judgment leaves a decision due for an inherited fitting failure', () => {
  const original = unitMap(intro, first, second);
  const replaced = row({ event: 'claims-provisional', units: unitMap(intro, renamed, second) });
  const final = answer({ final: true, units: original });
  const state = reduce([fail({ units: original }), replaced, final], [intro, first, second]);
  assert.equal(unit(state).needs, 'decision');
});

test('a fitting packet failure leaves a decision due after a clean final vault judgment', () => {
  assert.equal(unit(reduce([fail({ mode: 'packet' }), answer({ final: true })])).needs, 'decision');
});

test('after a final row a new unit still needs a review', () => {
  const added = unit(reduce([fail({ final: true })], [first, second, renamed]), renamed.id);
  assert.equal(added.needs, 'review');
  assert.equal(added.mayDecide, false);
});

const entry = { id: '2026-01-01-fx-entry', print: 'old-print' };
const withEntry = { ...empty, entries: [entry] };
const answerOn = evidence => answer({ judged: { first: judged(first, 'answered', evidence) } });
test('support ends when an entry\'s print changes', () => {
  const entryPrints = new Map([[entry.id, 'new-print']]);
  assert.equal(unit(reduce([answerOn(withEntry)], [first, second], { entryPrints })).support, undefined);
});

test('support ends when the installed reviewer changes', () => {
  assert.equal(unit(reduce([answer()], [first, second], { reviewer: 'replacement' })).support, undefined);
});

const pin = { id: entry.id, key: 'lib', version: '1', evidence: 'pin-print' };
test('support ends when a pin moves to another version', () => {
  const evidence = () => ({ ...empty, pins: [{ ...pin, version: '2' }] });
  assert.equal(unit(reduce([answerOn({ ...empty, pins: [pin] })], [first, second], { evidence })).support, undefined);
});

test('support ends when its excerpt no longer stands', () => {
  const entryPrints = new Map([[entry.id, entry.print]]);
  const excerptPrints = new Map([[entry.id, null]]);
  assert.equal(unit(reduce([answerOn(withEntry)], [first, second], { entryPrints, excerptPrints })).support, undefined);
});

test('a row with an unknown event changes nothing', () => {
  assert.equal(unit(reduce([fail({ event: 'claims-plan' })])).failedRounds, 0);
});

test('a format-1 failed row ends no approval', () => {
  const approved = pass();
  assert.equal(unit(reduce([approved, fail({ format: 1 })])).approval, approved);
});

test('two failing rounds require a decision', () => {
  assert.equal(unit(reduce([fail(), fail()])).needs, 'decision');
});

test('an answer in the same row closes that unit\'s finding after the finding reopens it', () => {
  const sameRow = fail({ judged: { first: judged(first, 'answered') } });
  assert.deepEqual(unit(reduce([pass(), sameRow])).findings, []);
});

test('a packet answer supplies no support', () => {
  assert.equal(unit(reduce([answer({ mode: 'packet' })])).support, undefined);
});

test('a passing row lifts the final mark', () => {
  assert.equal(unit(reduce([fail({ final: true }), pass({ covers: [first.id] })]), second.id).needs, 'review');
});

test('an unusable final reply leaves another review due', () => {
  assert.equal(unit(reduce([{ file, format: 2, event: 'claims-unusable', final: true, reason: 'unreadable' }])).needs, 'review');
});

test('a support record keeps an answered unit', () => {
  assert.equal(unit(reduce([answer()])).needs, 'nothing');
});

test('a finding compares the evidence for its own unit with the recorded extra ids', () => {
  const outside = fail({
    extra: [entry.id], findings: [finding(second.id)], judged: { second: judged(second, 'outside', withEntry) },
  });
  const evidence = (name, extra) => name === second.id && extra.includes(entry.id) ? withEntry : empty;
  assert.equal(unit(reduce([outside], [first, second], { evidence }), second.id).findings[0]?.unchanged, true);
});

test('a changed unit with the same evidence has a changed finding', () => {
  assert.equal(unit(reduce([fail()], [editedFirst, second])).findings[0]?.unchanged, false);
});

test('an unrecorded pin on an approved code unit leaves it due for review', () => {
  const pinned = item('first', first.hashInput, { pins: [pin] });
  assert.equal(unit(reduce([pass()], [pinned, second])).needs, 'review');
});

test('an unapproved script is due for controller review', () => {
  const script = item('script:local.sh');
  assert.equal(unit(reduce([], [script]), script.id).needs, 'controller');
});

test('a failing unit\'s rounds follow its hash before its reused name', () => {
  const moved = item('moved', first.hashInput);
  assert.equal(unit(reduce([failureWithNeighbours], [intro, editedFirst, second, moved]), moved.id).failedRounds, 1);
});

// A literal replay ledger in the 0.24.2 row format. Hashes are fixture data from the old inputs.
const legacyLedger = [
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'lesson.html', verdict: 'PASS',
    sha256: '62b062bd71c68ee4d23517402412a414ecfee6e779325deefe9d48fb6db78670',
    units: { note: 'edb465624291e4053c6c5ea4b7eb320dec773e10a57d26b95dcf0564f8e310f8',
      'img:one': 'be5acb2bd0eed1b3a090ccebc451e367a6d24c2dbc6972f45ca9860a6a182df5' } },
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'short.html', verdict: 'PASS',
    sha256: '7f9cdd3403d1407e04a45a169ea23b8d271c20a8bbc149b84d616ac1125a264c',
    units: { all: '5ef5ef0364b6939c4ca61f34b393f7b368d1be8619647aaf83d5b395919ab629' } },
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'code.lua', verdict: 'PASS',
    sha256: '630c74b2de45669259227b267211f2cbc1b0d85d38728a506258a9e8bdf42acc',
    units: { 'sym:old': '5694d08a2e53ffcae0c3103e5ad6f6076abd960eb1f8a56577040bc1028f702b' } },
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'omitted.md', verdict: 'PASS',
    sha256: '9f63521acf73776d6920ed7d70190e69fb4805ff6f86fc3011a629b0381542ef',
    units: { 'sec:included': 'fdc8c00d5a555a85481dcf9d2b6571ece6692f93868668ef51d806d93b671fb9' } },
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'table.md', verdict: 'PASS',
    sha256: '468ee5a4c602e4ea69e9304b6a3001128c6a58855d90904533d018ad415f6a4a',
    units: { 'sec:table': '1df8510d9d6e471eda34ae5c85b21021dd80f26eaa7a00b8a3cee8c7d8b741bd',
      'sec:table/a': 'dc7c18a0061ed92558609a5d21d312ecccc7c335ed7b378007474542cfff745d' } },
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'tables.md', verdict: 'PASS',
    sha256: '023e8a9e8584a2e0a23003daed3dd50ad3078ad941f3b0a91d61c14020eb3a88',
    units: { 'sec:table': '80da17909d35c605a11516798e8441c46b74c2f51656665c51ff34e017eae802',
      'sec:table/a': 'dc7c18a0061ed92558609a5d21d312ecccc7c335ed7b378007474542cfff745d',
      'sec:table/b': '2627a1940185e52d9bc344074bb86aa3dde8dea49dfcde7efb29c5a936a7011f' } },
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'nested.md', verdict: 'PASS',
    sha256: '7c48db5754878ac55ef9e4c4eb245f824b4239f2a5df93a4c293b7f690163feb',
    units: { 'sec:title': '79aeaf7ba450cdab4b13e948c49101b1de4d13e9b45e10e51ee99442c982a7e8',
      'sec:middle': 'f57a1081fd0c5fb3f0ec634a8b8cec0ec8ce650499af0a6dadd635bac3d4b028',
      'sec:sibling': 'defebdbda86c0e804055b10508adc09c7174efa4d5ee33a13ab79264d13379d1',
      'sec:defaults': '545480a50984f1b74ceddbfa6058d034d5c49577520dfbb561aa7af76d68e680' } },
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'citations.md', verdict: 'PASS',
    sha256: '4520f0397e9a1d7778c0a2ddfd984b25e2411d513c2f08d1323c0c7e13e46902',
    units: { 'sec:title': '79aeaf7ba450cdab4b13e948c49101b1de4d13e9b45e10e51ee99442c982a7e8',
      'sec:middle': '81aa136294214755a6ffd9006bf6eb00c763b6475d417016a7dc4e311b0350f3',
      'sec:defaults': '545480a50984f1b74ceddbfa6058d034d5c49577520dfbb561aa7af76d68e680' } },
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'repeated.md', verdict: 'PASS',
    sha256: 'ec6bbd1edd85fadfe6df4136c43891dbf078b2e616468a606bb36d3f4aea7ab7',
    units: { 'sec:title': '79aeaf7ba450cdab4b13e948c49101b1de4d13e9b45e10e51ee99442c982a7e8',
      'sec:alpha': 'bdca47eb6e3933560867b3c4db4e72ad15e8db1e1150299b6197b847426c246f',
      'sec:defaults': '545480a50984f1b74ceddbfa6058d034d5c49577520dfbb561aa7af76d68e680',
      'sec:beta': 'e50ab30110fb3a5f597d64c4d8b2c96ac024f0723da5bee2626d91a4d0e252db',
      'sec:defaults#': '545480a50984f1b74ceddbfa6058d034d5c49577520dfbb561aa7af76d68e680' } },
  { ts: '2026-12-27T12:00:00.000Z', event: 'claims', file: 'manual.md', verdict: 'MERIT', manual: true,
    sha256: '630c74b2de45669259227b267211f2cbc1b0d85d38728a506258a9e8bdf42acc',
    units: { all: '630c74b2de45669259227b267211f2cbc1b0d85d38728a506258a9e8bdf42acc' } },
];

const note = item('note');
const rest = item('rest');
const image = item('img:one', 'image-v1', { invalidatesExactPass: 'always' });
const lesson = units => reduce(legacyLedger, units, { file: 'lesson.html', sha256: hash('lesson-draft') });
const markdown = (name, text, evidence = [], rows = legacyLedger) => {
  const units = markdownIdentities(text, evidence);
  return reduce(rows, units, {
    file: name, sha256: hash(text), cut: { units, ranges: [], markdown: true },
    basis: new Map(evidence.map(({ unit, basis }) => [unit, basis])),
  });
};

test('an old lesson row without rest passes the same bytes', () => {
  assert.equal(lesson([note, image, rest]).verdict, 'PASS');
});

test('an old lesson row is reopened by a changed image', () => {
  assert.equal(lesson([note, { ...image, hashInput: 'image-v2' }, rest]).verdict, null);
});

test('a shipped script is not pending under an old row', () => {
  const script = item('script:shipped.sh', 'script', { shipped: true, invalidatesExactPass: 'always' });
  assert.equal(unit(lesson([note, image, script]), script.id).needs, 'nothing');
});

test('an old short page row for all passes the same bytes', () => {
  const state = reduce(legacyLedger, [item('step', 'step', { invalidatesExactPass: 'always' })], {
    file: 'short.html', sha256: hash('short-draft'), acceptsLegacyWholePass: true,
  });
  assert.equal(state.verdict, 'PASS');
});

test('an old code row covers a unit under another symbol\'s name with the same hash', () => {
  const state = reduce(legacyLedger, [item('sym:new', 'code')], { file: 'code.lua' });
  assert.equal(unit(state, 'sym:new').approval?.verdict, 'PASS');
});

test('an old Markdown row with the draft\'s bytes leaves pending a section its map leaves out', () => {
  const state = markdown('omitted.md', '## Included\n\n## Omitted');
  assert.equal(unit(state, 'sec:omitted').needs, 'review');
  assert.equal(state.verdict, null);
});

const table = '# Table\n| Name | Default |\n| --- | --- |\n| A | 1 |';
test('an old row covers a table row under the same section', () => {
  assert.equal(unit(markdown('table.md', table + '\n| C | 3 |'), 'sec:table/a').needs, 'nothing');
});

test('an old row does not cover a table row when the header changed', () => {
  assert.equal(unit(markdown('table.md', table.replace('Default', 'Limit')), 'sec:table/a').needs, 'review');
});

test('an old row does not cover a table row in a section with two tables', () => {
  const text = table + '\n\n| Name | Limit |\n| --- | --- |\n| B | 2 |\n## New';
  assert.equal(unit(markdown('tables.md', text), 'sec:table/a').needs, 'review');
});

const defaults = '### Defaults\nSame.';
test('an old row does not cover a subsection when its enclosing heading changed', () => {
  assert.equal(unit(markdown('nested.md', '# Title\n## MIDDLE\n### Sibling\nOld.\n' + defaults), 'sec:defaults').needs, 'review');
});

test('an old row does not cover a subsection when its enclosing section cites another entry', () => {
  const text = '# Title\n## Middle\n<!-- evidence: 2026-01-01-fx-second -->\n' + defaults;
  assert.equal(unit(markdown('citations.md', text), 'sec:defaults').needs, 'review');
});

test('an old row does not cover a repeated subsection whose sections changed places', () => {
  const text = '# Title\n## Beta\n' + defaults + '\n## Alpha\n' + defaults;
  assert.equal(unit(markdown('repeated.md', text), 'sec:defaults').needs, 'review');
});

test('an old row does not cover a subsection whose enclosing section was removed', () => {
  assert.equal(unit(markdown('nested.md', '# Title\n' + defaults), 'sec:defaults').needs, 'review');
});

test('an old row covers a subsection when a section beside it was edited', () => {
  const text = '# Title\n## Middle\n### Sibling\nNew.\n' + defaults;
  assert.equal(unit(markdown('nested.md', text), 'sec:defaults').needs, 'nothing');
});

test('an old manual row passes and is marked manual', () => {
  const state = reduce(legacyLedger, [item('all', 'untitled')], { file: 'manual.md', sha256: hash('untitled') });
  assert.equal(state.verdict, 'MERIT (manual)');
});

test('legacy Markdown coverage of another draft does not carry over to a whole-draft unit', () => {
  const text = '# Title\n## Middle\n### Sibling\nOld.\n' + defaults + '\n## New';
  const evidence = [{ unit: 'sec:defaults', basis: 'whole-draft', citations: [] }];
  assert.equal(unit(markdown('nested.md', text, evidence), 'sec:defaults').needs, 'review');
});

test('a finding reopens a Markdown unit covered by an old passing row', () => {
  const text = '## Included\n\n## Omitted';
  const units = {
    'sec:included': hash('["markdown-2","section",[],"","## Included",[]]'),
    'sec:omitted': hash('["markdown-2","section",[],"","## Omitted",[]]'),
  };
  const later = fail({ file: 'omitted.md', units, findings: [finding('sec:included')] });
  assert.equal(unit(markdown('omitted.md', text, [], [...legacyLedger, later]), 'sec:included').approval, undefined);
});

test('a later old passing row restores a Markdown unit after a finding', () => {
  const text = '## Included\n\n## Omitted';
  const later = fail({ file: 'omitted.md', units: {
    'sec:included': hash('["markdown-2","section",[],"","## Included",[]]'),
    'sec:omitted': hash('["markdown-2","section",[],"","## Omitted",[]]'),
  }, findings: [finding('sec:included')] });
  assert.equal(unit(markdown('omitted.md', text, [], [later, ...legacyLedger]), 'sec:included').approval?.verdict, 'PASS');
});

test('a Markdown row identity includes the surrounding headings, header and sorted inherited citations', () => {
  const text = '# Title\n## Table\n  | Name | Default | \n| --- | --- |\n| A | 1 |';
  const evidence = [{ unit: 'sec:table/a', basis: 'section',
    citations: [{ type: 'url', value: 'https://example.org' }, { type: 'id', value: entry.id }] }];
  const rowUnit = markdownIdentities(text, evidence).find(({ id }) => id === 'sec:table/a');
  assert.equal(rowUnit.hashInput,
    '["markdown-2","row",["Title","Table"],"| Name | Default |","| A | 1 |",["id 2026-01-01-fx-entry","url https://example.org"]]');
});

test('a Markdown section identity keeps its old input and excludes its own title from the enclosing path', () => {
  const text = '# Title\n## Table\n| Name | Default |\n| --- | --- |\n| A | 1 |';
  const evidence = [{ unit: 'sec:table', basis: 'own', citations: [{ type: 'id', value: entry.id }] }];
  const section = markdownIdentities(text, evidence).find(({ id }) => id === 'sec:table');
  assert.deepEqual([section.hashInput, section.earlier], [
    '["markdown-2","section",["Title"],"","## Table\\n| Name | Default |\\n| --- | --- |",[]]',
    { hashInput: '## Table\n| Name | Default |\n| --- | --- |', section: 'sec:table', enclosing: ['sec:title'], tables: 1 },
  ]);
});

test('a format-2 approval requires a recorded reviewer', () => {
  assert.equal(unit(reduce([pass({ reviewer: undefined })])).approval, undefined);
});

test('an ended excerpt reopens its covered unit', () => {
  const approved = pass({ excerpts: { first: { [entry.id]: entry.print } } });
  const excerptPrints = new Map([[entry.id, null]]);
  assert.equal(unit(reduce([approved], [first, second], { excerptPrints })).approval, undefined);
});

test('rename gaps merge inherited finding history once', t => {
  const width = 24;
  const rounds = 8;
  const units = Array.from({ length: rounds }, (_, round) =>
    Array.from({ length: width }, (_, index) => item(`unit-${round}-${index}`)));
  const rows = units.map((names, round) => fail({
    units: unitMap(...names),
    findings: names.map((name, index) => ({
      ...finding(name.id), id: `F-${(round * width + index).toString(16).padStart(8, '0')}`,
    })),
  }));
  let writes = 0;
  const set = Map.prototype.set;
  t.mock.method(Map.prototype, 'set', function (key, value) {
    if (typeof key === 'string' && key.startsWith('F-')) writes += 1;
    return set.call(this, key, value);
  });
  const result = reduce(rows, units.at(-1));
  t.mock.restoreAll();
  assert.equal(result.units.get(units.at(-1)[0].id).findings.length, width * (rounds - 1) + 1);
  assert.ok(writes <= width * (rounds ** 2 + width), `finding map writes: ${writes}`);
});

test('findings on one unit reuse the row judgment and evidence comparison', () => {
  let judgmentReads = 0;
  let evidenceReads = 0;
  const judgment = {
    ...judged(first, 'failing'),
    get entries() { judgmentReads += 1; return []; },
  };
  const findings = Array.from({ length: 32 }, (_, index) => ({
    ...finding(), id: `F-${index.toString(16).padStart(8, '0')}`,
  }));
  const result = reduce([fail({ judged: { first: judgment }, findings })], [first], {
    evidence: () => { evidenceReads += 1; return empty; },
  });
  assert.equal(unit(result).findings.length, findings.length);
  assert.ok(unit(result).findings.every(finding => finding.unchanged));
  assert.equal(evidenceReads, 1);
  assert.ok(judgmentReads <= 4, `judgment entries reads: ${judgmentReads}`);
});

test('the first failed text still needs a decision when put back after a different failure', () => {
  const edited = fail({
    units: unitMap(editedFirst, second), judged: { first: judged(editedFirst, 'failing') },
  });
  const state = reduce([fail(), edited]);
  assert.equal(unit(state).failedRounds, 2);
  assert.equal(unit(state).needs, 'decision');
});

test('restored evidence still settles the unit after intervening failures on different evidence', () => {
  const updated = { ...withEntry, entries: [{ ...entry, print: 'new-print' }] };
  const failWith = evidence => fail({ judged: { first: judged(first, 'failing', evidence) } });
  const rows = [failWith(withEntry), failWith(withEntry), failWith(updated)];
  const entryPrints = new Map([[entry.id, entry.print]]);
  assert.equal(unit(reduce(rows, [first, second], { entryPrints, evidence: () => withEntry })).needs, 'decision');
});

test('a judgment follows a rename and settles the text when it returns', () => {
  const firstFailure = fail({ units: unitMap(intro, first, second) });
  const renamedFailure = fail({
    units: unitMap(intro, renamed, second), asked: [renamed.id],
    judged: { [renamed.id]: judged(renamed, 'failing') }, findings: [finding(renamed.id)],
  });
  assert.equal(unit(reduce([firstFailure, renamedFailure], [intro, first, second])).needs, 'decision');
});

test('a reviewer-named entry still settles the unit when its print stands', () => {
  const held = fail({ judged: { first: judged(first, 'failing', withEntry) } });
  const entryPrints = new Map([[entry.id, entry.print]]);
  assert.equal(unit(reduce([held, held], [first, second], { entryPrints })).needs, 'decision');
});

test('a different reviewer retains the failures and settled text', () => {
  const state = reduce([fail(), fail()], [first, second], { reviewer: 'replacement' });
  assert.equal(unit(state).failedRounds, 2);
  assert.equal(unit(state).needs, 'decision');
});

test('a mixed packet closes a comparison and leaves an ordinary finding open', () => {
  const comparison = { ...finding(), compare: true };
  const ordinary = { ...finding(second.id), id: 'F-abcdef00' };
  const earlier = fail({
    asked: [first.id, second.id],
    judged: { first: judged(first, 'failing'), second: judged(second, 'failing') },
    findings: [comparison, ordinary],
  });
  const packet = answer({
    mode: 'packet', asked: [first.id, second.id],
    judged: { first: judged(first, 'answered'), second: judged(second, 'answered') },
  });
  const state = reduce([earlier, packet]);
  assert.deepEqual(unit(state).findings, []);
  assert.equal(unit(state, second.id).findings[0]?.id, ordinary.id);
  assert.equal(unit(state, second.id).support, undefined);
});


test('an outside judgment from the final round settles its unit at the same text and evidence', () => {
  const final = fail({
    final: true, judged: { first: judged(first, 'answered'), second: judged(second, 'outside') },
    findings: [finding(second.id)],
  });
  const held = unit(reduce([final]), second.id);
  assert.equal(held.failedRounds, 0);
  assert.equal(held.needs, 'decision');
});

test('changed evidence reopens a unit that failed twice on the earlier evidence', () => {
  const failure = fail({ judged: { first: judged(first, 'failing', withEntry) } });
  const added = { id: '2026-01-02-new-entry', print: 'another-print' };
  const entryPrints = new Map([[entry.id, entry.print], [added.id, added.print]]);
  const evidence = () => ({ ...empty, entries: [entry, added] });
  assert.equal(unit(reduce([failure, failure], [first, second], { entryPrints, evidence })).needs, 'review');
});

test('a changed print of an entry named by the reviewer reopens a twice-failed unit', () => {
  const failure = fail({ judged: { first: judged(first, 'failing', withEntry) } });
  const entryPrints = new Map([[entry.id, 'new-print']]);
  assert.equal(unit(reduce([failure, failure], [first, second], { entryPrints })).needs, 'review');
});


test('restoring already settled text still needs a decision after the correction also failed', () => {
  const newFailure = fail({
    units: unitMap(editedFirst, second), judged: { first: judged(editedFirst, 'failing') },
  });
  const state = reduce([fail(), fail(), newFailure]);
  assert.equal(unit(state).needs, 'decision');
});


test('an outside finding in an ordinary round settles a twice-failed unit on edited text', () => {
  const outside = fail({
    units: unitMap(editedFirst, second), asked: [second.id],
    judged: { first: judged(editedFirst, 'outside') },
  });
  assert.equal(unit(reduce([fail(), fail(), outside], [editedFirst, second])).needs, 'decision');
});

test('PASS clears judgments of the text it covers', () => {
  const editedFailure = fail({
    units: unitMap(editedFirst, second), judged: { first: judged(editedFirst, 'failing') },
  });
  const replayed = unit(reduce([fail(), fail(), pass(), editedFailure, editedFailure]));
  assert.equal(replayed.needs, 'review');
  assert.equal(replayed.unreviewed, true);
});

test('PASS clears judgments inherited through a rename', () => {
  const originalFailure = fail({ units: unitMap(intro, first, second) });
  const approved = pass({ units: unitMap(intro, renamed, second), covers: [intro.id, renamed.id, second.id] });
  const editedRename = item(renamed.id, 'edited');
  const editedFailure = fail({
    units: unitMap(intro, editedRename, second), asked: [renamed.id],
    judged: { [renamed.id]: judged(editedRename, 'failing') }, findings: [finding(renamed.id)],
  });
  const replayed = reduce([originalFailure, originalFailure, approved, editedFailure, editedFailure], [intro, first, second]);
  assert.equal(unit(replayed).needs, 'review');
});

for (const verdict of ['PASS', 'MERIT']) {
  test(verdict + ' ends final-round decision eligibility even for a unit already covered', () => {
    const partial = pass({ verdict, covers: [second.id] });
    const replayed = reduce([pass(), answer({ final: true }), partial], [editedFirst, second]);
    assert.equal(unit(replayed).mayDecide, false);
  });
}

test('a unit renamed in place after a final round still qualifies for a decision', () => {
  const final = fail({ final: true, units: unitMap(intro, first, second) });
  assert.equal(unit(reduce([final], [intro, renamed, second]), renamed.id).mayDecide, true);
});

const finalForSecond = answer({ final: true, asked: [second.id], judged: { second: judged(second, 'answered') } });

test('an earlier ordinary judgment alone does not settle a once-failed unit after the final round', () => {
  assert.equal(unit(reduce([fail(), finalForSecond])).needs, 'review');
});

test('text with a fitting ordinary judgment is not listed as unreviewed after a final round', () => {
  assert.equal(unit(reduce([fail(), finalForSecond])).unreviewed, false);
});

test('a failing needs-evidence judgment without findings revokes kept support', () => {
  const noClaims = fail({ findings: [] });
  const replayed = unit(reduce([answer(), noClaims]));
  assert.equal(replayed.needs, 'review');
});

test('a failing needs-evidence judgment without findings ends only that unit’s approval', () => {
  const approved = pass();
  const replayed = reduce([approved, fail({ findings: [] })]);
  assert.equal(replayed.verdict, null);
  assert.equal(unit(replayed).approval, undefined);
  assert.equal(unit(replayed, second.id).approval, approved);
});

test('an older ledger with five renumberings still replays its PASS', () => {
  const rounds = Array.from({ length: 6 }, (_, round) => Array.from({ length: 30 }, (_, i) =>
    item(`sec:${i + round}-point-${i}`, `## ${i + round}. Point ${i}\nFixture claim ${i}.`)));
  const [original] = rounds;
  const failed = original.at(-1);
  const firstRow = fail({
    units: unitMap(...original), asked: original.map(({ id }) => id),
    judged: { [failed.id]: judged(failed, 'failing') }, findings: [finding(failed.id)],
  });
  const provisional = rounds.slice(1, -1).map(units => row({ event: 'claims-provisional', units: unitMap(...units) }));
  const current = rounds.at(-1);
  const lastRow = pass({ units: unitMap(...current), covers: current.map(({ id }) => id) });
  assert.equal(reduce([firstRow, ...provisional, lastRow], current).verdict, 'PASS');
});

test('a few failing units per round stay within the budget across repeated renumberings of 40 sections', () => {
  const rounds = Array.from({ length: 12 }, (_, round) => Array.from({ length: 40 }, (_, i) =>
    item(`sec:${i + round}-topic-${i}`, `## ${i + round}. Topic ${i}\nFixture version ${round}.`)));
  const rows = rounds.map(units => {
    const failed = units.slice(-3);
    return fail({
      units: unitMap(...units), asked: units.map(({ id }) => id),
      judged: Object.fromEntries(failed.map(target => [target.id, judged(target, 'failing')])),
      findings: failed.map(target => ({
        ...finding(target.id), id: 'F-' + hash(target.id).slice(0, 8),
      })),
    });
  });
  const current = rounds.at(-1);
  assert.equal(unit(reduce(rows, current), current.at(-1).id)?.needs, 'decision');
});
