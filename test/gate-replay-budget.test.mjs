import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LEDGER_FILENAME, ledgerReader, reviewerHash } from '../bin/lib/gate-ledger.ts';
import { missingGates } from '../hooks/stop-gate.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { claimsFixture, fixtureVault, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const HOOK = join(REPO_ROOT, 'hooks', 'stop-gate.mjs');
const FILE = 'docs/draft.md';
const REASON = 'the ledger is too large to replay';

function setup(t, size, prefix = false) {
  const root = realpathSync(tmpVault('rv-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  assert.equal(realpathSync(vault), join(root, 'vault'));
  const ledger = join(root, LEDGER_FILENAME);
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"vault","gates":{"globs":["docs/*.md"]}}\n');
  mkdirSync(join(root, 'docs'));
  const path = join(root, FILE);
  writeFileSync(path, '# Draft\n');
  writeFileSync(join(root, 'GATE-LOG.md'), '## Decision\n');
  if (prefix) claimsFixture(teachGate, root, path, 'PASS');
  const row = { file: FILE, event: 'claims-provisional', format: 2, extra: Array(size).fill('') };
  writeFileSync(ledger, JSON.stringify(row) + '\n', { flag: 'a' });
  const status = () => teachGate.gateStatus(root, path, { vaultPath: vault });
  const before = readFileSync(ledger);
  return { root, vault, path, ledger, before, status };
}

function run(root, command, args, expected, { input, stderr = /^$/ } = {}) {
  const output = join(root, 'stdout.txt'), errors = join(root, 'stderr.txt');
  const inputPath = join(root, 'stdin.txt');
  writeFileSync(inputPath, input ?? '');
  const feed = openSync(inputPath, 'r'), out = openSync(output, 'w'), err = openSync(errors, 'w');
  try {
    const result = spawnSync(command, args, {
      cwd: root, env: testEnv(), timeout: 300_000, stdio: [feed, out, err],
    });
    const diagnostics = readFileSync(errors, 'utf8');
    const detail = `${args.join(' ')}: status=${result.status} signal=${result.signal} stderr=${diagnostics} error=${result.error}`;
    assert.equal(result.status, expected, detail);
    assert.equal(result.signal, null, detail);
    assert.match(diagnostics, stderr, detail);
    return readFileSync(output, 'utf8');
  } finally {
    closeSync(feed);
    closeSync(out);
    closeSync(err);
  }
}

test('replay exhaustion names the ungated draft and the repair in gate commands and Stop', t => {
  const { root, path, ledger } = setup(t, 0);
  // Each new section inherits the vanished unit's findings. Its listed hash has no judgment to recheck.
  writeFileSync(path, Array.from({ length: 800 }, (_, i) => `# Section ${i}\n`).join(''));
  const findings = Array.from({ length: 400 }, (_, i) => ({
    id: `F-${i.toString(16).padStart(8, '0')}`, unit: 'removed', verdict: 'unsupported', claim: '', fix: '',
  }));
  const row = { file: FILE, format: 2, event: 'claims', verdict: 'FAIL-as-sent', units: { removed: 'old' }, findings };
  appendFileSync(ledger, JSON.stringify(row) + '\n');
  const before = readFileSync(ledger);
  writeFileSync(join(root, 'docs', 'other.md'), '# Other\n');
  run(root, 'git', ['init', '-q'], 0);
  run(root, 'git', ['add', '--', 'docs'], 0);
  const cli = (expected, ...args) => run(root, process.execPath, [CLI, 'gate', ...args], expected);
  assert.match(cli(1, 'status', FILE, '--check'), /^docs\/draft\.md: none \(the ledger is too large to replay\) @/m);
  assert.match(cli(1, 'staged', '--check'), /^docs\/draft\.md: none \(the ledger is too large to replay\)$/m);
  assert.match(cli(1, 'next', FILE), /^next: repair-ledger\nreason: .*the ledger is too large to replay\. Ask the ledger owner/);
  const next = JSON.parse(cli(1, 'next', FILE, '--json'));
  assert.equal(next.ledger.replayLimited, true);
  assert.deepEqual(next.commands, []);
  const stop = JSON.parse(run(root, process.execPath, [HOOK], 0, {
    input: JSON.stringify({ cwd: root }),
  }));
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /^- docs\/draft\.md: the ledger is too large to replay;/m);
  assert.match(stop.reason, /^- docs\/other\.md: run the research-claims-gate skill;/m);
  assert.deepEqual(readFileSync(ledger), before);
});

test('an approval before replay exhaustion gives no verdict', t => {
  const { root, vault, path, status, ledger, before } = setup(t, 3_000_000, true);
  assert.equal(status().verdict, null);
  const review = teachGate.draftReview(root, path, { vaultPath: vault });
  assert.equal(review.reduced.units.size, 0);
  const record = teachGate.record(root, path, vault, { extra: [], manual: true, note: 'Decision' });
  assert.equal(record.status, 1);
  assert.match(record.text, new RegExp(REASON));
  assert.deepEqual(readFileSync(ledger), before);
});

test('a ledger just inside the replay budget keeps its approval', t => {
  const { status } = setup(t, 2_999_900, true);
  assert.equal(status().verdict, 'PASS');
});

test('the Stop hook shares its replay budget across drafts', t => {
  const { root, vault, ledger } = setup(t, 2_410_000, true);
  const files = ['docs/alpha.md', 'docs/beta.md', 'docs/gamma.md', 'docs/omega.md'];
  for (const file of files) {
    const path = join(root, file);
    writeFileSync(path, '# Heading\n');
    claimsFixture(teachGate, root, path, 'PASS');
    const row = { file, event: 'claims-provisional', format: 2, extra: Array(2_410_000).fill('') };
    appendFileSync(ledger, JSON.stringify(row) + '\n');
  }
  const config = { gates: { globs: ['docs/*.md'] } };
  const findings = missingGates(root, vault, config, 0);
  assert.equal(findings.length, 1);
  const [{ file, replayLimited }] = findings;
  assert.ok([FILE, ...files].includes(file));
  assert.equal(replayLimited, true);
  assert.equal(teachGate.gateStatus(root, file, { vaultPath: vault }).verdict, 'PASS');
});

test('large drafts with judged id and URL citations stay well inside the replay budget', async t => {
  const { root, vault, path, ledger } = setup(t, 0);
  const source = readFileSync(join(vault, 'sources', '2026-01-01-fx-doc.md'), 'utf8');
  const vaultEntries = 10_000;
  const added = vaultEntries - 6;
  const ids = Array.from({ length: added }, (_, index) => `2026-01-01-entry-${index}`);
  for (const [index, id] of ids.entries()) {
    writeFileSync(join(vault, 'sources', id + '.md'),
      source.replaceAll('2026-01-01-fx-doc', id).replace('https://example.org/fx', `https://example.org/entry/${index}`));
  }
  const sectionCount = 1_000, rowCount = 50, citesPerSection = 5;
  const draft = Array.from({ length: sectionCount }, (_, section) => {
    const citations = ids.slice(section * citesPerSection, (section + 1) * citesPerSection)
      .map((id, offset) => offset % 2 ? `https://example.org/entry/${section * citesPerSection + offset}` : id);
    return `# Section ${section}
The sources report a result. ${citations.join(' ')}
`;
  }).join('');
  writeFileSync(path, draft);
  const now = new Date('2026-01-02');
  const fixture = teachGate.draftReview(root, path, { vaultPath: vault, now });
  const { units, sha256 } = fixture.state;
  const judged = Object.fromEntries(Object.entries(units).map(([unit, hash], index) => {
    const evidence = fixture.evidenceForUnit(unit, []);
    assert.equal(evidence.entries.length, citesPerSection);
    return [unit, { ...evidence, hash, state: index % 100 === 0 ? 'failing' : 'answered' }];
  }));
  const judgments = Object.entries(judged);
  const files = Array.from({ length: 10 }, (_, index) => `docs/draft-${index}.md`);
  writeFileSync(ledger, '');
  for (const file of files) {
    writeFileSync(join(root, file), draft);
    for (let row = 0; row < rowCount; row += 1) {
      const batch = judgments.slice(row * sectionCount / rowCount, (row + 1) * sectionCount / rowCount);
      const findings = batch.filter(([, judgment]) => judgment.state === 'failing').map(([unit]) => ({
        id: `F-${row.toString(16).padStart(8, '0')}`, unit, verdict: 'unsupported', claim: 'The cited source names a result.', fix: 'Name the result.',
      }));
      appendFileSync(ledger, JSON.stringify({
        format: 2, file, sha256, event: 'claims-provisional', reviewer: reviewerHash(), units,
        asked: batch.map(([unit]) => unit), judged: Object.fromEntries(batch), findings, mode: 'vault', final: false,
      }) + '\n');
    }
  }
  const readLedger = ledgerReader();
  const vaultViews = new Map();
  const charges = [];
  for (const file of files) {
    let items = 0;
    const opts = { vaultPath: vault, now, vaultViews, ledger: readLedger, chargeReplay: count => { items += count; } };
    const review = teachGate.draftReview(root, join(root, file), opts);
    assert.ok(!review.replayLimited, file);
    assert.equal([...review.reduced.units.values()].filter(unit => unit.support).length, 990);
    assert.equal([...review.reduced.units.values()].flatMap(unit => unit.findings).length, 10);
    charges.push(items);
  }
  const maximum = Math.max(...charges);
  t.diagnostic(`replay item visits by file: ${charges.join(', ')}`);
  assert.ok(charges.slice(1).every(items => charges[0] - items === vaultEntries), 'charge vault indexing once across drafts');
  const { replayBudget, stopReplayBudget } = await import('../bin/lib/gate-work.ts');
  assert.doesNotThrow(() => replayBudget()(maximum * 5), 'the busiest file uses at most one fifth of the file budget');
  assert.doesNotThrow(() => stopReplayBudget()(charges.reduce((total, items) => total + items, 0)));
  const start = performance.now();
  const hook = JSON.parse(run(root, process.execPath, [HOOK], 0, { input: JSON.stringify({ cwd: root }) }));
  t.diagnostic(`Stop hook with ten changed drafts: ${Math.round(performance.now() - start)} ms`);
  for (const file of files) assert.ok(hook.reason.includes(`- ${file}: run the research-claims-gate skill`), hook.reason);
  assert.ok(!hook.reason.includes(REASON), hook.reason);
});
