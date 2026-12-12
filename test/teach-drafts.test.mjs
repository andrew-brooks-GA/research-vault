import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseArgs } from '../bin/lib/args.ts';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, lstatSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { run as gate } from '../bin/commands/gate.ts';
import { publishLesson, run as teach } from '../bin/commands/teach.ts';
import { fitSubject, recordFit } from '../bin/lib/fit.ts';
import { recordVerdict } from '../bin/lib/gate.ts';
import { lintWorkspace } from '../bin/lib/lesson.ts';
import { loadSchema, loadTeachSchema } from '../bin/lib/schema.ts';
import { exportWorkspace } from '../bin/lib/teach-export.ts';
import { lessonIndex } from '../bin/lib/teach-pages.ts';
import { createServer } from '../bin/lib/teach-server.ts';
import { missingGates, reasonLine } from '../hooks/stop-gate.ts';
import { runFitFixtureNode } from './fit-fixture.mjs';
import { REPO_ROOT } from './helpers.mjs';

const ID = '0001-total';
const HTML = '<html><head><title>Find the total</title></head><body><h1>Find the total</h1><p>Calculate it.</p></body></html>';
const TEACH = loadTeachSchema(REPO_ROOT);
const SCHEMA = loadSchema(REPO_ROOT);

function workspace(t, mission = '# Mission\n') {
  const root = mkdtempSync(join(tmpdir(), 'rv-teach-drafts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  const vault = join(root, 'vault');
  const draft = join(ws, 'drafts', ID + '.html');
  const page = join(ws, 'lessons', ID + '.html');
  const ledger = join(root, '.research-vault-ledger.jsonl');
  mkdirSync(join(ws, 'drafts'), { recursive: true });
  mkdirSync(join(ws, 'lessons'));
  mkdirSync(vault);
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"vault"}');
  writeFileSync(join(ws, 'MISSION.md'), mission);
  writeFileSync(join(ws, 'PATH.md'), `1. Find the total | after: floor | lesson: ${ID}\n`);
  writeFileSync(draft, HTML);
  return { root, ws, vault, draft, page, ledger };
}

const fit = (ctx) => assert.equal(recordFit(ctx.root, fitSubject(ctx.draft)).verdict, 'FITS');
const claims = (ctx) => recordVerdict(ctx.root, ctx.draft, 'PASS');
const lint = (ctx) => lintWorkspace(ctx.ws, { entries: [], schema: SCHEMA, teachSchema: TEACH, vaultPath: ctx.vault });
const lessonFiles = (ctx) => [ctx.draft, ctx.page, ctx.ledger].map((file) => existsSync(file) ? readFileSync(file, 'utf8') : null);

test('teach lint reports each missing lesson block on a draft', (t) => {
  const ctx = workspace(t);
  // The subject is the missing blocks: the asset findings of a draft with no bundle are tested in lesson.test.mjs.
  const findings = lint(ctx).filter(({ file, code }) => file === `drafts/${ID}.html` && !code.startsWith('LESSON_ASSET_'));
  assert.deepEqual(findings.map(({ code, message }) => [code, message]), [
    ['LESSON_FORMAT_REQUIRED', 'lesson format 2 is required for drafts; published old lessons retain legacy checks'],
    ['LESSON_PROCEDURE_UNKNOWN', 'the path line needs procedures: ids or procedures: none'],
    ['LESSON_SHAPE_BLOCK_MISSING', 'missing block: mission'],
    ['LESSON_SHAPE_BLOCK_MISSING', 'missing block: sources'],
    ['LESSON_SHAPE_BLOCK_MISSING', 'missing block: followup'],
    ['LESSON_SHAPE_BLOCK_MISSING', 'missing block: model'],
    ['LESSON_SHAPE_BLOCK_MISSING', 'missing block: fact'],
    ['LESSON_SHAPE_BLOCK_MISSING', 'missing block: example'],
    ['LESSON_SHAPE_BLOCK_MISSING', 'missing block: quiz'],
    ['LESSON_SHAPE_BLOCK_MISSING', 'missing block: step'],
  ]);
});

test('teach lint reports the same lesson id in drafts and lessons', (t) => {
  const ctx = workspace(t);
  writeFileSync(ctx.page, HTML);
  const duplicate = lint(ctx).filter(({ code }) => code === 'LESSON_DRAFT_DUPLICATE');
  assert.deepEqual(duplicate.map(({ file }) => file), [`drafts/${ID}.html`]);
});

test('teach lint names task-checked when a Tasks lesson is missing check.sh', (t) => {
  const ctx = workspace(t, '## Constraints\n- Depth: tasks first\n');
  const dir = join(ctx.ws, 'evidence/0001');
  mkdirSync(dir, { recursive: true });
  for (const name of ['setup.sh', 'solution.sh', 'requirements.json']) writeFileSync(join(dir, name), '');
  assert.deepEqual(lint(ctx).filter(({ code }) => code === 'LESSON_RUBRIC_UNMET'), [{
    file: `drafts/${ID}.html`, code: 'LESSON_RUBRIC_UNMET', message: 'task-checked [Depth: tasks first]', warning: false,
  }]);
});

for (const [label, prepare, why] of [
  ['a current FITS verdict', (ctx) => claims(ctx), /fit gate/],
  ['a current claims verdict', (ctx) => fit(ctx), /claims verdict/],
  ['an available destination', (ctx) => { writeFileSync(ctx.draft, REBUILT); claims(ctx); fit(ctx); writeFileSync(ctx.page, HTML); }, /already exists/],
]) {
  test(`teach publish leaves both folders and the ledger untouched without ${label}`, (t) => {
    const ctx = workspace(t);
    prepare(ctx);
    const before = snapshotTree(ctx.root);
    assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault), why);
    assert.deepEqual(snapshotTree(ctx.root), before);
  });
}

for (const [label, source] of [['draft folder', true], ['lessons folder', false], ['draft file', null]]) {
  test(`teach publish refuses a symlink escape through the ${label}`, (t) => {
    const ctx = workspace(t);
    const outside = join(ctx.root, 'elsewhere');
    mkdirSync(outside);
    const target = join(outside, ID + '.html');
    writeFileSync(target, 'outside page');
    const link = source === null ? ctx.draft : join(ctx.ws, source ? 'drafts' : 'lessons');
    rmSync(link, { recursive: true });
    symlinkSync(source === null ? target : outside, link, source === null ? 'file' : 'dir');
    const before = lessonFiles(ctx);
    assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault), /outside its workspace folder/);
    assert.deepEqual(lessonFiles(ctx), before);
    assert.equal(readFileSync(target, 'utf8'), 'outside page');
  });
}

test('after publication both ledger verdicts still apply and the ledger bytes are unchanged', (t) => {
  const ctx = workspace(t);
  claims(ctx);
  fit(ctx);
  const before = readFileSync(ctx.ledger);
  const bin = join(REPO_ROOT, 'bin/research-vault.mjs');
  const cli = (...args) => {
    const result = runFitFixtureNode([bin, ...args], { cwd: ctx.root });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  assert.equal(cli('teach', 'publish', ctx.ws, '1'), 'published lessons/0001-total.html\n');
  assert.match(cli('gate', 'status', ctx.page, '--check'), /^ws\/lessons\/0001-total\.html: PASS @ [a-f\d]{12}\nfit: FITS @ [a-f\d]{12}\n$/);
  assert.deepEqual(readFileSync(ctx.ledger), before);
});

test('draft pages stay out of the lesson server index', (t) => {
  const ctx = workspace(t);
  assert.deepEqual(lessonIndex(ctx.ws).lessons, []);
});

async function withServer(ctx, visit) {
  const { server } = createServer(ctx.ws, { schema: TEACH });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  try {
    await listening;
    const base = `http://127.0.0.1:${server.address().port}`;
    await visit((path) => fetch(base + path, { signal: AbortSignal.timeout(2000) }));
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
}

test('the lesson server index includes the published lesson', { timeout: 10_000 }, async (t) => {
  const ctx = workspace(t);
  claims(ctx);
  fit(ctx);
  publishLesson(ctx.ws, ID, ctx.vault);
  await withServer(ctx, async (get) => {
    const response = await get('/');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /href="\/lessons\/0001-total.html"/);
  });
});

test('the lesson server serves the published lesson URL', { timeout: 10_000 }, async (t) => {
  const ctx = workspace(t);
  claims(ctx);
  fit(ctx);
  publishLesson(ctx.ws, ID, ctx.vault);
  await withServer(ctx, async (get) => {
    const response = await get('/lessons/0001-total.html');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<h1>Find the total<\/h1>/);
  });
});

test('teach export omits a claims-passed page with no fit row and names the fit gate', (t) => {
  const ctx = workspace(t);
  claims(ctx);
  renameSync(ctx.draft, ctx.page);
  const result = exportWorkspace(ctx.ws, { vaultPath: ctx.vault, entries: [], skipUngated: true });
  assert.equal(result.code, 0);
  assert.equal(result.files.has(`lessons/${ID}.html`), false);
  assert.deepEqual(result.lines.filter((line) => line.startsWith('skipped')), [
    `skipped lessons/${ID}.html: needs a current FITS verdict from the fit gate`,
  ]);
});

test('the Stop hook names the fit gate for a changed draft after its claims pass', (t) => {
  const ctx = workspace(t);
  claims(ctx);
  const reasons = missingGates(ctx.root, ctx.vault, {}, 0).map(reasonLine);
  assert.deepEqual(reasons, [`- ws/drafts/${ID}.html: fit gate needs a current FITS verdict`]);
});

test('gate status --check requires a current fit verdict as well as claims', async (t) => {
  const ctx = workspace(t);
  claims(ctx);
  let out = '';
  const write = process.stdout.write;
  process.stdout.write = (chunk) => { out += chunk; return true; };
  let result;
  try { result = gate({ _: ['gate', 'status', ctx.draft], cwd: ctx.root, vault: ctx.vault, check: true }); }
  finally { process.stdout.write = write; }
  assert.equal(await result, 1);
  assert.match(out, /^ws\/lessons\/0001-total\.html: PASS @ [a-f\d]{12}\nfit: none for the current content\n$/);
});


test('teach publish refuses an unassigned draft after its claims pass', (t) => {
  const ctx = workspace(t);
  writeFileSync(join(ctx.ws, 'PATH.md'), '1. Find the total | after: floor\n');
  claims(ctx);
  const before = lessonFiles(ctx);
  assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault), /add the lesson: field in PATH.md/);
  assert.deepEqual(lessonFiles(ctx), before);
});

test('teach lint reports an unassigned draft lesson', (t) => {
  const ctx = workspace(t);
  writeFileSync(join(ctx.ws, 'PATH.md'), '1. Find the total | after: floor\n');
  assert.deepEqual(lint(ctx).filter(({ code }) => code === 'LESSON_PATH_UNASSIGNED').map(({ file }) => file), [`drafts/${ID}.html`]);
});

test('teach next keeps a draft-only path line on the fringe and holds its dependent', async (t) => {
  const ctx = workspace(t, '## Success looks like\n- Find the total.\n');
  writeFileSync(join(ctx.ws, 'PATH.md'), `1. Find the total | after: floor | lesson: ${ID}\n2. Compare totals | after: 1\n`);
  let out = '';
  const write = process.stdout.write;
  process.stdout.write = (chunk) => { out += chunk; return true; };
  let result;
  try { result = teach({ _: ['teach', 'next', ctx.ws], vault: ctx.vault }); }
  finally { process.stdout.write = write; }
  assert.equal(await result, 0);
  assert.deepEqual(out.split('\n').filter((line) => line.startsWith('fringe:')), [`fringe: 1. Find the total | after: floor | lesson: ${ID}`]);
});

const REBUILT = HTML.replace('<body>', '<body data-lesson-format="2">');
function snapshotTree(root) {
  return readdirSync(root).sort().flatMap(name => {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [[name, 'link', readlinkSync(path)]];
    if (stat.isDirectory()) return [[name, 'directory'], ...snapshotTree(path).map(([child, ...rest]) => [name + '/' + child, ...rest])];
    return [[name, readFileSync(path).toString('hex')]];
  });
}
function rebuildWorkspace(t) {
  const ctx = workspace(t);
  writeFileSync(ctx.page, HTML);
  writeFileSync(ctx.draft, REBUILT);
  return ctx;
}

test('teach publish --rebuild archives old bytes and atomically replaces the same lesson id', async t => {
  const ctx = rebuildWorkspace(t);
  claims(ctx); fit(ctx);
  const ledger = readFileSync(ctx.ledger);
  mkdirSync(join(ctx.ws, 'attempts'));
  const attempt = '{"lesson":"0001-total","answers":[0],"score":1}\n';
  writeFileSync(join(ctx.ws, 'attempts', 'old.json'), attempt);
  const args = parseArgs(['teach', 'publish', ctx.ws, ID, '--rebuild', '--vault', ctx.vault]);
  let out = '';
  const write = process.stdout.write;
  process.stdout.write = chunk => { out += chunk; return true; };
  try { assert.equal(await teach(args), 0); } finally { process.stdout.write = write; }
  assert.equal(out, 'published lessons/0001-total.html\n');
  const hash = createHash('sha256').update(HTML).digest('hex');
  assert.equal(readFileSync(join(ctx.ws, 'archive', 'lessons', `${ID}-${hash}.html`), 'utf8'), HTML);
  assert.equal(readFileSync(ctx.page, 'utf8'), REBUILT);
  assert.equal(existsSync(ctx.draft), false);
  assert.deepEqual(readFileSync(ctx.ledger), ledger);
  assert.equal(readFileSync(join(ctx.ws, 'attempts', 'old.json'), 'utf8'), attempt);
  assert.equal(existsSync(join(ctx.ws, '.teach-state')), false);
});

test('teach lint permits only the format 2 draft over format 1 rebuild pair', t => {
  const ctx = rebuildWorkspace(t);
  const duplicates = () => lint(ctx).filter(({ code }) => code === 'LESSON_DRAFT_DUPLICATE').map(({ file }) => file);
  assert.deepEqual(duplicates(), []);
  for (const [draft, page] of [[HTML, HTML], [HTML, REBUILT], [REBUILT, REBUILT]]) {
    writeFileSync(ctx.draft, draft); writeFileSync(ctx.page, page);
    assert.deepEqual(duplicates(), [`drafts/${ID}.html`]);
  }
});

for (const [label, prepare, reason] of [
  ['new claims', ctx => { recordVerdict(ctx.root, ctx.page, 'PASS'); fit(ctx); }, /current claims verdict/],
  ['new fit', ctx => { recordFit(ctx.root, fitSubject(ctx.page)); claims(ctx); }, /current FITS verdict/],
  ['format 2 draft', ctx => { writeFileSync(ctx.draft, HTML); claims(ctx); fit(ctx); }, /format 2 draft and a published format 1 lesson/],
  ['format 1 publication', ctx => { writeFileSync(ctx.page, REBUILT); claims(ctx); fit(ctx); }, /format 2 draft and a published format 1 lesson/],
]) {
  test(`requested rebuild refuses without ${label} and changes no names or bytes`, t => {
    const ctx = rebuildWorkspace(t); prepare(ctx);
    const before = snapshotTree(ctx.root);
    assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault, { rebuild: true }), reason);
    assert.deepEqual(snapshotTree(ctx.root), before);
  });
}

for (const place of ['archive', 'archive/lessons', 'archive file']) {
  test(`requested rebuild refuses a linked ${place} and preserves the outside names and bytes`, t => {
    const ctx = rebuildWorkspace(t); claims(ctx); fit(ctx);
    const outside = join(ctx.root, 'outside'); mkdirSync(outside);
    writeFileSync(join(outside, 'old.html'), 'outside');
    const hash = createHash('sha256').update(HTML).digest('hex');
    if (place !== 'archive') mkdirSync(join(ctx.ws, 'archive'));
    if (place === 'archive file') mkdirSync(join(ctx.ws, 'archive', 'lessons'));
    const target = place === 'archive file' ? join(ctx.ws, 'archive', 'lessons', `${ID}-${hash}.html`) : join(ctx.ws, place);
    symlinkSync(place === 'archive file' ? join(outside, 'old.html') : outside, target);
    const before = snapshotTree(ctx.root);
    const outsideBefore = snapshotTree(outside);
    assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault, { rebuild: true }), /outside its workspace folder/);
    assert.deepEqual(snapshotTree(ctx.root), before);
    assert.deepEqual(snapshotTree(outside), outsideBefore);
  });
}

test('requested rebuild reports an unreadable publication without a path or system error and writes nothing', async t => {
  const ctx = rebuildWorkspace(t); claims(ctx); fit(ctx);
  const before = snapshotTree(ctx.root);
  chmodSync(ctx.page, 0);
  let err = '';
  const write = process.stderr.write;
  process.stderr.write = chunk => { err += chunk; return true; };
  try {
    assert.equal(await teach({ _: ['teach', 'publish', ctx.ws, ID], rebuild: true, vault: ctx.vault }), 1);
    assert.equal(err, 'teach publish: could not read or write lesson publication files\n');
  } finally {
    process.stderr.write = write;
    chmodSync(ctx.page, 0o600);
    assert.deepEqual(snapshotTree(ctx.root), before);
  }
});

test('publish refuses a checker without current diagnostic captures before changing any files', t => {
  const ctx = workspace(t);
  mkdirSync(join(ctx.ws, 'evidence', '0001'), { recursive: true });
  writeFileSync(join(ctx.ws, 'evidence', '0001', 'check.sh'), '#!/bin/sh\necho "FAIL result: old hint"\nexit 1\n');
  writeFileSync(join(ctx.ws, 'evidence', '0001', 'requirements.json'), JSON.stringify({ version: 1, requirements: [{ id: 'result', text: 'Save result', read: 'model', records: [] }] }));
  claims(ctx); fit(ctx);
  const before = snapshotTree(ctx.root);
  assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault), /TASK_CHECK_DIAGNOSIS/);
  assert.deepEqual(snapshotTree(ctx.root), before);
});
