import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageTarget, serveFile } from '../bin/lib/serve-file.ts';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-serve-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('serveFile refuses a backslash path even when that file exists', {
  skip: process.platform === 'win32' && 'Windows uses backslashes as path separators',
}, (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'assets'));
  writeFileSync(join(ws, 'assets', 'a\\b.html'), '<p>Backslash filename</p>');
  assert.deepEqual(serveFile(ws, '/assets/a%5Cb.html'), { status: 404 });
});

test('serveFile refuses a directory with and without bytes', (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'assets', 'sub'), { recursive: true });
  assert.deepEqual(serveFile(ws, '/assets/sub', { bytes: false }), { status: 404 }, 'without bytes');
  assert.deepEqual(serveFile(ws, '/assets/sub'), { status: 404 }, 'with bytes');
});

test('serveFile refuses a rubric in workspace fit scratch', (t) => {
  const ws = workspace(t);
  const folder = `.teach-fit/${'ab'.repeat(32)}`;
  mkdirSync(join(ws, folder), { recursive: true });
  writeFileSync(join(ws, folder, 'rubric.md'), 'Private interview answer.\n');
  assert.deepEqual(serveFile(ws, `/${folder}/rubric.md`), { status: 404 });
});

test('serveFile uses application/octet-stream for an unknown extension', (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'assets'));
  writeFileSync(join(ws, 'assets', 'data.bin'), 'File contents');
  assert.equal(serveFile(ws, '/assets/data.bin').type, 'application/octet-stream');
});

test('serveFile refuses a request for an allowlisted folder path occupied by a regular file', (t) => {
  const ws = workspace(t);
  writeFileSync(join(ws, 'assets'), 'Regular file named assets');
  assert.deepEqual(serveFile(ws, '/assets'), { status: 404 });
});


const imageDirs = ['lessons'];

test('imageTarget uses a caller folder outside the serving allowlist', (t) => {
  const ws = workspace(t);
  const pages = join(ws, 'pages');
  mkdirSync(pages);
  const bytes = Buffer.from('Image bytes');
  writeFileSync(join(pages, 'plot.png'), bytes);
  assert.deepEqual(imageTarget(ws, pages, 'plot.png', { dirs: ['pages'] }),
    { path: 'pages/plot.png', ok: true, body: bytes });
});

test('imageTarget refuses an image outside the caller folders', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  mkdirSync(join(ws, 'brand'));
  writeFileSync(join(ws, 'brand', 'logo.png'), 'Image bytes');
  assert.deepEqual(imageTarget(ws, lessons, '../brand/logo.png', { dirs: imageDirs }), { path: 'brand/logo.png', ok: false, body: null });
});

test('imageTarget refuses an image when an allowed folder follows a disallowed first folder', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  mkdirSync(join(ws, 'brand', 'lessons'), { recursive: true });
  writeFileSync(join(ws, 'brand', 'lessons', 'a.png'), 'Image bytes');
  assert.deepEqual(imageTarget(ws, lessons, '/brand/lessons/a.png', { dirs: imageDirs }),
    { path: 'brand/lessons/a.png', ok: false, body: null });
});

test('imageTarget drops a query containing a line break', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  writeFileSync(join(lessons, 'a.png'), 'Image bytes');
  const { path, ok } = imageTarget(ws, lessons, 'a.png?x\ny', { bytes: false, dirs: imageDirs });
  assert.deepEqual({ path, ok }, { path: 'lessons/a.png', ok: true });
});

test('imageTarget uses the first folder when the filename starts with a line break', {
  skip: process.platform === 'win32' && 'Windows does not allow line breaks in filenames',
}, (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  writeFileSync(join(lessons, '\nb.png'), 'Image bytes');
  const { path, ok } = imageTarget(ws, lessons, '%0Ab.png', { bytes: false, dirs: imageDirs });
  assert.deepEqual({ path, ok }, { path: 'lessons/\nb.png', ok: true });
});

test('imageTarget drops a fragment even when it contains a question mark', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  writeFileSync(join(lessons, 'a.png'), 'Image bytes');
  const fragment = imageTarget(ws, lessons, 'a.png#frag', { bytes: false, dirs: imageDirs });
  assert.deepEqual({ path: fragment.path, ok: fragment.ok }, { path: 'lessons/a.png', ok: true });
  const withQuery = imageTarget(ws, lessons, 'a.png#frag?x', { bytes: false, dirs: imageDirs });
  assert.deepEqual({ path: withQuery.path, ok: withQuery.ok }, { path: 'lessons/a.png', ok: true });
});

test('imageTarget refuses a backslash and preserves the src path as written', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(join(lessons, 'figures'), { recursive: true });
  writeFileSync(join(lessons, 'figures\\plot.png'), 'Image bytes');
  assert.deepEqual(imageTarget(ws, lessons, 'figures\\plot.png?size=small#caption', { dirs: imageDirs }),
    { path: 'figures\\plot.png', ok: false, body: null });
});

test('imageTarget decodes the image filename once', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  const bytes = Buffer.from('Image bytes');
  writeFileSync(join(lessons, 'a%20b.png'), bytes);
  assert.deepEqual(imageTarget(ws, lessons, 'a%2520b.png', { dirs: imageDirs }), { path: 'lessons/a%20b.png', ok: true, body: bytes });
  assert.deepEqual(imageTarget(ws, lessons, 'a%20b.png', { dirs: imageDirs }), { path: 'lessons/a b.png', ok: false, body: null });
});
