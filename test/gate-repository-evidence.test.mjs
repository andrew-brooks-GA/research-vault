import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { run } from '../bin/commands/gate.ts';
import { runCodexReview } from '../bin/lib/codex-review.ts';
import { createGate } from '../bin/lib/gate.ts';
import { markdownProvider } from '../bin/lib/gate-markdown.ts';
import { LEDGER_FILENAME } from '../bin/lib/gate-ledger.ts';
import { planRound, prepareRound, roundAttempts } from '../bin/lib/gate-round.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { claimsFixture, fixtureVault, REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const evidenceLine = '<!-- evidence-file: source facts.md -->\n';
const facts = 'The fixture switch is on.\n';
const draftText = (line = evidenceLine) => `# Alpha\n\n${line}First section.\n\n# Beta\n\nSecond section.\n`;
const units = ['sec:alpha', 'sec:beta'];
const REVIEW_LIST_LIMIT = 16_777_216;

function setup(t, text = draftText()) {
  const parent = realpathSync(tmpVault('rv-repo-evidence-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  const vault = fixtureVault(join(root, 'vault'));
  const draft = join(root, 'draft.md');
  const file = join(root, 'facts.md');
  const ledger = join(root, LEDGER_FILENAME);
  const outside = join(parent, 'outside.txt');
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"vault","gates":{"globs":["draft.md"]}}\n');
  writeFileSync(file, facts);
  writeFileSync(draft, text);
  writeFileSync(outside, 'Outside file.\n');
  const command = async (verb, flags = {}, argument = []) => {
    let stdout = '', stderr = '';
    const out = t.mock.method(process.stdout, 'write', text => { stdout += text; return true; });
    const err = t.mock.method(process.stderr, 'write', text => { stderr += text; return true; });
    let pending;
    try { pending = run({ _: ['gate', verb, ...(verb === 'staged' ? [] : [draft, ...argument])], cwd: root, vault, ...flags }); }
    finally { out.mock.restore(); err.mock.restore(); }
    return { status: await pending, stdout, stderr };
  };
  const status = () => teachGate.gateStatus(root, draft, { vaultPath: vault });
  const round = () => {
    const prepared = prepareRound(teachGate, root, draft, vault, new Date());
    return planRound(prepared, { attempt: 1 + roundAttempts(prepared.rows), changed: true });
  };
  const submit = (planned, answer = {}) => {
    const reply = join(parent, 'reply.json');
    writeFileSync(reply, JSON.stringify({
      round: planned.reply.code, outside: [],
      units: planned.reply.units.map(({ handle }) => ({ unit: handle, result: 'no-claims', claims: [] })),
      ...answer,
    }));
    return command('record', { reply, expect: planned.reviewHash });
  };
  const pass = async () => {
    const recorded = await submit(round());
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.equal(status().verdict, 'PASS');
  };
  const git = (...args) => execFileSync('git', args, {
    cwd: root, env: testEnv(), encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const baseline = () => {
    git('init', '-q');
    git('add', '--', 'draft.md', 'facts.md');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Approved draft');
  };
  return { parent, root, vault, draft, file, ledger, command, status, round, submit, pass, git, baseline };
}

for (const [change, update] of [
  ['changed', ({ file }) => writeFileSync(file, 'The fixture switch is off.\n')],
  ['removed', ({ file }) => rmSync(file)],
  ['added', ({ draft, root }) => {
    writeFileSync(join(root, 'other.md'), 'Other facts.\n');
    writeFileSync(draft, draftText(evidenceLine + '<!-- evidence-file: source other.md -->\n'));
  }],
  ['retyped', ({ draft }) => writeFileSync(draft, draftText(evidenceLine.replace('source', 'experiment')))],
]) {
  test(`a ${change} repository evidence file ends PASS for every unit`, async t => {
    const fixture = setup(t);
    await fixture.pass();
    update(fixture);
    const before = vaultSnapshot(fixture.parent);
    const status = fixture.status();
    assert.equal(status.verdict, null);
    assert.deepEqual(status.units, units);
    assert.deepEqual(vaultSnapshot(fixture.parent), before);
  });
}

test('reading two repository evidence files finds workspaces once for the draft', t => {
  const text = draftText(evidenceLine + '<!-- evidence-file: snippet other.md -->\n');
  const { root, draft, vault } = setup(t, text);
  writeFileSync(join(root, 'other.md'), 'Other facts.\n');
  const find = t.mock.fn(() => []);
  const gate = createGate({
    providers: [markdownProvider],
    acceptsLegacyWholePass: () => false,
    logFolder: () => null,
    files: { workspace: { find, globs: [] } },
    dependencies: { pageDeps: () => [], referencedImages: () => [], referencedScripts: () => [] },
  });
  const { evidenceFiles } = gate.draftCut(text, draft, null, vault);
  assert.deepEqual(evidenceFiles.files.map(file => file.path), ['facts.md', 'other.md']);
  assert.deepEqual(find.mock.calls.map(call => call.arguments), [[root, vault]]);
});

test('status explains an ended PASS after the repository file changes', async t => {
  const fixture = setup(t);
  await fixture.pass();
  writeFileSync(fixture.file, 'The fixture switch is off.\n');
  const before = vaultSnapshot(fixture.parent);
  const { status, stdout, stderr } = await fixture.command('status', { check: true });
  assert.equal(status, 1);
  assert.equal(stderr, '');
  assert.match(stdout, /^draft\.md: none \(a repository file that the draft names may have changed since its approval\) @ /);
  assert.deepEqual(vaultSnapshot(fixture.parent), before);
});

test('a changed repository evidence file ends kept support', async t => {
  const fixture = setup(t);
  const planned = fixture.round();
  const [alpha, beta] = planned.reply.units;
  const recorded = await fixture.submit(planned, { units: [
    { unit: alpha.handle, result: 'no-claims', claims: [] },
    { unit: beta.handle, result: 'reviewed', claims: [
      { claim: 'A fixture claim', verdict: 'unsupported', evidence: [], fix: 'Supply support.' },
    ] },
  ] });
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual([...fixture.round().kept.keys()], ['sec:alpha']);
  writeFileSync(fixture.file, 'The fixture switch is off.\n');
  const changed = fixture.round();
  assert.deepEqual([...changed.kept.keys()], []);
  assert.deepEqual(changed.asked, units);
});

test('a changed repository evidence file ends a MERIT', async t => {
  const fixture = setup(t);
  writeFileSync(join(fixture.root, 'GATE-LOG.md'), '## Fixture decision\n');
  const recorded = await fixture.command('record', { manual: true }, ['MERIT', 'Fixture decision']);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.match(fixture.status().verdict, /^MERIT\b/);
  writeFileSync(fixture.file, 'The fixture switch is off.\n');
  assert.equal(fixture.status().verdict, null);
  assert.deepEqual(fixture.status().units, units);
});

test('a draft without repository evidence keeps its b46be7a unit hash', t => {
  const { root, draft } = setup(t, '# Alpha\n\nFirst section.\n');
  assert.deepEqual(teachGate.draftState(root, draft).units, {
    'sec:alpha': 'fac285ee82fc3e4357fd398454d8472856a20e9ba272ac402cda99706b17b236',
  });
});

test('a legacy claims row gives no verdict to a draft naming repository evidence', t => {
  const { root, draft, parent, status } = setup(t);
  claimsFixture(teachGate, root, draft, 'PASS', { fields: { format: 1 } });
  const before = vaultSnapshot(parent);
  assert.equal(status().verdict, null);
  assert.deepEqual(status().units, units);
  assert.deepEqual(vaultSnapshot(parent), before);
});

for (const [scenario, take, expected] of [
  ['a staged file alone', ({ file, git }) => {
    writeFileSync(file, 'The fixture switch is off.\n');
    git('add', '--', 'facts.md');
  }, 'a repository file that the draft names may have changed since its approval'],
  ['a staged deletion', ({ git }) => git('rm', '-q', '--', 'facts.md'), 'evidence-file: facts.md: does not exist'],
  ['a differing working copy', ({ file, git }) => {
    writeFileSync(file, 'The staged switch is off.\n');
    git('add', '--', 'facts.md');
    writeFileSync(file, 'The working switch is disconnected.\n');
  }, 'facts.md: staged and working copies differ'],
]) {
  test(`gate staged checks the draft for ${scenario} of repository evidence`, async t => {
    const fixture = setup(t);
    await fixture.pass();
    fixture.baseline();
    take(fixture);
    const before = vaultSnapshot(fixture.parent);
    const result = await fixture.command('staged', { check: true });
    assert.deepEqual(result, { status: 1, stdout: `draft.md: none (${expected})\n`, stderr: '' });
    assert.deepEqual(vaultSnapshot(fixture.parent), before);
  });
}

function linkedEvidence(t) {
  const fixture = setup(t, draftText(evidenceLine.replace('facts.md', 'cur/facts.md')));
  for (const [folder, evidence] of [['first', facts], ['second', 'Other facts.\n']]) {
    mkdirSync(join(fixture.root, folder));
    writeFileSync(join(fixture.root, folder, 'facts.md'), evidence);
  }
  const link = join(fixture.root, 'cur');
  const pointTo = folder => {
    rmSync(link, { force: true });
    symlinkSync(folder, link, 'dir');
  };
  pointTo('first');
  fixture.baseline();
  fixture.git('add', '--', 'cur', 'first', 'second');
  fixture.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Track evidence folders and link');
  const evidenceSnapshot = () => ['first', 'second'].map(folder => vaultSnapshot(join(fixture.root, folder)));
  return { ...fixture, pointTo, evidenceSnapshot };
}

test('gate staged selects a draft when only its evidence folder link is staged', async t => {
  const fixture = linkedEvidence(t);
  await fixture.pass();
  fixture.pointTo('second');
  fixture.git('add', '--', 'cur');
  const before = fixture.evidenceSnapshot();
  const result = await fixture.command('staged', { check: true });
  assert.deepEqual(result, { status: 1, stdout: 'draft.md: none (a repository file that the draft names may have changed since its approval)\n', stderr: '' });
  assert.deepEqual(fixture.evidenceSnapshot(), before);
});

test('gate staged selects a draft when its evidence folder link is removed', async t => {
  const fixture = linkedEvidence(t);
  await fixture.pass();
  fixture.git('rm', '-q', '--', 'cur');
  const result = await fixture.command('staged', { check: true });
  assert.deepEqual(result, { status: 1, stdout: 'draft.md: none (evidence-file: cur/facts.md: does not exist)\n', stderr: '' });
});

// cur leads to the folder through a second link, either as its whole target or as a part of it.
for (const [description, target, behind, first, second] of [
  ['a link behind its evidence link', 'mid', 'mid', 'first', 'second'],
  ['a folder link inside the target of its evidence link', 'mid/inner', 'mid', 'outer-first', 'outer-second'],
]) {
  const changed = async (t) => {
    const fixture = linkedEvidence(t);
    const lead = folder => {
      rmSync(join(fixture.root, behind), { force: true });
      symlinkSync(folder, join(fixture.root, behind), 'dir');
    };
    for (const [outer, inner] of [['outer-first', '../first'], ['outer-second', '../second']]) {
      mkdirSync(join(fixture.root, outer));
      symlinkSync(inner, join(fixture.root, outer, 'inner'), 'dir');
    }
    lead(first);
    fixture.pointTo(target);
    fixture.git('add', '--', 'cur', 'mid', 'outer-first', 'outer-second');
    fixture.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Lead through a second link');
    return { ...fixture, lead };
  };

  test(`gate staged selects a draft when only ${description} is staged`, async t => {
    const fixture = await changed(t);
    await fixture.pass();
    fixture.lead(second);
    fixture.git('add', '--', behind);
    const result = await fixture.command('staged', { check: true });
    assert.deepEqual(result, { status: 1, stdout: 'draft.md: none (a repository file that the draft names may have changed since its approval)\n', stderr: '' });
  });

  test(`gate staged refuses a draft when ${description} differs from the index`, async t => {
    const fixture = await changed(t);
    fixture.lead(second);
    fixture.git('add', '--', behind);
    fixture.lead(first);
    writeFileSync(fixture.draft, readFileSync(fixture.draft, 'utf8').replace('First section.', 'An updated section.'));
    fixture.git('add', '--', 'draft.md');
    await fixture.pass();
    const result = await fixture.command('staged', { check: true });
    assert.deepEqual(result, { status: 1, stdout: `draft.md: none (${behind}: staged and working copies differ)\n`, stderr: '' });
  });
}

test('gate staged refuses a draft when its evidence folder link differs from the index', async t => {
  const fixture = linkedEvidence(t);
  fixture.pointTo('second');
  fixture.git('add', '--', 'cur');
  fixture.pointTo('first');
  writeFileSync(fixture.draft, readFileSync(fixture.draft, 'utf8').replace('First section.', 'An updated section.'));
  fixture.git('add', '--', 'draft.md');
  await fixture.pass();
  const before = fixture.evidenceSnapshot();
  const result = await fixture.command('staged', { check: true });
  assert.deepEqual(result, { status: 1, stdout: 'draft.md: none (cur: staged and working copies differ)\n', stderr: '' });
  assert.deepEqual(fixture.evidenceSnapshot(), before);
});

test('gate staged passes a draft with an unchanged evidence folder link', async t => {
  const fixture = linkedEvidence(t);
  writeFileSync(fixture.draft, readFileSync(fixture.draft, 'utf8').replace('First section.', 'An updated section.'));
  fixture.git('add', '--', 'draft.md');
  await fixture.pass();
  const result = await fixture.command('staged', { check: true });
  assert.deepEqual(result, { status: 0, stdout: 'draft.md: PASS\n', stderr: '' });
});

for (const [description, ignore] of [['ignored', true], ['untracked', false]]) {
  test(`gate staged allows an ${description} repository evidence file`, async t => {
    const fixture = setup(t);
    fixture.git('init', '-q');
    if (ignore) writeFileSync(join(fixture.root, '.gitignore'), 'facts.md\n');
    fixture.git('add', '--', 'draft.md');
    await fixture.pass();
    const result = await fixture.command('staged', { check: true });
    assert.deepEqual(result, { status: 0, stdout: 'draft.md: PASS\n', stderr: '' });
  });
}

for (const verb of ['evidence', 'next', 'record']) {
  test(`gate ${verb} refuses an unknown extra id on a repository evidence draft`, async t => {
    const fixture = setup(t);
    const id = '2026-01-01-missing';
    const message = `--extra ${id}: no entry of the vault has this id; name a repository file on an evidence-file line of the draft`;
    const folder = join(fixture.parent, 'parts');
    const reply = join(fixture.parent, 'reply.json');
    writeFileSync(reply, '{}');
    const expect = fixture.round().reviewHash;
    const before = vaultSnapshot(fixture.parent);
    const result = await fixture.command(verb, {
      extra: id, ...(verb === 'evidence' && { changed: true, parts: folder }),
      ...(verb === 'record' && { reply, expect }),
    });
    assert.equal(result.status, 1);
    assert.ok((result.stdout + result.stderr).includes(message), JSON.stringify(result));
    if (verb === 'next') assert.match(result.stdout, /^next: fix-citations/m);
    else assert.equal(result.stdout, '');
    assert.deepEqual(vaultSnapshot(fixture.parent), before);
  });
}

test('the ledger withholds the claim and fix of a finding from a repository evidence reply', async t => {
  const fixture = setup(t);
  const planned = fixture.round();
  const [alpha, beta] = planned.reply.units;
  const recorded = await fixture.submit(planned, { units: [
    { unit: alpha.handle, result: 'reviewed', claims: [
      { claim: 'The customer-name at line 3 comes from repository-file-1.', verdict: 'unsupported',
        evidence: [], fix: 'Remove customer-name from facts.md.' },
    ] },
    { unit: beta.handle, result: 'no-claims', claims: [] },
  ] });
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.match(recorded.stdout, /customer-name/);
  const saved = readFileSync(fixture.ledger, 'utf8');
  assert.doesNotMatch(saved, /customer-name|facts\.md/);
  const { findings } = JSON.parse(saved);
  assert.equal(findings[0].claim, 'words not kept, see the reply; it names line 3, repository-file-1');
  assert.equal(findings[0].fix, '');
});

function partAnswer(prompt, answers = {}, outside = []) {
  const round = /^  "round": "(r-[a-f0-9]{12})",$/m.exec(prompt)?.[1];
  assert.ok(round);
  const units = [...prompt.matchAll(/^unit (\S+)(?: [^\n]+)? (u\d+) evidence:/gm)].map(([, name, unit]) => ({
    unit, ...(answers[name] ?? { result: 'no-claims', claims: [] }),
  }));
  assert.ok(units.length);
  return { round, units, outside };
}

async function makeParts(fixture, folder, flags = {}) {
  const made = await fixture.command('evidence', { parts: folder, json: true, ...flags });
  assert.equal(made.status, 0, made.stderr);
  const { parts } = JSON.parse(made.stdout);
  assert.equal(parts.length, 1);
  const prompt = readFileSync(join(folder, 'part-1-prompt.md'), 'utf8');
  return {
    prompt,
    answer: (answers, outside) => writeFileSync(join(folder, 'part-1-reply.md'), JSON.stringify(partAnswer(prompt, answers, outside))),
    record: () => fixture.command('record', { replies: folder }),
  };
}

async function reviewCopyFixture(t) {
  const fixture = setup(t);
  const folder = join(fixture.parent, 'parts');
  const review = await makeParts(fixture, folder, { changed: true });
  const copy = join(folder, 'review-copy');
  return {
    ...fixture, ...review, folder, copy,
    list: join(folder, 'review-copy.json'),
    entry: join(copy, 'sources', 'repository-file-1.md'),
    reply: join(folder, 'part-1-reply.md'),
  };
}

function partsSnapshot(folder) {
  return Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    const name = relative(folder, path).split(sep).join('/');
    const value = entry.isSymbolicLink() ? { target: readlinkSync(path) } : entry.isDirectory() ? null : readFileSync(path);
    return [name, value];
  }));
}

function promptAndReply({ folder, reply }) {
  return {
    'part-1-prompt.md': readFileSync(join(folder, 'part-1-prompt.md')),
    'part-1-reply.md': readFileSync(reply),
  };
}

test('the review copy list gives the SHA-256 of each copied file', async t => {
  const fixture = await reviewCopyFixture(t);
  const expected = Object.fromEntries(Object.entries(partsSnapshot(fixture.copy))
    .filter(([, bytes]) => bytes !== null)
    .map(([name, bytes]) => [name, createHash('sha256').update(bytes).digest('hex')]));
  assert.deepEqual(JSON.parse(readFileSync(fixture.list, 'utf8')), expected);
});

test('a recorded failure removes the review copy and leaves prompts and replies', async t => {
  const fixture = await reviewCopyFixture(t);
  fixture.answer({ 'sec:alpha': { result: 'reviewed', claims: [{
    claim: 'The switch is off.', verdict: 'unsupported', evidence: [], fix: 'Read the switch setting.',
  }] } });
  const before = promptAndReply(fixture);
  const result = await fixture.record();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^recorded claims FAIL-as-sent /);
  assert.deepEqual(partsSnapshot(fixture.folder), before);
});

test('an unusable part keeps the review copy until the corrected part is recorded', async t => {
  const fixture = await reviewCopyFixture(t);
  writeFileSync(fixture.reply, '{\n');
  const original = partsSnapshot(fixture.folder);
  const unusable = await fixture.record();
  assert.equal(unusable.status, 1);
  assert.equal(JSON.parse(readFileSync(fixture.ledger, 'utf8')).event, 'claims-unusable');
  assert.deepEqual(partsSnapshot(fixture.folder), original);

  fixture.answer();
  const before = promptAndReply(fixture);
  const corrected = await fixture.record();
  assert.equal(corrected.status, 0, corrected.stderr);
  assert.match(corrected.stdout, /^recorded claims PASS /);
  assert.deepEqual(partsSnapshot(fixture.folder), before);
});

test('a provisional part recording removes the review copy', async t => {
  const fixture = await reviewCopyFixture(t);
  const answer = partAnswer(fixture.prompt);
  answer.units.pop();
  writeFileSync(fixture.reply, JSON.stringify(answer));
  const before = promptAndReply(fixture);
  const result = await fixture.record();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(readFileSync(fixture.ledger, 'utf8')).event, 'claims-provisional');
  assert.deepEqual(partsSnapshot(fixture.folder), before);
});

function outsideCopy(fixture, path, type = 'file') {
  const outside = join(fixture.parent, 'outside-copy');
  renameSync(path, outside);
  symlinkSync(outside, path, type);
}

for (const [label, change, reason] of [
  ['an added file', ({ copy }) => writeFileSync(join(copy, 'sources', 'zz-added.md'), 'Added.\n'),
    'review-copy/sources/zz-added.md: is not in the list'],
  ['a changed file', ({ entry }) => writeFileSync(entry, 'Changed.\n'),
    'review-copy/sources/repository-file-1.md: differs from the listed SHA-256'],
  ['a link to an outside file', fixture => outsideCopy(fixture, fixture.entry),
    'review-copy/sources/repository-file-1.md: must be a regular file'],
  ['a link to an outside entry folder', fixture => outsideCopy(fixture, join(fixture.copy, 'sources'), 'dir'),
    'review-copy/sources: must be a real directory'],
  ['a link in place of the whole copy', fixture => outsideCopy(fixture, fixture.copy, 'dir'),
    'review-copy: must be a real directory'],
  ['no list', ({ list }) => rmSync(list, { force: true }),
    'review-copy has no list'],
  ['a link in place of the list', fixture => outsideCopy(fixture, fixture.list),
    'review-copy.json: must be a regular file'],
  ['an oversized list', ({ list }) => writeFileSync(list, ' '.repeat(REVIEW_LIST_LIMIT) + '{}'),
    'review-copy.json: must be a regular file of at most 16777216 bytes'],
]) {
  test(`the review copy stays when there is ${label}`, async t => {
    const fixture = await reviewCopyFixture(t);
    fixture.answer();
    const outside = join(fixture.parent, 'outside-copy');
    change(fixture);
    const snapshot = () => [
      partsSnapshot(fixture.folder),
      existsSync(outside) ? (statSync(outside).isDirectory() ? partsSnapshot(outside) : readFileSync(outside)) : undefined,
    ];
    const before = snapshot();
    const result = await fixture.record();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(fixture.ledger, 'utf8')).verdict, 'PASS');
    assert.deepEqual(snapshot(), before);
    assert.ok(result.stdout.split('\n').some(line => line.startsWith(`review copy kept: ${reason}`)), result.stdout);
  });
}

test('a review copy list entry outside the copy does not remove the reply', async t => {
  const fixture = await reviewCopyFixture(t);
  fixture.answer();
  const before = promptAndReply(fixture);
  const hashes = JSON.parse(readFileSync(fixture.list, 'utf8'));
  hashes['../part-1-reply.md'] = createHash('sha256').update(before['part-1-reply.md']).digest('hex');
  writeFileSync(fixture.list, JSON.stringify(hashes));
  const result = await fixture.record();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(partsSnapshot(fixture.folder), before);
});

test('an already recorded part clears the leftover review copy list', async t => {
  const fixture = await reviewCopyFixture(t);
  fixture.answer();
  const before = promptAndReply(fixture);
  const list = readFileSync(fixture.list);
  const first = await fixture.record();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(partsSnapshot(fixture.folder), before);
  const ledger = readFileSync(fixture.ledger);
  writeFileSync(fixture.list, list);
  const repeated = await fixture.record();
  assert.deepEqual(repeated, { status: 0, stdout: 'already recorded\n', stderr: '' });
  assert.deepEqual(readFileSync(fixture.ledger), ledger);
  assert.deepEqual(partsSnapshot(fixture.folder), before);
});

test('a file added during removal keeps its review copy folder and list', async t => {
  const fixture = await reviewCopyFixture(t);
  fixture.answer();
  const before = promptAndReply(fixture);
  const list = readFileSync(fixture.list);
  const sources = join(fixture.copy, 'sources');
  const added = join(sources, 'late.md');
  const rmdir = fs.rmdirSync;
  const mock = t.mock.method(fs, 'rmdirSync', path => {
    if (path === sources) writeFileSync(added, 'Added during removal.\n');
    rmdir(path);
  });
  syncBuiltinESMExports();
  let result;
  try { result = await fixture.record(); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(readFileSync(fixture.ledger, 'utf8')).verdict, 'PASS');
  assert.match(result.stdout, /^review copy kept: review-copy\/sources:/m);
  assert.deepEqual(promptAndReply(fixture), before);
  assert.deepEqual(readFileSync(fixture.list), list);
  assert.deepEqual(partsSnapshot(sources), { 'late.md': Buffer.from('Added during removal.\n') });
});

test('the parts prompt uses a private copy holding every vault entry', async t => {
  const fixture = setup(t);
  const folder = join(fixture.parent, 'parts');
  const { prompt } = await makeParts(fixture, folder, { changed: true });
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  const copy = join(folder, 'review-copy');
  assert.ok(prompt.includes(`\nVault: ${copy}\n`));
  for (const [path, bytes] of Object.entries(vaultSnapshot(fixture.vault))) {
    if (bytes !== null) assert.deepEqual(readFileSync(join(copy, path.slice(fixture.vault.length + 1))), bytes);
  }
  const entry = readFileSync(join(copy, 'sources', 'repository-file-1.md'), 'utf8');
  assert.match(entry, /^repository_path: facts\.md$/m);
  assert.match(entry, /content_hash: .*sha256:[0-9a-f]{64}/);
  assert.match(entry, /method: refetched-source/);
  assert.match(entry, /notes: read from this file of the repository when this copy was made/);
  assert.match(prompt, /repository-file-1 \[source, active\]/);
  assert.ok(prompt.includes('- Each "repository-file-<n>" entry holds the n-th file that the draft names on an "evidence-file:" line. Such a line only cites the file and makes no claim of its own.'));
});

test('backticks in a repository experiment stay inside its Result fence', async t => {
  const fixture = setup(t, draftText(evidenceLine.replace('source', 'experiment')));
  const folder = join(fixture.parent, 'parts');
  writeFileSync(fixture.file, '````\nThe fixture switch is on.\n````\n');
  await makeParts(fixture, folder, { changed: true });
  const entry = readFileSync(join(folder, 'review-copy', 'experiments', 'repository-file-1.md'), 'utf8');
  assert.ok(entry.endsWith('## Result\n\n`````\n````\nThe fixture switch is on.\n````\n\n`````\n'));
  assert.doesNotMatch(entry, /^(provider|date_run|outcome):/m);
});

test('a failed review copy removes its parts folder', async t => {
  const fixture = setup(t);
  const parts = join(fixture.parent, 'parts');
  const before = vaultSnapshot(fixture.parent);
  const mock = t.mock.method(fs, 'copyFileSync', () => { throw new Error('fixture copy failure'); });
  syncBuiltinESMExports();
  let result;
  try { result = await fixture.command('evidence', { changed: true, parts }); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /writing prompts .* failed: fixture copy failure/);
  assert.deepEqual(vaultSnapshot(fixture.parent), before);
});

for (const [place, message] of [
  ['root', 'the directory must be outside the repository, since it holds a copy of its files'],
  ['vault', 'the directory must be outside the vault'],
]) {
  test(`gate evidence refuses a parts folder inside the ${place === 'root' ? 'repository' : place}`, async t => {
    const fixture = setup(t);
    const before = vaultSnapshot(fixture.parent);
    const result = await fixture.command('evidence', { changed: true, parts: join(fixture[place], 'parts') });
    assert.deepEqual(result, { status: 1, stdout: '', stderr: `gate: --parts: ${message}\n` });
    assert.deepEqual(vaultSnapshot(fixture.parent), before);
  });
}

test('gate evidence refuses a parts folder inside the Git top above the binding', async t => {
  const fixture = setup(t);
  fixture.git('-C', fixture.parent, 'init', '-q');
  const before = vaultSnapshot(fixture.parent);
  const result = await fixture.command('evidence', { parts: '../parts' });
  assert.deepEqual(result, { status: 1, stdout: '',
    stderr: 'gate: --parts: the directory must be outside the repository, since it holds a copy of its files\n' });
  assert.deepEqual(vaultSnapshot(fixture.parent), before);
});

test('gate next includes a parts folder in its review command for repository evidence', async t => {
  const fixture = setup(t);
  const before = vaultSnapshot(fixture.parent);
  const result = await fixture.command('next');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^next: review/m);
  assert.match(result.stdout, /gate evidence .*--changed --parts '<new folder>'/);
  assert.deepEqual(vaultSnapshot(fixture.parent), before);
});

for (const [description, flags] of [
  ['plain output', {}],
  ['JSON', { json: true }],
]) {
  test(`gate evidence refuses ${description} without parts on a repository evidence draft`, async t => {
    const fixture = setup(t);
    const before = vaultSnapshot(fixture.parent);
    const result = await fixture.command('evidence', flags);
    assert.deepEqual(result, { status: 1, stdout: '', stderr: "gate: this draft names files of its repository; add --parts '<new folder>'\n" });
    assert.deepEqual(vaultSnapshot(fixture.parent), before);
  });
}

test('gate evidence refuses a missing repository evidence file without a list or folder', async t => {
  const fixture = setup(t);
  rmSync(fixture.file);
  const before = vaultSnapshot(fixture.parent);
  const result = await fixture.command('evidence', { changed: true, parts: join(fixture.parent, 'parts') });
  assert.deepEqual(result, { status: 1, stdout: '', stderr: 'gate: evidence-file: facts.md: does not exist\n' });
  assert.deepEqual(vaultSnapshot(fixture.parent), before);
});

test('a headingless repository evidence draft reaches PASS with a part reply', async t => {
  const fixture = setup(t, evidenceLine + 'The fixture switch is on.\n');
  const review = await makeParts(fixture, join(fixture.parent, 'parts'));
  review.answer({ all: { result: 'reviewed', claims: [{
    claim: 'The fixture switch is on.', verdict: 'supported',
    evidence: [{ id: 'repository-file-1', quote: 'The fixture switch is on.' }],
  }] } });
  const result = await review.record();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fixture.status().verdict, 'PASS');
});

test('a unit with evidence none can rest a claim on a repository entry', async t => {
  const fixture = setup(t, draftText('<!-- evidence:none -->\n' + evidenceLine));
  const review = await makeParts(fixture, join(fixture.parent, 'parts'), { changed: true });
  assert.match(review.prompt, /^unit sec:alpha .* evidence:repository-file-1$/m);
  assert.doesNotMatch(review.prompt, /may be "reviewed" when every claim rests/);
  review.answer({ 'sec:alpha': { result: 'reviewed', claims: [{
    claim: 'The fixture switch is on.', verdict: 'supported',
    evidence: [{ id: 'repository-file-1', quote: 'The fixture switch is on.' }],
  }] } });
  const result = await review.record();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fixture.status().verdict, 'PASS');
});

test('parts without changed can review every unit again after PASS', async t => {
  const fixture = setup(t);
  await fixture.pass();
  const review = await makeParts(fixture, join(fixture.parent, 'parts'));
  const answer = partAnswer(review.prompt);
  assert.deepEqual(answer.units.map(({ unit }) => unit), ['u1', 'u2']);
  review.answer();
  const result = await review.record();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fixture.status().verdict, 'PASS');
  const rows = readFileSync(fixture.ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(({ asked }) => asked), [units, units]);
});

test('recording a part after a repository file changes leaves no row', async t => {
  const fixture = setup(t);
  const review = await makeParts(fixture, join(fixture.parent, 'parts'), { changed: true });
  review.answer();
  writeFileSync(fixture.file, 'The fixture switch is off.\n');
  const before = vaultSnapshot(fixture.parent);
  const result = await review.record();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /part-1-reply\.md: the reply names a different part or round; nothing recorded/);
  assert.deepEqual(vaultSnapshot(fixture.parent), before);
});

async function outsideFinding(fixture) {
  const review = await makeParts(fixture, join(fixture.parent, 'first'), { changed: true });
  review.answer({}, [{ line: 8, finding: 'Line 8 and line 3 disagree with PrivateName at facts.md in repository-file-1.' }]);
  const result = await review.record();
  assert.equal(result.status, 0, result.stderr);
  const row = JSON.parse(readFileSync(fixture.ledger, 'utf8'));
  return { result, finding: row.findings[0] };
}

test('the ledger withholds the words and path in an outside finding', async t => {
  const fixture = setup(t);
  const { result, finding } = await outsideFinding(fixture);
  assert.match(result.stdout, /PrivateName at facts\.md/);
  assert.doesNotMatch(readFileSync(fixture.ledger, 'utf8'), /PrivateName|facts\.md/);
  assert.equal(finding.claim, 'words not kept, see the reply; it names line 8, line 3, repository-file-1');
  assert.equal(finding.compare, true);
});

test('an omitted comparison keeps the repository evidence finding open', async t => {
  const fixture = setup(t);
  const { finding } = await outsideFinding(fixture);
  const review = await makeParts(fixture, join(fixture.parent, 'second'), { changed: true });
  assert.ok(review.prompt.includes(finding.claim));
  review.answer();
  const result = await review.record();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /recorded claims provisional/);
  assert.equal(fixture.status().verdict, null);
  assert.ok((await fixture.command('next')).stdout.includes(finding.id));
});

test('an answered comparison closes the repository evidence finding', async t => {
  const fixture = setup(t);
  const { finding } = await outsideFinding(fixture);
  const review = await makeParts(fixture, join(fixture.parent, 'second'), { changed: true });
  review.answer({ 'sec:beta': { result: 'no-claims', claims: [{
    claim: 'The passages agree.', pin: finding.id, verdict: 'supported', evidence: [],
  }] } });
  const result = await review.record();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fixture.status().verdict, 'PASS');
});

const codexReply = answer => ({
  status: 0, stderr: '', stdout: [
    { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } },
    { type: 'turn.completed' },
  ].map(event => JSON.stringify(event)).join('\n'),
});

test('a whole Codex review removes its copy after writing the report', t => {
  const fixture = setup(t);
  const out = join(fixture.parent, 'report.json');
  let copy;
  const report = runCodexReview(teachGate, { draft: fixture.draft, vault: fixture.vault, out }, {
    spawn: (_command, _args, { cwd, input }) => {
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      copy = join(cwd, 'review-copy');
      assert.ok(input.includes(`\nVault: ${copy}\n`));
      assert.match(readFileSync(join(copy, 'sources', 'repository-file-1.md'), 'utf8'), /The fixture switch is on\./);
      return codexReply(partAnswer(input));
    },
  });
  assert.equal(report.verdict, 'PASS');
  assert.equal(typeof report.dependencies[fixture.file], 'string');
  assert.equal(existsSync(out), true);
  assert.equal(existsSync(copy), false);
  assert.equal(existsSync(fixture.ledger), false);
});

test('a whole Codex review removes its copy after an error', t => {
  const fixture = setup(t);
  const out = join(fixture.parent, 'report.json');
  const before = vaultSnapshot(fixture.parent);
  let copy;
  assert.throws(() => runCodexReview(teachGate, { draft: fixture.draft, vault: fixture.vault, out }, {
    spawn: (_command, _args, { cwd, input }) => {
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      copy = join(cwd, 'review-copy');
      assert.ok(input.includes(`\nVault: ${copy}\n`));
      assert.equal(existsSync(copy), true);
      return { status: 1, stderr: 'fixture reviewer error' };
    },
  }), { message: 'Codex review failed: fixture reviewer error' });
  assert.equal(existsSync(copy), false);
  assert.deepEqual(vaultSnapshot(fixture.parent), before);
});

test('a Codex part uses the copy from the all-units parts folder', async t => {
  const fixture = setup(t);
  await fixture.pass();
  const replies = join(fixture.parent, 'parts');
  const review = await makeParts(fixture, replies);
  const copy = join(replies, 'review-copy');
  const report = runCodexReview(teachGate, { draft: fixture.draft, vault: fixture.vault, replies, part: 1 }, {
    spawn: (_command, _args, { input }) => {
      assert.ok(input.includes(`\nVault: ${copy}\n`));
      return codexReply(partAnswer(input));
    },
  });
  assert.equal(report.part.path, join(replies, 'part-1-reply.md'));
  assert.equal(existsSync(copy), true);
  assert.equal((await review.record()).status, 0);
  assert.equal(fixture.status().verdict, 'PASS');
});

test('a Codex part refuses a folder without a review copy', async t => {
  const fixture = setup(t);
  const replies = join(fixture.parent, 'parts');
  await makeParts(fixture, replies, { changed: true });
  rmSync(join(replies, 'review-copy'), { recursive: true });
  const before = vaultSnapshot(fixture.parent);
  let started = false;
  assert.throws(() => runCodexReview(teachGate, { draft: fixture.draft, vault: fixture.vault, replies, part: 1 }, {
    spawn: () => { started = true; return { status: 1 }; },
  }), { message: 'this folder has no review-copy. Run gate evidence --parts with a new folder' });
  assert.equal(started, false);
  assert.deepEqual(vaultSnapshot(fixture.parent), before);
});

test('a Codex part refuses a promptless review copy after a declared file changes', async t => {
  const fixture = setup(t);
  await fixture.pass();
  const replies = join(fixture.parent, 'parts');
  await makeParts(fixture, replies);
  rmSync(join(replies, 'part-1-prompt.md'));
  writeFileSync(fixture.file, 'The fixture switch is off.\n');
  const ledger = readFileSync(fixture.ledger);
  const before = vaultSnapshot(fixture.parent);
  let started = false;
  const review = () => runCodexReview(teachGate, { draft: fixture.draft, vault: fixture.vault, replies, part: 1 }, {
    spawn: (_command, _args, { input }) => {
      started = true;
      return codexReply(partAnswer(input));
    },
  });
  try {
    assert.throws(review, { message: 'this folder is not of the present round. Run gate evidence --parts with a new folder' });
  } finally {
    assert.equal(started, false);
    assert.deepEqual(readFileSync(fixture.ledger), ledger);
    assert.deepEqual(vaultSnapshot(fixture.parent), before);
  }
});

test('Codex writes no report when a repository evidence file changes during review', t => {
  const fixture = setup(t);
  const out = join(fixture.parent, 'report.json');
  const before = vaultSnapshot(fixture.parent);
  const changed = 'The fixture switch is off.\n';
  assert.throws(() => runCodexReview(teachGate, { draft: fixture.draft, vault: fixture.vault, out }, {
    spawn: () => {
      writeFileSync(fixture.file, changed);
      return { status: 0, stdout: '{"type":"turn.completed"}\n' };
    },
  }), { message: 'evidence changed during review; result not recorded: repository file facts.md (changed)' });
  assert.deepEqual(vaultSnapshot(fixture.parent), { ...before, [fixture.file]: Buffer.from(changed) });
});

test('Codex refuses an unknown extra id before starting a review', t => {
  const fixture = setup(t);
  const out = join(fixture.parent, 'report.json');
  const before = vaultSnapshot(fixture.parent);
  let started = false;
  const id = 'repository-file-1';
  assert.throws(() => runCodexReview(teachGate, { draft: fixture.draft, vault: fixture.vault, out, extra: [id] }, {
    spawn: () => { started = true; return { status: 1 }; },
  }), { message: `--extra ${id}: no entry of the vault has this id; name a repository file on an evidence-file line of the draft` });
  assert.equal(started, false);
  assert.deepEqual(vaultSnapshot(fixture.parent), before);
});

for (const signal of ['SIGTERM', 'SIGKILL']) {
  test(`a whole Codex review with repository evidence removes its working folder after ${signal}`,
    { timeout: 15_000, skip: process.platform === 'win32' }, async t => {
      const { parent, root, draft, vault, ledger } = setup(t);
      const bin = join(parent, 'bin');
      const ready = join(bin, 'codex.ready');
      const out = join(parent, 'review.json');
      mkdirSync(bin);
      writeFileSync(join(bin, 'codex'), `#!/bin/sh
printf '%s\\n' "$PWD" "$$" > "$0.pending"
mv "$0.pending" "$0.ready"
exec sleep 20
`, { mode: 0o755 });
      const child = spawn(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'),
        'host', 'review', 'codex', '--draft', draft, '--out', out, '--vault', vault], {
        cwd: root, env: testEnv({ PATH: `${bin}:${process.env.PATH}`, TMPDIR: parent }), stdio: ['ignore', 'ignore', 'inherit'],
      });
      const exited = once(child, 'exit');
      let reviewer;
      try {
        for (const deadline = Date.now() + 5_000; !existsSync(ready) && Date.now() < deadline;) await delay(20);
        assert.ok(existsSync(ready), 'the reviewer started');
        const [folder, pid] = readFileSync(ready, 'utf8').trimEnd().split('\n');
        reviewer = Number(pid);
        assert.ok(existsSync(join(folder, 'review-copy', 'sources', 'repository-file-1.md')));
        assert.equal(child.kill(signal), true);
        assert.deepEqual(await exited, [null, signal]);
        for (const deadline = Date.now() + 5_000; existsSync(folder) && Date.now() < deadline;) await delay(20);
        assert.equal(existsSync(folder), false, 'the temporary review folder survived the CLI');
        assert.equal(existsSync(out), false);
        assert.equal(existsSync(ledger), false);
      } finally {
        child.kill('SIGKILL');
        if (reviewer) {
          try { process.kill(reviewer, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
      }
    });
}
