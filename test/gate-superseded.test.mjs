import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { reviewRequest } from '../bin/lib/codex-review.ts';
import { LEDGER_FILENAME, ledgerRows } from '../bin/lib/gate-ledger.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { claimsFixture, gateReplyText, put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const OLD = '2026-01-01-old';
const NEW = '2026-01-01-new';
const EXTRA = '2026-01-01-extra';
const NOTE = '2026-01-01-note';
const SYNTHESIS = '2026-01-01-synthesis';
const DECLARATION = { file: 'versions.txt', pattern: '^dep (\\S+)' };
const DRAFT = `# Answer\n\nThe evidence says this (${OLD}).\n`;
const TWO_UNITS = `# First\n\nEvidence (${NEW}).\n\n# Second\n\nAlso evidence (${NEW}).\n`;
const CORRECTED = TWO_UNITS.replace('Also evidence', 'Narrower claim');
const CODE = (pin = '') => `-- per ${OLD}${pin}\nlocal function first()\n  return 1\nend\n\n-- per ${NEW}\nlocal function second()\n  return 2\nend\n`;
const TEXT = 'The evidence says this.';
const sup = (id, replacement = NEW) => `the entry ${id} it rests on is ${replacement ? 'superseded by ' + replacement : 'marked outdated, no replacement named'}`;
const supported = (...ids) => ({
  result: 'reviewed',
  claims: [{ claim: TEXT, verdict: 'supported', evidence: ids.map(id => ({ id, quote: TEXT })) }],
});
const rejected = { result: 'reviewed', claims: [{ claim: 'A disputed claim.', verdict: 'unsupported', evidence: [], fix: 'Narrow it.' }] };

function setup(t, text = DRAFT, name = 'draft.md') {
  const root = tmpVault('rv-superseded-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'research');
  const file = join(root, name);
  mkdirSync(vault);
  for (const id of [OLD, NEW, EXTRA]) {
    put(vault, 'source', id, { source_type: 'article', source_url: 'https://example.org/' + id }, TEXT.repeat(10) + '\n');
  }
  put(vault, 'note', NOTE, { sources: [OLD], confidence: 'medium' }, TEXT.repeat(10) + '\n');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({
    vault: 'research', gates: { globs: [name] },
    ...(name.endsWith('.lua') && { code: { globs: ['*.lua'], languages: {}, versions: { dep: DECLARATION } } }),
  }));
  if (name.endsWith('.lua')) writeFileSync(join(root, DECLARATION.file), 'dep 1.2.3\n');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  writeFileSync(join(root, 'GATE-LOG.md'), '## Decision\n\nKeep the claim.\n');
  const path = join(root, LEDGER_FILENAME);
  const runProcess = (command, args, options = {}) => {
    const result = spawnSync(command, args, { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20_000, ...options });
    assert.ifError(result.error);
    return result;
  };
  const cli = (...args) => runProcess(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), ...args]);
  const gate = (action, ...flags) => cli('gate', action, file, ...flags, '--vault', vault);
  const rule = (action, ...flags) => cli('gate', action, ...flags, '--vault', vault);
  const git = (...args) => {
    const result = runProcess('git', args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const round = (answers = {}, { extra = [], changed = true, verdict = 'PASS', target = file } = {}) => {
    const flags = extra.length ? ['--extra', extra.join(',')] : [];
    const list = cli('gate', 'evidence', target, '--vault', vault, '--json', ...(changed ? ['--changed'] : []), ...flags);
    assert.equal(list.status, 0, list.stderr);
    const reply = join(root, 'reply.json');
    const evidence = JSON.parse(list.stdout);
    writeFileSync(reply, gateReplyText(evidence, answers));
    const recorded = cli('gate', 'record', target, '--vault', vault, '--reply', reply, '--expect', evidence.reviewHash, ...flags);
    expectLine(recorded, 0, 'recorded claims ' + verdict + ' for ');
    return ledgerRows(root).at(-1);
  };
  const outdate = (id = OLD, replacement = NEW) => {
    const result = cli('verify', '--id', id, '--method', 'human-spot-check', '--result', 'outdated',
      ...(replacement ? ['--superseded-by', replacement] : []), '--vault', vault);
    assert.equal(result.status, 0, result.stderr);
  };
  const status = () => teachGate.gateStatus(root, file, { vaultPath: vault });
  const manual = (...flags) => gate('record', 'MERIT', 'Decision', '--manual', ...flags);
  return { root, vault, file, path, gate, rule, git, runProcess, round, outdate, status, manual };
}

function expectLine(result, code, line) {
  assert.equal(result.status, code, result.stderr + result.stdout);
  assert.ok(result.stdout.split('\n').some(item => item.includes(line)), result.stdout);
}

function expectEnded(env, units, id = OLD, replacement = NEW) {
  assert.equal(env.status().verdict, null);
  assert.deepEqual(env.status().units, units);
  expectLine(env.gate('status', '--check'), 1, `: none (${sup(id, replacement)}) @`);
}

function editSource(vault, edit) {
  const file = join(vault, 'sources', OLD + '.md');
  writeFileSync(file, edit(readFileSync(file, 'utf8')));
}

test('superseded approval ends for the entry a supported claim quoted', t => {
  const env = setup(t);
  env.round({ 'sec:answer': supported(OLD) });
  env.outdate(OLD, null);
  const ledger = readFileSync(env.path);
  const draft = readFileSync(env.file);
  expectLine(env.gate('status', '--check'), 1, `: none (${sup(OLD, null)}) @`);
  assert.deepEqual(env.status().units, ['sec:answer']);
  assert.deepEqual(readFileSync(env.path), ledger);
  assert.deepEqual(readFileSync(env.file), draft);
});

test('superseded approval ends for an entry quoted from another unit', t => {
  const env = setup(t, TWO_UNITS.replace(`(${NEW})`, `(${OLD})`));
  env.round({ 'sec:first': { result: 'no-claims', claims: [] }, 'sec:second': supported(OLD) });
  env.outdate();
  expectEnded(env, ['sec:second']);
});

test('superseded approval ends for a source behind a quoted note', t => {
  const env = setup(t, DRAFT.replace(OLD, NOTE));
  env.round({ 'sec:answer': supported(NOTE) });
  env.outdate();
  expectEnded(env, ['sec:answer']);
});

test('superseded approval ends for the quoted entry from a shared address', t => {
  const second = '2026-01-01-z-shared-address';
  const address = 'https://example.org/' + OLD;
  const env = setup(t, DRAFT.replace(OLD, address));
  put(env.vault, 'source', second, { source_type: 'article', source_url: address }, TEXT.repeat(10) + '\n');
  env.round({ 'sec:answer': supported(second) });
  env.outdate(second);
  expectEnded(env, ['sec:answer'], second);
});

test('superseded approval of a kept unit uses its supporting judgment and extra', t => {
  const env = setup(t, TWO_UNITS);
  env.round({ 'sec:first': supported(EXTRA), 'sec:second': rejected }, { extra: [EXTRA], verdict: 'FAIL-as-sent' });
  writeFileSync(env.file, CORRECTED);
  const pass = env.round({ 'sec:second': supported(NEW) });
  assert.deepEqual(pass.kept, ['sec:first']);
  env.outdate(EXTRA);
  expectEnded(env, ['sec:first'], EXTRA);
});

test('superseded approval survives an entry the unit only listed', t => {
  const env = setup(t, DRAFT.replace(OLD, OLD + ', ' + NEW));
  const pass = env.round({ 'sec:answer': supported(NEW) });
  env.outdate();
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
  assert.deepEqual(pass.judged['sec:answer'].used, [NEW]);
});

test('superseded approval records empty used evidence for a no-claims unit', t => {
  const env = setup(t);
  const pass = env.round();
  env.outdate();
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
  assert.deepEqual(pass.judged['sec:answer'].used, []);
});

test('superseded approval stands if its review saw that superseded print', t => {
  const env = setup(t);
  env.outdate();
  editSource(env.vault, text => text.replace('date: 2026-01-01', 'date: ' + new Date().toISOString().slice(0, 10)));
  const pass = env.round({ 'sec:answer': supported(OLD) });
  assert.deepEqual(pass.judged['sec:answer'].used, [OLD]);
  // Freshness can change without changing the reviewed state as superseded.
  editSource(env.vault, text => text.replace(/date: \d{4}-\d{2}-\d{2}/, 'date: 2000-01-01'));
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
});

test('superseded approval checks the kept print even if the entry was already superseded', t => {
  const env = setup(t);
  env.outdate();
  env.round({ 'sec:answer': supported(OLD) });
  editSource(env.vault, text => text + 'Changed material.\n');
  expectEnded(env, ['sec:answer']);
});

test('superseded approval leaves another review of the same unit standing', t => {
  const env = setup(t, DRAFT.replace(OLD, OLD + ', ' + NEW));
  env.round({ 'sec:answer': supported(OLD) });
  env.round({ 'sec:answer': supported(NEW) }, { changed: false });
  env.outdate();
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
  assert.deepEqual(env.status().units, []);
});

test('superseded approval leaves a stale but active entry alone', t => {
  const env = setup(t);
  env.round({ 'sec:answer': supported(OLD) });
  editSource(env.vault, text => text.replace('date: 2026-01-01', 'date: 2000-01-01'));
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
});

test('superseded approval leaves an unreadable entry alone without adding a read error', t => {
  const env = setup(t);
  claimsFixture(teachGate, env.root, env.file, 'PASS');
  env.outdate();
  const unreadable = join(env.vault, 'sources', OLD + '.md');
  writeFileSync(unreadable, 'no frontmatter\n');
  const ledger = readFileSync(env.path);
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
  assert.deepEqual(readFileSync(env.path), ledger);
  assert.equal(readFileSync(unreadable, 'utf8'), 'no frontmatter\n');
});

test('superseded approval checks a readable entry beside an unreadable entry', t => {
  const env = setup(t);
  claimsFixture(teachGate, env.root, env.file, 'PASS');
  env.outdate();
  writeFileSync(join(env.vault, 'sources', EXTRA + '.md'), 'no frontmatter\n');
  assert.equal(env.status().verdict, null);
  assert.deepEqual(env.status().units, ['sec:answer']);
});

test('superseded approval ends for a MERIT written before the entry was outdated', t => {
  const env = setup(t);
  expectLine(env.manual(), 0, 'recorded claims MERIT');
  expectLine(env.gate('status', '--check'), 0, ': MERIT (manual) @');
  env.outdate();
  expectEnded(env, ['sec:answer']);
});

test('superseded approval keeps a manual MERIT written after the entry was outdated', t => {
  const env = setup(t);
  env.outdate();
  expectLine(env.gate('next'), 1, 'next: fix-citations');
  assert.ok(!env.gate('next').stdout.includes('MERIT'));
  expectLine(env.manual(), 0, 'recorded claims MERIT');
  assert.deepEqual(ledgerRows(env.root).at(-1).superseded, [OLD]);
  expectLine(env.gate('status', '--check'), 0, ': MERIT (manual) @');
});

test('superseded approval keeps manual MERIT independent of a superseded extra', t => {
  const env = setup(t, TWO_UNITS);
  env.round({ 'sec:first': supported(EXTRA), 'sec:second': rejected }, { extra: [EXTRA], verdict: 'FAIL-as-sent' });
  expectLine(env.manual(), 0, 'recorded claims MERIT');
  env.outdate(EXTRA);
  expectLine(env.gate('status', '--check'), 0, ': MERIT (manual) @');
});

test('superseded approval refuses extra evidence with manual MERIT', t => {
  const env = setup(t);
  const before = readdirSync(env.root).sort();
  const draft = readFileSync(env.file);
  const log = readFileSync(join(env.root, 'GATE-LOG.md'));
  const result = env.manual('--extra', EXTRA);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^usage: research-vault gate /);
  assert.ok(!existsSync(env.path));
  assert.deepEqual(readdirSync(env.root).sort(), before);
  assert.deepEqual(readFileSync(env.file), draft);
  assert.deepEqual(readFileSync(join(env.root, 'GATE-LOG.md')), log);
});

test('superseded approval never verifies a pin through manual MERIT on a superseded entry', t => {
  const env = setup(t, CODE('@dep=1.2.3'), 'draft.lua');
  env.outdate();
  expectLine(env.manual(), 0, 'recorded claims MERIT');
  assert.deepEqual(ledgerRows(env.root).at(-1).superseded, [OLD]);
  assert.equal(env.status().content, 'MERIT (manual)');
  assert.deepEqual(env.status().unverified, [{ unit: 'sym:first', id: OLD, key: 'dep', version: '1.2.3' }]);
  expectLine(env.gate('status', '--check'), 1, 'verification required: ' + OLD + '@dep=1.2.3 in sym:first');
});

test('superseded approval without used evidence checks each linked function on its own', t => {
  const env = setup(t, CODE(), 'draft.lua');
  claimsFixture(teachGate, env.root, env.file, 'PASS');
  env.outdate();
  expectEnded(env, ['sym:first']);
});

test('superseded approval without used evidence leaves a script unit standing', t => {
  const env = setup(t, `<div data-block="claim">Claim (${OLD}).</div><script src="assets/check.js"></script>`, 'page.html');
  writeFileSync(join(env.root, 'MISSION.md'), '# Mission\n');
  mkdirSync(join(env.root, 'assets'));
  writeFileSync(join(env.root, 'assets', 'check.js'), 'void 0;\n');
  claimsFixture(teachGate, env.root, env.file, 'PASS');
  env.outdate();
  assert.ok(env.status().units.includes('claim'));
  assert.ok(!env.status().units.includes('script:assets/check.js'));
  expectLine(env.gate('status', '--check'), 1, sup(OLD));
});

test('superseded approval without used evidence inherits citations from the parent', t => {
  const env = setup(t, DRAFT + '\n## Detail\n\nA related claim.\n');
  claimsFixture(teachGate, env.root, env.file, 'PASS');
  env.outdate();
  expectEnded(env, ['sec:answer', 'sec:detail']);
});

test('superseded approval from an old row keyed by the exact file checks its citations', t => {
  const env = setup(t);
  const sha256 = createHash('sha256').update(DRAFT).digest('hex');
  appendFileSync(env.path, JSON.stringify({ ts: '2026-01-05T00:00:00Z', event: 'claims', sha256, file: 'draft.md', verdict: 'PASS' }) + '\n');
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
  env.outdate();
  expectEnded(env, ['sec:answer']);
});

test('superseded approval preserves healthy short-page units covered by an old whole-file row', t => {
  const text = `<main>
<section data-step="open" data-cite="${OLD}"><h1>First</h1><p>First claim.</p></section>
<section data-step="close" data-cite="${NEW}"><h1>Second</h1><p>Second claim.</p></section>
</main>\n`;
  const name = 'short/0001-page.html';
  const env = setup(t, text, name);
  writeFileSync(join(env.root, 'MISSION.md'), '# Mission\n');
  const sha256 = createHash('sha256').update(text).digest('hex');
  writeFileSync(env.path, JSON.stringify({ event: 'claims', file: name, sha256, verdict: 'PASS', units: { all: sha256 } }) + '\n');
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
  env.outdate();
  assert.ok(env.status().units.includes('sec:first'));
  assert.ok(!env.status().units.includes('sec:second'));
  expectLine(env.gate('status', '--check'), 1, sup(OLD));
});

test('superseded approval ends for a synthesis own contributing id', t => {
  const env = setup(t);
  put(env.vault, 'synthesis', SYNTHESIS, { contributing_ids: [OLD], confidence: 'medium' }, '# Synthesis\n\nA claim.\n');
  const target = join(env.vault, 'synthesis', SYNTHESIS + '.md');
  claimsFixture(teachGate, env.root, target, 'PASS');
  env.outdate();
  expectLine(env.rule('status', target, '--check'), 1, `: none (${sup(OLD)}) @`);
});

test('superseded approval without used evidence ignores related and replacement frontmatter', t => {
  const env = setup(t);
  put(env.vault, 'synthesis', SYNTHESIS, { contributing_ids: [NEW], related: [OLD], superseded_by: EXTRA, confidence: 'medium' },
    '# Synthesis\n\nA claim.\n');
  const target = join(env.vault, 'synthesis', SYNTHESIS + '.md');
  claimsFixture(teachGate, env.root, target, 'PASS');
  env.outdate();
  env.outdate(EXTRA);
  expectLine(env.rule('status', target, '--check'), 0, ': PASS @');
});

test('superseded approval without used evidence leaves the sources of another synthesis alone', t => {
  const env = setup(t, DRAFT.replace(OLD, SYNTHESIS));
  put(env.vault, 'synthesis', SYNTHESIS, { contributing_ids: [OLD], confidence: 'medium' }, '# Synthesis\n\nA claim.\n');
  claimsFixture(teachGate, env.root, env.file, 'PASS');
  env.outdate();
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
});

test('superseded approval names the affected units and cause in gate next', t => {
  const env = setup(t);
  env.round({ 'sec:answer': supported(OLD) });
  env.outdate();
  expectLine(env.gate('next'), 1, `reason: sec:answer: ${sup(OLD)}`);
});

test('superseded approval shows the cause in gate staged', t => {
  const env = setup(t);
  env.git('init', '-q');
  env.git('add', 'draft.md');
  env.round({ 'sec:answer': supported(OLD) });
  env.outdate();
  const index = env.git('ls-files', '--stage');
  const ledger = readFileSync(env.path);
  expectLine(env.rule('staged', '--check'), 1, `draft.md: none (${sup(OLD)})`);
  assert.equal(env.git('ls-files', '--stage'), index);
  assert.deepEqual(readFileSync(env.path), ledger);
});

test('superseded approval Stop hook puts the cause before its previous advice', t => {
  const env = setup(t);
  env.git('init', '-q');
  env.round({ 'sec:answer': supported(OLD) });
  const stop = () => env.runProcess(process.execPath, [join(REPO_ROOT, 'hooks', 'stop-gate.mjs')],
    { input: JSON.stringify({ cwd: env.root }) });
  assert.equal(stop().stdout, '');
  env.outdate();
  const ledger = readFileSync(env.path);
  const result = stop();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { decision: 'block', reason:
    'Gated drafts changed without a claims verdict for their current content:\n' +
    `- draft.md: ${sup(OLD)}; run the research-claims-gate skill; research-vault gate next 'draft.md' names the next step`,
  });
  assert.deepEqual(readFileSync(env.path), ledger);
});

for (const [source, text, flags, extra, expected] of [
  ['a note', DRAFT.replace(OLD, NOTE), [], [], `the note ${NOTE} has the source ${OLD}`],
  ['an extra', DRAFT.replace(OLD, NEW), ['--extra', OLD], [OLD], `--extra names ${OLD}`],
]) test(`superseded approval gives fix-citations for ${source} where Codex refuses the review`, t => {
  const env = setup(t, text);
  env.outdate();
  const before = readdirSync(env.root).sort();
  expectLine(env.gate('next', ...flags), 1, 'next: fix-citations');
  expectLine(env.gate('next', ...flags), 1, `citation: ${expected}, superseded by ${NEW}`);
  assert.throws(() => reviewRequest(teachGate, { draft: env.file, vault: env.vault, extra }),
    { message: 'review evidence is stale or superseded; verify it first' });
  assert.deepEqual(readdirSync(env.root).sort(), before);
  assert.ok(!existsSync(env.path));
  assert.equal(readFileSync(env.file, 'utf8'), text);
});

test('superseded approval in both hosts accepts replacement cited beside an old id in inline code', t => {
  const env = setup(t, `# Answer\n\n\`${OLD}\` was replaced by ${NEW}.\n`);
  env.outdate();
  expectLine(env.gate('next'), 1, 'next: review');
  assert.deepEqual(reviewRequest(teachGate, { draft: env.file, vault: env.vault, now: new Date('2026-02-01') }).units, ['sec:answer']);
  env.round({ 'sec:answer': supported(NEW) });
  expectLine(env.gate('status', '--check'), 0, ': PASS @');
});

// These rows came from the recorders at the v0.29.0 and v0.30.0 release tags.
for (const release of ['0.29.0', '0.30.0']) {
  const rows = JSON.parse(readFileSync(new URL(`fixtures/gate/${release}-superseded.json`, import.meta.url), 'utf8'));
  const install = (env, kind) => writeFileSync(env.path, rows[kind].map(row => JSON.stringify(row) + '\n').join(''));

  test(`superseded approval replays ${release} PASS without used evidence`, t => {
    const env = setup(t);
    install(env, 'pass');
    expectLine(env.gate('status', '--check'), 0, ': PASS @');
    env.outdate();
    expectEnded(env, ['sec:answer']);
  });

  test(`superseded approval replays ${release} kept support from the draft citations`, t => {
    const env = setup(t, CORRECTED);
    install(env, 'kept');
    env.outdate(EXTRA);
    expectLine(env.gate('status', '--check'), 0, ': PASS @');
    env.outdate(NEW, OLD);
    expectEnded(env, ['sec:first', 'sec:second'], NEW, OLD);
  });

  test(`superseded approval replays ${release} MERIT without a superseded list`, t => {
    const env = setup(t);
    install(env, 'merit');
    expectLine(env.gate('status', '--check'), 0, ': MERIT (manual) @');
    env.outdate();
    expectEnded(env, ['sec:answer']);
  });

  test(`superseded approval replays ${release} version records for standing code units`, t => {
    const env = setup(t, CODE('@dep=1.2.3'), 'draft.lua');
    install(env, 'pins');
    expectLine(env.gate('status', '--check'), 0, ': PASS @');
    assert.equal(env.status().unverified, undefined);
    env.outdate();
    expectLine(env.gate('status', '--check'), 1, sup(OLD));
    assert.deepEqual(env.status().units, ['sym:first']);
    assert.deepEqual(env.status().unverified, [{ unit: 'sym:first', id: OLD, key: 'dep', version: '1.2.3' }]);
  });

  test(`superseded approval replays ${release} run coverage from the synthesis citations`, t => {
    const env = setup(t);
    put(env.vault, 'synthesis', SYNTHESIS, { contributing_ids: [OLD], confidence: 'medium' }, '# Synthesis\n\nA claim.\n');
    install(env, 'run');
    const target = join(env.vault, 'synthesis', SYNTHESIS + '.md');
    expectLine(env.rule('status', target, '--check'), 0, ': PASS @');
    env.outdate();
    expectLine(env.rule('status', target, '--check'), 1, `: none (${sup(OLD)}) @`);
  });
}

test('superseded approval explains a run verdict that ended through a vault link', t => {
  const env = setup(t);
  put(env.vault, 'synthesis', SYNTHESIS, { contributing_ids: [OLD], confidence: 'medium' }, '# Synthesis\n\nA claim.\n');
  const { run } = JSON.parse(readFileSync(new URL('fixtures/gate/0.30.0-superseded.json', import.meta.url), 'utf8'));
  writeFileSync(env.path, JSON.stringify(run[0]) + '\n');
  const linked = join(env.root, 'linked-vault');
  symlinkSync(env.vault, linked, 'junction');
  const target = join(linked, 'synthesis', SYNTHESIS + '.md');
  expectLine(env.rule('status', target, '--check'), 0, ': PASS @');
  env.outdate();
  const ledger = readFileSync(env.path);
  expectLine(env.rule('status', target, '--check'), 1, `: none (${sup(OLD)}) @`);
  assert.deepEqual(readFileSync(env.path), ledger);
});
