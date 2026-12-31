import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../bin/commands/gate.ts';
import { LEDGER_FILENAME } from '../bin/lib/gate-ledger.ts';
import { planRound, prepareRound, roundAttempts } from '../bin/lib/gate-round.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { claimsFixture, fixtureVault, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const evidenceLine = '<!-- evidence-file: source facts.md -->\n';
const facts = 'The fixture switch is on.\n';
const draftText = (line = evidenceLine) => `# Alpha\n\n${line}First section.\n\n# Beta\n\nSecond section.\n`;
const units = ['sec:alpha', 'sec:beta'];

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
