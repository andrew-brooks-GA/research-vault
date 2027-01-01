import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../bin/commands/gate.ts';
import { runCodexReview } from '../bin/lib/codex-review.ts';
import { runReviewerHash } from '../bin/lib/gate-ledger.ts';
import { prepareRound } from '../bin/lib/gate-round.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { claimsFixture, codeRepo, fixtureVault, gateReplyText, REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const DOC = '2026-01-01-fx-doc';
const ADDED = '2026-01-01-fx-experiment';
const SNIPPET = '2026-01-01-fx-snippet';
const SECTION = 'sec:alpha';
const ONE = 'sec:alpha/one';
const TWO = 'sec:alpha/two';
const THREE = 'sec:alpha/three';
const ALL = [SECTION, ONE, TWO, THREE];
const ROW_TEXT = '| One | One fact. |\n| Two | Two facts. |\n| Three | Three facts. |\n';
const DRAFT = `# Alpha\n<!-- evidence: ${DOC} -->\n\nAlpha text.\n\n| Label | Fact |\n| --- | --- |\n${ROW_TEXT}`;
const FILE_LINE = '<!-- evidence-file: source facts.txt -->\n';
const FAIL = { result: 'reviewed', claims: [{ claim: 'The fixture claim.', verdict: 'unsupported', evidence: [], fix: 'Narrow it.' }] };
const OUTSIDE = { line: 8, finding: `${ADDED} contradicts row One.` };
const ASKED = [SECTION, THREE];
const DEFERRED = [ONE, TWO];

function fixture(t, { text = DRAFT, name = 'draft.md', named = false, location } = {}) {
  const parent = location?.root ?? realpathSync(tmpVault('rv-deferral-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = location?.root ?? join(parent, 'repo');
  const vault = location?.vault ?? fixtureVault(join(root, 'research'));
  const draft = location?.draft ?? join(root, name);
  const ledger = join(root, '.research-vault-ledger.jsonl');
  const reply = join(root, 'reply.json');
  if (!location) {
    writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: [name] } }) + '\n');
    writeFileSync(draft, named ? text.replace('Alpha text.', FILE_LINE + 'Alpha text.') : text);
    if (named) writeFileSync(join(root, 'facts.txt'), 'A separate fact.\n');
  }
  const rows = () => readFileSync(ledger, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const command = async (verb, flags = {}, words = []) => {
    const messages = { stdout: '', stderr: '' };
    const mocks = Object.keys(messages).map(stream => t.mock.method(process[stream], 'write', chunk => {
      messages[stream] += chunk;
      return true;
    }));
    let pending;
    try { pending = run({ _: ['gate', verb, draft, ...words], vault, cwd: root, ...flags }); }
    finally { for (const mock of mocks) mock.mock.restore(); }
    return { status: await pending, ...messages };
  };
  const list = async (flags = {}) => {
    const result = await command('evidence', { changed: true, json: true, ...flags });
    assert.equal(result.status, 0, result.stderr);
    return { data: JSON.parse(result.stdout), stderr: result.stderr };
  };
  const record = (data, answers = {}, outside = [], expect = data.reviewHash) => {
    const body = JSON.parse(gateReplyText(data, answers));
    writeFileSync(reply, JSON.stringify({ ...body, outside }));
    return command('record', { reply, expect });
  };
  const edit = (from, to) => {
    const before = readFileSync(draft, 'utf8');
    assert.ok(before.includes(from), 'the fixture edit must change the draft');
    writeFileSync(draft, before.replace(from, to));
  };
  const grow = (added = ADDED) => edit(`${DOC} -->`, `${DOC} ${added} -->`);
  const logFindings = () => {
    const findings = new Set(rows().flatMap(row => (row.findings ?? []).map(({ id }) => id)));
    writeFileSync(join(root, 'GATE-LOG.md'), `# Decide\n${[...findings].join('\n')}\n`);
  };
  const parts = async (name, flags = {}) => {
    const folder = join(parent, name);
    const { data } = await list({ parts: folder, ...flags });
    assert.deepEqual(data.parts.map(({ number }) => number), [1]);
    const prompt = readFileSync(join(folder, 'part-1-prompt.md'), 'utf8');
    const round = /"round": "(r-[a-f0-9]{12})"/.exec(prompt)?.[1];
    assert.ok(round);
    const replyPath = join(folder, 'part-1-reply.md');
    const answer = (answers = {}) => ({
      round, outside: [],
      units: [...prompt.matchAll(/^unit (\S+).* (u\d+) evidence:/gm)].flatMap(([, unit, handle]) =>
        answers[unit] === null ? [] : [{ unit: handle, ...(answers[unit] ?? { result: 'no-claims', claims: [] }) }]),
    });
    return {
      data, folder, prompt, replyPath, answer,
      submit: () => command('record', { replies: folder }),
    };
  };
  const cli = (...args) => spawnSync(process.execPath, [join(REPO_ROOT, 'bin/research-vault.mjs'),
    'gate', 'evidence', draft, '--vault', vault, ...args], { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 10_000 });
  return { root, vault, draft, ledger, rows, command, list, record, edit, grow, logFindings, parts, cli };
}

async function recorded(result, verdict) {
  const { status, stdout, stderr } = await result;
  assert.equal(status, 0, stderr);
  assert.ok(stdout.startsWith(`recorded claims ${verdict} `), stdout);
  return stdout;
}

async function failedDraft(t, options) {
  const project = fixture(t, options);
  if (options?.named) {
    const parts = await project.parts('first');
    writeFileSync(parts.replyPath, JSON.stringify(parts.answer({ [THREE]: FAIL })));
    await recorded(parts.submit(), 'FAIL-as-sent');
  } else {
    const { data } = await project.list();
    await recorded(project.record(data, { [THREE]: FAIL }), 'FAIL-as-sent');
  }
  return project;
}

async function grownDraft(t, options) {
  const project = await failedDraft(t, options);
  project.grow();
  project.edit('Three facts.', 'A corrected third fact.');
  return project;
}

async function leaveOut(project) {
  const { data } = await project.list({ defer: true });
  const reply = await project.record(data);
  return reply;
}

async function refuseMerit(project, names) {
  project.logFindings();
  const { data } = await project.list();
  const before = vaultSnapshot(project.root);
  const result = await project.command('record', { expect: data.reviewHash }, ['MERIT', 'Decide']);
  assert.equal(result.status, 1, result.stdout);
  const line = /these units still have a round: (.+); nothing recorded/.exec(result.stderr)?.[1];
  assert.deepEqual(line?.split(', '), names, result.stderr);
  assert.deepEqual(vaultSnapshot(project.root), before);
}

test('deferral proof: a mixed worklist names the inherited rows separately from kept support', async t => {
  const project = await grownDraft(t);
  const { data, stderr } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ASKED);
  assert.deepEqual(data.deferred, DEFERRED);
  assert.deepEqual(data.kept ?? [], []);
  assert.match(stderr, /^gate: left out, only the list they inherit grew: sec:alpha\/one, sec:alpha\/two\. They are asked about in a later round\.$/m);
});

test('deferral proof: full support on the shortened worklist is provisional', async t => {
  const project = await grownDraft(t);
  const stdout = await recorded(leaveOut(project), 'provisional');
  assert.match(stdout, /^provisional: 2 units were left out and still need a round$/m);
  assert.equal((await project.command('status', { check: true })).status, 1);
  for (const row of project.rows()) {
    assert.ok(row.verdict === undefined || row.verdict === 'FAIL-as-sent');
    assert.equal(Object.hasOwn(row, 'covers'), false);
  }
  const row = project.rows().at(-1);
  assert.deepEqual(Object.keys(row.units), ALL);
  assert.deepEqual(row.asked, ASKED);
  assert.deepEqual(row.kept, []);
});

test('deferral proof: MERIT refuses to cover rows omitted from review', async t => {
  const project = await grownDraft(t);
  assert.equal((await leaveOut(project)).status, 0);
  await refuseMerit(project, DEFERRED);
});

test('deferral proof: the follow-up reads the deferred rows with the added entry before PASS', async t => {
  const project = await grownDraft(t);
  assert.equal((await leaveOut(project)).status, 0);
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, DEFERRED);
  assert.deepEqual(data.entries.map(({ id }) => id), [DOC, ADDED]);
  await recorded(project.record(data), 'PASS');
  assert.deepEqual(project.rows().at(-1).covers, [ONE, TWO, SECTION, THREE]);
  assert.equal((await project.command('status', { check: true })).status, 0);
});

test('a contradiction found in the follow-up fails the draft', async t => {
  const project = await grownDraft(t);
  await recorded(leaveOut(project), 'provisional');
  const { data } = await project.list();
  const contradiction = { result: 'reviewed', claims: [{
    claim: 'One fact.', verdict: 'contradicted', evidence: [{ id: ADDED, quote: 'Ran it with 7; it printed 42.' }], fix: 'Correct the fact.',
  }] };
  await recorded(project.record(data, { [ONE]: contradiction }), 'FAIL-as-sent');
  assert.equal((await project.command('status', { check: true })).status, 1);
});

test('an outside contradiction ends support for a deferred row', async t => {
  const project = await grownDraft(t);
  const { data } = await project.list({ defer: true });
  await recorded(project.record(data, {}, [OUTSIDE]), 'FAIL-as-sent');
  assert.equal(project.rows().at(-1).judged[ONE].state, 'outside');
  const next = await project.list({ defer: true });
  assert.deepEqual(next.data.changed, [ONE]);
  assert.deepEqual(next.data.deferred, [TWO]);
});

async function afterFinal(t) {
  const project = fixture(t, { text: DRAFT.replace('| Two | Two facts. |\n| Three | Three facts. |\n', '') });
  for (const pass of ['first', 'second']) {
    const { data } = await project.list();
    await recorded(project.record(data, { [SECTION]: FAIL }), 'FAIL-as-sent');
    if (pass === 'first') project.edit('Alpha text.', 'Revised alpha text.');
  }
  const { data } = await project.list({ final: true });
  await recorded(project.record(data), 'provisional');
  return project;
}

test('decision proof: a grown list needs an answer after a final round', async t => {
  const project = await afterFinal(t);
  project.grow();
  await refuseMerit(project, [SECTION, ONE]);
});

test('decision proof: leaving a row out after the final round does not answer it', async t => {
  const project = await afterFinal(t);
  project.grow();
  await recorded(leaveOut(project), 'provisional');
  await refuseMerit(project, [ONE]);
});

test('decision proof: omitting the answer after a deferred round still leaves the row unread', async t => {
  const project = await afterFinal(t);
  project.grow();
  assert.equal((await leaveOut(project)).status, 0);
  const { data } = await project.list();
  await recorded(project.record(data, { [ONE]: null }), 'provisional');
  await refuseMerit(project, [ONE]);
});

test('decision proof: an added address after the final round needs an answer', async t => {
  const project = await afterFinal(t);
  project.grow('https://example.org/fx');
  await refuseMerit(project, [SECTION, ONE]);
});

test('decision proof: no answer on the added address still leaves the row unread', async t => {
  const project = await afterFinal(t);
  project.grow('https://example.org/fx');
  const { data } = await project.list({ defer: true });
  await recorded(project.record(data, { [ONE]: null }), 'provisional');
  await refuseMerit(project, [ONE]);
});

test('decision proof: new row text after the final round needs an answer', async t => {
  const project = await afterFinal(t);
  project.edit('One fact.', 'Another fact.');
  await refuseMerit(project, [ONE]);
});

for (const [kind, verdict] of [['protected run', 'PASS'], ['legacy', 'PASS'], ['legacy', 'MERIT']]) {
  const expected = verdict === 'PASS' ? 'needs an answer' : 'can be decided';
  test(`decision proof: changed text after a ${kind} ${verdict} ${expected}`, async t => {
    const beta = 'sec:beta';
    const project = fixture(t, { text: `# Alpha\n<!-- evidence: ${DOC} -->\nAlpha text.\n\n# Beta\n<!-- evidence: ${DOC} -->\nBeta text.\n` });
    const { root, draft, vault } = project;
    if (kind === 'protected run') {
      const sha256 = createHash('sha256').update(readFileSync(draft)).digest('hex');
      teachGate.recordRunPass(root, draft, { sha256, run: 'run-abcdef012345', reviewer: runReviewerHash(), note: 'Reviewed' }, vault);
    } else {
      const { review } = prepareRound(teachGate, root, draft, vault, new Date());
      const units = Object.fromEntries(review.cut.units.map(({ id, earlier }) => [
        id, createHash('sha256').update(earlier.hashInput).digest('hex'),
      ]));
      claimsFixture(teachGate, root, draft, verdict, { fields: { format: 1, covers: undefined, units } });
    }
    assert.equal((await project.command('status', { check: true })).status, 0);

    project.edit('Alpha text.', 'Revised alpha text.');
    for (const pass of ['first', 'second']) {
      const { data } = await project.list();
      assert.deepEqual(data.changed, [SECTION]);
      await recorded(project.record(data, { [SECTION]: FAIL }), 'FAIL-as-sent');
      if (pass === 'first') project.edit('Revised alpha text.', 'Another alpha revision.');
    }
    const { data } = await project.list({ final: true });
    assert.deepEqual(data.changed, [SECTION]);
    await recorded(project.record(data), 'provisional');

    project.edit('Beta text.', 'Revised beta text.');
    if (verdict === 'MERIT') {
      project.logFindings();
      const { data } = await project.list();
      await recorded(project.command('record', { expect: data.reviewHash }, ['MERIT', 'Decide']), 'MERIT');
      return;
    }
    const before = readFileSync(project.ledger);
    try { await refuseMerit(project, [beta]); }
    finally { assert.ok(readFileSync(project.ledger).equals(before), 'MERIT changed the ledger bytes'); }
  });
}

test('decision proof: no answer on the new row text still leaves the row unread', async t => {
  const project = await afterFinal(t);
  project.edit('One fact.', 'Another fact.');
  const { data } = await project.list({ defer: true });
  await recorded(project.record(data, { [ONE]: null }), 'provisional');
  await refuseMerit(project, [ONE]);
});

test('decision proof: renaming a heading while its inherited list grows still requires an answer', async t => {
  const project = await afterFinal(t);
  project.grow();
  project.edit('# Alpha', '# Revised Alpha');
  await refuseMerit(project, ['sec:revised-alpha', 'sec:revised-alpha/one']);
});

test('decision proof: a changed entry after the final round needs an answer', async t => {
  const project = await afterFinal(t);
  appendFileSync(join(project.vault, 'sources', `${DOC}.md`), 'New evidence.\n');
  await refuseMerit(project, [SECTION, ONE]);
});

test('one ordinary answer restores eligibility for a decision after the final round', async t => {
  const project = await afterFinal(t);
  project.edit('One fact.', 'Another fact.');
  const { data } = await project.list();
  assert.deepEqual(data.changed, [ONE]);
  await recorded(project.record(data), 'provisional');
  project.logFindings();
  const followUp = await project.list();
  await recorded(project.command('record', { expect: followUp.data.reviewHash }, ['MERIT', 'Decide']), 'MERIT');
});

test('deferral asks about a row whose own text changed', async t => {
  const project = await grownDraft(t);
  project.edit('One fact.', 'Another fact.');
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, [SECTION, ONE, THREE]);
  assert.deepEqual(data.deferred, [TWO]);
});

test('deferral asks about a row under a changed enclosing heading', async t => {
  const project = await grownDraft(t);
  project.edit('# Alpha', '# ALPHA');
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ALL);
  assert.equal(Object.hasOwn(data, 'deferred'), false);
});

test('deferral asks about a row whose inherited citation was replaced', async t => {
  const project = await failedDraft(t);
  project.edit(`${DOC} -->`, `${ADDED} -->`);
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ALL);
  assert.equal(Object.hasOwn(data, 'deferred'), false);
});

test('deferral asks about rows with an added address in the inherited list', async t => {
  const project = await failedDraft(t);
  project.grow('https://example.org/fx');
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ALL);
  assert.equal(Object.hasOwn(data, 'deferred'), false);
});

test('deferral keeps earlier uncovered IDs when reconstructing the inherited list', async t => {
  const project = await grownDraft(t, { text: DRAFT.replace(DOC, `2026-01-01-missing ${DOC}`) });
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ASKED);
  assert.deepEqual(data.deferred, DEFERRED);
});

test('deferral asks about a row whose earlier entry fingerprint changed', async t => {
  const project = await grownDraft(t);
  appendFileSync(join(project.vault, 'sources', `${DOC}.md`), 'New evidence.\n');
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ALL);
  assert.equal(Object.hasOwn(data, 'deferred'), false);
});

test('deferral asks about a row supported under another installed reviewer file', async t => {
  const project = await grownDraft(t);
  const [row] = project.rows();
  writeFileSync(project.ledger, JSON.stringify({ ...row, reviewer: 'a'.repeat(64) }) + '\n');
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ALL);
  assert.equal(Object.hasOwn(data, 'deferred'), false);
});

test('deferral asks about a row with an open finding', async t => {
  const project = await failedDraft(t);
  const { data: ordinary } = await project.list();
  await recorded(project.record(ordinary, {}, [{ ...OUTSIDE, finding: `${DOC} contradicts row One.` }]), 'FAIL-as-sent');
  project.grow();
  project.edit('Three facts.', 'A corrected third fact.');
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, [SECTION, ONE, THREE]);
  assert.deepEqual(data.deferred, [TWO]);
});

test('deferral leaves a row out again when its list grows in consecutive rounds', async t => {
  const project = await grownDraft(t);
  const { data: first } = await project.list({ defer: true });
  assert.deepEqual(first.deferred, DEFERRED);
  await recorded(project.record(first, { [THREE]: FAIL }), 'FAIL-as-sent');
  project.edit(`${ADDED} -->`, `${ADDED} ${SNIPPET} -->`);
  const { data: second } = await project.list({ defer: true });
  assert.deepEqual(second.changed, ASKED);
  assert.deepEqual(second.deferred, DEFERRED);
});

test('deferral leaves out a section that inherits citations from its parent', async t => {
  const project = await grownDraft(t, { text: DRAFT + '\n## Child\n\nAn inherited fact.\n' });
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ASKED);
  assert.deepEqual(data.deferred, [ONE, TWO, 'sec:child']);
});

test('deferral applies when declared files are unchanged', async t => {
  const project = await grownDraft(t, { named: true });
  const { data } = await project.parts('with-files', { defer: true });
  assert.deepEqual(data.parts[0].units, ASKED);
  assert.deepEqual(data.deferred, DEFERRED);
});

test('deferral asks about a row when a declared file changes', async t => {
  const project = await grownDraft(t, { named: true });
  appendFileSync(join(project.root, 'facts.txt'), 'A revised fact.\n');
  const { data } = await project.parts('changed-file', { defer: true });
  assert.deepEqual(data.parts[0].units, ALL);
  assert.equal(Object.hasOwn(data, 'deferred'), false);
});

test('deferral asks about a row when another declared file is added', async t => {
  const project = await grownDraft(t, { named: true });
  writeFileSync(join(project.root, 'other.txt'), 'Another separate fact.\n');
  project.edit(FILE_LINE, FILE_LINE + '<!-- evidence-file: source other.txt -->\n');
  const { data } = await project.parts('added-file', { defer: true });
  assert.deepEqual(data.parts[0].units, ALL);
  assert.equal(Object.hasOwn(data, 'deferred'), false);
});

test('the recorder matches a deferred folder from its prompt when its only reply is malformed', async t => {
  const project = await grownDraft(t);
  const parts = await project.parts('deferred', { defer: true });
  writeFileSync(parts.replyPath, '{\n');
  const rejected = await parts.submit();
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.equal(project.rows().at(-1).event, 'claims-unusable');
  assert.equal(project.rows().at(-1).round, parts.data.reviewHash);
  const next = await project.command('next');
  assert.match(next.stdout, /gate record .* --replies '<same folder>'/);
  writeFileSync(parts.replyPath, JSON.stringify(parts.answer()));
  await recorded(parts.submit(), 'provisional');
  assert.deepEqual(project.rows().at(-1).asked, ASKED);
});

test('the recorder matches a deferred folder from its first reply when prompts are absent', async t => {
  const project = await grownDraft(t);
  const parts = await project.parts('reply-only', { defer: true });
  unlinkSync(parts.data.parts[0].path);
  writeFileSync(parts.replyPath, JSON.stringify(parts.answer()));
  await recorded(parts.submit(), 'provisional');
  assert.deepEqual(project.rows().at(-1).asked, ASKED);
});

test('Codex selects the deferred part from the saved prompt', async t => {
  const project = await grownDraft(t);
  const parts = await project.parts('codex', { defer: true });
  const report = runCodexReview(teachGate, {
    draft: project.draft, vault: project.vault, part: 1, replies: parts.folder,
  }, {
    spawn: (_command, _args, { input }) => {
      assert.match(input, /"round": .*"r-[a-f0-9]{12}"/);
      return { status: 0, stdout: [
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(parts.answer()) } },
        { type: 'turn.completed' },
      ].map(item => JSON.stringify(item)).join('\n') };
    },
  });
  assert.deepEqual(report.units, ASKED);
  assert.deepEqual(JSON.parse(readFileSync(parts.replyPath, 'utf8')), parts.answer());
});

test('a whole reply with a deferred hash matches its worklist', async t => {
  const project = await grownDraft(t);
  const { data } = await project.list({ defer: true });
  await recorded(project.record(data), 'provisional');
  assert.deepEqual(project.rows().at(-1).asked, ASKED);
});

test('a whole reply with an unknown hash is refused without changing the fixture', async t => {
  const project = await grownDraft(t);
  const { data } = await project.list({ defer: true });
  const reply = join(project.root, 'reply.json');
  writeFileSync(reply, gateReplyText(data));
  const before = vaultSnapshot(project.root);
  const refusal = await project.command('record', { reply, expect: 'f'.repeat(64) });
  assert.equal(refusal.status, 1, refusal.stderr);
  assert.match(refusal.stderr, /review hash of no round/);
  assert.deepEqual(vaultSnapshot(project.root), before);
});

test('when the failing section disappears and nothing grows, kept units are asked again', async t => {
  const removed = `\n# Removed\n<!-- evidence: ${DOC} -->\n\nAnother claim.\n`;
  const project = fixture(t, { text: DRAFT + removed });
  const { data } = await project.list();
  await recorded(project.record(data, { 'sec:removed': FAIL }), 'FAIL-as-sent');
  project.edit(removed, '');
  const { data: ordinary } = await project.list();
  const { data: defer } = await project.list({ defer: true });
  assert.deepEqual(ordinary.changed, ALL);
  assert.deepEqual(defer.changed, ALL);
  assert.equal(defer.reviewHash, ordinary.reviewHash);
  assert.equal(Object.hasOwn(defer, 'deferred'), false);
});

test('gate next reports when deferral would leave rows out', async t => {
  const project = await grownDraft(t);
  const { stdout } = await project.command('next');
  assert.match(stdout, /^reason: 2 supported units only gained citations in the list they inherit\. --defer leaves them for a later round, which pays when more failing rounds are likely\.$/m);
});

test('the command line parser accepts --changed --defer', async t => {
  const project = await grownDraft(t);
  const output = project.cli('--changed', '--defer', '--json');
  assert.equal(output.status, 0, output.stderr);
  assert.deepEqual(JSON.parse(output.stdout).deferred, DEFERRED);
});

for (const [label, flags] of [
  ['without --changed', []],
  ['with --final', ['--changed', '--final']],
  ['with --packet', ['--changed', '--packet', 'packet', '--run', 'run-abcdef']],
]) {
  test(`the command line refuses --defer ${label} without writing anything`, t => {
    const project = fixture(t);
    const before = vaultSnapshot(project.root);
    const output = project.cli('--defer', ...flags);
    assert.equal(output.status, 2, output.stderr);
    assert.match(output.stderr, /^usage: research-vault gate evidence /m);
    assert.deepEqual(vaultSnapshot(project.root), before);
  });
}

test('deferral leaves the code review worklist intact', async t => {
  const repo = codeRepo();
  const project = fixture(t, { location: { ...repo, draft: join(repo.root, 'src', 'a.lua') } });
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ['sym:f']);
  assert.equal(Object.hasOwn(data, 'deferred'), false);
});

test('deferral leaves the page review worklist intact', async t => {
  const project = fixture(t, { name: 'draft.html', text: `<section data-block="note">A page claim, see ${DOC}.</section>\n` });
  const { data } = await project.list({ defer: true });
  assert.deepEqual(data.changed, ['note', 'rest']);
  assert.equal(Object.hasOwn(data, 'deferred'), false);
});

test('the ordinary review hash stays compatible with a849d78 before and after growth', async t => {
  const project = await failedDraft(t);
  const { data: before } = await project.list();
  project.grow();
  const { data: after } = await project.list();
  assert.deepEqual([before.reviewHash, after.reviewHash], [
    'f3785e67cf326fff130c6c98667a106367ed122e30e2b5ac070bd87914d48766',
    'cfe318dcc6b2c36ba96804e716c12ecd9aada9b36d3ca5cbe6632934477842a7',
  ]);
});
