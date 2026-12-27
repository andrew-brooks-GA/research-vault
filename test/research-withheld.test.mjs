// Spec 59 D2: `research withheld` prints, for a person at a terminal, the entries of a run that its review did not
// select. The fixture is a shorter form of the one in test/research-recover.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { cancelRun, createRun } from '../bin/lib/research-run.ts';
import { runResearchStep } from '../bin/lib/research-step.ts';
import { withheldText } from '../bin/lib/research-withheld.ts';
import { put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const CHILD_LIMIT_MS = 120_000;
const NOW = new Date('2026-01-02T23:59:00Z');
const QUOTE = 'The stored page says privateResearchMarker applies to the first example.';
const FIRST = '2025-12-01-first-source';
const FIRST_URL = 'https://docs.example.org/guide.html';
const ELSEWHERE = '2025-11-01-elsewhere.md';
const PATHS = { question: 'questions/2026-01-02-open-issue.md', note: 'notes/2026-01-02-reference-finding.md' };
const ACCEPTED = { content: [{ type: 'text', text: 'accepted: hand_in' }] };
const STOP = new Error('clean stop');
const DETAIL_LINE = 24; // where the second note's one paragraph stands in its file

const proposal = () => ({
  claims: [{ n: 0, verdict: 'verified' }],
  added: [],
  questions: [{ title: 'Open issue', question: 'Which examples are still unresolved?', blocks: [] }],
  notes: [
    { title: 'Reference finding', summary: 'The reference supports this finding.', confidence: 'medium', blocks: [{ quote: 'c0' }] },
    { title: 'Further detail', summary: 'The page adds detail.', confidence: 'low', blocks: [{ p: 'The page adds a zqbody detail.', refs: ['c0'] }] },
  ],
  synthesis: { title: 'Overall finding', summary: 'The reference supports the overall finding.', confidence: 'high', basis: 'interpretive',
    notes: [0, 1], questions: [0], answer: [{ p: 'The findings answer the question.', refs: [] }], evidence: [], recommendation: [] },
});

const deskCall = async (fx, name, args) => (await handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, fx.options)).result;
const step = (fx, options) => runResearchStep(fx.tickets.step, [], { ...fx.options, ...options });
const view = async (fx, args) => JSON.parse((await deskCall(fx, 'read_evidence', { ticket: fx.tickets.reviewer, ...args })).content[0].text);
const show = (fx, isTTY = true) => withheldText(fx.runKey, { flag: fx.vault, isTTY });
const headings = text => text.split('\n').filter(line => line.startsWith('== '));
const snapshot = root => readdirSync(root, { recursive: true }).sort().map(name => {
  const path = join(root, name);
  return lstatSync(path).isFile() ? [name, readFileSync(path).toString('hex')] : [name];
});

// A run, of version 3 unless told otherwise, whose plan is a candidate that waits for its reviewer.
async function candidate(t, judged = proposal(), version = 3) {
  const root = realpathSync(tmpVault('rv-withheld-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  put(vault, 'source', FIRST, { source_url: FIRST_URL, source_type: 'article', domain: ['security'], topics: ['http'] },
    `# Stored source\n\n${QUOTE}\n\n${'Additional details are available in the stored text. '.repeat(6)}\n`);
  const issued = createRun(vault, { question: 'What does this source establish?', slots: 1, storeText: false, liveCheck: true }, NOW, undefined, { version });
  const transport = { lookup: async () => { throw new Error('unexpected lookup'); }, request: () => { throw new Error('unexpected request'); } };
  const fx = { ...issued, vault, folder: join(vault, '.research-tasks', issued.runKey), options: { flag: vault, now: NOW, transport, monotonicNow: () => 0, lockWaitMs: 0 } };
  const pages = [{ url: FIRST_URL, title: 'First guide', claims: [{ claim: 'The reference supports this example.', quote: QUOTE }], domain: 'security', topics: 'http',
    summary: 'The reader summary.', authorityTier: 'primary', authorityBasis: 'official-docs' }];
  assert.deepEqual(await deskCall(fx, 'hand_in', { ticket: fx.tickets.readers[0], result: { pages } }), ACCEPTED);
  await step(fx);
  assert.deepEqual(await deskCall(fx, 'hand_in', { ticket: fx.tickets.judge, result: judged }), ACCEPTED);
  assert.equal((await step(fx)).plan.status, 'complete');
  return fx;
}
// The same run with its verdict stored: every entry read whole and supported, unless `change` says otherwise.
async function decide(fx, change = () => {}) {
  const { candidate: hash, entries } = await view(fx, { view: 'draft' });
  for (const { kind, index } of entries) await view(fx, { view: 'draft', kind, index, lines: 200 });
  const result = { candidate: hash, decisions: entries.map(({ kind, index }) => ({ kind, index, decision: 'supported' })), findings: [] };
  change(result);
  assert.deepEqual(await deskCall(fx, 'hand_in', { ticket: fx.tickets.reviewer, result }), ACCEPTED);
  return fx;
}
const decided = async (t, change) => decide(await candidate(t), change);
// Flags the second note, which the synthesis names.
const flag = (result, fields) => {
  result.decisions[2].decision = 'flagged';
  result.findings.push({ kind: 'note', index: 2, line: DETAIL_LINE, code: 'unsupported', reason: 'no-support', ...fields });
};
async function handleOf(fx, name) {
  put(fx.vault, 'snippet', ELSEWHERE.replace('.md', ''), {}, '# Elsewhere\n\nA line about unrelatedMarker.\n');
  renameSync(join(fx.vault, 'snippets', ELSEWHERE), join(fx.vault, 'snippets', name));
  const { hits: [{ handle, n }] } = await view(fx, { view: 'vault', words: ['unrelatedMarker'] });
  return { entry: handle, line: n };
}

test('withheld prints a flagged entry\'s text with file line numbers, and under the flagged line its findings and the note', async t => {
  const fx = await candidate(t);
  const entry = await handleOf(fx, ELSEWHERE);
  await decide(fx, verdict => {
    flag(verdict, { code: 'contradicted-listed', reason: 'says-otherwise', against: { page: 0, line: 3 }, group: 7, note: 'The page limits this to one case.' });
    flag(verdict, { against: { page: 0, claim: 0 } });
    flag(verdict, { code: 'contradicted-vault', against: entry });
  });
  await step(fx);
  const { text } = show(fx);
  assert.ok(text.startsWith('== note 2: flagged ==\n 1 | ---\n 2 | title: Further detail\n'), text);
  assert.ok(text.includes([
    `24 | The page adds a zqbody detail\\. (sources: ${FIRST})`,
    `   > finding: contradicted-listed, reason says-otherwise, group 7, against page 0 (${FIRST}) line 3`,
    '   > note: The page limits this to one case.',
    `   > finding: unsupported, reason no-support, against page 0 (${FIRST}) claim 0`,
    `   > finding: contradicted-vault, reason no-support, against snippets/${ELSEWHERE} line ${entry.line}`,
    '',
  ].join('\n')), text);
});

test('withheld prints an entry that was not reviewed, with its text', async t => {
  const fx = await decided(t, verdict => { verdict.decisions[2].decision = 'not-reviewed'; });
  await step(fx);
  const { text } = show(fx);
  assert.equal(headings(text)[0], '== note 2: not-reviewed ==');
  assert.match(text, /^24 \| The page adds a zqbody detail/m);
});

test('withheld prints no selected entry, also when one was edited and one deleted after they were written', async t => {
  const fx = await decided(t, verdict => flag(verdict));
  await step(fx);
  writeFileSync(join(fx.vault, PATHS.note), readFileSync(join(fx.vault, PATHS.note), 'utf8') + 'A line added later.\n');
  rmSync(join(fx.vault, PATHS.question));
  const { text } = show(fx);
  assert.deepEqual(headings(text).map(line => line.split(':')[0]), ['== note 2', '== synthesis 1']);
  assert.doesNotMatch(text, /title: Reference finding|title: Open issue|privateResearchMarker|added later/);
});

test('before a publication record withheld prints one line saying the run is unpublished, and after it none', async t => {
  const fx = await decided(t, verdict => flag(verdict));
  const before = show(fx).text;
  assert.ok(before.startsWith('unpublished: this run has a verdict and no publication record\n\n== note 2: flagged ==\n'), before);
  await step(fx);
  assert.doesNotMatch(show(fx).text, /unpublished/);
});

test('withheld labels a supported synthesis that is held back for what it names', async t => {
  const fx = await decided(t, verdict => flag(verdict));
  assert.equal(headings(show(fx).text)[1], '== synthesis 1: supported, held back for what it names ==');
});

test('with standard output not a terminal withheld prints one fixed line, and nothing of a withheld entry is in either stream', async t => {
  const fx = await decided(t, verdict => flag(verdict, { note: 'The words zqnote are disputed.' }));
  assert.match(show(fx).text, /zqbody[\s\S]*zqnote/, 'a terminal gets both markers');
  assert.deepEqual(show(fx, false), { refusal: 'not-a-terminal' });
  const child = spawnSync(process.execPath, [CLI, 'research', 'withheld', fx.runKey, '--vault', fx.vault], { encoding: 'utf8', timeout: CHILD_LIMIT_MS, env: testEnv() });
  assert.deepEqual([child.status, child.stdout, child.stderr], [2, 'refused: not-a-terminal\n', '']);
});

test('a tab, which the proposal rules let through in a code block, is printed as spaces, and no other control or hidden character of a vault file\'s name is printed', async t => {
  const judged = proposal();
  judged.notes[1].blocks = [{ quote: 'c0' }, { code: 'first\tsecond', language: 'text' }];
  const fx = await candidate(t, judged);
  const against = await handleOf(fx, 'odd\u001b[31m\n\u2028\u202ename.md');
  await decide(fx, verdict => flag(verdict, { line: 1, code: 'contradicted-vault', against }));
  const kept = JSON.parse(readFileSync(join(fx.folder, 'candidate-1.json'), 'utf8')).entries[2].text;
  assert.ok(kept.includes('first\tsecond'), 'the entry holds the tab');
  const { text } = show(fx);
  assert.match(text, /\| first {4}second$/m);
  assert.match(text, /against snippets\/odd\[31mname\.md line/);
  assert.doesNotMatch(text.replaceAll('\n', ''), /[\p{Cc}\p{Zl}\p{Zp}\u202e]/u);
});

test('withheld leaves every file of the vault with the bytes it had', async t => {
  const fx = await decided(t, verdict => flag(verdict));
  const before = snapshot(fx.vault);
  assert.match(show(fx).text, /zqbody/);
  assert.deepEqual(snapshot(fx.vault), before);
});

test('withheld still prints after a cancel and after the run\'s source was edited', async t => {
  const fx = await decided(t, verdict => flag(verdict));
  const before = show(fx);
  await cancelRun(fx.vault, fx.runKey);
  writeFileSync(join(fx.vault, 'sources', `${FIRST}.md`), readFileSync(join(fx.vault, 'sources', `${FIRST}.md`), 'utf8') + 'A later line.\n');
  assert.match(before.text, /zqbody/);
  assert.deepEqual(show(fx), before);
});

test('withheld refuses a version-1 run and changes no file', async t => {
  const fx = await candidate(t);
  const old = createRun(fx.vault, { question: 'An older run?', slots: 1, storeText: false, liveCheck: false }, NOW, Buffer.from('0123456789ab', 'hex'), { version: 1 });
  const before = snapshot(fx.vault);
  assert.deepEqual(show({ ...fx, runKey: old.runKey }), { refusal: 'old-run' });
  assert.deepEqual(snapshot(fx.vault), before);
});

test('withheld refuses a run with no verdict and a run that does not exist, with no text of the candidate', async t => {
  const fx = await candidate(t);
  assert.deepEqual(show(fx), { refusal: 'no-verdict' });
  const { runKey } = createRun(fx.vault, { question: 'A run just started?', slots: 1, storeText: false, liveCheck: false }, NOW);
  assert.deepEqual(show({ ...fx, runKey }), { refusal: 'no-verdict' });
  const before = snapshot(fx.vault);
  assert.deepEqual(show({ ...fx, runKey: 'run-000000000000' }), { refusal: 'no-run' });
  assert.deepEqual(snapshot(fx.vault), before);
});

for (const name of ['candidate-1.json', 'verdict.json', 'publication.json']) {
  test(`withheld refuses with state-io and no entry text when ${name} was edited`, async t => {
    const fx = await decided(t, verdict => flag(verdict));
    await assert.rejects(step(fx, { event: point => { if (point === 'after-record') throw STOP; } }), error => error === STOP);
    const path = join(fx.folder, name);
    writeFileSync(path, readFileSync(path, 'utf8').replace('"note"', '"question"'));
    assert.deepEqual(show(fx), { refusal: 'state-io' });
  });
}

test('wrong arguments to research withheld print one fixed refusal', async t => {
  const fx = await candidate(t);
  for (const words of [[], [fx.runKey, 'another-word'], [fx.runKey, '--zqxmarker7'], [fx.runKey, '--give-up', '1']]) {
    const child = spawnSync(process.execPath, [CLI, 'research', 'withheld', ...words, '--vault', fx.vault], { encoding: 'utf8', timeout: CHILD_LIMIT_MS, env: testEnv() });
    assert.deepEqual([child.status, child.stdout, child.stderr], [2, 'refused: bad-arguments\n', ''], words.join(' '));
  }
});

// Spec 60: a version-5 run whose synthesis is decided `supported-except`, with too little time left for a correction round.
const publishInPart = fx => step(fx, { now: new Date(NOW.getTime() + 241 * 60_000) });
async function decidedInPart(t, change) {
  const judged = proposal();
  judged.synthesis = { ...judged.synthesis, answer: [{ p: 'A paragraph that stays', refs: [] }, { p: 'A disputed zqpart paragraph', refs: ['c0'] }], evidence: [{ quote: 'c0' }] };
  const fx = await candidate(t, judged, 5);
  const draft = JSON.parse(readFileSync(join(fx.folder, 'candidate-1.json'), 'utf8')).entries[3].text.split('\n');
  await decide(fx, result => { result.decisions[3].decision = 'supported-except'; change(result, start => draft.findIndex(line => line.startsWith(start)) + 1); });
  return fx;
}
async function inPart(t, change) {
  const fx = await decidedInPart(t, change);
  await publishInPart(fx);
  return fx;
}

test('for a synthesis written in part withheld prints each part taken out, with its lines of the draft and its findings, and neither the rest nor nothing withheld', async t => {
  let quoted, disputed;
  const fx = await inPart(t, (result, lineOf) => {
    [quoted, disputed] = [lineOf(QUOTE), lineOf('A disputed')];
    const finding = { kind: 'synthesis', index: 1, code: 'exceeds-evidence' };
    result.findings.push({ ...finding, line: quoted, reason: 'count' }, { ...finding, line: disputed, reason: 'wider-scope', note: 'The word zqnote is disputed.' });
  });
  assert.equal(show(fx).text, ['== synthesis 1: supported-except, with these parts taken out ==',
    `${disputed} | A disputed zqpart paragraph (sources: ${FIRST})`, '   > finding: exceeds-evidence, reason wider-scope', '   > note: The word zqnote is disputed.', '',
    `${quoted - 1} | \`\`\`text`, `${quoted} | ${QUOTE}`, '   > finding: exceeds-evidence, reason count', `${quoted + 1} | \`\`\``, `${quoted + 2} | Source: ${FIRST}`, '', ''].join('\n'));
});

test('for a synthesis written in part withheld prints the ids of the entries it no longer names', async t => {
  const fx = await inPart(t, result => flag(result));
  const { text } = show(fx);
  assert.deepEqual(headings(text), ['== note 2: flagged ==', '== synthesis 1: supported-except, with these parts taken out ==']);
  assert.ok(text.endsWith('taken out ==\nentries it no longer names: 2026-01-02-further-detail\n\n'), text);
});

for (const [name, changeFindings] of [
  ['a synthesis decided supported-except is withheld when a stored finding has an unknown code', findings => [{ ...findings[0], code: 'unknown-code' }]],
  ['a synthesis decided supported-except is withheld when a stored finding is on a line with no unit', findings => [{ ...findings[0], line: 999 }]],
  ['findings stored as something other than a list withhold a synthesis decided supported-except', findings => findings[0]],
]) {
  test(name, async t => {
    const fx = await decidedInPart(t, (result, lineOf) => {
      result.findings.push({ kind: 'synthesis', index: 1, code: 'exceeds-evidence', line: lineOf('A disputed'), reason: 'wider-scope' });
    });
    const verdictPath = join(fx.folder, 'verdict.json');
    const saved = JSON.parse(readFileSync(verdictPath, 'utf8'));
    saved.result.findings = changeFindings(saved.result.findings);
    saved.resultSha256 = createHash('sha256').update(JSON.stringify(saved.result)).digest('hex');
    writeFileSync(verdictPath, JSON.stringify(saved));

    const synthesisFolder = join(fx.vault, 'synthesis');
    mkdirSync(synthesisFolder, { recursive: true });
    const before = readdirSync(synthesisFolder).sort();
    const { entries } = JSON.parse(readFileSync(join(fx.folder, 'candidate-1.json'), 'utf8'));
    const expectedNote = entries.find(entry => entry.kind === 'note' && entry.index === 1).text;
    const answer = await publishInPart(fx);
    assert.deepEqual(readdirSync(synthesisFolder).sort(), before);
    assert.deepEqual(readFileSync(join(fx.vault, PATHS.note)), Buffer.from(expectedNote));
    assert.deepEqual(answer.decisions, { supported: 3, flagged: 0, notReviewed: 0, withheld: 1, supportedExcept: 1 });
  });
}
