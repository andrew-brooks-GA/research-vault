import { claimsFixture } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs, { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { TYPE_FOLDER } from '../bin/lib/fsutil.ts';
import { coreGate } from '../bin/lib/gate.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { tmpVault } from './helpers.mjs';

const BLOCK_PATH = 'learn/docs/0001-total.html';
const BLOCKS = '<section data-block="fact"><p>Find the total.</p></section><section data-block="note">Use addition.</section>';

function workspace(t) {
  const root = realpathSync(tmpVault('rv-gate-instances-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  const write = (path, text) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  write('learn/MISSION.md', '# Learn addition\n');
  return { root, vault, write };
}

test('data-block elements are lesson units only in the teaching gate', (t) => {
  const { write } = workspace(t);
  const page = write(BLOCK_PATH, BLOCKS);
  assert.deepEqual(Object.keys(teachGate.unitHashes(BLOCKS, null, page)), ['fact:0', 'note', 'rest']);
  assert.deepEqual(Object.keys(coreGate.unitHashes(BLOCKS, null, page)), ['all']);
});

test('short lesson paths use Markdown sections in the core gate and steps in the teaching gate', (t) => {
  const { write } = workspace(t);
  const text = '# Overview\n<section data-step="open"><h1>Find the total</h1></section>\n';
  const page = write('learn/short/0001-total.html', text);
  assert.deepEqual(Object.keys(teachGate.unitHashes(text, null, page)), ['sec:find-the-total', 'rest']);
  assert.deepEqual(Object.keys(coreGate.unitHashes(text, null, page)), ['sec:overview']);
});

test('short workspace pages are gated by the teaching gate alongside configured documents', (t) => {
  const { root, vault, write } = workspace(t);
  const page = write('learn/short/0001-total.html', BLOCKS);
  const document = write('docs/total.md', '# Find the total\n');
  const config = { gates: { globs: ['docs/*.md'] } };
  assert.deepEqual(teachGate.gatedFiles(root, vault, config), [page, document]);
  assert.deepEqual(coreGate.gatedFiles(root, vault, config), [document]);
});

test('a configured draft uses its own path as the ledger key', (t) => {
  const { root, write } = workspace(t);
  write('learn/lessons/0001-total.html', BLOCKS);
  const draft = write('learn/drafts/0001-total.html', BLOCKS);
  assert.equal(teachGate.ledgerKey(root, draft), 'learn/drafts/0001-total.html');
  assert.equal(coreGate.ledgerKey(root, draft), 'learn/drafts/0001-total.html');
});

test('gate status skips excerpt lookups for passing rows of other files', (t) => {
  const { root, vault, write } = workspace(t);
  const page = write('docs/total.md', '# Find the total\n');
  const other = write('docs/other.md', '# Other draft\n');
  const excerptId = '2026-01-01-other-excerpt';
  const excerptFile = join(vault, TYPE_FOLDER.source, `${excerptId}.md`);
  mkdirSync(excerptFile, { recursive: true });
  claimsFixture(coreGate, root, other, 'PASS', { fields: {
    excerpts: { 'sec:other-draft': { [excerptId]: 'recorded-print' } },
  } });

  const lookups = t.mock.method(fs, 'existsSync');
  syncBuiltinESMExports();
  try {
    coreGate.gateStatus(root, page, { vaultPath: vault });
    assert.equal(lookups.mock.calls.filter(({ arguments: [path] }) => path === excerptFile).length, 0,
      'gate status must leave the other file’s excerpt alone');
  } finally {
    lookups.mock.restore();
    syncBuiltinESMExports();
  }
});

test('only the teaching gate reports a lesson’s referenced images', (t) => {
  const { write } = workspace(t);
  const image = write('learn/assets/total.svg', '<svg/>');
  const page = write(BLOCK_PATH, BLOCKS + '<img src="../assets/total.svg" alt="The total">');
  assert.deepEqual(teachGate.referencedImages(page), [image]);
  assert.deepEqual(coreGate.referencedImages(page), []);
});

test('only the teaching gate reports a lesson’s referenced scripts', (t) => {
  const { write } = workspace(t);
  const script = write('learn/assets/total.js', 'console.log("Find the total");\n');
  const page = write(BLOCK_PATH, BLOCKS + '<script src="../assets/total.js"></script>');
  assert.deepEqual(teachGate.referencedScripts(page), [script]);
  assert.deepEqual(coreGate.referencedScripts(page), []);
});
