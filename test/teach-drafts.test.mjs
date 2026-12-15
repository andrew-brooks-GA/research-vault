import { lessonReply } from './teach-gate-fixture.mjs';
import { gatePut, seedLessonReceipts } from './teach-gate-fixture.mjs';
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
import { appendLedgerRow, keepLessonFinding, ledgerKey, lessonGateStatus, recordVerdict } from '../bin/lib/gate.ts';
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

function modern(ctx) {
  writeFileSync(ctx.draft, REBUILT);
  gatePut(ctx.ws, 'assets/teach-2/bundle.json', '{}');
  gatePut(ctx.ws, 'evidence/0001/PLAN.md', '# Plan\n## Inventory\n');
  seedLessonReceipts(ctx.ws, ctx.draft, ctx.vault);
  return ctx;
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
  ['a current FITS verdict', (ctx) => claims(ctx), /fit: missing: no receipt/],
  ['a current claims verdict', (ctx) => fit(ctx), /claims: missing: no receipt/],
  ['an available destination', (ctx) => { writeFileSync(ctx.draft, REBUILT); claims(ctx); fit(ctx); writeFileSync(ctx.page, REBUILT); }, /already exists/],
]) {
  test(`teach publish leaves both folders and the ledger untouched without ${label}`, (t) => {
    const ctx = modern(workspace(t));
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

test('after publication gate receipts still apply and format history is appended', (t) => {
  const ctx = modern(workspace(t));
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
  assert.ok(readFileSync(ctx.ledger).subarray(0, before.length).equals(before));
  assert.equal(JSON.parse(readFileSync(ctx.ledger, 'utf8').trim().split('\n').at(-1)).event, 'teach-publish');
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
  const ctx = modern(workspace(t));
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
  const ctx = modern(workspace(t));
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
  const ctx = modern(workspace(t));
  claims(ctx);
  writeFileSync(join(ctx.ws, 'PATH.md'), '1. Find the total | after: floor\n');
  const before = lessonFiles(ctx);
  assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault), /fit: missing: no receipt/);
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
  modern(ctx);
  return ctx;
}

for (const oldPage of [HTML, REBUILT.replace('Calculate it.', 'Calculate the old total.')]) test(`teach publish --rebuild archives format ${oldPage === HTML ? 1 : 2} bytes and atomically replaces the same lesson id`, async t => {
  const ctx = rebuildWorkspace(t);
  writeFileSync(ctx.page, oldPage);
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
  const hash = createHash('sha256').update(oldPage).digest('hex');
  assert.equal(readFileSync(join(ctx.ws, 'archive', 'lessons', `${ID}-${hash}.html`), 'utf8'), oldPage);
  assert.equal(readFileSync(ctx.page, 'utf8'), REBUILT);
  assert.equal(existsSync(ctx.draft), false);
  assert.ok(readFileSync(ctx.ledger).subarray(0, ledger.length).equals(ledger));
  assert.equal(JSON.parse(readFileSync(ctx.ledger, 'utf8').trim().split('\n').at(-1)).event, 'teach-publish');
  assert.equal(readFileSync(join(ctx.ws, 'attempts', 'old.json'), 'utf8'), attempt);
  assert.equal(existsSync(join(ctx.ws, '.teach-state')), false);
});

test('teach lint permits a format 2 draft over either published format', t => {
  const ctx = rebuildWorkspace(t);
  const duplicates = () => lint(ctx).filter(({ code }) => code === 'LESSON_DRAFT_DUPLICATE').map(({ file }) => file);
  assert.deepEqual(duplicates(), []);
  writeFileSync(ctx.page, REBUILT);
  assert.deepEqual(duplicates(), []);
  for (const [draft, page] of [[HTML, HTML], [HTML, REBUILT]]) {
    writeFileSync(ctx.draft, draft); writeFileSync(ctx.page, page);
    assert.deepEqual(duplicates(), [`drafts/${ID}.html`]);
  }
});

for (const [label, prepare, reason] of [
  ['new claims', ctx => { recordVerdict(ctx.root, ctx.page, 'PASS'); fit(ctx); }, /claims: stale: page changed/],
  ['new fit', ctx => { recordFit(ctx.root, fitSubject(ctx.page)); claims(ctx); }, /fit: stale: page changed/],
  ['format 2 draft', ctx => { writeFileSync(ctx.draft, HTML); claims(ctx); fit(ctx); }, /format 2 draft and a published lesson/],
  ['a publication', ctx => { rmSync(ctx.page); claims(ctx); fit(ctx); }, /format 2 draft and a published lesson/],
]) {
  test(`requested rebuild refuses without ${label} and changes no names or bytes`, t => {
    const ctx = rebuildWorkspace(t); prepare(ctx);
    const before = snapshotTree(ctx.root);
    assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault, { rebuild: true }), reason);
    assert.deepEqual(snapshotTree(ctx.root), before);
  });
}

test('format 2 rebuild rejects old receipts and retains earlier findings until explicitly kept', t => {
  const ctx = modern(workspace(t));
  claims(ctx); fit(ctx);
  renameSync(ctx.draft, ctx.page);
  appendLedgerRow(ctx.root, { event: 'teach-gate', version: 2, gate: 'lesson',
    file: ledgerKey(ctx.root, ctx.page), sha256: createHash('sha256').update(REBUILT).digest('hex'),
    readers: ['oldround-reader'], evidence: { reply: '1. Explain the total.\nVERDICT: READS' } });
  writeFileSync(ctx.draft, REBUILT.replace('Calculate it.', 'Calculate the repaired total.'));
  assert.equal(ledgerKey(ctx.root, ctx.draft), ledgerKey(ctx.root, ctx.page));
  const before = snapshotTree(ctx.root);
  assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault, { rebuild: true }), error => {
    for (const name of ['lint', 'fit', 'lesson', 'design', 'depth', 'claims']) {
      assert.ok(error.message.includes(`${name}: stale: page changed`), error.message);
    }
    assert.match(error.message, /findings: 1 open/);
    return true;
  });
  assert.deepEqual(snapshotTree(ctx.root), before);
  seedLessonReceipts(ctx.ws, ctx.draft, ctx.vault);
  claims(ctx); fit(ctx);
  const refreshed = snapshotTree(ctx.root);
  assert.throws(() => publishLesson(ctx.ws, ID, ctx.vault, { rebuild: true }), /findings: 1 open\n  lesson-oldround-1: Explain the total/);
  assert.deepEqual(snapshotTree(ctx.root), refreshed);
  keepLessonFinding(ctx.root, ctx.draft, 'lesson-oldround-1', 'The owner accepts this wording.', 'wording');
  const ledger = readFileSync(ctx.ledger);
  publishLesson(ctx.ws, ID, ctx.vault, { rebuild: true });
  assert.ok(readFileSync(ctx.ledger).subarray(0, ledger.length).equals(ledger));
  assert.equal(lessonGateStatus(ctx.root, ctx.page, ctx.vault).pass, true);
  assert.equal(lessonGateStatus(ctx.root, ctx.page, ctx.vault).lines.at(-1), 'findings: PASS');
});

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

test('format 2 publish refuses every missing gate before any write or process', async t => {
  const { gateFixture, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  assert.throws(() => publishLesson(ws, '1', vault), error => {
    for (const name of ['lint', 'fit', 'lesson', 'design', 'depth', 'claims']) assert.ok(error.message.includes(`${name}: missing: no receipt`), name);
    return true;
  });
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

test('publication preserves all receipts and records format history that refuses a removed declaration', async t => {
  const { gateFixture, gatePut, gateTree, acceptLessonGates, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const { lessonGateStatus } = await import('../bin/lib/gate.ts');
  const ws = gateFixture(t), vault = join(ws, 'vault'), draft = join(ws, 'drafts/0001-total.html'), page = join(ws, 'lessons/0001-total.html');
  await acceptLessonGates(ws, draft, vault);
  assert.equal(lessonGateStatus(ws, draft, vault).pass, true);
  publishLesson(ws, '1', vault);
  assert.equal(lessonGateStatus(ws, page, vault).pass, true, 'publication must preserve freshness');
  gatePut(ws, 'lessons/0001-total.html', readFileSync(page, 'utf8').replace(' data-lesson-format="2"', ''));
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  assert.deepEqual(lessonGateStatus(ws, page, vault).lines, ['format: format 2 declaration required']);
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

test('lesson reader commands capture replies and gates prints every status without writes', async t => {
  const { gateFixture, gatePut, gateTree } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t);
  let out = '', err = '';
  const stdout = process.stdout.write, stderr = process.stderr.write;
  process.stdout.write = text => { out += text; return true; };
  process.stderr.write = text => { err += text; return true; };
  try {
    assert.equal(await teach(parseArgs(['teach', 'lesson', ws, '1', '--vault', join(ws, 'vault')])), 0);
    const reader = /^Reader: (.+)$/m.exec(out)?.[1];
    assert.ok(reader); assert.ok(!out.includes(ws));
    gatePut(ws, 'reply.txt', lessonReply());
    out = '';
    assert.equal(await teach(parseArgs(['teach', 'lesson-record', ws, '1', '--reader', reader, '--reply', 'reply.txt', '--vault', join(ws, 'vault')])), 0);
    assert.equal(out, 'recorded lesson PASS for lessons/0001-total.html\n');
    out = '';
    const before = gateTree(ws);
    assert.equal(await teach(parseArgs(['teach', 'gates', ws, '1', '--vault', join(ws, 'vault')])), 1);
    assert.match(out, /lesson: PASS/); assert.match(out, /claims: missing: no receipt/);
    assert.deepEqual(gateTree(ws), before); assert.equal(err, '');
  } finally { process.stdout.write = stdout; process.stderr.write = stderr; }
});

test('teach publish prints one plain line per refused gate', async t => {
  const { gateFixture, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), before = gateTree(ws), noProcesses = forbidProcesses(t);
  let output = '';
  const stderr = process.stderr.write;
  process.stderr.write = text => { output += text; return true; };
  try { assert.equal(await teach(parseArgs(['teach', 'publish', ws, '1', '--vault', join(ws, 'vault')])), 1); }
  finally { process.stderr.write = stderr; }
  assert.equal(output, 'teach publish: lesson gates refused; nothing written\nlint: missing: no receipt\nfit: missing: no receipt\nlesson: missing: no receipt\ndesign: missing: no receipt\ndepth: missing: no receipt\nclaims: missing: no receipt\nfindings: PASS\n');
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

for (const [change, expected] of [
  ['page', 'stale: page changed'],
  ['repair', 'stale: repair inputs changed'],
]) test(`format 2 gates explain ${change} changes without writes or processes`, async t => {
  const { gateFixture, acceptLessonGates, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const { lessonGateStatus } = await import('../bin/lib/gate.ts');
  const ws = gateFixture(t), vault = join(ws, 'vault'), page = join(ws, 'drafts/0001-total.html');
  await acceptLessonGates(ws, page, vault);
  const target = change === 'page' ? page : join(ws, 'evidence/0001/PLAN.md');
  writeFileSync(target, readFileSync(target, 'utf8') + '\n');
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  const status = lessonGateStatus(ws, page, vault);
  for (const name of ['lint', 'fit', 'lesson', 'design', 'depth', 'claims']) assert.ok(status.lines.includes(`${name}: ${expected}`), status.lines.join('\n'));
  assert.equal(status.pass, false);
  let output = '';
  const stderr = process.stderr.write;
  process.stderr.write = text => { output += text; return true; };
  try { assert.equal(await teach(parseArgs(['teach', 'publish', ws, '1', '--vault', vault])), 1); }
  finally { process.stderr.write = stderr; }
  assert.equal(output, `teach publish: lesson gates refused; nothing written\n${status.lines.join('\n')}\n`);
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

test('format 2 gates explain current failing receipts', async t => {
  const { gateFixture, acceptLessonGates, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const { lessonGateStatus, LEDGER_FILENAME } = await import('../bin/lib/gate.ts');
  const ws = gateFixture(t), vault = join(ws, 'vault'), page = join(ws, 'drafts/0001-total.html');
  await acceptLessonGates(ws, page, vault);
  const ledger = join(ws, LEDGER_FILENAME);
  const rows = readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const row of rows) {
    row.verdict = row.event === 'fit' ? 'MISFIT' : row.event === 'claims' ? 'FAIL-as-sent' : 'FAIL';
    if (row.gate === 'lint') delete row.repairHash; // Real lint receipts retain only inputHash.
  }
  writeFileSync(ledger, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  const status = lessonGateStatus(ws, page, vault);
  for (const name of ['lint', 'fit', 'lesson', 'design', 'depth', 'claims']) assert.ok(status.lines.includes(`${name}: failed: last receipt is ${name === 'fit' ? 'MISFIT' : name === 'claims' ? 'FAIL-as-sent' : 'FAIL'}`), status.lines.join('\n'));
  assert.equal(status.pass, false);
  let output = '';
  const stderr = process.stderr.write;
  process.stderr.write = text => { output += text; return true; };
  try { assert.equal(await teach(parseArgs(['teach', 'publish', ws, '1', '--vault', vault])), 1); }
  finally { process.stderr.write = stderr; }
  assert.equal(output, `teach publish: lesson gates refused; nothing written\n${status.lines.join('\n')}\n`);
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

for (const [change, expected] of [
  ['missing', 'stale: rendering record missing or stale'],
  ['changed', 'stale: rendering record changed'],
]) test(`format 2 design explains a ${change} rendering record`, async t => {
  const { gateFixture, acceptLessonGates, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const { lessonGateStatus } = await import('../bin/lib/gate.ts');
  const ws = gateFixture(t), vault = join(ws, 'vault'), page = join(ws, 'drafts/0001-total.html');
  await acceptLessonGates(ws, page, vault);
  const record = join(ws, 'evidence/0001/rendering.json');
  if (change === 'missing') rmSync(record);
  else writeFileSync(record, readFileSync(record, 'utf8') + '\n');
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  const status = lessonGateStatus(ws, page, vault);
  assert.ok(status.lines.includes(`design: ${expected}`), status.lines.join('\n'));
  for (const name of ['lint', 'fit', 'lesson', 'depth', 'claims']) assert.ok(status.lines.includes(`${name}: PASS`));
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

test('format 2 gates use an input fallback for an unclassified snapshot change', async t => {
  const { gateFixture, acceptLessonGates, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const { lessonGateStatus } = await import('../bin/lib/gate.ts');
  const ws = gateFixture(t), vault = join(ws, 'vault'), page = join(ws, 'drafts/0001-total.html');
  await acceptLessonGates(ws, page, vault);
  gatePut(ws, 'RESEARCH.md', '# Changed research\n');
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  const status = lessonGateStatus(ws, page, vault);
  assert.ok(status.lines.includes('lint: stale: inputs changed'));
  assert.ok(status.lines.includes('depth: stale: inputs changed'));
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

test('changed lesson-reader rules stale a recorded receipt and refuse publication without writes', async t => {
  const fs = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, acceptLessonGates, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault'), page = join(ws, 'drafts/0001-total.html');
  acceptLessonGates(ws, page, vault);
  const prepared = gates.lessonReaderPrompt(ws, '1', 'lesson', vault);
  gates.recordLessonReader(ws, ws, '1', 'lesson', prepared.reader, lessonReply(), vault);
  assert.equal(gates.lessonGateStatus(ws, page, vault).pass, true);
  // Simulate changed reader bytes at the filesystem boundary without mutating shared plugin files.
  const read = fs.default.readFileSync;
  t.mock.method(fs.default, 'readFileSync', (path, ...args) => {
    const bytes = read(path, ...args);
    if (!String(path).endsWith('/agents/lesson-reader.md')) return bytes;
    return typeof bytes === 'string' ? bytes + '\nChanged reader rule.\n' : Buffer.concat([bytes, Buffer.from('\nChanged reader rule.\n')]);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const status = gates.lessonGateStatus(ws, page, vault);
  assert.ok(status.lines.includes('lesson: stale: repair inputs changed'), status.lines.join('\n'));
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  assert.throws(() => publishLesson(ws, '1', vault), /lesson: stale: repair inputs changed/);
  assert.deepEqual(gateTree(ws), before);
  noProcesses();
});

test("teach lesson prints the Floor's Known terms and the learner paragraph after the page", async t => {
  const { gateFixture } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t);
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n## Why\nGoal.\n\nThe learner: I have written programs before, in Python.\n## Floor\n### Known terms\n- binary\n- compile\n');
  let out = '';
  const stdout = process.stdout.write;
  process.stdout.write = text => { out += text; return true; };
  try {
    assert.equal(await teach(parseArgs(['teach', 'lesson', ws, '1', '--vault', join(ws, 'vault')])), 0);
  } finally { process.stdout.write = stdout; }
  assert.ok(out.endsWith('Page: drafts/0001-total.html\nKnown terms: binary, compile\nLearner: I have written programs before, in Python.\n'), out);
});
