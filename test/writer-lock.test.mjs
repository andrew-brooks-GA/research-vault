import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { tmpVault } from './helpers.mjs';

const NOW = new Date('2026-02-03T04:05:06Z');
function fixture(t) {
  const vault = tmpVault('rv-writer-lock-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  return vault;
}

test('taking the writer lock records the owner of the exclusive directory', t => {
  const vault = fixture(t);
  const writer = takeWriterLock(vault, 'run-abcdef123456-sources', NOW);
  t.after(() => writer.release?.());
  const lock = join(vault, '.capture-operations', 'writer.lock');
  assert.equal(writer.lock, lock);
  assert.deepEqual(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')), {
    operationId: 'run-abcdef123456-sources', pid: process.pid, vault, started: '2026-02-03T04:05:06.000Z',
  });
});

test('releasing the writer lock removes its owner file and directory', t => {
  const vault = fixture(t);
  const writer = takeWriterLock(vault, 'first', NOW);
  writer.release();
  assert.equal(existsSync(join(vault, '.capture-operations', 'writer.lock')), false);
});

test('a writer refused by an existing lock leaves its owner file unchanged', t => {
  const vault = fixture(t);
  const lock = join(vault, '.capture-operations', 'writer.lock');
  const owner = join(lock, 'owner.json');
  mkdirSync(lock, { recursive: true });
  writeFileSync(owner, 'owned by someone else');
  assert.equal(takeWriterLock(vault, 'other', NOW).stage, 'mkdir');
  assert.equal(readFileSync(owner, 'utf8'), 'owned by someone else');
});

test('a linked writer lock outside the vault leaves the outside target unchanged', t => {
  const vault = fixture(t);
  const outside = fixture(t);
  const owner = join(outside, 'owner.json');
  writeFileSync(owner, 'outside bytes');
  mkdirSync(join(vault, '.capture-operations'));
  symlinkSync(outside, join(vault, '.capture-operations', 'writer.lock'), 'junction');
  assert.equal(takeWriterLock(vault, 'other', NOW).stage, 'path');
  assert.equal(readFileSync(owner, 'utf8'), 'outside bytes');
});
