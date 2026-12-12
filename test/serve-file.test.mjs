import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageTarget, labStepsHtml, navHtml, serveFile } from '../bin/lib/serve-file.ts';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-serve-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('serveFile refuses a backslash path even when that file exists', {
  skip: process.platform === 'win32' && 'Windows uses backslashes as path separators',
}, (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'lessons'));
  writeFileSync(join(ws, 'lessons', 'a\\b.html'), '<p>Backslash filename</p>');
  assert.deepEqual(serveFile(ws, '/lessons/a%5Cb.html'), { status: 404 });
});

test('serveFile refuses a directory with and without bytes', (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'lessons', 'sub'), { recursive: true });
  assert.deepEqual(serveFile(ws, '/lessons/sub', { bytes: false }), { status: 404 }, 'without bytes');
  assert.deepEqual(serveFile(ws, '/lessons/sub'), { status: 404 }, 'with bytes');
});

test('serveFile refuses a rubric in workspace fit scratch', (t) => {
  const ws = workspace(t);
  const folder = `.teach-fit/${'ab'.repeat(32)}`;
  mkdirSync(join(ws, folder), { recursive: true });
  writeFileSync(join(ws, folder, 'rubric.md'), 'Private interview answer.\n');
  assert.deepEqual(serveFile(ws, `/${folder}/rubric.md`), { status: 404 });
});

test('serveFile footnotes citations on a reference page', (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'reference'));
  writeFileSync(join(ws, 'reference', 'guide.html'),
    '<p><a data-cite="x">Source</a></p><section data-block="sources"><a data-cite="x">Source</a></section>');
  const { body } = serveFile(ws, '/reference/guide.html', { titles: { x: 'Example source' } });
  assert.equal(body, '<p><a data-cite="x" class="cite" href="#src-x" title="Example source">[1]</a></p>' +
    '<section data-block="sources"><a data-cite="x" href="#src-x" id="src-x">[1] Example source</a></section>');
});

test('serveFile numbers footnotes in sources-block order', (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'reference'));
  writeFileSync(join(ws, 'reference', 'guide.html'),
    '<p><a data-cite="second">Source</a></p>' +
    '<section data-block="sources"><a data-cite="first">First</a><a data-cite="second">Second</a></section>');
  assert.equal(serveFile(ws, '/reference/guide.html').body,
    '<p><a data-cite="second" class="cite" href="#src-second" title="second">[2]</a></p>' +
    '<section data-block="sources"><a data-cite="first" href="#src-first" id="src-first">[1] first</a>' +
    '<a data-cite="second" href="#src-second" id="src-second">[2] second</a></section>');
});

test('serveFile leaves lab steps out of a reference page that names a manifest lab', (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'reference'));
  mkdirSync(join(ws, 'labs'));
  const script = '#!/bin/sh\nexit 0\n';
  const sha256 = createHash('sha256').update(script).digest('hex');
  writeFileSync(join(ws, 'labs', 'up.sh'), script);
  writeFileSync(join(ws, 'labs', 'down.sh'), script);
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({
    version: 1, labs: { demo: {
      cost: 'No downloads', timeout: 60,
      up: { script: 'labs/up.sh', sha256 }, down: { script: 'labs/down.sh', sha256 },
    } },
  }));
  const html = '<section data-block="lab" data-lab="demo"><p>Instructions</p></section>';
  writeFileSync(join(ws, 'reference', 'guide.html'), html);
  const { status, body } = serveFile(ws, '/reference/guide.html');
  assert.deepEqual({ status, body }, { status: 200, body: html });
});

test('serveFile uses application/octet-stream for an unknown extension', (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'assets'));
  writeFileSync(join(ws, 'assets', 'data.bin'), 'File contents');
  assert.equal(serveFile(ws, '/assets/data.bin').type, 'application/octet-stream');
});

test('serveFile serves a lesson naming the inherited lab id constructor unchanged', (t) => {
  const ws = workspace(t);
  mkdirSync(join(ws, 'lessons'));
  mkdirSync(join(ws, 'labs'));
  writeFileSync(join(ws, 'labs', 'labs.json'), '{"version":1,"labs":{}}');
  const html = '<section data-block="lab" data-lab="constructor"><p>Instructions</p></section>';
  writeFileSync(join(ws, 'lessons', '0001-lab.html'), html);
  const { status, body } = serveFile(ws, '/lessons/0001-lab.html');
  assert.deepEqual({ status, body }, { status: 200, body: html });
});

function labLesson(t, id) {
  const ws = workspace(t);
  mkdirSync(join(ws, 'lessons'));
  mkdirSync(join(ws, 'labs'));
  const contents = '#!/bin/sh\nexit 0\n';
  const sha256 = createHash('sha256').update(contents).digest('hex');
  const step = (name) => {
    const script = `labs/${name}.sh`;
    writeFileSync(join(ws, script), contents);
    return { script, sha256 };
  };
  const up = step('up');
  const down = step('down');
  const verify = step('verify');
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({
    version: 1, labs: {
      plain: { cost: 'No downloads', timeout: 60, up, down },
      checked: { cost: 'One download', timeout: 60, up, down, verify },
    },
  }));
  writeFileSync(join(ws, 'lessons', '0001-lab.html'), `<section data-block="lab" data-lab="${id}"></section>`);
  return ws;
}

test('serveFile renders the steps for the lab named in the lesson', (t) => {
  const ws = labLesson(t, 'checked');
  assert.equal(serveFile(ws, '/lessons/0001-lab.html').body,
    '<section data-block="lab" data-lab="checked"><p class="lab-cost">One download</p>' +
    '<details class="lab-scripts"><summary>What the Run, Check my work and Reset buttons run on this computer</summary>' +
    '<pre>labs/up.sh</pre><pre>labs/verify.sh</pre><pre>labs/down.sh</pre></details></section>');
});

test('serveFile omits the verify step for a lab without one', (t) => {
  const ws = labLesson(t, 'plain');
  assert.equal(serveFile(ws, '/lessons/0001-lab.html').body,
    '<section data-block="lab" data-lab="plain"><p class="lab-cost">No downloads</p>' +
    '<details class="lab-scripts"><summary>What the Run and Reset buttons run on this computer</summary>' +
    '<pre>labs/up.sh</pre><pre>labs/down.sh</pre></details></section>');
});

test('labStepsHtml lists each script under a closed details with a learner-facing summary', () => {
  const html = labStepsHtml({ cost: 'c', up: { script: 'labs/a/up.sh' }, verify: { script: 'labs/verify-0001.sh' }, down: { script: 'labs/a/down.sh' } });
  const details = /<details\b([^>]*)>([\s\S]*)<\/details>/.exec(html);
  assert.ok(details, html);
  assert.doesNotMatch(details[1], /\bopen\b/);
  assert.match(details[2], /^<summary>What the Run, Check my work and Reset buttons run on this computer<\/summary>/);
  for (const script of ['labs/a/up.sh', 'labs/verify-0001.sh', 'labs/a/down.sh']) assert.ok(details[2].includes(`<pre>${script}</pre>`), script);
  assert.doesNotMatch(html, /The author ran/);
});

test('serveFile marks a live lab with a verify step as verifiable', (t) => {
  const ws = labLesson(t, 'checked');
  const { body } = serveFile(ws, '/lessons/0001-lab.html', { lab: 'live' });
  assert.equal(body?.split('>', 1)[0], '<section data-block="lab" data-lab="checked" data-lab-live data-lab-verify');
});

test('serveFile marks a lab without a verify step as live without a verify attribute', (t) => {
  const ws = labLesson(t, 'plain');
  const { body } = serveFile(ws, '/lessons/0001-lab.html', { lab: 'live' });
  assert.equal(body?.split('>', 1)[0], '<section data-block="lab" data-lab="plain" data-lab-live');
});

test('serveFile refuses a request for an allowlisted folder path occupied by a regular file', (t) => {
  const ws = workspace(t);
  writeFileSync(join(ws, 'lessons'), 'Regular file named lessons');
  assert.deepEqual(serveFile(ws, '/lessons'), { status: 404 });
});

test('navHtml escapes the next page title', () => {
  const index = { pages: [
    { id: '0001-start', path: '/lessons/0001-start.html', title: 'Start' },
    { id: 'next', path: '/reference/next.html', title: 'A < B & "C"' },
  ] };
  assert.match(navHtml(index, '0001-start'), /<a class="lesson-nav-next" href="\/reference\/next\.html">A &lt; B &amp; &quot;C&quot; &#8594;<\/a>/);
});

test('navHtml escapes the href of a previous page link', () => {
  const index = { pages: [
    { id: 'previous', path: '/reference/a&"b".html', title: 'Previous' },
    { id: '0001-start', path: '/lessons/0001-start.html', title: 'Start' },
  ] };
  assert.match(navHtml(index, '0001-start'), /<a class="lesson-nav-prev" href="\/reference\/a&amp;&quot;b&quot;\.html">&#8592; Previous<\/a>/);
});

test('imageTarget refuses an image in brand with the default options', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  mkdirSync(join(ws, 'brand'));
  writeFileSync(join(ws, 'brand', 'logo.png'), 'Image bytes');
  assert.equal(serveFile(ws, '/brand/logo.png').status, 200);
  assert.deepEqual(imageTarget(ws, lessons, '../brand/logo.png'), { path: 'brand/logo.png', ok: false, body: null });
});

test('imageTarget refuses an image when an allowed folder follows a disallowed first folder', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  mkdirSync(join(ws, 'brand', 'lessons'), { recursive: true });
  writeFileSync(join(ws, 'brand', 'lessons', 'a.png'), 'Image bytes');
  assert.equal(serveFile(ws, '/brand/lessons/a.png').status, 200);
  assert.deepEqual(imageTarget(ws, lessons, '/brand/lessons/a.png'),
    { path: 'brand/lessons/a.png', ok: false, body: null });
});

test('imageTarget drops a query containing a line break', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  writeFileSync(join(lessons, 'a.png'), 'Image bytes');
  const { path, ok } = imageTarget(ws, lessons, 'a.png?x\ny', { bytes: false });
  assert.deepEqual({ path, ok }, { path: 'lessons/a.png', ok: true });
});

test('imageTarget uses the first folder when the filename starts with a line break', {
  skip: process.platform === 'win32' && 'Windows does not allow line breaks in filenames',
}, (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  writeFileSync(join(lessons, '\nb.png'), 'Image bytes');
  const { path, ok } = imageTarget(ws, lessons, '%0Ab.png', { bytes: false });
  assert.deepEqual({ path, ok }, { path: 'lessons/\nb.png', ok: true });
});

test('imageTarget drops a fragment even when it contains a question mark', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  writeFileSync(join(lessons, 'a.png'), 'Image bytes');
  const fragment = imageTarget(ws, lessons, 'a.png#frag', { bytes: false });
  assert.deepEqual({ path: fragment.path, ok: fragment.ok }, { path: 'lessons/a.png', ok: true });
  const withQuery = imageTarget(ws, lessons, 'a.png#frag?x', { bytes: false });
  assert.deepEqual({ path: withQuery.path, ok: withQuery.ok }, { path: 'lessons/a.png', ok: true });
});

test('imageTarget refuses a backslash and preserves the src path as written', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(join(lessons, 'figures'), { recursive: true });
  writeFileSync(join(lessons, 'figures\\plot.png'), 'Image bytes');
  assert.deepEqual(imageTarget(ws, lessons, 'figures\\plot.png?size=small#caption'),
    { path: 'figures\\plot.png', ok: false, body: null });
});

test('imageTarget decodes the image filename once', (t) => {
  const ws = workspace(t);
  const lessons = join(ws, 'lessons');
  mkdirSync(lessons);
  const bytes = Buffer.from('Image bytes');
  writeFileSync(join(lessons, 'a%20b.png'), bytes);
  assert.deepEqual(imageTarget(ws, lessons, 'a%2520b.png'), { path: 'lessons/a%20b.png', ok: true, body: bytes });
  assert.deepEqual(imageTarget(ws, lessons, 'a%20b.png'), { path: 'lessons/a b.png', ok: false, body: null });
});
