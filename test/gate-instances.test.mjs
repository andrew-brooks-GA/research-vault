import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { coreGate } from '../bin/lib/gate.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { tmpVault } from './helpers.mjs';

const LESSON_PATH = 'learn/lessons/0001-total.html';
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
  const page = write(LESSON_PATH, BLOCKS);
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

test('workspace files are gated by the teaching gate alongside configured documents', (t) => {
  const { root, vault, write } = workspace(t);
  const page = write(LESSON_PATH, BLOCKS);
  const document = write('docs/total.md', '# Find the total\n');
  const config = { gates: { globs: ['docs/*.md'] } };
  assert.deepEqual(teachGate.gatedFiles(root, vault, config), [page, document]);
  assert.deepEqual(coreGate.gatedFiles(root, vault, config), [document]);
});

test('a lesson draft shares the published ledger key only in the teaching gate', (t) => {
  const { root, write } = workspace(t);
  write(LESSON_PATH, BLOCKS);
  const draft = write('learn/drafts/0001-total.html', BLOCKS);
  assert.equal(teachGate.ledgerKey(root, draft), 'learn/lessons/0001-total.html');
  assert.equal(coreGate.ledgerKey(root, draft), 'learn/drafts/0001-total.html');
});

test('only the teaching gate reports a lesson’s referenced images', (t) => {
  const { write } = workspace(t);
  const image = write('learn/assets/total.svg', '<svg/>');
  const page = write(LESSON_PATH, BLOCKS + '<img src="../assets/total.svg" alt="The total">');
  assert.deepEqual(teachGate.referencedImages(page), [image]);
  assert.deepEqual(coreGate.referencedImages(page), []);
});

test('only the teaching gate reports a lesson’s referenced scripts', (t) => {
  const { write } = workspace(t);
  const script = write('learn/assets/total.js', 'console.log("Find the total");\n');
  const page = write(LESSON_PATH, BLOCKS + '<script src="../assets/total.js"></script>');
  assert.deepEqual(teachGate.referencedScripts(page), [script]);
  assert.deepEqual(coreGate.referencedScripts(page), []);
});

test('only the teaching gate reports a lesson’s requirements file', (t) => {
  const { write } = workspace(t);
  const requirements = write('learn/evidence/0001/requirements.json', '{}\n');
  const page = write(LESSON_PATH, BLOCKS);
  assert.equal(teachGate.taskFile(page), requirements);
  assert.equal(coreGate.taskFile(page), null);
});
