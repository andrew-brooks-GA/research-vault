import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileVault, folderIndex, rootIndex } from '../bin/lib/indexview.mjs';
import { tmpVault } from './helpers.mjs';

const rootText = row => `# Vault Index

_Generated, derived view — do not edit. Source of truth: entry files + .vault-manifest.json._

## sources (1)

${row}

## notes (0)


## synthesis (0)


## snippets (0)


## experiments (0)


## questions (0)
`;

for (const [name, fields, row] of [
  ['preserves a plain title', { title: 'Plain title' }, '- source-id — Plain title [active] (verified never)'],
  ['writes the missing-title fallback', {}, '- source-id — (untitled) [active] (verified never)'],
  ['escapes an image and wikilink in a title', { title: '![x](https://h/p.png) [[other]]' }, String.raw`- source-id — \!\[x\]\(https://h/p.png\) \[\[other\]\] [active] (verified never)`],
  ['keeps a title containing a line break on one line', { title: 'First\nSecond' }, '- source-id — First Second [active] (verified never)'],
  ['coerces an array title before escaping it', { title: ['[one]', 'two'] }, String.raw`- source-id — \[one\],two [active] (verified never)`],
]) {
  const manifest = { entries: [{ id: 'source-id', type: 'source', status: 'active', ...fields }] };
  test(`rootIndex ${name}`, () => {
    assert.equal(rootIndex(manifest), rootText(row));
  });
  test(`folderIndex ${name}`, () => {
    assert.equal(folderIndex(manifest, 'source'), `# sources\n\n${row}\n`);
  });
}

test('rootIndex groups an array type by its property key', () => {
  const manifest = { entries: [{ id: 'source-id', type: ['source'], title: 'Plain title', status: 'active' }] };
  assert.equal(rootIndex(manifest), rootText('- source-id — Plain title [active] (verified never)'));
});

test('compileVault writes the root and per-type indexes and returns the entry count', t => {
  const vault = tmpVault('rv-indexview-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  mkdirSync(join(vault, 'sources'));
  writeFileSync(join(vault, 'sources', 'source-id.md'), '---\ntitle: "Plain title"\ntype: source\n---\n');

  assert.deepEqual(compileVault(vault), { entries: 1 });
  const indexDir = join(vault, '_index');
  assert.deepEqual(readdirSync(indexDir).sort(), ['INDEX.md', 'experiments.md', 'notes.md', 'questions.md', 'snippets.md', 'sources.md', 'synthesis.md']);
  const read = name => readFileSync(join(indexDir, name), 'utf8');
  assert.equal(read('INDEX.md'), rootText('- source-id — Plain title [active] (verified never)'));
  assert.equal(read('sources.md'), '# sources\n\n- source-id — Plain title [active] (verified never)\n');
  assert.equal(read('notes.md'), '# notes\n');
  assert.equal(read('synthesis.md'), '# synthesis\n');
  assert.equal(read('snippets.md'), '# snippets\n');
  assert.equal(read('experiments.md'), '# experiments\n');
  assert.equal(read('questions.md'), '# questions\n');
});
