import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderEvidenceSize } from '../bin/lib/evidence-size.ts';
import { put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const SOURCE = '2026-01-01-direct';
const BEHIND = '2026-01-01-indirect';
const NOTE = '2026-01-01-note';
const UNCITED_DRAFT = `# Title\n\n## Without citations\n\nAn introduction.\n\n## With citations\n\nSee ${SOURCE}.\n`;

test("a list over 1000000 bytes names the skill's section, and one of exactly 1000000 bytes does not", () => {
  const counts = { units: 1, entries: 1, behindNotes: { entries: 0, bytes: 0 }, wholeFileUnits: [], uncitedUnits: [] };
  const notice = '; over 1000000 bytes, see "A large list" in the research-claims-gate skill';
  assert.equal(renderEvidenceSize({ ...counts, bytes: 1_000_001 }), `gate: evidence size: 1 unit, 1 entry, 1000001 bytes${notice}`);
  assert.equal(renderEvidenceSize({ ...counts, bytes: 1_000_000 }), 'gate: evidence size: 1 unit, 1 entry, 1000000 bytes');
});

function fixture(t, text = UNCITED_DRAFT) {
  const root = realpathSync(tmpVault('rv-evidence-size-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  assert.equal(realpathSync(vault), vault);
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"vault"}\n');
  writeFileSync(join(root, 'draft.md'), text);
  const date = new Date().toISOString().slice(0, 10);
  const source = (id) => {
    put(vault, 'source', id, {
      source_type: 'article', source_url: `https://example.org/${id}`,
      verifications: [{ date, by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }],
    }, `# A source\n\n${'Résumé records the measured result. '.repeat(8)}\n`);
    return statSync(join(vault, 'sources', `${id}.md`)).size;
  };
  const bytes = source(SOURCE);
  const gate = (...flags) => {
    const result = spawnSync(process.execPath, [CLI, 'gate', 'evidence', 'draft.md', '--vault', vault, ...flags],
      { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  return { vault, source, bytes, gate };
}

test('gate evidence reports units, entries and bytes on standard error and prints the round on standard output', (t) => {
  const { bytes, gate } = fixture(t, `# Claim\n\nSee ${SOURCE}.\n`);
  const { stdout, stderr } = gate();
  assert.match(stdout, /^2026-01-01-direct \[source, active\]\nunit sec:claim draft\.md:1-3 prose u1 evidence:own\nreply format:\n/);
  assert.equal(stderr, `gate: evidence size: 1 unit, 1 entry, ${bytes} bytes\n`);
});

test('gate evidence counts a source listed only behind a note apart from one the draft cites', (t) => {
  const { vault, source, bytes, gate } = fixture(t, `# Claim\n\nSee ${NOTE} and ${SOURCE}.\n`);
  const behindBytes = source(BEHIND);
  put(vault, 'note', NOTE, { sources: [BEHIND, SOURCE], confidence: 'medium' }, '# Measured result\n');
  const noteBytes = statSync(join(vault, 'notes', `${NOTE}.md`)).size;
  const result = JSON.parse(gate('--json').stdout);
  assert.deepEqual(result.entries.map(({ id, bytes, ...fields }) => [id, bytes, fields.behindNote]),
    [[SOURCE, bytes, undefined], [BEHIND, behindBytes, true], [NOTE, noteBytes, undefined]]);
  assert.deepEqual(result.size.behindNotes, { entries: 1, bytes: behindBytes });
  assert.equal(gate().stderr, `gate: evidence size: 1 unit, 3 entries, ${bytes + behindBytes + noteBytes} bytes; 1 entry and ${behindBytes} bytes only behind notes\n`);
});

test('gate evidence names the changed units with no evidence', (t) => {
  const { bytes, gate } = fixture(t);
  assert.equal(gate('--changed').stderr,
    `gate: evidence size: 3 units, 1 entry, ${bytes} bytes; 2 units have no evidence: sec:title, sec:without-citations\n`);
});

test('gate evidence names five of seven such units and counts the rest', (t) => {
  const headings = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'];
  const { bytes, gate } = fixture(t, headings.map(name => `## ${name}\n`).join('\n') + `\n## Cited\n\nSee ${SOURCE}.\n`);
  assert.equal(gate('--changed').stderr,
    `gate: evidence size: 8 units, 1 entry, ${bytes} bytes; 7 units have no evidence: sec:one, sec:two, sec:three, sec:four, sec:five and 2 more\n`);
});

test('gate evidence --json carries the size as an object and prints no size line', (t) => {
  const { bytes, gate } = fixture(t, `# Claim\n\nSee ${SOURCE}.\n`);
  const { stdout, stderr } = gate('--json');
  assert.deepEqual(JSON.parse(stdout).size, {
    units: 1, entries: 1, bytes, behindNotes: { entries: 0, bytes: 0 }, wholeFileUnits: [], uncitedUnits: [],
  });
  assert.equal(stderr, '');
});

test('an unnarrowed round reports a section that asks for the whole draft', (t) => {
  const { gate } = fixture(t, UNCITED_DRAFT.replace('# Title', '# Title\n<!-- evidence: all -->'));
  assert.deepEqual(JSON.parse(gate('--json').stdout).size?.wholeFileUnits, ['sec:title']);
});

test('gate evidence --json names whole-draft and uncited units only under size', (t) => {
  const { gate } = fixture(t, UNCITED_DRAFT.replace('# Title', '# Title\n<!-- evidence: all -->'));
  const result = JSON.parse(gate('--changed', '--json').stdout);
  assert.deepEqual(result.size?.wholeFileUnits, ['sec:title']);
  assert.deepEqual(result.size?.uncitedUnits, ['sec:without-citations']);
  assert.equal(Object.hasOwn(result, 'uncitedUnits'), false);
  assert.equal(Object.hasOwn(result, 'wholeFileUnits'), false);
});
