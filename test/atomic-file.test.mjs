import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFile, publishRecoverably } from '../bin/lib/atomic-file.ts';

function folder(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'rv-atomic-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a published entry's temporary file still stands when the caller is told", t => {
  const dir = folder(t);
  const path = join(dir, 'entry.md');
  let notified = false;
  publishRecoverably(path, 'entry bytes', () => {}, () => {
    notified = true;
    const names = fs.readdirSync(dir).sort();
    assert.equal(names.length, 2);
    assert.equal(names[0], 'entry.md');
    assert.match(names[1], /^entry\.md\.[0-9a-f-]{36}\.tmp$/);
    assert.equal(fs.readFileSync(path, 'utf8'), 'entry bytes');
    assert.equal(fs.readFileSync(join(dir, names[1]), 'utf8'), 'entry bytes');
  });
  assert.equal(notified, true);
  assert.deepEqual(fs.readdirSync(dir), ['entry.md']);
});

function withoutLinks(t, path) {
  const link = fs.linkSync;
  const mock = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === path) throw Object.assign(new Error('injected link failure'), { code: 'ENOTSUP' });
    return link(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test('createFile without the copy option refuses where hard links are missing and leaves no destination', t => {
  const dir = folder(t);
  const path = join(dir, 'entry.md');
  withoutLinks(t, path);
  assert.throws(() => createFile(path, 'entry bytes'), { code: 'ENOTSUP' });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('recoverable publication refuses where hard links are missing and leaves no destination', t => {
  const dir = folder(t);
  const path = join(dir, 'entry.md');
  withoutLinks(t, path);
  let notified = false;
  assert.throws(() => publishRecoverably(path, 'entry bytes', () => {}, () => { notified = true; }), { code: 'ENOTSUP' });
  assert.equal(notified, false);
  assert.deepEqual(fs.readdirSync(dir), []);
});
