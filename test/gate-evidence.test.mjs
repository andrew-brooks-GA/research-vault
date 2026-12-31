import { claimsFixture } from './helpers.mjs';
import assert from 'node:assert/strict';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run as gate } from '../bin/commands/gate.ts';
import { createGateEvidence } from '../bin/lib/gate-evidence.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { fixtureVault, put, REPO_ROOT, tmpVault } from './helpers.mjs';

const SOURCE = '2026-01-01-fx-doc';
const EXPERIMENT = '2026-01-01-fx-experiment';
const NOTE = '2026-01-01-derived-note';
const MARKER = '<!-- evidence: all -->';

function draft(t, text, edited) {
  const root = realpathSync(tmpVault('rv-resolve-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  assert.equal(realpathSync(vault), vault);
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"vault"}\n');
  const file = join(root, 'draft.md');
  writeFileSync(file, text);
  if (edited !== undefined) {
    claimsFixture(teachGate, root, file, 'PASS');
    writeFileSync(file, edited);
  }
  async function evidence(json = true, extra) {
    const output = { stdout: '', stderr: '' };
    const mocks = Object.keys(output).map(stream =>
      t.mock.method(process[stream], 'write', chunk => { output[stream] += chunk; return true; }));
    try {
      const status = await gate({ _: ['gate', 'evidence', 'draft.md'], cwd: root, changed: true, json, extra });
      assert.equal(status, 0, output.stderr);
      return json ? JSON.parse(output.stdout) : output.stdout;
    } finally {
      mocks.forEach(mock => mock.mock.restore());
    }
  }
  return { evidence, root, file, vault };
}

const ids = result => result.entries.map(entry => entry.id);

test('gate evidence counts a short stored MCP message as text', async t => {
  const id = '2026-01-01-short-message';
  const { evidence, vault } = draft(t, `See ${id}.\n`);
  put(vault, 'source', id, { source_url: 'mcp://messages/one', captured_via: 'mcp:messages' }, '# Item\n\nThe build is ready for review.\n');
  const result = await evidence();
  assert.deepEqual(result.entries.map(({ id, noBody }) => [id, noBody]), [[id, false]]);
});

test('gate evidence still lists a hash-only MCP item as no-body', async t => {
  const id = '2026-01-01-hash-only';
  const { evidence, vault } = draft(t, `See ${id}.\n`);
  put(vault, 'source', id, { source_url: 'mcp://messages/two', captured_via: 'mcp:messages', content_hash: 'sha256:stored-hash' });
  const result = await evidence();
  assert.deepEqual(result.entries.map(({ id, noBody }) => [id, noBody]), [[id, true]]);
});

test('a section takes the citations of the nearest enclosing section by level', async t => {
  const text = `# Outer\n${SOURCE}\n## Middle\n${EXPERIMENT}\n### Leaf\nOriginal.\n## Sibling\n${SOURCE}\n`;
  const { evidence } = draft(t, text, text.replace('Original.', 'Revised.'));
  const result = await evidence();
  assert.deepEqual(ids(result), [EXPERIMENT]);
  const { basis, from } = result.units.find(unit => unit.unit === 'sec:leaf');
  assert.deepEqual({ basis, from }, { basis: 'parent', from: 'sec:middle' });
});

test("a citation inside a table row is not its section's evidence", async t => {
  const text = `# Heading\nOriginal.\n\n| Name | Source |\n|---|---|\n| Claim | ${SOURCE} |\n`;
  const { evidence } = draft(t, text, text.replace('Original.', 'Revised.'));
  assert.deepEqual(ids(await evidence()), []);
});

test('a changed unit with no evidence adds nothing to the list and is printed evidence:none', async t => {
  const text = `# Cited\n${SOURCE}\n# Uncited\nOriginal.\n`;
  const { evidence } = draft(t, text, text.replace('Original.', 'Revised.'));
  const out = await evidence(false);
  assert.doesNotMatch(out, new RegExp(SOURCE));
  assert.match(out, /^unit sec:uncited draft\.md:3-4 prose u1 evidence:none$/m);
});

test('a section marked evidence: all lists the draft evidence', async t => {
  const text = `# First\n${SOURCE}\n# Second\n${EXPERIMENT}\n# Summary\n${MARKER}\n${SOURCE}\nOriginal.\n`;
  const { evidence } = draft(t, text, text.replace('Original.', 'Revised.'));
  const result = await evidence();
  assert.deepEqual(ids(result), [SOURCE, EXPERIMENT]);
  assert.deepEqual(result.size.wholeFileUnits, ['sec:summary']);
});

test('a subsection of a section marked evidence: all does not take it', async t => {
  const text = `# Cited\n${SOURCE}\n# Summary\n${MARKER}\n${EXPERIMENT}\n## Child\nOriginal.\n`;
  const { evidence } = draft(t, text, text.replace('Original.', 'Revised.'));
  assert.deepEqual(ids(await evidence()), []);
});

test('the marker inside a fence is text', async t => {
  const text = `# Cited\n${SOURCE}\n# Example\n${EXPERIMENT}\n\n~~~~md\n~~~\n${MARKER}\n~~~~\nOriginal.\n`;
  const { evidence } = draft(t, text, text.replace('Original.', 'Revised.'));
  assert.deepEqual(ids(await evidence()), [EXPERIMENT]);
});

test('a source one unit cites directly is not behind a note in the round list', async t => {
  const { evidence, vault } = draft(t, `# Note\n${NOTE}\n# Source\n${SOURCE}\n`);
  put(vault, 'note', NOTE, { sources: [SOURCE], confidence: 'medium' }, '# Derived note\n');
  const result = await evidence();
  assert.equal(result.entries.find(entry => entry.id === SOURCE).behindNote, undefined);
  assert.deepEqual(result.size.behindNotes, { entries: 0, bytes: 0 });
});

test('an empty Markdown worklist lists only extra entries', async t => {
  const text = `# Cited\n${SOURCE}\n`;
  const { evidence } = draft(t, text, text);
  const result = await evidence(true, EXPERIMENT);
  assert.deepEqual(result.changed, []);
  assert.deepEqual(ids(result), [EXPERIMENT]);
});

test('an uncited table row takes the whole draft when its section asks for it', async t => {
  const text = `# Cited\n${SOURCE}\n# Summary\n${MARKER}\n${EXPERIMENT}\n\n| Topic | Finding |\n|---|---|\n| Claim | Original. |\n`;
  const { evidence } = draft(t, text, text.replace('Original.', 'Revised.'));
  const result = await evidence();
  assert.deepEqual(ids(result), [SOURCE, EXPERIMENT]);
  const { basis, from } = result.units.find(unit => unit.unit === 'sec:summary/claim');
  assert.deepEqual({ basis, from }, { basis: 'section', from: 'sec:summary' });
});

test('missing evidence counts uncovered IDs from the resolver union', t => {
  const text = '# Parent\n2026-01-01-inherited https://example.org/uncovered\n## First\nOne.\n## Second\nTwo.\n';
  const { root, file, vault } = draft(t, text);
  assert.equal(teachGate.missingEvidence(root, file, vault, ['sec:first', 'sec:second']), 1);
});

test('missing evidence counts only the citations inherited by a changed section', t => {
  const text = '# Other\n2026-01-01-not-listed\n# Parent\n2026-01-01-inherited\n## Child\nOriginal.\n';
  const { root, file, vault } = draft(t, text, text.replace('Original.', 'Revised.'));
  assert.equal(teachGate.missingEvidence(root, file, vault, ['sec:child']), 1);
});

test('a draft builds its evidence selection once across lookups and rendering', t => {
  const text = `# Heading\n${SOURCE}\n`;
  const { vault } = draft(t, text);
  const { unitEvidence } = createGateEvidence({ pluginRoot: REPO_ROOT });
  let reads = 0;
  const cut = {
    markdown: true,
    units: [{ id: 'sec:heading', get hashInput() { reads += 1; return text; } }],
    ranges: [{ unit: 'sec:heading', start: 1, end: 2 }],
  };
  const evidence = unitEvidence(text, cut, vault, new Date());
  assert.deepEqual(evidence.list(['sec:heading']).ids, [SOURCE]);
  assert.deepEqual(evidence.list(['sec:heading'], [EXPERIMENT]).ids, [SOURCE, EXPERIMENT]);
  assert.deepEqual(ids(evidence.render({ changed: ['sec:heading'] })), [SOURCE]);
  assert.equal(reads, 1);
});
