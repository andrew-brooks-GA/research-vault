import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { REPO_ROOT } from './helpers.mjs';
import { upgradeTeachAssets } from '../bin/lib/teach-assets.ts';
import { run } from '../bin/commands/teach.ts';
import { serveFile } from '../bin/lib/serve-file.ts';

const shipped = join(REPO_ROOT, 'skills/research-teach/assets/teach-2');
const names = ['bundle.json', 'lesson.css', 'quiz.js', 'reading.html'];

// Source-scan guard: learner labels agree across the format, page models, shipped CSS and fixtures.
for (const [block, label] of [['fact', 'the facts'], ['example', 'worked example']]) {
  test(`${block} blocks use the learner label "${label}" in the format and shipped pages`, () => {
    const format = readFileSync(join(REPO_ROOT, 'skills/research-teach/LESSON-FORMAT.md'), 'utf8');
    assert.ok(format.includes(`| \`${block}\` | ${label} |`), 'Blocks table');
    const pages = [
      'skills/research-teach/LESSON-FORMAT.md',
      'skills/research-teach/assets/reading.html',
      'skills/research-teach/assets/teach-2/reading.html',
      'test/fixtures/teach/lessons/0001-good.html',
      'test/fixtures/teach/lessons/0004-tool-fxctl.html',
      'test/fixtures/teach/lessons/0005-diagnose-fx.html',
    ];
    for (const file of pages) {
      const sections = [...readFileSync(join(REPO_ROOT, file), 'utf8').matchAll(new RegExp(`<section\\b[^>]*data-block="${block}"[^>]*>`, 'g'))];
      if (!file.startsWith('test/')) assert.ok(sections.length, file);
      for (const [section] of sections) assert.ok(section.includes(`aria-label="${label}"`), `${file}: ${section}`);
    }
    for (const file of ['skills/research-teach/assets/lesson.css', 'skills/research-teach/assets/teach-2/lesson.css']) {
      assert.ok(readFileSync(join(REPO_ROOT, file), 'utf8').includes(`[data-block="${block}"]::before { content: "${label}"; }`), file);
    }
  });
}

function snapshot(dir) {
  return readdirSync(dir).sort().flatMap(name => {
    const file = join(dir, name);
    const stat = lstatSync(file);
    return stat.isSymbolicLink() ? [[name, 'link', readlinkSync(file)]] : stat.isDirectory()
      ? [[name, 'directory'], ...snapshot(file).map(([child, ...rest]) => [name + '/' + child, ...rest])]
      : [[name, readFileSync(file)]];
  });
}
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'rv-assets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'course');
  mkdirSync(ws);
  for (const name of ['assets', 'lessons', 'brand', '.teach-state']) mkdirSync(join(ws, name));
  for (const name of ['MISSION.md', 'assets/quiz.js', 'assets/lesson.css', 'assets/reading.html', 'lessons/0001-old.html', 'brand/brand.json', '.teach-state/course.json']) writeFileSync(join(ws, name), 'keep ' + name);
  return { root, ws, target: join(ws, 'assets/teach-2') };
}

test('shipped teach-2 manifest pins every bundle file; regenerate with node scripts/teach-bundle.mjs', async () => {
  const { ASSET_BUNDLE } = await import('../skills/research-teach/assets/teach-2/quiz.js');
  assert.equal(ASSET_BUNDLE, 'teach-2');
  const message = 'Regenerate bundle.json with node scripts/teach-bundle.mjs';
  assert.ok(existsSync(join(shipped, 'bundle.json')), message);
  const manifest = JSON.parse(readFileSync(join(shipped, 'bundle.json'), 'utf8'));
  assert.deepEqual([manifest.format, manifest.bundle, Object.keys(manifest.files).sort()], [2, 'teach-2', ['lesson.css', 'quiz.js', 'reading.html']], message);
  for (const [name, hash] of Object.entries(manifest.files)) assert.equal(createHash('sha256').update(readFileSync(join(shipped, name))).digest('hex'), hash, message);
});

test('assets upgrade installs only the complete bundle and preserves old pages assets brand and state', t => {
  const { ws, target } = workspace(t);
  const before = snapshot(ws);
  upgradeTeachAssets(ws);
  assert.deepEqual(readdirSync(target).sort(), names);
  for (const name of names) assert.deepEqual(readFileSync(join(target, name)), readFileSync(join(shipped, name)));
  assert.deepEqual(snapshot(ws).filter(([name]) => !name.startsWith('assets/teach-2')), before);
});

test('assets upgrade accepts an identical complete bundle without changing names or bytes', t => {
  const { ws } = workspace(t);
  upgradeTeachAssets(ws);
  const before = snapshot(ws);
  upgradeTeachAssets(ws);
  assert.ok(existsSync(join(ws, 'assets/teach-2/bundle.json')));
  assert.deepEqual(snapshot(ws), before);
});

for (const kind of ['partial', 'different', 'extra']) test(`assets upgrade refuses ${kind} bundles without writes`, t => {
  const { ws, target } = workspace(t);
  mkdirSync(target);
  if (kind !== 'partial') cpSync(shipped, target, { recursive: true });
  writeFileSync(join(target, kind === 'extra' ? 'extra.txt' : 'lesson.css'), 'existing bytes');
  const before = snapshot(ws);
  assert.throws(() => upgradeTeachAssets(ws), /bundle|teach-2/);
  assert.deepEqual(snapshot(ws), before);
});

for (const place of ['assets', 'bundle', 'file']) test(`assets upgrade refuses linked ${place} paths and preserves the outside location`, t => {
  const { root, ws, target } = workspace(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'lesson.css'), 'outside');
  if (place === 'assets') { rmSync(join(ws, 'assets'), { recursive: true }); symlinkSync(outside, join(ws, 'assets'), 'dir'); }
  if (place === 'bundle') symlinkSync(outside, target, 'dir');
  if (place === 'file') { mkdirSync(target); symlinkSync(join(outside, 'lesson.css'), join(target, 'lesson.css')); }
  const before = snapshot(root);
  assert.throws(() => upgradeTeachAssets(ws), /bundle|teach-2|workspace/);
  assert.deepEqual(snapshot(root), before);
});

test('teach assets upgrade routes an explicit workspace to the bundle installer', { timeout: 5000 }, async t => {
  const { ws, target } = workspace(t);
  assert.equal(await run({ _: ['teach', 'assets', 'upgrade', ws] }), 0);
  assert.deepEqual(readdirSync(target).sort(), names);
});

test('serve keeps format 2 bundle URLs and returns workspace bytes independently of legacy assets', t => {
  const { ws, target } = workspace(t);
  upgradeTeachAssets(ws);
  const html = '<html><head><link rel="stylesheet" href="../assets/teach-2/lesson.css"></head><body data-lesson-format="2" data-asset-bundle="teach-2"><script type="module" src="../assets/teach-2/quiz.js"></script></body></html>';
  writeFileSync(join(ws, 'lessons/0002-new.html'), html);
  assert.match(String(serveFile(ws, '/lessons/0002-new.html').body), /src="..\/assets\/teach-2\/quiz.js"/);
  for (const name of ['lesson.css', 'quiz.js']) {
    const reply = serveFile(ws, '/assets/teach-2/' + name);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, readFileSync(join(target, name)));
    assert.deepEqual(serveFile(ws, '/assets/' + name).body, Buffer.from('keep assets/' + name));
  }
  rmSync(join(target, 'quiz.js'));
  assert.equal(serveFile(ws, '/assets/teach-2/quiz.js').status, 404);
});

test('bundle manifest regeneration hashes raw bytes under the fixed format and bundle identity', async t => {
  const { bundleManifest } = await import('../scripts/teach-bundle.mjs');
  const { ws } = workspace(t);
  for (const name of ['lesson.css', 'quiz.js', 'reading.html']) writeFileSync(join(ws, name), 'abc');
  assert.deepEqual(bundleManifest(ws), { format: 2, bundle: 'teach-2', files: {
    'lesson.css': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'quiz.js': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'reading.html': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  } });
});

test('assets upgrade exposes the complete bundle only by renaming its staging directory', async t => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { ws, target } = workspace(t);
  const rename = fs.renameSync;
  const moves = [];
  t.mock.method(fs, 'renameSync', (source, destination) => {
    assert.equal(existsSync(target), false);
    assert.deepEqual(readdirSync(source).sort(), names);
    for (const name of names) assert.deepEqual(readFileSync(join(source, name)), readFileSync(join(shipped, name)));
    moves.push(destination);
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  try { upgradeTeachAssets(ws); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.deepEqual(moves, [target]);
  assert.deepEqual(readdirSync(join(ws, 'assets')).sort(), ['lesson.css', 'quiz.js', 'reading.html', 'teach-2']);
});
