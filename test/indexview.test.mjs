import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileVault, folderIndex, rootIndex } from '../bin/lib/indexview.ts';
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

for (const [field, value, expected] of [
  ['id', '\u200b-\u202e nested', String.raw`- \- nested — Plain title [active] (verified never)`],
  ['title', 'Plain\u200b \u202etitle', '- source-id — Plain title [active] (verified never)'],
  ['status', 'ac\u200b\u202etive', '- source-id — Plain title [active] (verified never)'],
  ['last_verified', '2026-\u200b01-\u202e02', '- source-id — Plain title [active] (verified 2026-01-02)'],
]) {
  test(`rootIndex screens hidden characters in ${field}`, () => {
    const manifest = { entries: [{ id: 'source-id', type: 'source', title: 'Plain title', status: 'active', [field]: value }] };
    assert.equal(rootIndex(manifest), rootText(expected));
  });
}

test('rootIndex escapes a title delimiter beside a hidden character after applying the length limit', () => {
  const manifest = { entries: [{ id: 'source-id', type: 'source', title: '😀'.repeat(4095) + '\u200b#', status: 'active' }] };
  assert.equal(rootIndex(manifest), rootText(`- source-id — ${'😀'.repeat(4095)}\\# [active] (verified never)`));
});

test('rootIndex cuts a title longer than 4096 code points with an ellipsis', () => {
  const manifest = { entries: [{ id: 'source-id', type: 'source', title: '😀'.repeat(4097), status: 'active' }] };
  assert.equal(rootIndex(manifest), rootText(`- source-id — ${'😀'.repeat(4095)}… [active] (verified never)`));
});

test('rootIndex keeps all 4096 code points in a title at the limit', () => {
  const manifest = { entries: [{ id: 'source-id', type: 'source', title: '😀'.repeat(4096), status: 'active' }] };
  assert.equal(rootIndex(manifest), rootText(`- source-id — ${'😀'.repeat(4096)} [active] (verified never)`));
});

for (const [name, fields, expected] of [
  ['keeps all 301 code points in a status', { status: '😀'.repeat(300) + 'Z' },
    `- source-id — Plain title [${'😀'.repeat(300)}Z] (verified never)`],
  ['keeps all 301 code points in a verification date', { last_verified: '😀'.repeat(300) + 'Z' },
    `- source-id — Plain title [active] (verified ${'😀'.repeat(300)}Z)`],
  ['escapes a status delimiter beside a hidden character after applying the length limit',
    { status: '😀'.repeat(4095) + '\u200b#' },
    `- source-id — Plain title [${'😀'.repeat(4095)}\\#] (verified never)`],
  ['escapes a verification date delimiter beside a hidden character after applying the length limit',
    { last_verified: '😀'.repeat(4095) + '\u200b#' },
    `- source-id — Plain title [active] (verified ${'😀'.repeat(4095)}\\#)`],
]) {
  test(`rootIndex ${name}`, () => {
    const manifest = { entries: [{ id: 'source-id', type: 'source', title: 'Plain title', status: 'active', ...fields }] };
    assert.equal(rootIndex(manifest), rootText(expected));
  });
}

test('rootIndex renders a title made entirely of hidden characters as empty', () => {
  const manifest = { entries: [{ id: 'source-id', type: 'source', title: '\u200b\u202e', status: 'active' }] };
  assert.equal(rootIndex(manifest), rootText('- source-id —  [active] (verified never)'));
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

for (const [name, fields, row] of [
  ['escapes a filename id in a row', { id: 'source]]\n# injected' }, String.raw`- source\]\] \# injected — Plain title [active] (verified never)`],
  ['escapes a status that would define a reference in a row', { status: 'active\n[active]: <https://example.org>' }, String.raw`- source-id — Plain title [active \[active\]: \<https://example.org\>] (verified never)`],
  ['escapes a verification date containing Markdown in a row', { last_verified: '2026-01-01\n![x](image.png)' }, String.raw`- source-id — Plain title [active] (verified 2026-01-01 \!\[x\]\(image.png\))`],
  ['preserves a plain verification date in a row', { last_verified: '2026-01-01' }, '- source-id — Plain title [active] (verified 2026-01-01)'],
]) {
  const manifest = { entries: [{ id: 'source-id', type: 'source', status: 'active', title: 'Plain title', ...fields }] };
  test(`rootIndex ${name}`, () => {
    assert.equal(rootIndex(manifest), rootText(row));
  });
  test(`folderIndex ${name}`, () => {
    assert.equal(folderIndex(manifest, 'source'), `# sources\n\n${row}\n`);
  });
}

test('compileVault keeps a filename with a line break and closing brackets on one index row', t => {
  const vault = tmpVault('rv-indexview-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  mkdirSync(join(vault, 'sources'));
  try {
    writeFileSync(join(vault, 'sources', 'source]]\n# injected.md'), '---\ntitle: Plain title\ntype: source\n---\n');
  } catch (err) {
    if (!['EINVAL', 'ENOENT', 'ENOTSUP'].includes(err.code)) throw err;
    t.skip(`Filesystem rejected an entry filename containing LF and closing brackets (${err.code})`);
    return;
  }
  compileVault(vault);

  assert.equal(readFileSync(join(vault, '_index', 'INDEX.md'), 'utf8'),
    rootText(String.raw`- source\]\] \# injected — Plain title [active] (verified never)`));
});

for (const [name, title] of [
  ['a map', 'title:\n  toString: x'],
  ['a map inside a list', 'title:\n  - toString: x'],
]) {
  for (const [file, expected] of [
    ['INDEX.md', rootText(String.raw`- source-id — \(unreadable value\) [active] (verified never)`)],
    ['sources.md', '# sources\n\n- source-id — \\(unreadable value\\) [active] (verified never)\n'],
  ]) {
    test(`compileVault writes a fallback title in ${file} for ${name} with a non-callable toString`, t => {
      const vault = tmpVault('rv-indexview-');
      t.after(() => rmSync(vault, { recursive: true, force: true }));
      mkdirSync(join(vault, 'sources'));
      writeFileSync(join(vault, 'sources', 'source-id.md'), `---\n${title}\ntype: source\n---\n`);

      compileVault(vault);
      assert.equal(readFileSync(join(vault, '_index', file), 'utf8'), expected);
    });
  }
}

test('compileVault writes a fallback status for a front matter map with a non-callable toString', t => {
  const vault = tmpVault('rv-indexview-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  mkdirSync(join(vault, 'sources'));
  writeFileSync(join(vault, 'sources', 'source-id.md'), '---\ntitle: Plain title\ntype: source\nstatus:\n  toString: x\n---\n');

  compileVault(vault);
  assert.equal(readFileSync(join(vault, '_index', 'INDEX.md'), 'utf8'),
    rootText(String.raw`- source-id — Plain title [\(unreadable value\)] (verified never)`));
});

test('compileVault skips the section for a type with a non-callable toString', t => {
  const vault = tmpVault('rv-indexview-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  mkdirSync(join(vault, 'sources'));
  writeFileSync(join(vault, 'sources', 'bad-type.md'), '---\ntitle: Grouping must survive\ntype:\n  toString: x\n---\n');
  writeFileSync(join(vault, 'sources', 'source-id.md'), '---\ntitle: Plain title\ntype: source\n---\n');

  compileVault(vault);
  assert.equal(readFileSync(join(vault, '_index', 'INDEX.md'), 'utf8'), rootText('- source-id — Plain title [active] (verified never)'));
});

for (const [kind, id, row] of [
  ['a bullet marker', '- nested', String.raw`- \- nested — Plain title [active] (verified never)`],
  ['a plus bullet marker', '+ x', String.raw`- \+ x — Plain title [active] (verified never)`],
  ['an asterisk bullet marker', '* x', String.raw`- \* x — Plain title [active] (verified never)`],
  ['an ordered marker', '1. x', String.raw`- 1\. x — Plain title [active] (verified never)`],
  ['a two-digit ordered marker', '12. x', String.raw`- 12\. x — Plain title [active] (verified never)`],
  ['five leading spaces', '     padded', '- padded — Plain title [active] (verified never)'],
]) {
  const manifest = { entries: [{ id, type: 'source', title: 'Plain title', status: 'active' }] };
  test(`rootIndex renders an id starting with ${kind} as list item text`, () => {
    assert.equal(rootIndex(manifest), rootText(row));
  });
  test(`folderIndex renders an id starting with ${kind} as list item text`, () => {
    assert.equal(folderIndex(manifest, 'source'), `# sources\n\n${row}\n`);
  });
}

test('compileVault accepts a Date, writes the index, and returns the entry count', t => {
  const vault = tmpVault('rv-indexview-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  mkdirSync(join(vault, 'sources'));
  writeFileSync(join(vault, 'sources', 'source-id.md'), '---\ntitle: Plain title\ntype: source\n---\n');

  assert.deepEqual(compileVault(vault, new Date('2026-01-02')), { entries: 1 });
  assert.equal(readFileSync(join(vault, '_index', 'sources.md'), 'utf8'),
    '# sources\n\n- source-id — Plain title [active] (verified never)\n');
});

test('compileVault refuses a string clock without changing any index file', t => {
  const vault = tmpVault('rv-indexview-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const indexDir = join(vault, '_index');
  const index = join(indexDir, 'INDEX.md');
  mkdirSync(indexDir);
  writeFileSync(index, 'existing index\n');
  const names = readdirSync(indexDir);

  assert.throws(() => compileVault(vault, 'x'), { name: 'Error', message: 'buildManifest: now must be a Date' });
  assert.deepEqual(readdirSync(indexDir), names);
  assert.equal(readFileSync(index, 'utf8'), 'existing index\n');
});

test('compileVault uses the manifest default when called without a Date', t => {
  const vault = tmpVault('rv-indexview-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));

  assert.deepEqual(compileVault(vault), { entries: 0 });
  assert.equal(readFileSync(join(vault, '_index', 'sources.md'), 'utf8'), '# sources\n');
});
