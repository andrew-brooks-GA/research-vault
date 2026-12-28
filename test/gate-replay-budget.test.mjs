import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, Hash } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LEDGER_FILENAME, ledgerReader, reviewerHash } from '../bin/lib/gate-ledger.ts';
import { run as gateCommand } from '../bin/commands/gate.ts';
import { missingGates, reasonLine } from '../hooks/stop-gate.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { captureCommandOutput, claimsFixture, fixtureVault, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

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

test('gate changed explains why units are pending when replay is cut short', async t => {
  const { root, vault, ledger, before } = setup(t, 3_000_000, true);
  const output = captureCommandOutput(t);
  assert.equal(await gateCommand({ _: ['gate', 'changed', FILE], cwd: root, vault }), 1, output.stderr);
  assert.equal(output.stdout, 'changed units: sec:draft\nreason: the ledger is too large to replay; run gate next for the draft\n');
  assert.deepEqual(readFileSync(ledger), before);
});

test('repair-ledger warns what round removal loses and requires another review', async t => {
  const { root, vault, ledger, before } = setup(t, 3_000_000);
  assert.equal(before.toString().trimEnd().split('\n').length, 1);
  const args = { _: ['gate', 'next', FILE], cwd: root, vault };
  const output = captureCommandOutput(t);
  const advice = 'If one round alone exceeds the budget, split the draft or reduce its citations. If replay still stops, ask the ledger owner to remove that round, which also removes its findings and can bring back an earlier approval. Review the draft again whatever gate status says.';
  assert.equal(await gateCommand(args), 1, output.stderr);
  assert.ok(output.stdout.split('\n').includes(`reason: ${advice}`), output.stdout);
  output.stdout = '';
  assert.equal(await gateCommand({ ...args, json: true }), 1, output.stderr);
  const next = JSON.parse(output.stdout);
  assert.equal(next.action, 'repair-ledger');
  assert.equal(next.ledger.replayLimited, true);
  assert.ok(next.reasons.includes(advice));
  assert.deepEqual(next.commands, []);
  assert.deepEqual(readFileSync(ledger), before);
});

test('the Stop hook identifies exhaustion of its shared replay budget', t => {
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
  const [finding] = findings;
  const { file, replayLimited } = finding;
  assert.ok([FILE, ...files].includes(file));
  assert.equal(replayLimited, true);
  assert.equal(reasonLine(finding),
    `- ${file}: the Stop hook ran out of its shared replay budget. Check this draft on its own with research-vault gate next '${file}'`);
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

const digest = text => createHash('sha256').update(text).digest('hex');

function oldPass(sections, exact = false) {
  return {
    file: FILE, event: 'claims', verdict: 'PASS',
    sha256: exact ? digest(sections.map(([, text]) => text).join('\n\n') + '\n') : 'previous-draft',
    units: Object.fromEntries(sections.map(([name, text]) => [name, digest(text)])),
  };
}

function writeHistory({ path, ledger }, sections, rows) {
  writeFileSync(path, sections.map(([, text]) => text).join('\n\n') + '\n');
  writeFileSync(ledger, rows.map(row => JSON.stringify(row) + '\n').join(''));
}

test('replay hashes each earlier Markdown input once across passing rows', t => {
  const fixture = setup(t, 0);
  const section = '# Draft\n' + 'A sentence with café. '.repeat(128) + 'End.';
  const sections = [['sec:draft', section]];
  const row = oldPass(sections);
  writeHistory(fixture, sections, [row, row, row]);

  const update = t.mock.method(Hash.prototype, 'update');
  assert.equal(fixture.status().verdict, 'PASS');
  assert.equal(update.mock.calls.filter(({ arguments: [input] }) => input === section).length, 1);
});

test('replay reuses the current unit hash from the snapshot', t => {
  const fixture = setup(t, 0);
  const section = '# Draft\nDistinct section content.';
  const sections = [['sec:draft', section]];
  writeHistory(fixture, sections, [oldPass(sections, true)]);

  const update = t.mock.method(Hash.prototype, 'update');
  assert.equal(fixture.status().verdict, 'PASS');
  const currentInputs = update.mock.calls.filter(({ arguments: [input] }) =>
    typeof input === 'string' && input !== section && input.includes('Distinct section content.'));
  assert.equal(currentInputs.length, 1);
});

test('earlier Markdown hash inputs contribute their text length to replay work', t => {
  const fixture = setup(t, 0);
  const itemsFor = (length, exact) => {
    const sections = [['sec:draft', '# Draft\n' + 'a'.repeat(length)]];
    writeHistory(fixture, sections, [oldPass(sections, exact)]);
    let items = 0;
    const status = teachGate.gateStatus(fixture.root, fixture.path, {
      vaultPath: fixture.vault, chargeReplay: charged => { items += charged; },
    });
    assert.equal(status.verdict, 'PASS');
    return items;
  };
  // Subtract what exact-byte replay pays for the same draft, including current-format hashing.
  const changedRowCost = length => itemsFor(length, false) - itemsFor(length, true);
  assert.equal(changedRowCost(8192) - changedRowCost(4096), 64);
});

const siblings = () => [['sec:reference', '# Reference'], ...Array.from({ length: 1000 }, (_, i) =>
  [`sec:item-${i}`, `## Item ${i}\nA short section.`])];

test('old passes share the comparison across siblings and reopen only an edited section', t => {
  const fixture = setup(t, 0);
  const sections = siblings();
  const rows = [oldPass(sections), oldPass(sections, true)];
  writeHistory(fixture, sections, rows);
  const before = readFileSync(fixture.ledger);
  assert.equal(fixture.status().verdict, 'PASS');

  const edited = sections.map(([name, text]) => [name, name === 'sec:item-500' ? text + ' One new sentence.' : text]);
  writeFileSync(fixture.path, edited.map(([, text]) => text).join('\n\n') + '\n');
  let items = 0;
  const status = teachGate.gateStatus(fixture.root, fixture.path, {
    vaultPath: fixture.vault, chargeReplay: charged => { items += charged; },
  });
  assert.equal(status.replayLimited, undefined, `replay stopped after charging ${items} items`);
  assert.deepEqual(status.pending, ['sec:item-500']);
  assert.ok(items < 150_000, `replay charged ${items} items`);
  assert.deepEqual(readFileSync(fixture.ledger), before);
});

test('reordered siblings do not restart the old section comparison', t => {
  const fixture = setup(t, 0);
  const sections = siblings();
  const [title, ...children] = sections;
  const row = oldPass(sections);
  writeHistory(fixture, [title, ...children.toReversed()], [row, row]);
  let items = 0;
  const status = teachGate.gateStatus(fixture.root, fixture.path, {
    vaultPath: fixture.vault, chargeReplay: charged => { items += charged; },
  });
  assert.equal(status.replayLimited, undefined, `replay stopped after charging ${items} items`);
  assert.deepEqual(status.pending, children.slice(1).toReversed().map(([name]) => name));
  assert.ok(items < 150_000, `replay charged ${items} items`);
});
