import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, lstatSync, rmSync, chmodSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as gate from '../bin/lib/gate.ts';
import { parseArgs } from '../bin/lib/args.ts';

const ids = ['V01', 'V02', 'V03', 'V04', 'V05', 'V06', 'V07', 'V08', 'V09', 'V10', 'V11', 'V12'];
function put(ws, name, text) { mkdirSync(dirname(join(ws, name)), { recursive: true }); writeFileSync(join(ws, name), text); }
function fixture(t) {
  const ws = mkdtempSync(join(process.cwd(), '.design-test-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  put(ws, 'MISSION.md', '# Mission\nLearn a factor.\n');
  put(ws, 'PATH.md', '1. Run the factor | terms: factor | procedures: run-fx-v1 | lesson: 0001-factor\n');
  put(ws, 'evidence/0001/PLAN.md', '# Plan\nTeach multiplication.\n');
  put(ws, 'drafts/0001-factor.html', '<body data-lesson-format="2" data-lesson="0001-factor" data-shape="concept"><link rel="stylesheet" href="../assets/teach-2/lesson.css"><script src="../assets/teach-2/quiz.js"></script><h1>Factor</h1><p id="rule">Multiply by six.</p></body>');
  put(ws, 'assets/teach-2/lesson.css', '@import "extra.css"; body { background: white; color: black }');
  put(ws, 'assets/teach-2/extra.css', '@font-face { src: url("font.woff2") }');
  put(ws, 'assets/teach-2/font.woff2', 'fixture font');
  put(ws, 'assets/teach-2/quiz.js', '// fixture script\n');
  put(ws, 'assets/teach-2/bundle.json', '{"format":2,"bundle":"teach-2"}');
  put(ws, 'evidence/0001/rendering.json', JSON.stringify({ version: 2, engine: 'playwright-chromium', inputs: Object.fromEntries(['drafts/0001-factor.html', 'assets/teach-2/lesson.css', 'assets/teach-2/extra.css', 'assets/teach-2/font.woff2', 'assets/teach-2/quiz.js', 'assets/teach-2/bundle.json'].map(name => [name, createHash('sha256').update(readFileSync(join(ws, name))).digest('hex')])), observations: ['questions', 'skip', 'keyboard', 'copy', 'lab', 'map', 'reload', 'narrow', 'contrast-light', 'contrast-dark', 'contrast-os-dark', 'animation', 'print', 'replay'].map(id => ({ id, status: 'observed', action: 'Synthetic fixture action', seen: 'Synthetic fixture observation', passed: true })), artifacts: ['evidence/0001/screen.txt'] }));
  put(ws, 'evidence/0001/screen.txt', 'Fixture observation of screen and print.');
  return ws;
}
function tree(ws) {
  return readdirSync(ws, { recursive: true }).sort().map(name => {
    const stat = lstatSync(join(ws, name));
    return [name, stat.isFile() ? readFileSync(join(ws, name)).toString('base64') : stat.isSymbolicLink() ? 'link' : 'directory'];
  });
}
const reply = () => ({ version: 1, criteria: ids.map(id => ({ id, status: 'MET', evidence: [{ file: 'workspace/drafts/0001-factor.html', location: 'rule', quote: 'Multiply by six.' }], reason: 'The supplied evidence establishes the criterion.' })) });
const prepare = ws => gate.designPrompt(ws, '1', { rendering: 'evidence/0001/rendering.json' });

test('design prompt captures relative allowed inputs for the draft and transitive assets', t => {
  const ws = fixture(t);
  assert.equal(typeof gate.designPrompt, 'function');
  const before = readFileSync(join(ws, 'drafts/0001-factor.html'));
  const prepared = prepare(ws);
  assert.match(prepared.prompt, /Page: workspace\/drafts\/0001-factor.html/);
  for (const name of ['skills/research-teach/DESIGN-CHECKLIST.md', 'assets/teach-2/extra.css', 'assets/teach-2/font.woff2', 'evidence/0001/screen.txt', 'PATH.md', 'PLAN.md']) assert.ok(prepared.prompt.includes(name), name);
  assert.ok(!prepared.prompt.includes(ws));
  assert.deepEqual(readFileSync(join(ws, 'drafts/0001-factor.html')), before);
});

for (const [label, name, value] of [
  ['page', 'drafts/0001-factor.html', '<!-- repair -->'],
  ['context', 'MISSION.md', '\nChanged goal'],
  ['plan', 'evidence/0001/PLAN.md', '\nChanged plan'],
  ['transitive CSS', 'assets/teach-2/extra.css', '\np { color:red }'],
  ['font', 'assets/teach-2/font.woff2', 'changed'],
  ['bundle manifest', 'assets/teach-2/bundle.json', ' '],
  ['script', 'assets/teach-2/quiz.js', '// changed'],
  ['rendering artifact', 'evidence/0001/screen.txt', ' changed'],
]) test(`design recorder refuses a reply after ${label} changes without writing`, t => {
  const ws = fixture(t);
  assert.equal(typeof gate.designPrompt, 'function');
  const prepared = prepare(ws);
  put(ws, name, readFileSync(join(ws, name), 'utf8') + value);
  const before = tree(ws);
  assert.throws(() => gate.recordDesign(ws, ws, '1', prepared.reader, reply()), /snapshot/);
  assert.deepEqual(tree(ws), before);
});

for (const [label, mutate] of [
  ['missing criterion', doc => doc.criteria.pop()],
  ['duplicate criterion', doc => { doc.criteria[1].id = 'V01'; }],
  ['unknown criterion', doc => { doc.criteria[1].id = 'V99'; }],
  ['invalid status', doc => { doc.criteria[0].status = 'PASS'; }],
  ['missing evidence', doc => { doc.criteria[0].evidence = []; }],
  ['malformed evidence', doc => { delete doc.criteria[0].evidence[0].location; }],
  ['missing reason', doc => { doc.criteria[0].reason = ''; }],
  ['unjustified exemption', doc => { doc.criteria[0].status = 'NOT APPLICABLE'; }],
  ['unlisted evidence', doc => { doc.criteria[0].evidence[0].file = 'workspace/secrets.txt'; }],
  ['absolute evidence path', doc => { doc.criteria[0].evidence[0].file = '/private/page.html'; }],
]) test(`design recorder refuses ${label} without writing`, t => {
  const ws = fixture(t);
  assert.equal(typeof gate.designPrompt, 'function');
  const prepared = prepare(ws), doc = reply(); mutate(doc);
  const before = tree(ws);
  assert.throws(() => gate.recordDesign(ws, ws, '1', prepared.reader, doc), /design reply/);
  assert.deepEqual(tree(ws), before);
});

for (const status of ['MET', 'NOT MET', 'NOT APPLICABLE', 'CANNOT JUDGE']) test(`design recorder aggregates ${status} and stores the captured reply with a normalized ledger key`, t => {
  const ws = fixture(t);
  assert.equal(typeof gate.designPrompt, 'function');
  const prepared = prepare(ws), doc = reply();
  doc.criteria[0].status = status;
  if (status === 'NOT APPLICABLE') doc.criteria[0].reason = 'Absent condition: no procedure is attempted on this page.';
  const expected = ['MET', 'NOT APPLICABLE'].includes(status) ? 'PASS' : 'FAIL';
  assert.equal(gate.recordDesign(ws, ws, '1', prepared.reader, doc).verdict, expected);
  const row = gate.ledgerRows(ws).at(-1);
  assert.equal(row.event, 'teach-gate'); assert.equal(row.version, 2); assert.equal(row.gate, 'design');
  assert.equal(row.file, 'lessons/0001-factor.html'); assert.equal(row.verdict, expected);
  assert.match(row.inputHash, /^[a-f0-9]{64}$/); assert.match(row.repairHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(row.readers, [prepared.reader]); assert.deepEqual(row.evidence, doc);
  const stored = readdirSync(join(ws, '.teach-fit/readers/design')).find(name => name.endsWith('.reply.json'));
  assert.ok(stored); assert.deepEqual(JSON.parse(readFileSync(join(ws, '.teach-fit/readers/design', stored), 'utf8')).reply, doc);
});

test('design snapshot distinguishes absent optional context from an empty file and ignores resume state', t => {
  const ws = fixture(t);
  assert.equal(typeof gate.designSnapshot, 'function');
  const first = gate.designSnapshot(ws, '1');
  put(ws, 'runtime/state.json', '{"position":"changed"}');
  assert.equal(gate.designSnapshot(ws, '1').inputHash, first.inputHash);
  put(ws, 'GLOSSARY.md', '');
  assert.notEqual(gate.designSnapshot(ws, '1').inputHash, first.inputHash);
});

for (const layout of ['file', 'folder']) test(`design prompt refuses an asset ${layout} link outside the workspace without changing either location`, t => {
  const ws = fixture(t), outside = fixture(t);
  assert.equal(typeof gate.designPrompt, 'function');
  const target = layout === 'file' ? 'assets/teach-2/font.woff2' : 'assets/teach-2';
  rmSync(join(ws, target), { recursive: true }); symlinkSync(join(outside, target), join(ws, target));
  const before = tree(ws), other = tree(outside);
  assert.throws(() => prepare(ws), /design input/);
  assert.deepEqual(tree(ws), before); assert.deepEqual(tree(outside), other);
});

test('design recorder cannot pass V11 without supplied rendering', t => {
  const ws = fixture(t);
  rmSync(join(ws, 'evidence/0001/rendering.json'));
  assert.equal(typeof gate.designPrompt, 'function');
  const prepared = gate.designPrompt(ws, '1');
  const before = tree(ws);
  assert.throws(() => gate.recordDesign(ws, ws, '1', prepared.reader, reply()), /rendering/);
  assert.deepEqual(tree(ws), before);
});

test('teach design options parse as text without consuming lesson positionals', () => {
  assert.deepEqual(parseArgs(['teach', 'design', 'course', '1', '--rendering', 'evidence/0001/rendering.json'])._, ['teach', 'design', 'course', '1']);
  const args = parseArgs(['teach', 'design-record', 'course', '1', '--reader', 'reader-id', '--reply', 'reply.json']);
  assert.equal(args.reader, 'reader-id'); assert.equal(args.reply, 'reply.json');
});

for (const name of ['brand/brand.json', 'evidence/0001/check.sh', 'evidence/0001/setup.sh', 'evidence/0001/solution.sh', 'evidence/0001/requirements.json', 'evidence/0001/checker-failures.json']) test(`design snapshot hashes ${name}`, t => {
  const ws = fixture(t);
  assert.equal(typeof gate.designSnapshot, 'function');
  const first = gate.designSnapshot(ws, '1').inputHash;
  put(ws, name, name.endsWith('brand.json') ? '{"name":"Fixture"}' : 'fixture input');
  assert.notEqual(gate.designSnapshot(ws, '1').inputHash, first);
});

test('design snapshot includes executable permissions for checker definitions', t => {
  const ws = fixture(t);
  assert.equal(typeof gate.designSnapshot, 'function');
  put(ws, 'evidence/0001/check.sh', '#!/bin/sh\nexit 1\n');
  chmodSync(join(ws, 'evidence/0001/check.sh'), 0o600);
  const first = gate.designSnapshot(ws, '1').inputHash;
  chmodSync(join(ws, 'evidence/0001/check.sh'), 0o700);
  assert.notEqual(gate.designSnapshot(ws, '1').inputHash, first);
});

test('design prompt refuses an unresolved CSS dependency without writing', t => {
  const ws = fixture(t);
  assert.equal(typeof gate.designPrompt, 'function');
  rmSync(join(ws, 'assets/teach-2/font.woff2'));
  const before = tree(ws);
  assert.throws(() => prepare(ws), /design input/);
  assert.deepEqual(tree(ws), before);
});

async function command(argv) {
  const { run } = await import('../bin/commands/teach.ts');
  let stdout = '', stderr = '';
  const out = process.stdout.write, err = process.stderr.write;
  process.stdout.write = text => { stdout += text; return true; };
  process.stderr.write = text => { stderr += text; return true; };
  try { return { code: await run(parseArgs(['teach', ...argv])), get stdout() { return stdout; }, get stderr() { return stderr; } }; }
  finally { process.stdout.write = out; process.stderr.write = err; }
}

test('teach design prints a captured prompt and teach design-record records its JSON reply', async t => {
  const ws = fixture(t);
  put(ws, '.research-vault.json', '{}');
  const printed = await command(['design', ws, '1', '--rendering', 'evidence/0001/rendering.json']);
  assert.equal(printed.code, 0); assert.equal(printed.stderr, '');
  assert.match(printed.stdout, /^Reader: [a-f0-9-]+\nWorkspace:/);
  assert.ok(!printed.stdout.includes(ws));
  const reader = /^Reader: (.+)$/m.exec(printed.stdout)[1];
  put(ws, 'reply.json', JSON.stringify(reply()));
  const recorded = await command(['design-record', ws, '1', '--reader', reader, '--reply', 'reply.json', '--vault', ws]);
  assert.equal(recorded.code, 0); assert.equal(recorded.stderr, '');
  assert.equal(recorded.stdout, 'recorded design PASS for lessons/0001-factor.html\n');
});

test('teach design-record refuses an unreadable reply with no file changes or system error output', async t => {
  const ws = fixture(t), prepared = prepare(ws);
  const before = tree(ws);
  const result = await command(['design-record', ws, '1', '--reader', prepared.reader, '--reply', 'absent.json', '--vault', ws]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'teach design-record: cannot record the design reply; check the inputs, capture and reply (design input: missing or linked dependency).\n');
  assert.deepEqual(tree(ws), before);
});

test('design snapshot includes a lab verify definition outside the lesson evidence folder', t => {
  const ws = fixture(t);
  put(ws, 'labs/demo/run.sh', '#!/bin/sh\nexit 0\n');
  put(ws, 'labs/demo/requirements.json', '{"requirements":[]}');
  const cmd = { script: 'labs/demo/run.sh', sha256: '0'.repeat(64) };
  put(ws, 'labs/labs.json', JSON.stringify({ version: 1, labs: { demo: { cost: 'none', timeout: 60, up: cmd, down: cmd, verify: { ...cmd, checkerVersion: 2, requirements: 'labs/demo/requirements.json' } } } }));
  const page = 'drafts/0001-factor.html';
  put(ws, page, readFileSync(join(ws, page), 'utf8').replace('</body>', '<section data-block="lab" data-lab="demo"></section></body>'));
  const first = gate.designSnapshot(ws, '1').inputHash;
  put(ws, 'labs/demo/requirements.json', '{"requirements":[],"changed":true}');
  assert.notEqual(gate.designSnapshot(ws, '1').inputHash, first);
});

test('design snapshot follows static imports from an inline module', t => {
  const ws = fixture(t), page = 'drafts/0001-factor.html';
  put(ws, 'assets/extra.js', 'export const value = 1;');
  const modulePath = '../assets/extra.js';
  put(ws, page, readFileSync(join(ws, page), 'utf8').replace('</body>', `<script type="module">import { value } from "${modulePath}";</script></body>`));
  const first = gate.designSnapshot(ws, '1').inputHash;
  put(ws, 'assets/extra.js', 'export const value = 2;');
  assert.notEqual(gate.designSnapshot(ws, '1').inputHash, first);
});

test('a rendering artifact that is also an asset retains its repair-snapshot role', t => {
  const ws = fixture(t), options = { rendering: 'evidence/0001/rendering.json' };
  const record = JSON.parse(readFileSync(join(ws, options.rendering)));
  record.artifacts = ['assets/teach-2/lesson.css'];
  put(ws, options.rendering, JSON.stringify(record));
  const first = gate.designSnapshot(ws, '1', options).repairHash;
  put(ws, 'assets/teach-2/lesson.css', '@import "extra.css"; body { background: black; color: white }');
  assert.notEqual(gate.designSnapshot(ws, '1', options).repairHash, first);
});

test('design prompt refuses a computed module dependency without writing', t => {
  const ws = fixture(t);
  put(ws, 'assets/teach-2/quiz.js', 'const moduleName = location.hash.slice(1); import(moduleName);');
  const before = tree(ws);
  assert.throws(() => prepare(ws), /design input/);
  assert.deepEqual(tree(ws), before);
});

test('design recorder accepts optional notes and retains them as findings', t => {
  const ws = fixture(t), prepared = prepare(ws), doc = reply();
  doc.notes = ['A weakness that leaves the status MET.'];
  gate.recordDesign(ws, ws, '1', prepared.reader, doc);
  assert.deepEqual(gate.ledgerRows(ws).at(-1).evidence.notes, doc.notes);
  assert.ok(gate.lessonGateStatus(ws, join(ws, 'drafts/0001-factor.html'), ws).lines.includes(`  design-${prepared.reader.slice(0, 8)}-1: A weakness that leaves the status MET.`));
});

test('design recorder refuses malformed notes without writing', t => {
  const ws = fixture(t), prepared = prepare(ws);
  const before = tree(ws);
  for (const notes of [null, 'weakness', {}, [1], [''], ['  '], ['valid', false]]) {
    assert.throws(() => gate.recordDesign(ws, ws, '1', prepared.reader, { ...reply(), notes }), /design reply/);
    assert.deepEqual(tree(ws), before);
  }
});
