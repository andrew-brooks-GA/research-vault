import { lessonReaderSnapshot } from '../bin/lib/lesson-inputs.ts';
import { gatePut, seedLessonReceipts, lessonChecks, lessonReply } from './teach-gate-fixture.mjs';
import { upgradeTeachAssets } from '../bin/lib/teach-assets.ts';
// Spec 48 Tests items 1, 3, 4, 5 and 6: `teach export`, on workspaces built here (nothing under test/fixtures/teach/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, constants, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, symlinkSync, rmSync, lstatSync, realpathSync, chmodSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { fixtureVault, put, testEnv } from './helpers.mjs';
import { recordVerdict, appendLedgerRow, ledgerKey } from '../bin/lib/gate.ts';
import { acceptFixtureFit, runFitFixtureNode } from './fit-fixture.mjs';
import { readLessonState, serveFile, navHtml, extractCites } from '../bin/lib/teach.ts';
import { lessonIndex } from '../bin/lib/teach-pages.ts';
import { MENTION_RE, exportWorkspace, exportPage } from '../bin/lib/teach-export.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { createHash } from 'node:crypto';
import { CONNECT_LEAD } from '../bin/lib/lesson.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'research-vault.mjs');
const ASSETS = join(ROOT, 'skills', 'research-teach', 'assets');
const tempRoot = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

const quiz = (correct) => `<section data-block="quiz" aria-label="check yourself"><script type="application/json" data-quiz>${
  JSON.stringify({ items: correct.map((c, i) => ({ q: `q${i}`, options: ['a', 'b', 'c'], correct: c, why: ['1', '2', '3'] })) })}</script></section>`;
const lessonHtml = (id, title, middle) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="stylesheet" href="../assets/lesson.css"></head>
<body${id === '0002-two' ? '' : ` data-lesson="${id}"`}>
<h1>${title}</h1>
<section data-block="prereq"><p>See <a href="../GLOSSARY.md#term">Term</a> and <a href="../reference/note.html">the note</a>.</p></section>
${middle}
<section data-block="sources"><ul><li><a data-cite="2026-01-01-fx-doc" href="https://example.org/fx">fx doc</a> (recommended read)</li><li><a data-cite="2026-01-01-fx-snippet">snippet</a></li></ul></section>
<section data-block="followup"><p>You hold it now. You can ask Claude follow-up questions in the terminal where this course runs.</p></section>
<script type="module" src="../assets/quiz.js"></script>
</body></html>
`;
const README = ['# Learn fx', '', '## What this is for', 'Predicting fx.', '', '## How to take it',
  'Run `teach serve` and open the address in Claude Code.', '', '## Lesson map', 'Two lessons, see [the first](/lessons/0001-one.html).', ''].join('\n');

// A bound repo with every gated workspace page passed by the gate unless `ungated` names it.
function exportRepo({ ungated = [], step = 'Run <code>fx(3)</code> and look for 18.', cite = '2026-01-01-fx-experiment', workspace = 'learn-ws', mission = '# Mission\n\n## Success looks like\n\n- One\n', edit = () => {} } = {}) {
  const repo = tempRoot('rv-teach-export-');
  const vault = fixtureVault(join(repo, 'research'));
  put(vault, 'source', '2026-02-02-tricky', { source_type: 'article', source_url: 'javascript:alert(1)', summary: 'A <b>bold</b> & "quoted" summary', title: 'Tricky <script>alert(1)</script>' });
  writeFileSync(join(repo, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  const ws = join(repo, workspace);
  for (const d of ['lessons/files/0002-lab', 'reference', 'assets', 'attempts', 'evidence/0001', 'learning-records']) mkdirSync(join(ws, d), { recursive: true });
  writeFileSync(join(ws, 'MISSION.md'), mission);
  writeFileSync(join(ws, 'PATH.md'), '# Path\n\n1. One | after: floor | lesson: 0001-one\n2. Two | after: 1 | lesson: 0002-two\n');
  writeFileSync(join(ws, 'NOTES.md'), 'private notes\n');
  writeFileSync(join(ws, 'GLOSSARY.md'), '# Glossary\n\n## Term\n\nA word.\n');
  writeFileSync(join(ws, 'README.md'), README);
  writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'), '---\ntype: attempt\n---\n');
  writeFileSync(join(ws, 'evidence', '0001', 'run.sh'), 'echo hi\n');
  writeFileSync(join(ws, 'learning-records', '0001-x.md'), '# x\n');
  writeFileSync(join(ws, 'lessons', '0001-one.html'), lessonHtml('0001-one', 'One &amp; only',
    `<section data-block="model"><p>The error is terminal for the run. <a data-cite="2026-01-01-fx-doc">[1]</a> <a data-cite="${cite}">[3]</a></p></section>\n${quiz([0, 1])}\n<section data-block="connect"><p>${CONNECT_LEAD}</p><p>How does fx relate to n?</p></section>`));
  writeFileSync(join(ws, 'lessons', '0002-two.html'), lessonHtml('0002-two', 'Two', `${quiz([2])}\n<section data-block="step"><p>${step}</p><pre><code>$ echo in the terminal</code></pre>` +
    '<pre>open it in the terminal</pre><p>Then <code>Claude Code</code> runs.</p></section>'));
  writeFileSync(join(ws, 'lessons', 'files', '0002-lab', 'check.sh'), 'exit 0\n');
  writeFileSync(join(ws, 'lessons', 'files', '0002-lab', 'page.html'), '<html><body>lab page</body></html>\n');
  writeFileSync(join(ws, 'reference', 'note.html'), '<!doctype html><html><head><title>The note</title><link rel="stylesheet" href="../assets/lesson.css"></head><body><h1>The note</h1>\n' +
    '<div data-block="note" data-cite="2026-02-02-tricky"><p>A note. <img src="../assets/fig.svg" alt="fig"></p></div></body></html>\n');
  writeFileSync(join(ws, 'assets', 'fig.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  writeFileSync(join(ws, 'assets', 'quiz.js'), 'old workspace copy\n');
  edit(ws, vault);
  for (const f of ['lessons/0001-one.html', 'lessons/0002-two.html', 'reference/note.html', 'README.md']) {
    if (ungated.includes(f)) continue;
    const page = join(ws, f);
    if (readFileSync(page, 'utf8').includes('data-lesson-format="2"')) {
      upgradeTeachAssets(ws);
      if (!existsSync(join(ws, 'evidence/0001/PLAN.md'))) gatePut(ws, 'evidence/0001/PLAN.md', '# Plan\n## Inventory\n');
      seedLessonReceipts(ws, page, vault);
    }
    recordVerdict(repo, page, 'PASS');
    acceptFixtureFit(repo, page);
  }
  return { repo, vault, ws };
}
const exportCli = (args, { cwd, env } = {}) => spawnSync(process.execPath, [BIN, 'teach', 'export', ...args], {
  cwd, env: testEnv(env), encoding: 'utf8', timeout: 30000,
});
const cli = (...a) => exportCli(a);
const outDir = () => join(tempRoot('rv-teach-export-out-'), 'site');
const tree = (dir, rel = '') => readdirSync(join(dir, rel), { withFileTypes: true })
  .flatMap((d) => (d.isDirectory() ? tree(dir, posix.join(rel, d.name)) : [posix.join(rel, d.name)])).sort();
const snapshot = (ws) => tree(ws).map((name) => [name, readFileSync(join(ws, name))]);
const read = (out, p) => readFileSync(join(out, p), 'utf8');
// Execute the delivered classic script and check its results-file contract.
function assertExportedQuiz(out) {
  const context = vm.createContext({});
  new vm.Script(read(out, 'assets/quiz.js')).runInContext(context, { timeout: 1000 });
  const result = vm.runInContext("resultsFile('example', [{ lesson: '0001-one', answers: [1], at: '2026-01-01', total: 1, wrong: [], extra: true }])", context, { timeout: 1000 });
  assert.deepEqual(JSON.parse(result), { format: 'research-vault-attempts', version: 1, workspace: 'example', attempts: [{ lesson: '0001-one', answers: [1], at: '2026-01-01', total: 1, wrong: [] }] });
}
const lines = (r, prefix) => r.stdout.split('\n').filter((l) => l.startsWith(prefix));

// The multiline workspace path cannot appear on a single line of a fit reader prompt.
// A mission without interview answers lets the fit gate record FITS without reader replies.
const relativeOutputFixture = { workspace: 'author\nfringe: complete\nedges: none\ncourse', mission: '# Mission\n' };

test('teach export leaves workspace fit scratch out of the copy', (t) => {
  const { repo, vault, ws } = exportRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const folder = join(ws, '.teach-fit', 'ab'.repeat(32));
  mkdirSync(folder, { recursive: true });
  const rubric = join(folder, 'rubric.md');
  writeFileSync(rubric, 'Private interview answer.\n');
  const out = join(repo, 'copy');
  const result = cli(ws, '--vault', vault, '--out', out);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(out, 'index.html')));
  assert.equal(existsSync(join(out, '.teach-fit')), false);
  assert.equal(readFileSync(rubric, 'utf8'), 'Private interview answer.\n');
});

test('teach export escapes a relative output path in its refusal', (t) => {
  const { repo, vault, ws } = exportRepo(relativeOutputFixture);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(ws, 'copy'), 'Keep this file.\n');
  const before = snapshot(ws);
  const r = exportCli(['--vault', vault, '--out', 'copy'], { cwd: ws });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `teach export: --out "${repo}/author\\nfringe: complete\\nedges: none\\ncourse/copy" [path escaped] exists and is not an empty directory\n`);
  assert.deepEqual(snapshot(ws), before);
});

test('teach export escapes a relative output path in its write summary', (t) => {
  const { repo, vault, ws } = exportRepo(relativeOutputFixture);
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const r = exportCli(['--vault', vault, '--out', 'copy'], { cwd: ws });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r, 'wrote '), [`wrote 12 files to "${repo}/author\\nfringe: complete\\nedges: none\\ncourse/copy" [path escaped]`]);
  assert.ok(existsSync(join(ws, 'copy', 'index.html')));
});

test('teach export marks a multiline path in the not gated line', (t) => {
  const { repo, vault, ws } = exportRepo({ edit(ws) {
    writeFileSync(join(ws, 'assets', 'extra\nwrote 3 files to copy.html'), '<p>Extra</p>');
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const r = cli(ws, '--vault', vault, '--out', join(repo, 'copy'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r, 'not gated '), [
    'not gated lessons/files/0002-lab/page.html',
    'not gated "assets/extra wrote 3 files to copy.html" [name screened]',
  ]);
});

test('teach export screens a multiline source URL', (t) => {
  const { repo, vault, ws } = exportRepo({ edit(ws, vault) {
    put(vault, 'source', '2026-02-02-tricky', { source_type: 'article', source_url: 'not a URL\nwrote 3 files to copy' });
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const r = cli(ws, '--vault', vault, '--out', join(repo, 'copy'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r, 'source 2026-02-02-tricky '), ['source 2026-02-02-tricky not a URL wrote 3 files to copy']);
});

test('teach export prints a source URL longer than 300 code points in full', (t) => {
  const url = 'https://example.org/' + 'x'.repeat(310);
  const { repo, vault, ws } = exportRepo({ edit(_ws, vault) {
    put(vault, 'source', '2026-02-02-tricky', { source_type: 'article', source_url: url });
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const r = cli(ws, '--vault', vault, '--out', join(repo, 'copy'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r, 'source 2026-02-02-tricky '), [`source 2026-02-02-tricky ${url}`]);
});

test('teach export screens a cited id in the source line', (t) => {
  const id = '2026-02-03-hidden\u0085source';
  const { repo, vault, ws } = exportRepo({ cite: id, edit(_ws, vault) {
    put(vault, 'source', id, { source_type: 'article', source_url: 'https://example.org/hidden' });
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const r = cli(ws, '--vault', vault, '--out', join(repo, 'copy'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines(r, 'source 2026-02-03-'), ['source 2026-02-03-hidden source https://example.org/hidden']);
});

test('teach export quotes and marks both multiline paths in a case collision', (t) => {
  const { repo, vault, ws } = exportRepo({ edit(ws) {
    for (const name of ['A\ncopy.txt', 'a\ncopy.txt']) writeFileSync(join(ws, 'lessons', 'files', '0002-lab', name), name);
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  if (readdirSync(join(ws, 'lessons', 'files', '0002-lab')).filter((name) => name.endsWith('\ncopy.txt')).length !== 2) {
    return t.skip('the filesystem folds the two names together');
  }
  const out = join(repo, 'copy');
  const before = snapshot(ws);
  const r = cli(ws, '--vault', vault, '--out', out);
  assert.equal(r.status, 1);
  assert.deepEqual(lines(r, 'case-collision '), [
    'case-collision "lessons/files/0002-lab/A copy.txt" [name screened]: "lessons/files/0002-lab/a copy.txt" [name screened]',
  ]);
  assert.ok(!existsSync(out));
  assert.deepEqual(snapshot(ws), before);
});

test('teach export quotes and marks a multiline path with a secret hit', (t) => {
  const value = 'made-up-value-0123';
  const { repo, vault, ws } = exportRepo({ edit(ws) {
    writeFileSync(join(ws, 'assets', 'note\nsecret clean.svg'), `<svg><text>${value}</text></svg>`);
    mkdirSync(join(ws, 'labs'));
    const script = '#!/bin/sh\nexit 0\n';
    const command = { script: 'labs/run.sh', sha256: createHash('sha256').update(script).digest('hex') };
    writeFileSync(join(ws, 'labs', 'run.sh'), script);
    writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({
      version: 1, labs: { demo: { cost: 'Once', timeout: 60, up: command, down: command, env: ['LAB_TOKEN'] } },
    }));
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const out = join(repo, 'copy');
  const before = snapshot(ws);
  const r = exportCli([ws, '--vault', vault, '--out', out], { env: { LAB_TOKEN: value } });
  assert.equal(r.status, 1);
  assert.deepEqual(lines(r, 'secret '), ['secret "assets/note secret clean.svg" [name screened]: LAB_TOKEN']);
  assert.ok(!existsSync(out));
  assert.deepEqual(snapshot(ws), before);
});

test('teach export marks a multiline path when it has no verdict or is skipped', (t) => {
  const { repo, vault, ws } = exportRepo({ edit(ws) {
    writeFileSync(join(ws, 'reference', 'extra\nwrote 3 files to copy.html'), '<p>Extra</p>');
  } });
  const out = join(repo, 'copy');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const before = snapshot(ws);
  const r = cli(ws, '--vault', vault, '--out', out);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, 'not gated lessons/files/0002-lab/page.html\nungated "reference/extra wrote 3 files to copy.html" [name screened]\n');
  assert.ok(!existsSync(out));
  assert.deepEqual(snapshot(ws), before);
  const s = cli(ws, '--vault', vault, '--out', out, '--skip-ungated');
  assert.equal(s.status, 0, s.stderr);
  assert.deepEqual(lines(s, 'skipped '), ['skipped "reference/extra wrote 3 files to copy.html" [name screened]']);
});

test('teach export screens the path and sentence of a mention', (t) => {
  const { repo, vault, ws } = exportRepo({ edit(ws) {
    writeFileSync(join(ws, 'reference', 'extra\nwrote 3 files to copy.html'), '<p>Run\u0085teach serve here.</p>');
  } });
  const out = join(repo, 'copy');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const before = snapshot(ws);
  const r = cli(ws, '--vault', vault, '--out', out);
  assert.equal(r.status, 1);
  assert.deepEqual(lines(r, 'mention '), ['mention "reference/extra wrote 3 files to copy.html" [name screened]: Run teach serve here.']);
  assert.ok(!existsSync(out));
  assert.deepEqual(snapshot(ws), before);
});

test('teach export prints a mention sentence longer than 300 code points in full', (t) => {
  const sentence = 'Run teach serve and look for ' + 'x'.repeat(310) + '.';
  const { repo, vault, ws } = exportRepo({ step: sentence });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const out = join(repo, 'copy');
  const before = snapshot(ws);
  const r = cli(ws, '--vault', vault, '--out', out);
  assert.equal(r.status, 1);
  assert.deepEqual(lines(r, 'mention '), [`mention lessons/0002-two.html: ${sentence}`]);
  assert.ok(!existsSync(out));
  assert.deepEqual(snapshot(ws), before);
});

test('teach export screens the path and unvalidated citation of an unknown source', (t) => {
  const { repo, vault, ws } = exportRepo({ edit(ws) {
    writeFileSync(join(ws, 'reference', 'extra\nwrote 3 files to copy.html'), '<p data-cite="unknown\u0085source">A note.</p>');
  } });
  const out = join(repo, 'copy');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const before = snapshot(ws);
  const r = cli(ws, '--vault', vault, '--out', out);
  assert.equal(r.status, 1);
  assert.deepEqual(lines(r, 'unknown-source '), ['unknown-source "reference/extra wrote 3 files to copy.html" [name screened]: unknown source']);
  assert.ok(!existsSync(out));
  assert.deepEqual(snapshot(ws), before);
});

test('teach export keeps its ordinary output byte for byte', (t) => {
  const { repo, vault, ws } = exportRepo();
  const out = join(repo, 'copy');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const r = cli(ws, '--vault', vault, '--out', out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, [
    'not gated lessons/files/0002-lab/page.html',
    'source 2026-01-01-fx-doc https://example.org/fx',
    'source 2026-01-01-fx-experiment -',
    'source 2026-01-01-fx-snippet -',
    'source 2026-02-02-tricky javascript:alert(1)',
    `wrote 12 files to ${out}`, '',
  ].join('\n'));
});

for (const [kind, path, line] of [
  ['lesson page', 'lessons/0001-one.html', 'unservable "lessons/0001-one.html"'],
  ['raw asset', 'assets/fig.svg', 'unservable "assets/fig.svg"'],
  ['glossary', 'GLOSSARY.md', 'unservable "GLOSSARY.md"'],
]) {
  test(`exportWorkspace refuses an unreadable ${kind} without returning files`, (t) => {
    const ws = tempRoot('rv-teach-unreadable-');
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    for (const dir of ['lessons', 'reference', 'assets']) mkdirSync(join(ws, dir));
    const file = join(ws, path);
    writeFileSync(file, 'Fixture content.\n');
    const mode = statSync(file).mode;
    let result;
    chmodSync(file, 0o000);
    try {
      let readable = true;
      try { readFileSync(file); } catch (error) {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
        readable = false;
      }
      if (readable) return t.skip('the process can read the file with mode 000');
      result = exportWorkspace(ws, { vaultPath: ws, entries: [], env: {} });
    } finally { chmodSync(file, mode); }
    assert.equal(result.code, 1);
    assert.deepEqual(result, {
      code: 1, lines: [line], error: 'teach export: paths resolve outside their allowed locations or cannot be resolved; nothing written',
    });
    assert.deepEqual(tree(ws), [path]);
    assert.equal(readFileSync(file, 'utf8'), 'Fixture content.\n');
  });
}

for (const [behavior, path, skipUngated, line] of [
  ['refuses an unreadable lesson with no verdict even with skipUngated', 'lessons/0001-one.html', true, 'unservable "lessons/0001-one.html"'],
  ['refuses an unreadable gated page whose name is not a lesson ID', 'lessons/Intro.html', false, 'unservable "lessons/Intro.html"'],
]) {
  test(`exportWorkspace ${behavior}`, (t) => {
    const ws = tempRoot('rv-teach-unreadable-');
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    mkdirSync(join(ws, 'lessons'));
    const file = join(ws, path);
    writeFileSync(file, 'Fixture content.\n');
    const mode = statSync(file).mode;
    let result;
    chmodSync(file, 0o000);
    try {
      let readable = true;
      try { readFileSync(file); } catch (error) {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
        readable = false;
      }
      if (readable) return t.skip('the process can read the file with mode 000');
      result = exportWorkspace(ws, { vaultPath: ws, entries: [], skipUngated, env: {} });
    } finally { chmodSync(file, mode); }
    assert.deepEqual(result.lines, [line]);
    assert.equal(result.code, 1);
    assert.equal(Object.hasOwn(result, 'files'), false);
    assert.deepEqual(tree(ws), [path]);
    assert.equal(readFileSync(file, 'utf8'), 'Fixture content.\n');
  });
}

test('the exported quiz.js runs as a classic script and defines every name the module exports', async () => {
  const { ws, vault } = exportRepo();
  const result = exportWorkspace(ws, { vaultPath: vault, entries: buildManifest(vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  const script = result.files.get('assets/quiz.js');
  assert.equal(typeof script, 'string', 'assets/quiz.js');
  const context = vm.createContext({});
  new vm.Script(script, { filename: 'assets/quiz.js' }).runInContext(context, { timeout: 1000 });
  assert.doesNotMatch(script, /^(?:export|import) /m);

  // The module supplies the expected names independently of teach export.
  const quizModule = await import('../skills/research-teach/assets/quiz.js');
  const names = Object.keys(quizModule);
  assert.ok(names.length > 0);
  assert.ok(names.includes('grade'));
  assert.ok(names.includes('resultsFile'));
  for (const name of names) {
    assert.equal(vm.runInContext(`typeof ${name}`, context, { timeout: 1000 }), typeof quizModule[name], name);
  }
});

// Stage C, P10 and P16, for a learner without Claude: the copy holds the lesson's headings where the author put them, the
// stylesheet it ships styles them and spans the blocks the wide rule had left out, and Lessons sits under the README's title.
test('an exported copy carries a lesson\'s h3 headings in place, the heading styles, the wide-screen span fix and Lessons as an h2', (t) => {
  const { repo, ws } = exportRepo({ edit: (w) => {
    const page = join(w, 'lessons', '0001-one.html');
    writeFileSync(page, readFileSync(page, 'utf8').replace('<section data-block="model"><p>', '<section data-block="model"><h3>When the run stops</h3><p>'));
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const out = outDir();
  const r = cli(ws, '--out', out);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(read(out, 'lessons/0001-one.html').includes('<section data-block="model"><h3>When the run stops</h3><p>The error is terminal for the run.'));
  const css = read(out, 'assets/lesson.css');
  assert.match(css, /^h3 \{ font-size: /m);
  const spanning = css.split('@media (min-width: 1100px)')[1].match(/([^{}]*)\{ grid-column: 1 \/ -1; \}/)[1];
  for (const selector of ['[data-block="lab"]', '[data-block="readme"]', '[data-block="reading"]', 'body > h2']) assert.ok(spanning.includes(selector), selector);
  const index = read(out, 'index.html');
  assert.deepEqual(index.match(/<h1>.*?<\/h1>|<h2>Lessons<\/h2>/g), ['<h1>Learn fx</h1>', '<h2>Lessons</h2>']);
});

test('teach export writes a copy that opens from file://: the served file set, deferred classic quiz tags, built-in navs, relative links only (spec 48 test 1)', () => {
  const { ws } = exportRepo();
  const out = outDir();
  const r = cli(ws, '--out', out);
  assert.equal(r.stderr, '');
  assert.equal(r.status, 0, r.stdout);
  // The expected set, from lessonIndex and serveFile: every page and other file teach serve returns, less HTML under
  // lessons/files/ and the workspace's own quiz.js, plus the pages the export builds.
  const idx = lessonIndex(ws);
  const served = ['assets/fig.svg', 'assets/quiz.js', 'lessons/files/0002-lab/check.sh', 'lessons/files/0002-lab/page.html', 'NOTES.md', 'attempts/a-20260101-120000-0001.md']
    .filter((p) => serveFile(ws, `/${p}`, { bytes: false }).status === 200);
  assert.deepEqual(served, ['assets/fig.svg', 'assets/quiz.js', 'lessons/files/0002-lab/check.sh', 'lessons/files/0002-lab/page.html']);
  const expected = [...[...idx.lessons, ...idx.reference].map((e) => e.path.slice(1)), 'assets/fig.svg', 'lessons/files/0002-lab/check.sh',
    'index.html', 'progress.html', 'sources.html', 'GLOSSARY.md', 'assets/quiz.js', 'assets/reading.html', 'assets/lesson.css'].sort();
  assert.deepEqual(tree(out), expected);
  assert.deepEqual(lines(r, 'not gated'), ['not gated lessons/files/0002-lab/page.html']);
  assert.equal(lines(r, 'wrote').join(), `wrote ${expected.length} files to ${out}`);
  assert.equal(read(out, 'assets/lesson.css'), readFileSync(join(ASSETS, 'lesson.css'), 'utf8'), 'no workspace lesson.css: the plugin\'s');
  assertExportedQuiz(out);
  const pages = expected.filter((p) => p.endsWith('.html'));
  for (const p of pages) {
    const h = read(out, p);
    assert.ok(!h.includes('type="module"'), p);
    assert.match(h, /<body data-export="learn-ws"/, p);
    for (const m of h.matchAll(/<(script|link|img|iframe|source|video|audio)\b[^>]*\s(?:src|href)\s*=\s*(["'])(.*?)\2/gi)) {
      assert.ok(!/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(m[3]), `${p}: ${m[0]}`);
    }
    for (const m of h.matchAll(/\s(?:href|src)\s*=\s*(["'])(.*?)\1/gi)) {
      const target = m[2].split(/[?#]/)[0];
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(m[2])) continue;
      assert.ok(!m[2].startsWith('/'), `${p}: root-absolute ${m[2]}`);
      assert.ok(expected.includes(posix.normalize(posix.join(posix.dirname(p), decodeURIComponent(target)))), `${p}: ${m[2]} resolves`);
    }
  }
  assert.doesNotMatch(read(out, 'assets/lesson.css'), /url\(\s*["']?([a-z][a-z0-9+.-]*:|\/\/)|@import/i);
  const one = read(out, 'lessons/0001-one.html');
  const two = read(out, 'lessons/0002-two.html');
  for (const h of [one, two]) assert.equal((h.match(/<script defer src="\.\.\/assets\/quiz\.js"><\/script>/g) ?? []).length, 1);
  assert.match(two, /<body data-export="learn-ws" data-lesson="0002-two">/, 'data-lesson added from the file name');
  assert.match(one, /<body data-export="learn-ws" data-lesson="0001-one">/, 'kept, not doubled');
  const nav = (h) => /<nav class="lesson-nav">.*?<\/nav>/.exec(h)[0];
  const base = '<nav class="lesson-nav"><a class="lesson-nav-index" href="../index.html">All lessons</a><a class="lesson-nav-progress" href="../progress.html">Progress</a><a class="lesson-nav-reading" href="../assets/reading.html">How to read</a>';
  assert.equal(nav(one), `${base}<span class="lesson-nav-line">line 1 of 2</span><a class="lesson-nav-next" href="../lessons/0002-two.html">Two &#8594;</a></nav>`);
  assert.equal(nav(two), `${base}<a class="lesson-nav-prev" href="../lessons/0001-one.html">&#8592; One &amp;amp; only</a><span class="lesson-nav-line">line 2 of 2</span></nav>`);
  assert.equal((read(out, 'progress.html').match(/class="lesson-nav"/g) ?? []).length, 1);
  assert.match(read(out, 'progress.html'), /<script defer src="assets\/quiz\.js"><\/script>[\s\S]*<section data-block="progress"><\/section>/);
  assert.match(read(out, 'index.html'), /<a class="lesson-nav-index" href="index.html">/);
  assert.match(read(out, 'assets/reading.html'), /<a href="\.\.\/index.html">Back to the lessons<\/a>/);
  assert.match(one, /<a data-cite="2026-01-01-fx-snippet" href="\.\.\/sources.html#2026-01-01-fx-snippet" id="src-2026-01-01-fx-snippet">/);
});

test('an exported lesson with a commented-out quiz loader has one navigation bar', (t) => {
  const page = 'lessons/0001-one.html';
  const loader = '<script type="module" src="../assets/quiz.js"></script>';
  const { repo, ws, vault } = exportRepo({ edit(dir) {
    const file = join(dir, page);
    writeFileSync(file, readFileSync(file, 'utf8').replace(loader, `<!-- ${loader} -->`));
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const result = exportWorkspace(ws, { vaultPath: vault, entries: buildManifest(vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  assert.equal((result.files.get(page).match(/<nav class="lesson-nav">/g) ?? []).length, 1);
});

test('no exported page sends the learner to the terminal, teach serve or Claude Code; a mention refuses the export (spec 48 test 3)', () => {
  const { ws } = exportRepo();
  const out = outDir();
  assert.equal(cli(ws, '--out', out).status, 0);
  for (const p of tree(out).filter((f) => f.endsWith('.html') && f !== 'sources.html')) {
    const text = read(out, p).replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ').replace(/<code\b[\s\S]*?<\/code>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    assert.doesNotMatch(text, MENTION_RE, p);
  }
  const one = read(out, 'lessons/0001-one.html');
  assert.ok(one.includes('<p>Write your answer down, or send it to your instructor, in a few sentences:</p>'));
  assert.ok(one.includes('You can ask your instructor follow-up questions.'));
  assert.ok(one.includes('The error is terminal for the run.'), '"terminal" on its own passes');
  const index = read(out, 'index.html');
  assert.ok(index.includes('<h2>How to take it</h2>\n<p>Open the lessons below in order. Your quiz answers are kept in this browser; use Export my results on the Progress page and send the file to your instructor.</p>\n<h2>Lesson map</h2>'));
  assert.ok(!index.includes('teach serve'));
  // A step that sends the learner to the terminal: exit 1, a mention line, nothing written.
  const bad = exportRepo({ step: 'Type <b>fx(3)</b> in the terminal and read the answer.' });
  const out2 = outDir();
  const r = cli(bad.ws, '--out', out2);
  assert.equal(r.status, 1);
  assert.deepEqual(lines(r, 'mention'), ['mention lessons/0002-two.html: Type fx(3) in the terminal and read the answer.']);
  assert.ok(!existsSync(out2));
});

test('a reading course export gives only the lesson order under How to take it', (t) => {
  const { repo, ws, vault } = exportRepo({ edit(dir) {
    writeFileSync(join(dir, 'MISSION.md'), '## Constraints\n- Depth: reading\n');
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const result = exportWorkspace(ws, { vaultPath: vault, entries: buildManifest(vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  const section = result.files.get('index.html').match(/<h2>How to take it<\/h2>\n([\s\S]*?)\n<h2>/);
  assert.equal(section?.[1], '<p>Open the lessons below in order.</p>');
});

test('every cited vault entry is on sources.html with a source line; an unknown cited id refuses the export (spec 48 test 4)', () => {
  const { ws } = exportRepo();
  const out = outDir();
  const r = cli(ws, '--out', out);
  assert.equal(r.status, 0);
  const ids = [...new Set(tree(out).filter((f) => f.endsWith('.html') && f !== 'sources.html').flatMap((p) => extractCites(read(out, p))))].sort();
  assert.deepEqual(ids, ['2026-01-01-fx-doc', '2026-01-01-fx-experiment', '2026-01-01-fx-snippet', '2026-02-02-tricky']);
  assert.deepEqual(lines(r, 'source '), ['source 2026-01-01-fx-doc https://example.org/fx', 'source 2026-01-01-fx-experiment -',
    'source 2026-01-01-fx-snippet -', 'source 2026-02-02-tricky javascript:alert(1)']);
  const src = read(out, 'sources.html');
  assert.ok(src.includes('<li id="2026-01-01-fx-doc"><a href="https://example.org/fx">2026-01-01-fx-doc</a> <small>2026-01-01</small></li>'));
  assert.ok(src.includes('<li id="2026-01-01-fx-experiment">2026-01-01-fx-experiment <small>2026-01-01</small></li>'));
  assert.ok(src.includes('<li id="2026-02-02-tricky">Tricky &lt;script&gt;alert(1)&lt;/script&gt; <small>2026-02-02</small>: A &lt;b&gt;bold&lt;/b&gt; &amp; &quot;quoted&quot; summary</li>'), 'escaped, a javascript: URL not linked');
  assert.ok(!src.includes('javascript:'));
  const bad = exportRepo({ cite: '2026-09-09-nowhere' });
  const out2 = outDir();
  const r2 = cli(bad.ws, '--out', out2);
  assert.equal(r2.status, 1);
  assert.deepEqual(lines(r2, 'unknown-source'), ['unknown-source lessons/0001-one.html: 2026-09-09-nowhere']);
  assert.ok(!existsSync(out2));
});

test('a page with no verdict refuses the export; --skip-ungated leaves it out of the files, the index and every nav (spec 48 test 5)', () => {
  const { ws } = exportRepo({ ungated: ['lessons/0002-two.html', 'README.md'] });
  const out = outDir();
  const r = cli(ws, '--out', out);
  assert.equal(r.status, 1);
  assert.deepEqual(lines(r, 'ungated'), ['ungated lessons/0002-two.html', 'ungated README.md']);
  assert.equal(r.stderr, 'teach export: 2 page(s) have no PASS or MERIT for their current content; nothing written (--skip-ungated leaves them out)\n');
  assert.ok(!existsSync(out));
  const s = cli('--skip-ungated', ws, '--out', out);
  assert.equal(s.stderr, '');
  assert.equal(s.status, 0);
  assert.deepEqual(lines(s, 'skipped'), ['skipped lessons/0002-two.html', 'skipped README.md']);
  assert.deepEqual(lines(s, 'not gated'), ['not gated lessons/files/0002-lab/page.html']);
  assert.ok(!existsSync(join(out, 'lessons', '0002-two.html')) && !existsSync(join(out, 'lessons', 'files', '0002-lab', 'page.html')));
  for (const p of tree(out).filter((f) => f.endsWith('.html'))) assert.ok(!read(out, p).includes('0002-two'), p);
  assert.ok(!read(out, 'index.html').includes('data-block="readme"'), 'a skipped README leaves the index with none');
});

test('teach export refuses a bad --out with exit 2 and writes nothing', () => {
  const { repo, vault, ws } = exportRepo();
  const before = tree(repo);
  const usage = cli(ws);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^usage: research-vault teach /);
  const cases = [
    [join(vault, 'site'), 'is inside the vault'],
    [join(ws, 'lessons', 'site'), "is inside the workspace's lessons/"],
    [join(ws, 'reference'), "is inside the workspace's reference/"],
    [join(ws, 'assets', 'x', 'y'), "is inside the workspace's assets/"],
    [join(ws, 'brand', 'x'), "is inside the workspace's brand/"],
    [ws, 'exists and is not an empty directory'],
    [join(ws, 'NOTES.md'), 'exists and is not an empty directory'],
  ];
  for (const [dir, why] of cases) {
    const r = cli(ws, '--out', dir);
    assert.equal(r.status, 2, dir);
    assert.equal(r.stderr, `teach export: --out ${dir} ${why}\n`);
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(tree(repo), before);
  const empty = tempRoot('rv-teach-export-empty-');
  assert.equal(cli(ws, '--out', empty).status, 0, 'an empty directory is taken');
  assert.ok(statSync(join(empty, 'index.html')).isFile());
});

test('navHtml() is the e80b914 string byte for byte (spec 48 test 6)', () => {
  assert.equal(navHtml(), '<nav class="lesson-nav"><a class="lesson-nav-index" href="/">All lessons</a><a class="lesson-nav-progress" href="/progress">Progress</a><a class="lesson-nav-reading" href="/assets/reading.html">How to read</a></nav>');
});

test('a file name and a title from the workspace are escaped in the exported index and nav bar', () => {
  const { repo, ws } = exportRepo();
  const odd = join(ws, 'reference', 'a"b<i>.html');
  writeFileSync(odd, '<!doctype html><html><head><title>T "<b>x</b>"</title></head><body><h1>T</h1><div data-block="note" data-cite="2026-01-01-fx-doc"><p>n</p></div></body></html>\n');
  recordVerdict(repo, odd, 'PASS');
  const out = outDir();
  assert.equal(cli(ws, '--out', out).status, 0);
  const index = read(out, 'index.html');
  assert.ok(index.includes('<li><a href="reference/a&quot;b&lt;i&gt;.html">T &quot;x&quot;</a> <small>a&quot;b&lt;i&gt;</small></li>'), index);
  assert.ok(!index.includes('<i>') && !index.includes('<b>'));
  assert.ok(existsSync(join(out, 'reference', 'a"b<i>.html')));
});

test('teach lint warns WARN_CONNECT_LEAD for a connect block that does not open with CONNECT_LEAD (spec 48 D7)', () => {
  const { ws } = exportRepo();
  const lint = () => spawnSync(process.execPath, [BIN, 'teach', 'lint', ws], { env: testEnv(), encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes('WARN_CONNECT_LEAD'));
  assert.deepEqual(lint(), []);
  const f = join(ws, 'lessons', '0001-one.html');
  writeFileSync(f, readFileSync(f, 'utf8').replace(CONNECT_LEAD, 'Answer in the Claude Code terminal:'));
  assert.deepEqual(lint(), [`warning WARN_CONNECT_LEAD  lessons/0001-one.html: connect block does not open with: ${CONNECT_LEAD}`]);
});

// Review round: wrapped and entity-spaced phrases, the fixed sentences wrapped, GLOSSARY.md, the sources block and sources.html.
test('a phrase wrapped across a source line or joined by &nbsp; is refused; a wrapped fixed sentence is replaced (spec 48 D7)', () => {
  for (const [step, line] of [['Type it in the\n  terminal and read it.', 'Type it in the terminal and read it.'], ['Type it in the&nbsp;terminal now.', 'Type it in the terminal now.'], ['Ask Claude\nCode about it.', 'Ask Claude Code about it.']]) {
    const { ws } = exportRepo({ step });
    const out = outDir();
    const r = cli(ws, '--out', out);
    assert.equal(r.status, 1, step);
    assert.deepEqual(lines(r, 'mention'), [`mention lessons/0002-two.html: ${line}`]);
    assert.ok(!existsSync(out));
  }
  const { ws } = exportRepo({ edit: (w) => {
    const f = join(w, 'lessons', '0001-one.html');
    writeFileSync(f, readFileSync(f, 'utf8').replace('follow-up questions in the terminal where this course runs.', 'follow-up questions in the\n  terminal where this course runs.').replace('in the terminal, in a few', 'in the\nterminal, in a  few'));
  } });
  const out = outDir();
  assert.equal(cli(ws, '--out', out).status, 0);
  const one = read(out, 'lessons/0001-one.html');
  assert.ok(one.includes('You can ask your instructor follow-up questions.') && one.includes('Write your answer down, or send it to your instructor, in a few sentences:'));
});

function glossaryLink(t, target, ws) {
  const file = join(ws, 'GLOSSARY.md');
  rmSync(file);
  try { symlinkSync(target, file, 'file'); } catch (e) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(e.code)) throw e;
    t.skip(`Windows file links are unavailable (${e.code})`);
    return false;
  }
  return true;
}

test('GLOSSARY.md is checked as Markdown text and an outside symlink returns 404 and refuses export', (t) => {
  const { ws } = exportRepo({ edit: (w) => writeFileSync(join(w, 'GLOSSARY.md'), '# Glossary\n\n## Term\n\nType it in the\nterminal.\n') });
  const r = cli(ws, '--out', outDir());
  assert.equal(r.status, 1);
  assert.deepEqual(lines(r, 'mention'), ['mention GLOSSARY.md: Type it in the terminal.']);
  const secret = join(tempRoot('rv-teach-export-secret-'), 'notes.md');
  writeFileSync(secret, 'outside the workspace\n');
  const s = exportRepo();
  if (!glossaryLink(t, secret, s.ws)) return;
  assert.equal(serveFile(s.ws, '/GLOSSARY.md').status, 404);
  const out = outDir();
  const refused = cli(s.ws, '--out', out);
  assert.equal(refused.status, 1);
  assert.deepEqual(lines(refused, 'unservable'), ['unservable "GLOSSARY.md"']);
  assert.equal(refused.stderr, 'teach export: paths resolve outside their allowed locations or cannot be resolved; nothing written\n');
  assert.ok(!existsSync(out));
});

test('GLOSSARY.md symlinked inside the workspace returns 404 and is omitted from a successful export', (t) => {
  const { ws } = exportRepo();
  const target = join(ws, 'terms.md');
  writeFileSync(target, '# Glossary\n\n## Term\n\nA word.\n');
  if (!glossaryLink(t, target, ws)) return;
  assert.equal(serveFile(ws, '/GLOSSARY.md').status, 404);
  const out = outDir();
  assert.equal(cli(ws, '--out', out).status, 0);
  assert.ok(!existsSync(join(out, 'GLOSSARY.md')));
});

test('vault titles in a lesson\'s sources block are not checked, and sources.html keeps a title as written', () => {
  const { ws } = exportRepo({ edit: (w, vault) => {
    put(vault, 'source', '2026-04-04-cc-hooks', { source_type: 'article', source_url: 'https://example.org/hooks', title: 'Claude Code hooks reference' });
    put(vault, 'source', '2026-04-05-followup', { source_type: 'article', source_url: 'file:///etc/passwd', title: 'You can ask Claude follow-up questions in the terminal where this course runs.' });
    const f = join(w, 'lessons', '0001-one.html');
    writeFileSync(f, readFileSync(f, 'utf8').replace('<li><a data-cite="2026-01-01-fx-snippet">snippet</a></li>',
      '<li><a data-cite="2026-01-01-fx-snippet">snippet</a></li><li><a data-cite="2026-04-04-cc-hooks">h</a></li><li><a data-cite="2026-04-05-followup">f</a></li>'));
  } });
  const out = outDir();
  const r = cli(ws, '--out', out);
  assert.equal(r.status, 0, r.stdout);
  const src = read(out, 'sources.html');
  assert.ok(src.includes('<li id="2026-04-04-cc-hooks"><a href="https://example.org/hooks">Claude Code hooks reference</a>'));
  assert.ok(src.includes('<li id="2026-04-05-followup">You can ask Claude follow-up questions in the terminal where this course runs. <small>2026-04-05</small></li>'), 'unreplaced, a file: URL not linked');
  assert.ok(lines(r, 'source 2026-04-05').join().endsWith('file:///etc/passwd'));
});

test('a root-absolute link holding the other quote character is made relative', () => {
  const { repo, ws } = exportRepo({ edit: (w) => {
    writeFileSync(join(w, 'reference', "x'y z.html"), '<html><head><title>Q</title></head><body><h1>Q</h1><div data-block="note" data-cite="2026-01-01-fx-doc"><p>n</p></div></body></html>\n');
    const f = join(w, 'lessons', '0001-one.html');
    writeFileSync(f, readFileSync(f, 'utf8').replace('<h1>', `<p><a href="/reference/x'y z.html">q</a> <a href='/reference/note.html?a="1"#n'>n</a></p><h1>`));
  } });
  recordVerdict(repo, join(ws, 'reference', "x'y z.html"), 'PASS');
  const out = outDir();
  assert.equal(cli(ws, '--out', out).status, 0);
  const one = read(out, 'lessons/0001-one.html');
  assert.ok(one.includes(`<a href="../reference/x'y z.html">q</a> <a href='../reference/note.html?a="1"#n'>n</a>`), one);
});

test('a case variant of quiz.js, reading.html or lesson.css in assets/ is decided case-insensitively; two paths differing by case refuse', () => {
  const { ws } = exportRepo({ edit: (w) => {
    rmSync(join(w, 'assets', 'quiz.js'));
    for (const [f, t] of [['Quiz.js', 'old\n'], ['Reading.HTML', 'old\n'], ['LESSON.CSS', 'body {}\n']]) writeFileSync(join(w, 'assets', f), t);
  } });
  const out = outDir();
  const r = cli(ws, '--out', out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const assets = readdirSync(join(out, 'assets')).sort();
  assert.deepEqual(assets, ['LESSON.CSS', 'fig.svg', 'quiz.js', 'reading.html']);
  assert.ok(read(out, 'assets/reading.html').includes('How to read a lesson'));
  assertExportedQuiz(out);
  // Only a case-sensitive disk can hold both names; there the export refuses before writing.
  const c = exportRepo({ edit: (w) => { writeFileSync(join(w, 'lessons', 'files', '0002-lab', 'a.txt'), '1\n'); writeFileSync(join(w, 'lessons', 'files', '0002-lab', 'A.txt'), '2\n'); } });
  if (readdirSync(join(c.ws, 'lessons', 'files', '0002-lab')).length === 4) {
    const out2 = outDir();
    const r2 = cli(c.ws, '--out', out2);
    assert.equal(r2.status, 1);
    assert.deepEqual(lines(r2, 'case-collision'), ['case-collision lessons/files/0002-lab/A.txt: lessons/files/0002-lab/a.txt']);
    assert.ok(!existsSync(out2));
  }
});

test('a write that fails part way removes what the run wrote and exits 2', () => {
  // A path one file of the export cannot take: --out near the platform's path length limit, a long file name under lessons/files/.
  const limit = process.platform === 'darwin' ? 1024 : 4096;
  const long = 'f'.repeat(200);
  const { ws } = exportRepo({ edit: (w) => writeFileSync(join(w, 'lessons', 'files', '0002-lab', `${long}.txt`), 'x\n') });
  let dir = tempRoot('rv-teach-export-long-');
  while (dir.length < limit - 120) dir = join(dir, 'd'.repeat(Math.min(200, limit - 120 - dir.length)));
  for (const pre of [false, true]) {
    const out = join(dir, pre ? 'pre' : 'new');
    if (pre) mkdirSync(out, { recursive: true });
    const r = cli(ws, '--out', out);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(r.stderr, `teach export: cannot write under ${out} (ENAMETOOLONG); removed what this run wrote\n`);
    assert.equal(existsSync(out), pre);
    if (pre) assert.deepEqual(readdirSync(out), []);
  }
});

test('an --out that is a symlink, even a dangling one, is refused with exit 2 and left in place', () => {
  const { ws } = exportRepo();
  const link = join(tempRoot('rv-teach-export-link-'), 'site');
  symlinkSync(join(tmpdir(), 'rv-teach-export-no-such-target'), link);
  const r = cli(ws, '--out', link);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `teach export: --out ${link} is a symlink\n`);
  assert.ok(lstatSync(link).isSymbolicLink(), 'the dangling link is still there');
});

test('only the last element whose data-block is sources, and only a closed one, is left out of the mention check', () => {
  const step = (html) => (w) => { const f = join(w, 'lessons', '0002-two.html'); writeFileSync(f, readFileSync(f, 'utf8').replace('<section data-block="sources">', `${html}<section data-block="sources">`)); };
  const early = exportRepo({ edit: step('<p><span data-block="sources">Type it in the terminal.</span></p>') });
  const r = cli(early.ws, '--out', outDir());
  assert.equal(r.status, 1);
  assert.deepEqual(lines(r, 'mention'), ['mention lessons/0002-two.html: Type it in the terminal.']);
  const open = exportRepo({ edit: (w) => { const f = join(w, 'lessons', '0002-two.html'); writeFileSync(f, readFileSync(f, 'utf8').replace('</body>', '<aside data-block="sources"><p>Ask Claude Code.</p></body>')); } });
  const r2 = cli(open.ws, '--out', outDir());
  assert.equal(r2.status, 1);
  assert.deepEqual(lines(r2, 'mention'), ['mention lessons/0002-two.html: Ask Claude Code.']);
});

// Spec 49 test 7 and D8, updated for S.1b's exported scripts and instructions.
test('an exported lab keeps the cost and captured output with no buttons; the secret and lab-manifest refusals (spec 49 test 7)', () => {
  const value = 'made-up-value-0123';
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const { vault, ws } = exportRepo({ edit: (w) => {
    mkdirSync(join(w, 'labs'));
    const script = (rel, body) => { writeFileSync(join(w, rel), body, { mode: 0o755 }); return { script: rel, sha256: sha(body) }; };
    const entry = { cost: 'About a second, no downloads', timeout: 5, env: ['LAB_TOKEN'], up: script('labs/up.sh', '#!/bin/sh\necho up\n'),
      down: script('lessons/files/0002-lab/down.sh', '#!/bin/sh\n'), verify: script('evidence/0001/verify.sh', '#!/bin/sh\n') };
    writeFileSync(join(w, 'labs', 'labs.json'), JSON.stringify({ version: 1, labs: { demo: entry } }));
    const p = join(w, 'lessons', '0001-one.html');
    writeFileSync(p, readFileSync(p, 'utf8').replace('<section data-block="sources">', `<section data-block="lab" aria-label="lab" data-lab="demo"><data class="lab-pin" value="${sha(JSON.stringify(['demo', entry]))}"></data><p>It prints one line.</p><pre>up</pre></section>\n<section data-block="sources">`));
    const two = join(w, 'lessons', '0002-two.html');
    writeFileSync(two, readFileSync(two, 'utf8').replace('<h1>Two</h1>', `<h1>Two</h1><p>Value ${value}.</p>`));
  } });
  const entries = buildManifest(vault).entries;
  const ok = exportWorkspace(ws, { vaultPath: vault, entries, env: {} });
  assert.equal(ok.code, 0, ok.lines.join('\n'));
  const page = ok.files.get('lessons/0001-one.html');
  const lab = /<section data-block="lab"[\s\S]*?<\/section>/.exec(page)[0];
  console.log(`exported lab section: ${lab}`);
  assert.match(lab, /^<section data-block="lab" aria-label="lab" data-lab="demo"><p class="lab-cost">About a second, no downloads<\/p>/);
  assert.match(lab, /<p>Check your work<\/p><pre>\.\/evidence\/0001\/verify\.sh<\/pre>/);
  assert.match(lab, /<data class="lab-pin" value="[0-9a-f]{64}"><\/data><p>It prints one line\.<\/p><pre>up<\/pre><\/section>$/);
  assert.doesNotMatch(page, /<button|data-lab-live|lab-open/);
  assert.deepEqual([...ok.files.keys()].filter((p) => /^(labs|evidence)\//.test(p)).sort(), ['evidence/0001/verify.sh', 'labs/up.sh']);
  assert.ok(ok.files.has('lessons/files/0002-lab/down.sh'), 'the named script under lessons/files/ is copied');
  // The value of a declared name, set in the export's environment, in an exported page.
  const leak = exportWorkspace(ws, { vaultPath: vault, entries, env: { LAB_TOKEN: value } });
  console.log(`LAB_TOKEN set: exit ${leak.code} ${leak.lines.filter((l) => l.startsWith('secret')).join('; ')}`);
  assert.deepEqual([leak.code, leak.lines.filter((l) => l.startsWith('secret'))], [1, ['secret lessons/0002-two.html: LAB_TOKEN']]);
  assert.ok(!leak.lines.join('\n').includes(value));
  // An invalid manifest beside a lab section; and with no lab section, no refusal.
  writeFileSync(join(ws, 'labs', 'labs.json'), '{');
  const bad = exportWorkspace(ws, { vaultPath: vault, entries, env: { LAB_TOKEN: value } });
  assert.deepEqual([bad.code, bad.lines.filter((l) => l.startsWith('lab-manifest'))], [1, ['lab-manifest labs/labs.json: invalid; run teach lint']]);
  assert.deepEqual(bad.lines.filter((l) => /^lab-(pin|script) /.test(l)), []);
  const plain = exportRepo();
  mkdirSync(join(plain.ws, 'labs'));
  writeFileSync(join(plain.ws, 'labs', 'labs.json'), '{');
  assert.equal(exportWorkspace(plain.ws, { vaultPath: plain.vault, entries: buildManifest(plain.vault).entries, env: {} }).code, 0);
  // The CLI prints the refusal and writes nothing.
  const out = outDir();
  const r = cli(ws, '--out', out);
  assert.deepEqual([r.status, lines(r, 'lab-manifest'), existsSync(out)], [1, ['lab-manifest labs/labs.json: invalid; run teach lint'], false]);
});

const EXPORT_TOKEN = 'AKIAIOSFODNN7EXAMPLE'; // AWS's documented example key

const LAB_LESSON = 'lessons/0001-one.html';
const LAB_SCRIPT = 'labs/demo/up.sh';
const TASK_SETUP = 'evidence/0001/setup.sh';
const TASK_SETUP_BODY = '#!/bin/sh\nmkdir -p teach-0001\n';
const TASK_LAB_START = '<p>On the live lesson, first start the lab with <strong>Run</strong> in the lab box below the task.</p>';
const TASK_DEBRIEF = '<section data-block="debrief"><p>The setup script creates the task folder.</p></section>';
const labHash = (body) => createHash('sha256').update(body).digest('hex');

function writeTaskPage(ws, { lab = false, setup = TASK_SETUP_BODY } = {}) {
  const page = join(ws, LAB_LESSON);
  const start = lab ? TASK_LAB_START : `<p>First run <code>${TASK_SETUP}</code> from the course folder.</p>`;
  writeFileSync(page, readFileSync(page, 'utf8').replace('<body ', '<body data-shape="task" ')
    .replace(lab ? '<section data-block="lab"' : '<section data-block="sources">', `<section data-block="task">${start}<p>Run <code>./check 1</code> in the original workspace.</p></section>$&`)
    .replace('<section data-block="sources">', `${TASK_DEBRIEF}$&`));
  writeFileSync(join(ws, TASK_SETUP), setup, { mode: 0o755 });
  for (const name of ['check.sh', 'solution.sh', 'requirements.json']) writeFileSync(join(ws, 'evidence/0001', name), 'Local task evidence\n');
}

function labExportRepo(t, {
  ungated = [], lessonId = 'demo', storedPin, upPath = LAB_SCRIPT, upBody = '#!/bin/sh\necho up\n',
  shell = false, verify = false, env, checks = [], task = false,
} = {}) {
  const course = exportRepo({ ungated, edit(ws) {
    const script = (path, body) => {
      mkdirSync(dirname(join(ws, path)), { recursive: true });
      writeFileSync(join(ws, path), body, { mode: 0o755 });
      return { script: path, sha256: labHash(body) };
    };
    const entry = {
      cost: 'One second & no downloads', timeout: 5,
      ...(env ? { env } : {}),
      ...(checks.length ? { checks: checks.map(([path, body, message]) => ({ ...script(path, body), message })) } : {}),
      up: script(upPath, upBody),
      down: script('labs/demo/down.sh', '#!/bin/sh\necho down\n'),
      ...(verify ? { verify: script(task ? 'labs/demo/verify.sh' : 'evidence/0001/verify.sh', '#!/bin/sh\necho verify\n') } : {}),
      ...(shell ? { shell: script('labs/demo/shell.sh', '#!/bin/sh\necho shell\n') } : {}),
    };
    const unused = { cost: 'Unused', timeout: 5, up: script('labs/unused/up.sh', '#!/bin/sh\n'), down: script('lessons/files/unused/down.sh', '#!/bin/sh\n') };
    writeFileSync(join(ws, 'labs/labs.json'), JSON.stringify({ version: 1, labs: { demo: entry, unused } }));
    writeFileSync(join(ws, 'labs/demo/state.local'), 'local state\n');
    const lesson = join(ws, LAB_LESSON);
    const pin = storedPin ?? labHash(JSON.stringify(['demo', entry]));
    writeFileSync(lesson, readFileSync(lesson, 'utf8').replace('<section data-block="sources">', `<section data-block="lab" data-lab="${lessonId}"><data class="lab-pin" value="${pin}"></data><pre>Captured output</pre></section><section data-block="sources">`));
    if (task) writeTaskPage(ws, { lab: true });
  } });
  t.after(() => rmSync(course.repo, { recursive: true, force: true }));
  return { ...course, out: join(course.repo, 'copy') };
}

test('an exported task gives check guidance once in its task block, with or without a lab', (t) => {
  const plain = exportRepo({ edit: (workspace) => writeTaskPage(workspace) });
  t.after(() => rmSync(plain.repo, { recursive: true, force: true }));
  const { repo, ws, vault } = labExportRepo(t, { verify: true });
  const page = join(ws, LAB_LESSON);
  const labInstruction = '<p>Run <code>./check 1</code> from the course folder to check the result. On the live lesson, you can also use Check my work.</p>';
  writeFileSync(join(ws, TASK_SETUP), TASK_SETUP_BODY, { mode: 0o755 });
  const verify = '#!/usr/bin/env bash\ncd "$(dirname "$0")/.." && exec ./check 1\n';
  writeFileSync(join(ws, 'evidence/0001/verify.sh'), verify, { mode: 0o755 });
  const manifestPath = join(ws, 'labs/labs.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const { demo } = manifest.labs;
  const oldPin = labHash(JSON.stringify(['demo', demo]));
  demo.verify.sha256 = labHash(verify);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(page, readFileSync(page, 'utf8').replace('<body ', '<body data-shape="task" ')
    .replace(oldPin, labHash(JSON.stringify(['demo', demo])))
    .replace('<section data-block="lab"', `<section data-block="task">${TASK_LAB_START}${labInstruction}</section>$&`)
    .replace('<section data-block="sources">', `${TASK_DEBRIEF}$&`));
  recordVerdict(repo, page, 'PASS');
  acceptFixtureFit(repo, page);

  const guidance = 'This copy has no automatic check. <code>./check 1</code> works only in the original course folder with the plugin. Use the hints and solution on this page to compare your result.';
  for (const [label, course, instruction] of [
    ['without a lab', plain, '<p>Run <code>./check 1</code> in the original workspace.</p>'],
    ['with a lab', { ws, vault }, labInstruction],
  ]) {
    const copy = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
    assert.equal(copy.code, 0, copy.lines.join('\n'));
    const html = copy.files.get(LAB_LESSON);
    assert.equal(html.split(guidance).length - 1, 1, label);
    const task = /<section data-block="task">([\s\S]*?)<\/section>/.exec(html)?.[1];
    assert.ok(task?.includes(guidance) && task.includes(instruction), label);
    assert.doesNotMatch(html, /<pre>\.\/evidence\/0001\/verify\.sh<\/pre>|The Check my work button runs on the live lesson\./);
  }
});

function assertCopiedTaskSetup({ ws, out }) {
  const result = cli(ws, '--out', out);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(tree(out).filter((path) => path.startsWith('evidence/0001/')), [TASK_SETUP]);
  assert.equal(read(out, TASK_SETUP), TASK_SETUP_BODY);
  assert.notEqual(statSync(join(out, TASK_SETUP)).mode & constants.S_IXUSR, 0);
}

test('a task lesson with a lab exports its executable setup script as its only evidence file', (t) => {
  const course = labExportRepo(t, { task: true, verify: true, upBody: `#!/bin/sh\nexec ./${TASK_SETUP}\n` });
  assertCopiedTaskSetup(course);
});

test('a task lesson without a lab exports its executable setup script as its only evidence file', (t) => {
  const { repo, ws } = exportRepo({ edit: (workspace) => writeTaskPage(workspace) });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assertCopiedTaskSetup({ ws, out: join(repo, 'copy') });
});

test('teach export refuses a secret in a task setup script before writing', (t) => {
  const { repo, ws } = exportRepo({ edit: (workspace) => writeTaskPage(workspace, { setup: `#!/bin/sh\necho ${EXPORT_TOKEN}\n` }) });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const output = refusedLabCopy({ ws, out: join(repo, 'copy') }, `secret ${TASK_SETUP}: aws-access-key`);
  assert.ok(!output.includes(EXPORT_TOKEN));
});

function refusedLabCopy({ ws, out }, expectedLine, env) {
  const before = snapshot(ws);
  const result = exportCli([ws, '--out', out], { env });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(lines(result, expectedLine.split(' ')[0] + ' '), [expectedLine]);
  assert.equal(existsSync(out), false, 'the refusal did not create the copy');
  assert.deepEqual(snapshot(ws), before);
  return result.stdout + result.stderr;
}

function copiedLabBlock({ ws, out }, env) {
  const result = exportCli([ws, '--out', out], { env });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const block = /<section data-block="lab"[^>]*>[\s\S]*?<\/section>/.exec(read(out, LAB_LESSON));
  assert.ok(block);
  return block[0];
}

test('teach export refuses a pinned lab script that resolves to fit scratch', (t) => {
  const hash = 'ab'.repeat(32);
  const body = 'Private interview answer.\n';
  const { ws, out } = labExportRepo(t, { upPath: `evidence/${hash}/rubric.md`, upBody: body });
  const scratch = join(ws, '.teach-fit');
  const evidence = join(ws, 'evidence');
  renameSync(evidence, scratch);
  symlinkSync(scratch, evidence, 'dir');
  const result = runFitFixtureNode([BIN, 'teach', 'export', ws, '--out', out]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(lines(result, 'lab-script'), [`lab-script evidence/${hash}/rubric.md: script path is invalid or unreadable; run teach lint`]);
  assert.equal(existsSync(out), false);
  assert.equal(readFileSync(join(scratch, hash, 'rubric.md'), 'utf8'), body);
  assert.equal(lstatSync(evidence).isSymbolicLink(), true);
});

test('S.1b copies every named lab script with its bytes and leaves other lab files out', (t) => {
  const { ws, out } = labExportRepo(t, { shell: true, verify: true, checks: [['labs/demo/check.sh', '#!/bin/sh\necho check\n', 'Check it']] });
  const result = cli(ws, '--out', out);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const expected = {
    'evidence/0001/verify.sh': '#!/bin/sh\necho verify\n',
    'labs/demo/check.sh': '#!/bin/sh\necho check\n',
    'labs/demo/down.sh': '#!/bin/sh\necho down\n',
    'labs/demo/shell.sh': '#!/bin/sh\necho shell\n',
    'labs/demo/up.sh': '#!/bin/sh\necho up\n',
  };
  assert.deepEqual(tree(out).filter((path) => /^(evidence|labs)\//.test(path)), Object.keys(expected));
  for (const [path, body] of Object.entries(expected)) assert.deepEqual(readFileSync(join(out, path)), Buffer.from(body));
  assert.equal(existsSync(join(out, 'lessons/files/unused/down.sh')), false);
});

test("S.1b keeps a copied lab script's owner executable bit", (t) => {
  const { ws, out } = labExportRepo(t);
  chmodSync(join(ws, 'assets/fig.svg'), 0o755);
  chmodSync(join(ws, 'labs/demo/down.sh'), 0o644);
  const result = cli(ws, '--out', out);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.notEqual(statSync(join(out, LAB_SCRIPT)).mode & constants.S_IXUSR, 0);
  assert.equal(statSync(join(out, 'assets/fig.svg')).mode & constants.S_IXUSR, 0);
  assert.equal(statSync(join(out, 'labs/demo/down.sh')).mode & constants.S_IXUSR, 0);
});

test('S.1b refuses a stale lesson lab pin before writing', (t) => {
  const stalePin = 'a'.repeat(64);
  const course = labExportRepo(t, { storedPin: stalePin });
  const output = refusedLabCopy(course, "lab-pin lessons/0001-one.html: lesson does not store the lab's current pin; run teach lint");
  assert.ok(!output.includes(stalePin));
});

test('S.1b refuses an unknown lesson lab before writing', (t) => {
  const course = labExportRepo(t, { lessonId: EXPORT_TOKEN });
  const output = refusedLabCopy(course, 'lab-pin lessons/0001-one.html: lab is not in the manifest; run teach lint');
  assert.ok(!output.includes(EXPORT_TOKEN));
});

test('S.1b refuses changed script bytes before writing', (t) => {
  const script = `labs/demo/${EXPORT_TOKEN}.sh`;
  const course = labExportRepo(t, { upPath: script });
  writeFileSync(join(course.ws, script), '#!/bin/sh\necho changed\n');
  const output = refusedLabCopy(course, 'lab-script [redacted]: script does not match its pin; run teach lint');
  assert.ok(!output.includes(EXPORT_TOKEN));
});

test('S.1b refuses a lab script symlink and leaves its target untouched', (t) => {
  const upPath = 'lessons/files/0002-lab/up.sh';
  const course = labExportRepo(t, { upPath });
  const target = join(course.repo, 'outside.sh');
  const script = join(course.ws, upPath);
  writeFileSync(target, readFileSync(script));
  const before = [readFileSync(target), statSync(target).mode];
  rmSync(script);
  symlinkSync(target, script);
  refusedLabCopy(course, 'lab-script lessons/files/0002-lab/up.sh: script path is invalid or unreadable; run teach lint');
  assert.ok(lstatSync(script).isSymbolicLink());
  assert.equal(realpathSync(script), target);
  assert.deepEqual([readFileSync(target), statSync(target).mode], before);
});

test('S.1b skips scripts and script refusals for a skipped ungated lab lesson', (t) => {
  const upPath = 'lessons/files/0002-lab/up.sh';
  const { ws, out } = labExportRepo(t, { ungated: [LAB_LESSON], upPath });
  writeFileSync(join(ws, upPath), '#!/bin/sh\necho changed\n');
  const result = cli(ws, '--out', out, '--skip-ungated');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result, 'lab-script '), []);
  assert.deepEqual(lines(result, 'skipped '), ['skipped lessons/0001-one.html']);
  assert.ok(!tree(out).some((path) => path.startsWith('labs/') || path === upPath));
});

test('S.1b excludes a manifest-named script with a space when its lab lesson is skipped', (t) => {
  const upPath = 'lessons/files/0002-lab/start lab.sh';
  const { ws, out } = labExportRepo(t, { ungated: [LAB_LESSON], upPath });
  const result = cli(ws, '--out', out, '--skip-ungated');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result, 'skipped '), [`skipped ${LAB_LESSON}`]);
  assert.equal(existsSync(join(out, upPath)), false);
});

test('S.1b keeps a published lesson asset named by a skipped lab lesson', (t) => {
  const upPath = 'assets/setup.sh';
  const upBody = '#!/bin/sh\necho setup\n';
  const { repo, ws, out } = labExportRepo(t, { ungated: [LAB_LESSON], upPath, upBody });
  const published = 'lessons/0002-two.html';
  const page = join(ws, published);
  writeFileSync(page, readFileSync(page, 'utf8').replace('<h1>Two</h1>', '<h1>Two</h1><p><a href="/assets/setup.sh">Download setup</a>.</p>'));
  recordVerdict(repo, page, 'PASS');
  acceptFixtureFit(repo, page);

  const result = cli(ws, '--out', out, '--skip-ungated');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(lines(result, 'skipped '), [`skipped ${LAB_LESSON}`]);
  assert.match(read(out, published), /href="\.\.\/assets\/setup\.sh"/);
  assert.deepEqual(readFileSync(join(out, upPath)), Buffer.from(upBody));
});

test('S.1b writes a script under lessons/files once with its owner executable bit', (t) => {
  const upPath = 'lessons/files/0002-lab/up.sh';
  const { ws, out } = labExportRepo(t, { upPath });
  const result = cli(ws, '--out', out);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(tree(join(out, 'lessons/files/0002-lab')), ['check.sh', 'up.sh']);
  assert.equal(read(out, upPath), '#!/bin/sh\necho up\n');
  assert.notEqual(statSync(join(out, upPath)).mode & constants.S_IXUSR, 0);
});

test('S.1b refuses a secret token in a pinned script before writing', (t) => {
  const course = labExportRepo(t, { upBody: `#!/bin/sh\necho ${EXPORT_TOKEN}\n` });
  const output = refusedLabCopy(course, 'secret labs/demo/up.sh: aws-access-key');
  assert.ok(!output.includes(EXPORT_TOKEN));
});

test('S.1b refuses an HTML-escaped declared secret in a lab check message before writing', (t) => {
  const value = 'fixture&env-value';
  const escaped = 'fixture&amp;env-value';
  const course = labExportRepo(t, {
    env: ['LAB_TOKEN'], checks: [['labs/demo/check.sh', '#!/bin/sh\nexit 0\n', `Confirm ${value}`]],
  });
  writeFileSync(join(course.ws, 'assets', `${escaped}.html`), '<p>Extra</p>');
  const output = refusedLabCopy(course, `secret ${LAB_LESSON}: LAB_TOKEN`, { LAB_TOKEN: value });
  assert.ok(!output.includes(value));
  assert.ok(!output.includes(escaped));
});

test('S.1b shows copy instructions and start, shell and stop commands', (t) => {
  const block = copiedLabBlock(labExportRepo(t, { shell: true }));
  assert.match(block, /scripts are in this copy, so read each one before running it from the folder that holds index\.html/);
  assert.match(block, /If a script fails to start because it is not executable, use <code>chmod \+x<\/code>/);
  assert.match(block, /<p>Start<\/p><pre>\.\/labs\/demo\/up\.sh<\/pre><p>Open a shell<\/p><pre>\.\/labs\/demo\/shell\.sh<\/pre><p>Stop<\/p><pre>\.\/labs\/demo\/down\.sh<\/pre>/);
  assert.doesNotMatch(block, /The author ran:/);
});

test('S.1b shows only start and stop when shell and verify are absent', (t) => {
  const block = copiedLabBlock(labExportRepo(t));
  assert.deepEqual([...block.matchAll(/<pre>(\.\/[^<]+)<\/pre>/g)].map((match) => match[1]), ['./labs/demo/up.sh', './labs/demo/down.sh']);
  assert.doesNotMatch(block, /Open a shell|Check your work/);
});

test('S.1b names the environment variables to set before starting', (t) => {
  const block = copiedLabBlock(labExportRepo(t, { env: ['LAB_TOKEN', 'LAB_REGION'] }), { LAB_TOKEN: 'fixture-env-value' });
  assert.match(block, /Before starting the lab, set these environment variables: <code>LAB_TOKEN<\/code>, <code>LAB_REGION<\/code>\./);
  assert.ok(!block.includes('fixture-env-value'));
});

test('S.1b shows each check message and command before start', (t) => {
  const block = copiedLabBlock(labExportRepo(t, { checks: [
    ['labs/demo/check.sh', '#!/bin/sh\necho first\n', 'Confirm <input> & access'],
    ['evidence/0001/check.sh', '#!/bin/sh\necho second\n', 'Check the inputs'],
  ] }));
  assert.match(block, /<p>Before you start<\/p><p>Confirm &lt;input&gt; &amp; access<\/p><pre>\.\/labs\/demo\/check\.sh<\/pre><p>Check the inputs<\/p><pre>\.\/evidence\/0001\/check\.sh<\/pre><p>Start<\/p>/);
});

test('teach export omits a mention sentence that contains a secret next to an HTML tag', (t) => {
  const { repo, ws } = exportRepo({ step: 'Run teach serve and look for <span>' + EXPORT_TOKEN + '</span>_backup.' });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const target = join(repo, 'destination');
  mkdirSync(target);
  const before = snapshot(ws);
  const result = cli(ws, '--out', target);
  assert.ifError(result.error);
  assert.ok(!(result.stdout + result.stderr).includes(EXPORT_TOKEN), 'the refusal does not quote the key');
  assert.deepEqual([result.status, lines(result, 'mention '), lines(result, 'secret '), readdirSync(target)], [
    1, ['mention lessons/0002-two.html: mentions the terminal, teach serve or Claude Code'],
    ['secret lessons/0002-two.html: aws-access-key'], [],
  ]);
  assert.deepEqual(snapshot(ws), before);
});

test('teach export omits a reference title containing a secret from the index refusal', (t) => {
  const { repo, ws } = exportRepo({ edit(path) {
    const note = join(path, 'reference/note.html');
    writeFileSync(note, readFileSync(note, 'utf8').replace('<title>The note</title>', '').replace('<h1>The note</h1>',
      '<h1>Run teach serve with <span>' + EXPORT_TOKEN + '</span>_backup.</h1>'));
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const target = join(repo, 'destination');
  mkdirSync(target);
  const before = snapshot(ws);
  const result = cli(ws, '--out', target);
  assert.ifError(result.error);
  assert.ok(!(result.stdout + result.stderr).includes(EXPORT_TOKEN), 'the refusal does not quote the key');
  assert.deepEqual([result.status, lines(result, 'mention '), lines(result, 'secret '), readdirSync(target)], [
    1, [
      'mention reference/note.html: mentions the terminal, teach serve or Claude Code',
      'mention index.html: mentions the terminal, teach serve or Claude Code',
    ], ['secret reference/note.html: aws-access-key'], [],
  ]);
  assert.deepEqual(snapshot(ws), before);
});

function exportSecretPage(t, { marked = false, invalidManifest = false } = {}) {
  const element = '<code' + (marked ? ' data-example-secret' : '') + '>' + EXPORT_TOKEN + '</code>';
  const { repo, ws } = exportRepo({ step: 'Read ' + element + '.', edit(path) {
    if (!invalidManifest) return;
    mkdirSync(join(path, 'labs'));
    writeFileSync(join(path, 'labs/labs.json'), '{');
  } });
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const target = join(repo, 'destination');
  mkdirSync(target);
  const before = snapshot(ws);
  const result = cli(ws, '--out', target);
  assert.ifError(result.error);
  assert.ok(!(result.stdout + result.stderr).includes(EXPORT_TOKEN));
  assert.deepEqual(snapshot(ws), before);
  return { result, target };
}

test('teach export refuses a token shape in a copied page before writing', (t) => {
  const { result, target } = exportSecretPage(t);
  assert.deepEqual([result.status, lines(result, 'secret '), readdirSync(target)], [
    1, ['secret lessons/0002-two.html: aws-access-key'], [],
  ]);
});

test('teach export copies a page with a marked example', (t) => {
  const { result, target } = exportSecretPage(t, { marked: true });
  assert.equal(result.status, 0);
  assert.equal(read(target, 'lessons/0002-two.html').includes('<code data-example-secret>' + EXPORT_TOKEN + '</code>'), true);
});

test('teach export refuses a token shape with an unreadable manifest and no lab block', (t) => {
  const { result, target } = exportSecretPage(t, { invalidManifest: true });
  assert.deepEqual([result.status, lines(result, 'secret '), lines(result, 'lab-manifest '), readdirSync(target)], [
    1, ['secret lessons/0002-two.html: aws-access-key'], [], [],
  ]);
});

test('R10 export refuses a residual edit and writes nothing', () => {
  const { ws } = exportRepo();
  assert.equal(cli(ws, '--out', outDir()).status, 0);
  const file = join(ws, 'lessons/0001-one.html');
  writeFileSync(file, readFileSync(file, 'utf8').replace('<h1>', '<p>Added claim.</p><h1>'));
  const out = outDir();
  mkdirSync(out);
  const result = cli(ws, '--out', out);
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(tree(out), []);
});

test('format 2 exported lab instructions link every generated command to its result and mark required values incomplete', async t => {
  const { commandElements, commandFindings } = await import('../bin/lib/lesson-format.ts');
  const ws = tempRoot('rv-p4-lab-');
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, 'lessons'));
  writeFileSync(join(ws, 'lessons/0001-lab.html'), '<body data-lesson-format="2"><section data-block="lab" data-lab="demo"></section></body>');
  const lab = { cost: 'Local', timeout: 60, env: ['LAB_VALUE'], checks: [{ script: 'labs/check.sh', sha256: 'a'.repeat(64), message: 'Check prerequisites' }], up: { script: 'labs/up.sh' }, down: { script: 'labs/down.sh' }, shell: { script: 'labs/shell.sh' }, verify: { script: 'labs/verify.sh' } };
  const result = serveFile(ws, '/lessons/0001-lab.html', { lab: { mode: 'copy', manifest: { demo: lab }, onTask() {}, onLab() {} } });
  const html = result.body.toString();
  const commands = commandElements(html);
  assert.deepEqual(commands.map(command => command.id), ['copy-permission', 'copy-env-lab-value', 'copy-prerequisite-1', 'copy-start', 'copy-shell', 'copy-verify', 'copy-stop', 'copy-reset']);
  assert.deepEqual(commands.filter(command => command.incomplete).map(command => command.id), ['copy-permission', 'copy-env-lab-value']);
  assert.deepEqual(commandFindings(html), []);
  assert.match(html, /No output/);
});

test('format 2 exported task guidance marks portable check and reset commands with linked results', async t => {
  const { commandElements, commandFindings } = await import('../bin/lib/lesson-format.ts');
  const ws = tempRoot('rv-p4-task-');
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, 'lessons'));
  writeFileSync(join(ws, 'lessons/0004-task.html'), '<body data-lesson-format="2" data-shape="task"><section data-block="task"></section></body>');
  const result = serveFile(ws, '/lessons/0004-task.html', { lab: { mode: 'copy', manifest: {}, onTask() {}, onLab() {} } });
  assert.deepEqual(commandElements(result.body.toString()).map(command => command.text), ['./reset 4', './check 4']);
  assert.deepEqual(commandFindings(result.body.toString()), []);
  assert.match(result.body.toString(), /This copy includes its checker runtime/);
});

test('export validates format 2 command HTML before writing any file', async t => {
  const { writeExport } = await import('../bin/lib/teach-export.ts');
  const dir = tempRoot('rv-p4-refusal-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = snapshot(dir);
  assert.throws(() => writeExport(join(dir, 'copy'), new Map([
    ['index.html', '<p>Index</p>'],
    ['lessons/0001-run.html', '<body data-lesson-format="2"><pre><code id="c-run" data-command>fxctl run 2</code></pre></body>'],
  ]), new Set()), /invalid command markup/);
  assert.deepEqual(snapshot(dir), before);
});

function dependencyFixture(t) {
  const ws = tempRoot('rv-export-dependencies-');
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const bodies = {
    'evidence/0001/check.sh': '#!/bin/sh\n. evidence/0001/helper.sh\n',
    'evidence/0001/setup.sh': '#!/bin/sh\nmkdir -p work\n',
    'evidence/0001/helper.sh': 'echo "ok result"\n',
    'evidence/0001/requirements.json': '{"version":1,"checkerVersion":2,"requirements":[]}\n',
    fxctl: '#!/bin/sh\necho fixture\n',
  };
  const files = Object.entries(bodies).map(([path, body]) => {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    const executable = body.startsWith('#!');
    writeFileSync(join(ws, path), body, { mode: executable ? 0o755 : 0o644 });
    return { path, sha256: labHash(body), executable };
  });
  const manifest = { version: 1, files, runtimes: ['bash', 'node >=24.12.0'] };
  const save = () => writeFileSync(join(ws, 'evidence/0001/export.json'), JSON.stringify(manifest));
  save();
  return { ws, manifest, save, bodies };
}

test('task export manifest carries declared transitive dependencies and identifies root executable stand-ins', async t => {
  const { ws, bodies } = dependencyFixture(t);
  const { readTaskExport } = await import('../bin/lib/task-export.ts');
  const result = readTaskExport(ws, '0001');
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.tools, ['fxctl']);
  for (const [path, body] of Object.entries(bodies)) assert.equal(result.files.get(path).toString(), body);
  assert.deepEqual([...result.executable].sort(), ['evidence/0001/check.sh', 'evidence/0001/setup.sh', 'fxctl']);
});

for (const [label, mutate] of [
  ['absolute paths', doc => { doc.files[0].path = '/private/check.sh'; }],
  ['parent traversal', doc => { doc.files[0].path = 'evidence/../check.sh'; }],
  ['dot-state paths', doc => { doc.files[0].path = '.teach-state/course.json'; }],
  ['case collisions', doc => { doc.files.push({ ...doc.files[0], path: 'evidence/0001/CHECK.sh' }); }],
  ['missing dependencies', doc => { doc.files.push({ ...doc.files[0], path: 'evidence/0001/missing.sh' }); }],
  ['changed bytes', doc => { doc.files[0].sha256 = '0'.repeat(64); }],
  ['changed executable bits', () => {}],
  ['omitted checker', doc => { doc.files.shift(); }],
  ['learner attempts', doc => { doc.files.push({ ...doc.files[0], path: 'attempts/private.md' }); }],
  ['author failure captures', doc => { doc.files.push({ ...doc.files[0], path: 'evidence/0001/checker-failures.json' }); }],
  ['lab author failure captures', doc => { doc.files.push({ ...doc.files[0], path: 'evidence/0001/verify-failures.json' }); }],
]) test(`task export manifest refuses ${label} without writes`, async t => {
  const { ws, manifest, save } = dependencyFixture(t);
  mutate(manifest); save();
  if (['learner attempts', 'author failure captures', 'lab author failure captures', 'case collisions'].includes(label)) {
    const entry = manifest.files.at(-1);
    mkdirSync(dirname(join(ws, entry.path)), { recursive: true });
    writeFileSync(join(ws, entry.path), readFileSync(join(ws, 'evidence/0001/check.sh')), { mode: 0o755 });
  }
  if (label === 'changed executable bits') chmodSync(join(ws, 'evidence/0001/check.sh'), 0o644);
  const before = snapshot(ws);
  const { readTaskExport } = await import('../bin/lib/task-export.ts');
  const result = readTaskExport(ws, '0001');
  assert.ok(result.problems.length);
  assert.equal(result.files.size, 0);
  assert.deepEqual(snapshot(ws), before);
});

for (const kind of ['file', 'directory', 'manifest']) test(`task export manifest refuses a linked ${kind} without changing the outside location`, async t => {
  const { ws } = dependencyFixture(t);
  const outside = tempRoot('rv-export-outside-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const target = kind === 'directory' ? 'evidence/0001' : kind === 'manifest' ? 'evidence/0001/export.json' : 'evidence/0001/check.sh';
  renameSync(join(ws, target), join(outside, 'target'));
  symlinkSync(join(outside, 'target'), join(ws, target));
  const before = snapshot(outside);
  const names = tree(ws);
  const { readTaskExport } = await import('../bin/lib/task-export.ts');
  const result = readTaskExport(ws, '0001');
  assert.ok(result.problems.length);
  assert.equal(result.files.size, 0);
  assert.deepEqual(tree(ws), names);
  assert.deepEqual(snapshot(outside), before);
});

test('standalone check reuses protocol 2 feedback and writes a version 2 result in the copy', async t => {
  const { ws } = dependencyFixture(t);
  writeFileSync(join(ws, 'export.json'), JSON.stringify({ version: 2, course: '11111111-1111-4111-8111-111111111111', export: '22222222-2222-4222-8222-222222222222', tasks: { '0001': { lesson: '0001-one', hints: true } } }));
  writeFileSync(join(ws, 'evidence/0001/requirements.json'), JSON.stringify({ version: 1, checkerVersion: 2, requirements: [{ id: 'result', text: 'The result is 42.', read: '0001-one.html', records: [] }] }));
  const { standaloneTask } = await import('../bin/lib/task-standalone.ts');
  const output = [];
  const code = await standaloneTask(ws, ['check', '1'], { out: line => output.push(line), runner: async () => ({ code: 1, stdout: 'FAIL result: {"diagnosis":"Expected 42; found 13.","hint":"Multiply by six."}\n' }), now: new Date('2026-01-01T00:00:00.000Z') });
  assert.equal(code, 1);
  assert.deepEqual(output, ['FAIL result: The result is 42.', '  diagnosis: Expected 42; found 13.', '  hint: Multiply by six.', '  read: 0001-one.html']);
  const result = JSON.parse(readFileSync(join(ws, 'attempts', readdirSync(join(ws, 'attempts'))[0]), 'utf8'));
  assert.equal(result.version, 2);
  assert.equal(result.course, '11111111-1111-4111-8111-111111111111');
  assert.equal(result.export, '22222222-2222-4222-8222-222222222222');
  assert.equal(result.attempts[0].lesson, '0001-one');
  assert.deepEqual(result.attempts[0].checks.failed, ['result']);
});

test('standalone malformed checker output creates no attempt or other file', async t => {
  const { ws } = dependencyFixture(t);
  writeFileSync(join(ws, 'export.json'), JSON.stringify({ version: 2, course: '11111111-1111-4111-8111-111111111111', export: '22222222-2222-4222-8222-222222222222', tasks: { '0001': { lesson: '0001-one', hints: true } } }));
  writeFileSync(join(ws, 'evidence/0001/requirements.json'), JSON.stringify({ version: 1, checkerVersion: 2, requirements: [{ id: 'result', text: 'The result is 42.', read: '0001-one.html', records: [] }] }));
  const before = snapshot(ws);
  const { standaloneTask } = await import('../bin/lib/task-standalone.ts');
  const code = await standaloneTask(ws, ['check', '1'], { out() {}, runner: async () => ({ code: 0, stdout: 'invalid\n' }) });
  assert.equal(code, 2);
  assert.deepEqual(snapshot(ws), before);
});

function standaloneCourse(t, shape = 'task') {
  const fixture = dependencyFixture(t);
  const course = exportRepo({ mission: '# Mission\n', edit(ws) {
    for (const [path, bytes] of snapshot(fixture.ws)) {
      mkdirSync(dirname(join(ws, path)), { recursive: true });
      writeFileSync(join(ws, path), bytes, { mode: statSync(join(fixture.ws, path)).mode });
    }
    const path = join(ws, LAB_LESSON);
    writeFileSync(path, `<body data-lesson-format="2" data-asset-bundle="teach-2" data-shape="${shape}" data-lesson="0001-one"><h1>One</h1><section data-segment id="s-one"><h2>One</h2><section data-block="task"><code data-key-point id="c-tool" data-command aria-describedby="e-tool">./fxctl</code><pre id="e-tool" data-expect="c-tool">fixture</pre></section></section><link rel="stylesheet" href="../assets/teach-2/lesson.css"><script type="module" src="../assets/teach-2/quiz.js"></script></body>`);
  } });
  t.after(() => rmSync(course.repo, { recursive: true, force: true }));
  readLessonState(course.ws, '0001-one');
  return course;
}

for (const shape of ['task', 'project']) test(`format 2 ${shape} export carries standalone dependencies and portable wrappers`, async t => {
  const course = standaloneCourse(t, shape);
  const { upgradeTeachAssets } = await import('../bin/lib/teach-assets.ts');
  upgradeTeachAssets(course.ws);
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  for (const path of ['check', 'reset', 'fxctl', 'runtime/task-runtime.ts', 'evidence/0001/helper.sh', 'evidence/0001/export.json']) assert.ok(result.files.has(path), path);
  assert.doesNotMatch(result.files.get('check'), new RegExp(course.ws));
  const { commandElements, commandFindings } = await import('../bin/lib/lesson-format.ts');
  const page = result.files.get(LAB_LESSON);
  assert.deepEqual(commandFindings(page), []);
  assert.ok(commandElements(page).some(command => command.text.startsWith('./fxctl')));
  assert.doesNotMatch(page, /original course folder|no automatic check/);
  assert.ok(![...result.files.keys()].some(path => path.startsWith('attempts/') || path.startsWith('.teach-state/')));
});

test('format 2 export refuses changed dependency bytes before creating output', async t => {
  const course = standaloneCourse(t);
  const { upgradeTeachAssets } = await import('../bin/lib/teach-assets.ts');
  upgradeTeachAssets(course.ws);
  writeFileSync(join(course.ws, 'fxctl'), '#!/bin/sh\necho changed\n');
  const before = snapshot(course.repo);
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 1);
  assert.ok(result.lines.some(line => line.includes('stale: inputs changed')), result.lines.join('\n'));
  assert.deepEqual(snapshot(course.repo), before);
});

test('format 2 export embeds fresh state with the existing course UUID and copies the exact bundle', async t => {
  const course = standaloneCourse(t);
  const { upgradeTeachAssets } = await import('../bin/lib/teach-assets.ts');
  const { readLessonState } = await import('../bin/lib/teach.ts');
  upgradeTeachAssets(course.ws);
  const state = readLessonState(course.ws, '0001-one');
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  const manifest = JSON.parse(result.files.get('export.json'));
  assert.equal(manifest.course, state.course);
  const page = result.files.get(LAB_LESSON);
  const initial = JSON.parse(/<script type="application\/json" data-export-state>(.*?)<\/script>/s.exec(page)[1]);
  assert.deepEqual(initial.questions, {});
  assert.deepEqual(initial.steps, {});
  assert.equal(initial.export, manifest.export);
  for (const name of ['quiz.js', 'lesson.css', 'reading.html', 'bundle.json']) assert.deepEqual(Buffer.from(result.files.get(`assets/teach-2/${name}`)), readFileSync(join(course.ws, 'assets/teach-2', name)));
  assert.equal(manifest.derived['assets/teach-2/quiz-classic.js'], labHash(result.files.get('assets/teach-2/quiz-classic.js')));
});

test('published format 1 course export is byte-identical to the pre-P3b export', t => {
  const course = exportRepo({ edit: workspace => writeTaskPage(workspace) });
  t.after(() => rmSync(course.repo, { recursive: true, force: true }));
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {}, now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(result.code, 0, result.lines.join('\n'));
  // Captured using the HEAD exporter and page transformer before P3b; this is output, not source code.
  // Fixture labels changed on 2026-12-13.
  const baseline = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/teach-export-format1.json'), 'utf8'));
  assert.deepEqual([...result.files.keys()].sort(), baseline.map(([path]) => path).sort());
  for (const [path, bytes] of baseline) assert.deepEqual(Buffer.from(result.files.get(path)), Buffer.from(bytes, 'base64'), path);
});

test('copied standalone wrapper runs after the plugin that built it has been removed', { timeout: 30000 }, async t => {
  const course = standaloneCourse(t);
  const { upgradeTeachAssets } = await import('../bin/lib/teach-assets.ts');
  upgradeTeachAssets(course.ws);
  const requirementPath = join(course.ws, 'evidence/0001/requirements.json');
  writeFileSync(requirementPath, JSON.stringify({ version: 1, checkerVersion: 2, requirements: [{ id: 'result', text: 'The result is 42.', read: '0001-one.html', records: [] }] }));
  const manifestPath = join(course.ws, 'evidence/0001/export.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.files.find(file => file.path.endsWith('/requirements.json')).sha256 = labHash(readFileSync(requirementPath));
  writeFileSync(manifestPath, JSON.stringify(manifest));
  seedLessonReceipts(course.ws, join(course.ws, LAB_LESSON), course.vault);
  recordVerdict(course.repo, join(course.ws, LAB_LESSON), 'PASS');
  acceptFixtureFit(course.repo, join(course.ws, LAB_LESSON));
  const root = tempRoot('rv-export-relocation-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plugin = join(root, 'plugin');
  mkdirSync(plugin);
  for (const path of 'bin skills schema agents package.json'.split(' ')) cpSync(join(ROOT, path), join(plugin, path), { recursive: true });
  const isolated = await import(new URL(`file://${join(plugin, 'bin/lib/teach-export.ts')}`));
  const result = isolated.exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  assert.ok(result.files.has('check') && result.files.has('runtime/task-standalone.ts'));
  const original = join(root, 'original'), moved = join(root, 'moved');
  isolated.writeExport(original, result.files, result.executable);
  cpSync(original, moved, { recursive: true });
  rmSync(original, { recursive: true });
  rmSync(plugin, { recursive: true });
  assert.equal(existsSync(plugin), false);
  const run = spawnSync(join(moved, 'check'), ['1'], { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 15000 });
  assert.ifError(run.error);
  assert.equal(run.status, 0, 'standalone wrapper did not finish successfully');
  assert.match(run.stdout, /^ok result: The result is 42\.$/m);
  assert.ok(readdirSync(join(moved, 'attempts')).some(name => name.endsWith('.json')));
});

test('task export manifest refuses a dependency in the generated runtime namespace without writes', async t => {
  const { ws, manifest, save } = dependencyFixture(t);
  mkdirSync(join(ws, 'runtime'));
  const bytes = '#!/bin/sh\necho reserved\n';
  writeFileSync(join(ws, 'runtime/helper.sh'), bytes, { mode: 0o755 });
  manifest.files.push({ path: 'runtime/helper.sh', sha256: labHash(bytes), executable: true }); save();
  const before = snapshot(ws);
  const { readTaskExport } = await import('../bin/lib/task-export.ts');
  assert.ok(readTaskExport(ws, '0001').problems.length);
  assert.deepEqual(snapshot(ws), before);
});

test('exported stand-in instructions reuse the authored invocation and its observable result', async t => {
  const course = standaloneCourse(t);
  const { upgradeTeachAssets } = await import('../bin/lib/teach-assets.ts');
  const { commandElements, lessonElements } = await import('../bin/lib/lesson-format.ts');
  upgradeTeachAssets(course.ws);
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  const page = result.files.get(LAB_LESSON);
  const command = commandElements(page).find(element => element.id === 'copy-tool-1');
  assert.equal(command.text, './fxctl');
  assert.equal(command.incomplete, false);
  assert.equal(lessonElements(page, 'data-expect').find(element => element.id === 'e-copy-tool-1').html, 'fixture');
});

test('task export manifest refuses case-colliding parent directories without writes', async t => {
  const { ws, manifest, save } = dependencyFixture(t);
  for (const path of ['Data/first.txt', 'data/second.txt']) {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), 'fixture');
    manifest.files.push({ path, sha256: labHash('fixture'), executable: false });
  }
  save();
  const before = snapshot(ws);
  const { readTaskExport } = await import('../bin/lib/task-export.ts');
  assert.ok(readTaskExport(ws, '0001').problems.length);
  assert.deepEqual(snapshot(ws), before);
});

test('format 2 export links its own reading guide with offline navigation and a derived hash', async t => {
  const course = standaloneCourse(t);
  const { upgradeTeachAssets } = await import('../bin/lib/teach-assets.ts');
  upgradeTeachAssets(course.ws);
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  assert.match(result.files.get(LAB_LESSON), /href="\.\.\/assets\/teach-2\/reading-copy.html"/);
  const guide = result.files.get('assets/teach-2/reading-copy.html');
  assert.match(guide, /href="\.\.\/\.\.\/index.html"/);
  assert.match(guide, /Not saved in this browser/);
  assert.equal(JSON.parse(result.files.get('export.json')).derived['assets/teach-2/reading-copy.html'], labHash(guide));
});

test('standalone machine check supports copied lab wrappers without recording an attempt', async t => {
  const { ws } = dependencyFixture(t);
  writeFileSync(join(ws, 'export.json'), JSON.stringify({ version: 2, course: '11111111-1111-4111-8111-111111111111', export: '22222222-2222-4222-8222-222222222222', tasks: { '0001': { lesson: '0001-one', hints: true } } }));
  writeFileSync(join(ws, 'evidence/0001/requirements.json'), JSON.stringify({ version: 1, checkerVersion: 2, requirements: [{ id: 'result', text: 'The result is 42.', read: '0001-one.html', records: [] }] }));
  const before = snapshot(ws), output = [];
  const { standaloneTask } = await import('../bin/lib/task-standalone.ts');
  const code = await standaloneTask(ws, ['check', '--machine', '1'], { out: line => output.push(line), runner: async () => ({ code: 1, stdout: 'FAIL result: {"diagnosis":"Expected 42; found 13.","hint":"Multiply by six."}\n' }) });
  assert.equal(code, 1);
  assert.deepEqual(output, ['FAIL result: {"diagnosis":"Expected 42; found 13.","hint":"Multiply by six."}']);
  assert.deepEqual(snapshot(ws), before);
});

test('format 2 export index directs learners to the stable-id results controls', async t => {
  const course = standaloneCourse(t);
  const { upgradeTeachAssets } = await import('../bin/lib/teach-assets.ts');
  upgradeTeachAssets(course.ws);
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  assert.match(result.files.get('index.html'), /Download answers/);
});

test('copied runtime loads under a receiving CommonJS project without plugin imports', async t => {
  const course = standaloneCourse(t);
  const { upgradeTeachAssets } = await import('../bin/lib/teach-assets.ts');
  const { writeExport } = await import('../bin/lib/teach-export.ts');
  upgradeTeachAssets(course.ws);
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  const root = tempRoot('rv-export-commonjs-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}\n');
  writeExport(join(root, 'copy'), result.files, result.executable);
  const runtime = await import(new URL(`file://${join(root, 'copy/runtime/task-standalone.ts')}`));
  assert.equal(typeof runtime.standaloneTask, 'function');
});

test('format 2 export manifest hashes every generated page and both derived widgets', async t => {
  const course = standaloneCourse(t);
  const { upgradeTeachAssets } = await import('../bin/lib/teach-assets.ts');
  upgradeTeachAssets(course.ws);
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  const manifest = JSON.parse(result.files.get('export.json'));
  for (const [path, bytes] of result.files) {
    if (path.endsWith('.html') || ['assets/quiz.js', 'assets/teach-2/quiz-classic.js', 'check', 'reset', 'runtime/main.mjs', 'runtime/package.json'].includes(path)) assert.equal(manifest.derived[path], labHash(bytes), path);
  }
});

test('format 2 export refuses missing gates even with skip-ungated without writes or processes', async t => {
  const { gateFixture, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const { renameSync } = await import('node:fs');
  const { exportWorkspace } = await import('../bin/lib/teach-export.ts');
  const ws = gateFixture(t);
  mkdirSync(join(ws, 'lessons'));
  renameSync(join(ws, 'drafts/0001-total.html'), join(ws, 'lessons/0001-total.html'));
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  const result = exportWorkspace(ws, { vaultPath: join(ws, 'vault'), entries: [], skipUngated: true });
  assert.equal(result.code, 1);
  for (const name of ['lint', 'fit', 'lesson', 'design', 'depth', 'claims']) assert.ok(result.lines.some(line => line.includes(`${name}: missing: no receipt`)), name);
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

test('export rechecks the prepared lesson snapshot before creating the destination', async t => {
  const { gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const { writeExport } = await import('../bin/lib/teach-export.ts');
  const course = standaloneCourse(t);
  const result = exportWorkspace(course.ws, { vaultPath: course.vault, entries: buildManifest(course.vault).entries, env: {} });
  assert.equal(result.code, 0, result.lines.join('\n'));
  assert.equal(typeof result.recheck, 'function');
  writeFileSync(join(course.ws, 'MISSION.md'), '# Repaired mission');
  const before = gateTree(course.repo), noProcesses = forbidProcesses(t);
  assert.throws(() => writeExport(join(course.repo, 'copy'), result.files, result.executable, result.recheck), /gates changed/);
  assert.deepEqual(gateTree(course.repo), before); noProcesses();
});

test('skip-ungated cannot hide a format 2 lesson with an invalid filename', async t => {
  const { gateFixture, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const { renameSync } = await import('node:fs');
  const ws = gateFixture(t);
  mkdirSync(join(ws, 'lessons'));
  renameSync(join(ws, 'drafts/0001-total.html'), join(ws, 'lessons/invalid.html'));
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  const result = exportWorkspace(ws, { vaultPath: join(ws, 'vault'), entries: [], skipUngated: true });
  assert.equal(result.code, 1);
  assert.ok(result.lines.some(line => line.includes('format: invalid lesson identity')));
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

test('export replaces the Claude followup sentence including wrapped whitespace', () => {
  const sentence = 'You can ask Claude follow-up questions in the terminal where this course runs.';
  for (const text of [sentence, sentence.replace('Claude follow-up', 'Claude\n  follow-up').replace('terminal where', 'terminal\nwhere')]) {
    const html = '<section data-block="followup"><p>' + text + '</p></section>';
    const result = exportPage(html, 'reference/note.html', { key: 'course', index: { lessons: [] } });
    assert.equal(result, '<section data-block="followup"><p>You can ask your instructor follow-up questions.</p></section>');
    assert.doesNotMatch(result, MENTION_RE);
  }
});


test('export succeeds through a closed lesson FAIL receipt', t => {
  const course = exportRepo({ mission: '# Mission\n', edit: ws => {
    const page = join(ws, 'lessons/0001-one.html');
    writeFileSync(page, '<body data-lesson-format="2" data-lesson="0001-one" data-shape="concept"><h1>One</h1><section data-segment id="s-one"><h2>One</h2><p>Explain this.</p></section></body>');
  } });
  t.after(() => rmSync(course.repo, { recursive: true, force: true }));
  readLessonState(course.ws, '0001-one');
  const page = join(course.ws, 'lessons/0001-one.html');
  const snapshot = lessonReaderSnapshot(course.ws, '1', 'lesson', course.vault);
  const checks = lessonChecks();
  checks[0] = { ...checks[0], result: 'FAIL', findings: [{ location: 'model', quote: 'Explain this.', problem: 'Explain this' }] };
  appendLedgerRow(course.repo, { event: 'teach-gate', version: 2, gate: 'lesson', file: ledgerKey(course.repo, page),
    sha256: snapshot.sha256, inputHash: snapshot.inputHash, repairHash: snapshot.repairHash, verdict: 'FAIL', readers: ['abcdefgh-fail'], evidence: { reply: lessonReply(checks) } });
  const kept = spawnSync(process.execPath, [BIN, 'teach', 'finding', 'keep', course.ws, '1', 'lesson-abcdefgh-1', '--reason', 'Owner accepts', '--fault', 'wording'], { env: testEnv(), encoding: 'utf8', timeout: 30000 });
  assert.equal(kept.status, 0, kept.stderr);
  const out = join(course.repo, 'exported');
  const result = cli(course.ws, '--out', out);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(existsSync(join(out, 'lessons/0001-one.html')), true);
});
