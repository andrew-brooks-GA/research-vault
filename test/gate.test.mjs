import { claimsFixture, gateReplyText, reopenClaimsFixture, submitGateReply } from './helpers.mjs';
import { inTestWorker } from './helpers.mjs';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs, { writeFileSync, appendFileSync, existsSync, readFileSync, mkdirSync, chmodSync, mkdtempSync, rmSync, utimesSync, cpSync, realpathSync, readdirSync, symlinkSync, readlinkSync, statSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { REPO_ROOT, tmpVault, put, fixtureVault, testEnv, editStored, lintAndReport } from './helpers.mjs';
import { acceptFixtureFit } from './fit-fixture.mjs';
import { missingGates } from '../hooks/stop-gate.ts';
import { run as gateRun } from '../bin/commands/gate.ts';
import { VAULT_PATH_OUTSIDE } from '../bin/lib/containment.ts';
import { insideFileFilter } from '../bin/lib/files.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { mdUnits } from '../bin/lib/gate-markdown.ts';
import { LEDGER_FILENAME, ledgerRoot, reviewerHash } from '../bin/lib/gate-ledger.ts';
import { contentHash } from '../bin/lib/gate-format.ts';
import { renderEvidence } from '../bin/lib/gate-render.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'gate');

test('gate record refuses a draft linked outside the vault', async (t) => {
  const root = realpathSync(codeRepo({ code: false }).root);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'research');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const other = join(outside, 'draft.md');
  const bytes = Buffer.from('# Outside draft fixture\r\n');
  writeFileSync(other, bytes);
  const file = join(vault, 'draft.md');
  try {
    symlinkSync(other, file, 'file');
  } catch (err) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
    t.skip(`File symlink unavailable (${err.code})`);
    return;
  }
  const names = readdirSync(outside).sort();
  try {
    await assert.rejects(gateRun({ _: ['gate', 'record', file, 'MERIT', 'Decision'], cwd: vault, vault, manual: true }), { code: VAULT_PATH_OUTSIDE });
  } finally {
    assert.deepEqual(readdirSync(outside).sort(), names, 'outside folder names are unchanged');
    assert.deepEqual(readFileSync(other), bytes, 'outside draft bytes are unchanged');
  }
});

function draft(content = 'draft body\n') {
  const root = tmpVault('rv-gate-');
  const file = join(root, 'draft.md');
  writeFileSync(file, content);
  return { root, file };
}

test('appendLedgerRow appends exactly one JSON line after the existing lines', async (t) => {
  const { appendLedgerRow } = await import('../bin/lib/gate-ledger.ts');
  const root = tmpVault('rv-gate-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, LEDGER_FILENAME);
  const existing = '{"event": "claims", "verdict": "PASS"}\n{"event": "claims", "verdict": "MERIT"}\n';
  writeFileSync(ledger, existing);
  const row = { event: 'fit', file: 'draft.md', verdict: 'FITS' };

  appendLedgerRow(root, row);

  const contents = readFileSync(ledger, 'utf8');
  assert.equal(contents, existing + '{"event":"fit","file":"draft.md","verdict":"FITS"}\n');
});

test('ledgerRows reads rows of both event names in file order', async (t) => {
  const { ledgerRows: readLedgerRows } = await import('../bin/lib/gate-ledger.ts');
  const root = tmpVault('rv-gate-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rows = [{ event: 'fit', verdict: 'FITS' }, { event: 'claims', verdict: 'PASS' }];
  writeFileSync(join(root, LEDGER_FILENAME), rows.map(row => JSON.stringify(row) + '\n').join(''));

  assert.deepEqual(readLedgerRows(root), rows);
});

function appendFitFixture(root, file) {
  const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
  const row = {
    ts: '2006-05-05T03:02:01.123Z', event: 'fit', file: 'draft.md', sha256, verdict: 'PASS', units: { all: sha256 },
  };
  appendFileSync(join(root, LEDGER_FILENAME), JSON.stringify(row) + '\n');
}

test('gateStatus returns no verdict when the file has only a fit row with PASS', (t) => {
  const { root, file } = draft();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  appendFitFixture(root, file);

  assert.equal(teachGate.gateStatus(root, file).verdict, null);
});

test('gateStatus keeps a passing claims verdict and timestamp after a newer fit row with PASS', (t) => {
  const { root, file } = draft();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claimsTime = new Date('2006-05-04T03:02:01.123Z');
  claimsFixture(teachGate, root, file, 'PASS', { now: claimsTime });
  const expected = ['PASS', claimsTime.toISOString()];
  const before = teachGate.gateStatus(root, file);
  assert.deepEqual([before.verdict, before.ts], expected);

  appendFitFixture(root, file);

  const after = teachGate.gateStatus(root, file);
  assert.deepEqual([after.verdict, after.ts], expected);
});

test('gateStatus reads a literal claims row keyed to the current hash', () => {
  const { root, file } = draft('hello\n');
  const row = claimsFixture(teachGate, root, file, 'PASS', { note: 'checked' });
  assert.equal(row.event, 'claims');
  assert.equal(row.file, 'draft.md');
  assert.equal(row.note, 'checked');
  const lines = readFileSync(join(root, LEDGER_FILENAME), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), row);
  const s = teachGate.gateStatus(root, file);
  assert.equal(s.verdict, 'PASS');
  assert.equal(s.sha256, contentHash('hello\n'));
  assert.equal(s.ts, row.ts);
  assert.ok(!('note' in claimsFixture(teachGate, root, file, 'MERIT')), 'note omitted when absent');
});

test('gateStatus keeps a verdict recorded after a damaged ledger line', () => {
  const { root, file } = draft('hello\n');
  appendFileSync(join(root, LEDGER_FILENAME), '{not json\n');
  claimsFixture(teachGate, root, file, 'PASS');
  assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
});

test('gateStatus returns null after the file changes', () => {
  const { root, file } = draft();
  claimsFixture(teachGate, root, file, 'PASS');
  assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
  appendFileSync(file, 'x');
  const s = teachGate.gateStatus(root, file);
  assert.equal(s.verdict, null);
  assert.equal(s.ts, null);
  assert.equal(s.sha256, contentHash(readFileSync(file, 'utf8')));
});

test('a FAIL-as-sent row never satisfies gateStatus', () => {
  const { root, file } = draft();
  claimsFixture(teachGate, root, file, 'FAIL-as-sent');
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
  claimsFixture(teachGate, root, file, 'MERIT');
  assert.equal(teachGate.gateStatus(root, file).verdict, 'MERIT');
});



test('ledgerKey is repo-relative with forward slashes', () => {
  const root = tmpVault('rv-gate-');
  mkdirSync(join(root, 'docs', 'drafts'), { recursive: true });
  assert.equal(teachGate.ledgerKey(root, join(root, 'docs', 'drafts', 'a.md')), 'docs/drafts/a.md');
  assert.equal(teachGate.ledgerKey(root, './docs/drafts/a.md'), 'docs/drafts/a.md');
  assert.equal(teachGate.ledgerKey(root, 'docs\\drafts\\a.md'), sep === '/' ? 'docs\\drafts\\a.md' : 'docs/drafts/a.md');
});

test('evidenceFor resolves cited ids and URLs, flags stale and no-body, lists uncovered', () => {
  const vault = fixtureVault();
  const { file } = draft([
    'See [doc](https://example.org/fx), 2026-01-01-fx-doc-nobody, 2026-01-01-fx-experiment,',
    '2026-01-01-old and https://nowhere.example/x.',
  ].join('\n'));
  const r = teachGate.evidenceFor(file, vault);
  assert.deepEqual(r.entries.map((e) => e.id),
    ['2026-01-01-fx-doc', '2026-01-01-fx-doc-nobody', '2026-01-01-fx-experiment', '2026-01-01-old']);
  assert.deepEqual(r.entries.filter((e) => e.noBody).map((e) => e.id), ['2026-01-01-fx-doc-nobody']);
  assert.deepEqual(r.entries.filter((e) => e.stale).map((e) => e.id), ['2026-01-01-old']);
  const bytes = statSync(join(vault, 'sources', '2026-01-01-fx-doc.md')).size;
  assert.deepEqual(r.entries[0], { id: '2026-01-01-fx-doc', type: 'source', status: 'active', stale: false, noBody: false, bytes });
  assert.deepEqual(r.uncovered, [{ type: 'url', value: 'https://nowhere.example/x' }]);
});

test('evidenceFor merges --extra ids and does not throw on a malformed URL', () => {
  const vault = fixtureVault();
  const { file } = draft('Broken link http://[bad and 2026-01-01-fx-experiment.\n');
  const r = teachGate.evidenceFor(file, vault, { extra: ['2026-01-01-fx-doc', '2026-01-01-fx-experiment', '2026-09-09-missing'] });
  assert.deepEqual(r.entries.map((e) => e.id), ['2026-01-01-fx-doc', '2026-01-01-fx-experiment']);
  assert.deepEqual(r.uncovered, [{ type: 'url', value: 'http://[bad' }, { type: 'id', value: '2026-09-09-missing' }]);
  const fx = teachGate.evidenceFor(join(FIXTURES, 'lesson-ok.html'), vault);
  assert.deepEqual(fx.entries.map((e) => e.id),
    ['2026-01-01-fx-doc', '2026-01-01-fx-doc-nobody', '2026-01-01-fx-experiment']);
  assert.deepEqual(fx.uncovered, []);
});

test('renderEvidence prints one line per entry and an uncovered line', () => {
  const out = renderEvidence({
    entries: [
      { id: '2026-01-01-a', type: 'source', status: 'active', stale: false, noBody: true },
      { id: '2026-01-01-b', type: 'note', status: 'active', stale: true, noBody: false },
      { id: '2026-01-01-c', type: 'experiment', status: 'active', stale: false, noBody: false },
    ],
    uncovered: [{ type: 'url', value: 'https://nowhere.example/x' }],
    images: [{ path: 'assets/shot.png', sha256: '067917149acfc1cc83c9e43966f780eca9ec5418d9ffb5ce301d0d9417b360d2' }],
  });
  assert.equal(out, [
    '2026-01-01-a [source, active, no-body]',
    '2026-01-01-b [note, active, STALE]',
    '2026-01-01-c [experiment, active]',
    'uncovered: https://nowhere.example/x',
    'image: assets/shot.png sha256:067917149acfc1cc83c9e43966f780eca9ec5418d9ffb5ce301d0d9417b360d2',
  ].join('\n') + '\n');
});

test('renderEvidence keeps an uncovered URL with a line break and hidden character on one line', (t) => {
  const { root, file } = draft('See https://nowhere.example/a\u0085b\u200bc.\n');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  assert.equal(renderEvidence(teachGate.evidenceFor(file, vault)), 'uncovered: https://nowhere.example/a bc\n');
});

test('gate evidence --json preserves a hidden character in an uncovered URL', (t) => {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'docs/d.md'), 'See https://nowhere.example/a\u200bb.\n');
  const result = gateCli(root, vault, 'evidence', 'docs/d.md', '--json');
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out).uncovered, [{ type: 'url', value: 'https://nowhere.example/a\u200bb' }]);
});

test('renderEvidence omits an image whose path contains a zero-width character', (t) => {
  const { root, page } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  writeFileSync(join(root, 'ws', 'assets', 'ab\u200bc.png'), RED_PNG);
  writeFileSync(page, '<section data-block="mission"><img src="../assets/ab%E2%80%8Bc.png"></section>');
  assert.equal(renderEvidence(teachGate.evidenceFor(page, vault)), '');
});

test('renderEvidence prints the whole uncovered value beyond the default screen limit', (t) => {
  const url = `https://nowhere.example/${'a'.repeat(300)}z`;
  const { root, file } = draft(`See ${url}.\n`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  assert.equal(renderEvidence(teachGate.evidenceFor(file, vault)), `uncovered: ${url}\n`);
});

// S-11: `gate evidence` and the Codex review runner's evidence list print entry values; an id or type from
// an entry cannot add a line or hide text. Tag characters spell "ignore".
test('renderEvidence: an entry id or type cannot add a line or hide text', () => {
  const tags = '\u{E0001}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F}';
  const out = renderEvidence({
    entries: [{ id: `2026-01-01-a\n2026-01-01-forged [note, active]${tags}`, type: `source${tags}\nuncovered: x`, status: 'active', stale: false, noBody: false }],
    uncovered: [],
  });
  assert.equal(out, '2026-01-01-a 2026-01-01-forged [note, active] [source uncovered: x, active]\n');
});

function workspaceRepo() {
  const root = tmpVault('rv-gate-repo-');
  const mk = (rel, files = {}) => {
    mkdirSync(join(root, rel), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, rel, name), text);
  };
  mk('learn/k8s', { 'MISSION.md': '# m\n' });
  mk('learn/k8s/lessons', { 'one.html': 'x', 'notes.md': 'x' });
  mk('learn/k8s/reference', { 'ref.html': 'x' });
  mk('top', { 'MISSION.md': '# m\n' });
  mk('node_modules/pkg', { 'MISSION.md': '# m\n' });
  mk('.git/x', { 'MISSION.md': '# m\n' });
  mk('research/notes', { 'MISSION.md': '# m\n' });
  mk('_index/x', { 'MISSION.md': '# m\n' });
  mk('docs/drafts', { 'reply.md': 'x', 'other.txt': 'x' });
  return { root, vault: join(root, 'research') };
}

test('findWorkspaces skips node_modules, .git and the vault', () => {
  const { root, vault } = workspaceRepo();
  assert.deepEqual(teachGate.findWorkspaces(root, vault).sort(), [join(root, 'learn/k8s'), join(root, 'top')]);
});

test('findWorkspaces skips .idea and _attachments', () => {
  const { root, vault } = workspaceRepo();
  for (const d of ['.idea/ws', '_attachments/ws']) {
    mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, d, 'MISSION.md'), '# m\n');
  }
  const found = teachGate.findWorkspaces(root, vault);
  assert.ok(found.includes(join(root, 'learn/k8s')), 'a workspace outside the skipped dirs is found');
  assert.ok(!found.includes(join(root, '.idea/ws')), '.idea is skipped');
  assert.ok(!found.includes(join(root, '_attachments/ws')), '_attachments is skipped');
});

test('findWorkspaces skips an unreadable directory and keeps walking', (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores mode bits');
  const { root, vault } = workspaceRepo();
  mkdirSync(join(root, 'locked'));
  chmodSync(join(root, 'locked'), 0o000);
  try {
    assert.deepEqual(teachGate.findWorkspaces(root, vault).sort(), [join(root, 'learn/k8s'), join(root, 'top')]);
  } finally {
    chmodSync(join(root, 'locked'), 0o755);
  }
});

test('gatedFiles returns workspace lessons and reference docs plus gates.globs', () => {
  const { root, vault } = workspaceRepo();
  const want = [
    join(root, 'learn/k8s/lessons/one.html'),
    join(root, 'learn/k8s/reference/ref.html'),
  ];
  assert.deepEqual(teachGate.gatedFiles(root, vault, {}).sort(), want);
  assert.deepEqual(teachGate.gatedFiles(root, vault, { gates: { globs: ['docs/drafts/*.md'] } }).sort(),
    [join(root, 'docs/drafts/reply.md'), ...want].sort());
});

function gateSymlink(t, target, path, type = 'file') {
  try { symlinkSync(target, path, type); }
  catch (err) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
    t.skip(`Symlink unavailable (${err.code})`);
    return false;
  }
  return true;
}

function gateBoundary(t) {
  const temp = realpathSync(tmpVault('rv-gate-boundary-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'repo');
  const vault = join(root, 'research');
  const outside = join(temp, 'outside');
  mkdirSync(vault, { recursive: true });
  mkdirSync(outside);
  return { root, vault, outside };
}

test('gatedFiles omits a workspace lesson linked outside the binding folder', (t) => {
  const { root, vault, outside } = gateBoundary(t);
  const lessons = join(root, 'learn', 'lessons');
  mkdirSync(lessons, { recursive: true });
  writeFileSync(join(root, 'learn', 'MISSION.md'), '# Mission\n');
  const inside = join(lessons, 'inside.html');
  const target = join(outside, 'lesson.html');
  const bytes = Buffer.from('<p>Outside lesson.</p>\n');
  writeFileSync(inside, '<p>Inside lesson.</p>\n');
  writeFileSync(target, bytes);
  if (!gateSymlink(t, target, join(lessons, 'linked.html'))) return;
  try {
    assert.deepEqual(teachGate.gatedFiles(root, vault), [inside]);
  } finally {
    assert.deepEqual(readdirSync(outside), ['lesson.html']);
    assert.deepEqual(readFileSync(target), bytes);
  }
});

for (const ending of ['', sep]) {
  test(`gatedFiles returns paths through a linked root ${ending ? 'with' : 'without'} a trailing slash`, (t) => {
    const { root, vault } = gateBoundary(t);
    const linked = join(dirname(root), 'linked');
    if (!gateSymlink(t, root, linked, 'dir')) return;
    mkdirSync(join(root, 'learn', 'lessons'), { recursive: true });
    writeFileSync(join(root, 'learn', 'MISSION.md'), '# Mission\n');
    writeFileSync(join(root, 'learn', 'lessons', 'inside.html'), '<p>Inside lesson.</p>\n');
    writeFileSync(join(root, 'inside.md'), '# Draft\n');
    const cfg = { gates: { globs: ['inside.md'] } };
    assert.deepEqual(teachGate.gatedFiles(root, vault, cfg), [
      join(root, 'learn', 'lessons', 'inside.html'), join(root, 'inside.md'),
    ]);
    assert.deepEqual(teachGate.gatedFiles(linked + ending, join(linked, 'research'), cfg), [
      join(linked, 'learn', 'lessons', 'inside.html'), join(linked, 'inside.md'),
    ]);
  });
}

test('insideFileFilter rejects a missing file and a self-link under an existing root', (t) => {
  const { root } = gateBoundary(t);
  const missing = join(root, 'missing.md');
  const loop = join(root, 'loop.md');
  if (!gateSymlink(t, 'loop.md', loop)) return;
  const inside = insideFileFilter(root);
  try {
    assert.deepEqual([inside(missing), inside(loop)], [false, false]);
  } finally {
    assert.deepEqual(readdirSync(root).sort(), ['loop.md', 'research']);
    assert.equal(readlinkSync(loop), 'loop.md');
  }
});

test('insideFileFilter rejects an existing file when the root is missing', (t) => {
  const { root, outside } = gateBoundary(t);
  const missingRoot = join(root, 'missing');
  const file = join(outside, 'draft.md');
  const bytes = Buffer.from('# Outside draft\n');
  writeFileSync(file, bytes);
  try {
    assert.equal(insideFileFilter(missingRoot)(file), false);
  } finally {
    assert.deepEqual(readdirSync(root), ['research']);
    assert.deepEqual(readdirSync(outside), ['draft.md']);
    assert.deepEqual(readFileSync(file), bytes);
  }
});

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'research-vault.mjs');

function runCli(cwd, vault, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }), timeout: 20000,
  });
  let err = r.stderr;
  if (r.error) {
    const signal = r.signal ? ` (${r.signal})` : '';
    err = [r.error.message + signal, r.stderr].filter(Boolean).join('\n');
  }
  return { code: r.status, out: r.stdout, err };
}

const gateCli = (cwd, vault, ...args) => runCli(cwd, vault, 'gate', ...args);
const reviewCli = (cwd, vault, file, options) =>
  submitGateReply((...args) => gateCli(cwd, vault, ...args), file, options);
const manualCli = (cwd, vault, file, note = 'Decision', workspace) => {
  const root = ledgerRoot(resolve(cwd, file), vault);
  const log = workspace ? join(root, workspace) : root;
  writeFileSync(join(log, 'GATE-LOG.md'), `## ${note}\n`);
  return gateCli(cwd, vault, 'record', file, 'MERIT', note, '--manual');
};

// The reply instructions have their own fixture. Compare the evidence and unit lines here.
const listed = out => out.split('\n').filter(line =>
  /^(?:20\d{2}-|uncovered:|changed units:|unit |verify |image:|packet:)/.test(line) &&
  !/^unit \S+ u\d+ /.test(line)).map(line => line.replace(/ u\d+ evidence:/, ' evidence:')).join('\n') + '\n';

function boundRepo(vault) {
  const root = tmpVault('rv-gate-cli-');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault }) + '\n');
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'reply.md'), 'See 2026-01-01-fx-experiment and https://nowhere.example/x.\n');
  return root;
}

test('CLI gate record then status --check exits 0, after an edit exits 1', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const sha = contentHash(readFileSync(join(root, 'docs', 'reply.md'), 'utf8')).slice(0, 12);
  const rec = reviewCli(root, vault, 'docs/reply.md');
  assert.equal(rec.code, 0, rec.err);
  assert.equal(rec.out.split('\n')[0] + '\n', `recorded claims PASS for docs/reply.md @ ${sha}\n`);
  const ok = gateCli(join(root, 'docs'), vault, 'status', 'reply.md', '--check');
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.out, `docs/reply.md: PASS @ ${sha}\n`);
  appendFileSync(join(root, 'docs', 'reply.md'), 'edit\n');
  const sha2 = contentHash(readFileSync(join(root, 'docs', 'reply.md'), 'utf8')).slice(0, 12);
  const stale = gateCli(root, vault, 'status', 'docs/reply.md', '--check');
  assert.equal(stale.code, 1);
  assert.equal(stale.out, `docs/reply.md: none @ ${sha2}\n`);
  assert.equal(gateCli(root, vault, 'status', 'docs/reply.md').code, 0, 'without --check a missing verdict exits 0');
});

test('S-12: after a PASS, an edit outside the blocks, a repeated block name or a change to a loaded script reopens a lesson page and keeps it out of the export', (t) => {
  const root = tmpVault('rv-gate-s12-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault' }) + '\n');
  const lesson = 'lessons/0001-x.html';
  const rel = `ws/${lesson}`;
  const page = join(root, rel);
  const asset = join(root, 'ws/assets/lesson.js');
  mkdirSync(dirname(page), { recursive: true });
  mkdirSync(dirname(asset));
  writeFileSync(join(root, 'ws/MISSION.md'), '# Mission\n');
  const sources = '<section data-block="sources"><p>Sources</p></section>';
  const html = `<!doctype html><html><head><title>Example</title></head><body data-lesson="0001-x">
<section data-block="mission"><p>Mission</p></section>
${sources}
<script src="../assets/lesson.js"></script>
</body></html>\n`;
  const script = 'document.title = "Example";\n';
  writeFileSync(page, html);
  writeFileSync(asset, script);
  const check = () => gateCli(root, vault, 'status', rel, '--check');
  const exportTo = (out) => runCli(root, vault, 'teach', 'export', 'ws', '--out', out);
  const rec = reviewCli(root, vault, rel);
  assert.equal(rec.code, 0, rec.err);
  const passed = check();
  assert.equal(passed.code, 0, passed.err);
  assert.ok(passed.out?.startsWith(`${rel}: PASS @ `), passed.out);
  const baselineOut = join(root, 'export-passed');
  const baseline = exportTo(baselineOut);
  assert.equal(baseline.code, 0, baseline.err);
  assert.ok(existsSync(join(baselineOut, lesson)));

  const cases = [
    ['paragraph between blocks', html.replace(sources, `<p>A new claim.</p>\n${sources}`), script, 'rest'],
    ['second mission block', html.replace(sources, `<section data-block="mission"><p>Another claim.</p></section>\n${sources}`), script, 'mission#2, rest'],
    ['loaded script bytes', html, 'document.title = "Edited";\n', 'script:../assets/lesson.js'],
  ];
  for (const [i, [edit, pageBytes, scriptBytes, units]] of cases.entries()) {
    writeFileSync(page, pageBytes);
    writeFileSync(asset, scriptBytes);
    const status = check();
    assert.equal(status.code, 1, `${edit}\n${status.out ?? ''}${status.err ?? ''}`);
    assert.equal(status.out?.replace(/ @ [0-9a-f]{12} /, ' '), `${rel}: none (changed units: ${units})\n`, edit);
    const out = join(root, `export-${i}`);
    const exported = exportTo(out);
    assert.equal(exported.code, 1, `${edit}\n${exported.out ?? ''}${exported.err ?? ''}`);
    assert.ok(exported.out?.split('\n').includes(`ungated ${lesson}`), `${edit}\n${exported.out}`);
    assert.equal(existsSync(out), false, `${edit} wrote an export`);
  }
});

test('CLI gate staged lists staged gated files and --check exits 1 until each has a verdict', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault, gates: { globs: ['docs/*.md'] } }) + '\n');
  writeFileSync(join(root, 'docs', 'second.md'), 'Second draft.\n');
  writeFileSync(join(root, 'README.md'), 'not gated\n');
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { env: testEnv(), encoding: 'utf8' });
  git('init', '-q');
  git('add', 'docs/reply.md', 'docs/second.md', 'README.md');
  const missing = gateCli(root, vault, 'staged', '--check');
  assert.equal(missing.code, 1, missing.err);
  assert.equal(missing.out, 'docs/reply.md: none\ndocs/second.md: none\n');
  assert.equal(gateCli(root, vault, 'staged').code, 0, 'without --check a missing verdict exits 0');
  reviewCli(root, vault, 'docs/reply.md');
  const half = gateCli(join(root, 'docs'), vault, 'staged', '--check');
  assert.equal(half.code, 1, 'one of two still has no verdict');
  assert.equal(half.out, 'docs/reply.md: PASS\ndocs/second.md: none\n');
  const recorded = manualCli(root, vault, 'docs/second.md');
  assert.equal(recorded.code, 0, recorded.err);
  const ok = gateCli(join(root, 'docs'), vault, 'staged', '--check');
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.out, 'docs/reply.md: PASS\ndocs/second.md: MERIT (manual)\n');
  git('reset', '-q');
  assert.equal(gateCli(root, vault, 'staged', '--check').out, 'staged gated files: none\n');
});

test('gate staged refuses a code binding whose vault resolves outside the repository', { timeout: 60_000 }, (t) => {
  const { root, outside } = gateBoundary(t);
  const linkedVault = join(root, 'linked-vault');
  if (!gateSymlink(t, outside, linkedVault, process.platform === 'win32' ? 'junction' : 'dir')) return;
  const outsideFile = join(outside, 'draft.md');
  writeFileSync(outsideFile, '# Outside vault draft\r\n');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({
    vault: 'linked-vault', code: { globs: ['*.lua'] },
  }));
  const codeFile = 'show.lua';
  writeFileSync(join(root, codeFile), '-- 2026-01-01-fx-doc\nlocal function show()\n  return 1\nend\n');
  for (const args of [['init', '-q'], ['add', '--', codeFile]]) {
    const result = spawnSync('git', args, { cwd: root, env: testEnv(), encoding: 'utf8', timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }

  const outsideNames = readdirSync(outside);
  const outsideBytes = readFileSync(outsideFile);
  const { code, err } = gateCli(root, undefined, 'staged', '--check', '--vault', outside);

  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false, 'no repository ledger was created');
  assert.equal(existsSync(join(outside, LEDGER_FILENAME)), false, 'no outside ledger was created');
  assert.deepEqual(readdirSync(outside), outsideNames);
  assert.deepEqual(readFileSync(outsideFile), outsideBytes);
  assert.equal(code, 2, err);
  assert.equal(err, `error: code links need a project-specific vault inside the repo; ${linkedVault} resolves outside ${root}\n`);
});

test('CLI gate record rejects a bad verdict with exit 2 and no ledger', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const r = gateCli(root, vault, 'record', 'docs/reply.md', 'pass');
  assert.equal(r.code, 2);
  assert.match(r.err, /^usage: research-vault gate evidence <draft> .*record <file> --reply/m);
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false);
  assert.equal(gateCli(root, vault, 'bogus').code, 2);
  assert.equal(gateCli(root, vault).code, 2);
});

test('CLI gate status without a file prints usage and leaves the draft alone', (t) => {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const names = readdirSync(root, { recursive: true }).sort();
  const result = gateCli(root, vault, 'status', '--check');
  assert.deepEqual([result.code, result.out], [2, '']);
  assert.match(result.err, /^usage: research-vault gate /);
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), names);
  assert.equal(readFileSync(join(root, 'docs/d.md'), 'utf8'), 'See 2026-01-01-fx-doc.\n');
});

test('evidenceFor lists the sources of a listed note once each, and does not follow a note named by a note (spec 52 point 1)', () => {
  const dir = fixtureVault();
  put(dir, 'source', '2026-01-02-deep', { source_type: 'article', source_url: 'https://example.org/deep' });
  put(dir, 'note', '2026-01-02-inner', { sources: ['2026-01-02-deep'], confidence: 'medium' });
  put(dir, 'note', '2026-01-02-n', { sources: ['2026-01-01-fx-doc-nobody', '2026-01-01-fx-doc', '2026-01-02-inner', '2026-01-02-missing'], confidence: 'medium' });
  const draft = join(tmpVault('rv-draft-'), 'd.md');
  writeFileSync(draft, '# D\n\nPer 2026-01-02-n and 2026-01-01-fx-doc, it prints.\n\n## Two\n\nNothing cited here.\n');
  const ids = (o) => teachGate.evidenceFor(draft, dir, o).entries.map((e) => e.id);
  assert.deepEqual(ids(), ['2026-01-01-fx-doc', '2026-01-01-fx-doc-nobody', '2026-01-02-inner', '2026-01-02-n']);
  assert.equal(teachGate.evidenceFor(draft, dir).entries.find((e) => e.id === '2026-01-01-fx-doc-nobody').noBody, true);
  assert.deepEqual(ids({ changed: ['sec:d'] }), ['2026-01-01-fx-doc', '2026-01-01-fx-doc-nobody', '2026-01-02-inner', '2026-01-02-n'], '--changed keeps working');
});

test('CLI gate evidence prints the entry lines and uncovered lines', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const r = gateCli(root, vault, 'evidence', 'docs/reply.md', '--extra', '2026-01-01-fx-doc');
  assert.equal(r.code, 0, r.err);
  assert.equal(listed(r.out), [
    '2026-01-01-fx-doc [source, active]',
    '2026-01-01-fx-experiment [experiment, active]',
    'uncovered: https://nowhere.example/x',
  ].join('\n') + '\n');
  const j = gateCli(root, vault, 'evidence', 'docs/reply.md', '--json');
  assert.equal(j.code, 0, j.err);
  const parsed = JSON.parse(j.out);
  assert.deepEqual(parsed.entries.map((e) => e.id), ['2026-01-01-fx-experiment']);
  assert.deepEqual(parsed.uncovered, [{ type: 'url', value: 'https://nowhere.example/x' }]);
});

test('gate evidence lists a citation missing from the stored manifest', t => {
  const vault = tmpVault('rv-gate-stamp-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const root = boundRepo(vault);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = put(vault, 'source', '2026-01-01-stamped', {
    source_type: 'article', source_url: 'https://example.org/gate', volatility: 'stable',
  });
  writeFileSync(join(root, 'd.md'), `See ${id}.\n`);
  lintAndReport(vault);
  editStored(vault, manifest => { manifest.entries = []; });

  const result = spawnSync(process.execPath, [CLI, 'gate', 'evidence', 'd.md'], {
    cwd: root, encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }), timeout: 20000,
  });
  const diagnostic = `status=${result.status}, signal=${result.signal}, stderr=${result.stderr}, error=${result.error}`;
  assert.equal(result.status, 0, diagnostic);
  assert.equal(result.error, undefined, diagnostic);
  assert.ok(result.stdout.split('\n').some(line => line.startsWith(`${id} `)), result.stdout);
  assert.doesNotMatch(result.stdout + result.stderr, /uncovered/i);
});

test('CLI gate evidence from a subdirectory with a relative project vault lists the entries', () => {
  const root = boundRepo('research');
  fixtureVault(join(root, 'research'));
  const r = gateCli(join(root, 'docs'), '/nonexistent-env-vault', 'evidence', 'reply.md');
  assert.equal(r.code, 0, r.err);
  assert.equal(listed(r.out), ['2026-01-01-fx-experiment [experiment, active]', 'uncovered: https://nowhere.example/x'].join('\n') + '\n');
});

test('CLI gate record and status work for a vault entry outside any bound repo', () => {
  const vault = fixtureVault();
  const rel = 'experiments/2026-01-01-fx-experiment.md';
  const file = join(vault, rel);
  const parent = dirname(vault);
  const sha = contentHash(readFileSync(file, 'utf8')).slice(0, 12);
  const rec = reviewCli(parent, vault, file);
  assert.equal(rec.code, 0, rec.err);
  assert.equal(rec.out.split('\n')[0] + '\n', `recorded claims PASS for ${rel} @ ${sha}\n`);
  assert.ok(existsSync(join(vault, LEDGER_FILENAME)), 'ledger lives in the vault');
  const st = gateCli(parent, vault, 'status', file, '--check');
  assert.equal(st.code, 0, st.err);
  assert.equal(st.out, `${rel}: PASS @ ${sha}\n`);
  assert.equal(gateCli(parent, vault, 'evidence', file).code, 0);
});

test('CLI gate outside a bound repo exits 2', () => {
  const vault = fixtureVault();
  const root = tmpVault('rv-gate-unbound-');
  writeFileSync(join(root, 'x.md'), 'x\n');
  const r = gateCli(root, vault, 'status', 'x.md');
  assert.equal(r.code, 2);
  assert.equal(r.err, `gate: x.md is not inside a repo bound with .research-vault.json\n`);
});

test('per-unit gate: an edit reopens only the units it touched, and a unit passed in any row keeps its verdict', () => {
  const repo = mkdtempSync(join(tmpdir(), 'rv-gate-units-'));
  writeFileSync(join(repo, '.research-vault.json'), JSON.stringify({ vault: 'vault' }) + '\n');
  const lesson = (p2) => `<!doctype html><html><body data-lesson="0001-x">
<section data-block="mission"><p>m</p></section>
<section data-block="fact"><p>one <a data-cite="a">a</a></p><p>${p2} <a data-cite="b">b</a></p></section>
<section data-block="quiz"><script type="application/json" data-quiz>{"items":[{"q":"q1","options":["a","b","c"],"correct":0,"why":["","",""]},{"q":"q2","options":["a","b","c"],"correct":1,"why":["","",""]}]}</script></section>
<section data-block="step"><p>s</p></section>
</body></html>`;
  const f = join(repo, 'l.html');
  writeFileSync(f, lesson('two'));
  const u = teachGate.unitHashes(readFileSync(f));
  assert.deepEqual(Object.keys(u).sort(), ['fact:0', 'fact:1', 'mission', 'quiz:0', 'quiz:1', 'rest', 'step']);
  assert.deepEqual(teachGate.changedUnits(repo, f).sort(), ['fact:0', 'fact:1', 'mission', 'quiz:0', 'quiz:1', 'rest', 'step'], 'nothing recorded yet: every unit is pending');
  claimsFixture(teachGate, repo, f, 'PASS');
  assert.equal(teachGate.gateStatus(repo, f).verdict, 'PASS');
  assert.deepEqual(teachGate.changedUnits(repo, f), []);
  // Edit the second fact paragraph only.
  writeFileSync(f, lesson('two, revised'));
  assert.deepEqual(teachGate.changedUnits(repo, f), ['fact:1']);
  const s1 = teachGate.gateStatus(repo, f);
  assert.equal(s1.verdict, null);
  assert.deepEqual(s1.units, ['fact:1']);
  claimsFixture(teachGate, repo, f, 'MERIT', { note: 'fact:1 reviewed', fields: { covers: ['fact:1'] } });
  assert.equal(teachGate.gateStatus(repo, f).verdict, 'MERIT (by unit)');
  // Reverting that paragraph restores the units covered by the first row.
  writeFileSync(f, lesson('two'));
  assert.deepEqual(teachGate.changedUnits(repo, f), []);
  assert.equal(teachGate.gateStatus(repo, f).verdict, 'PASS');
  // A FAIL row covers nothing.
  writeFileSync(f, lesson('three'));
  claimsFixture(teachGate, repo, f, 'FAIL-as-sent');
  assert.deepEqual(teachGate.changedUnits(repo, f), ['fact:1']);
  assert.equal(teachGate.gateStatus(repo, f).verdict, null);
  // A draft without data-block elements is one unit.
  writeFileSync(f, '<p>plain</p>');
  assert.deepEqual(Object.keys(teachGate.unitHashes(readFileSync(f))), ['all']);
});

test('a Markdown draft is one unit per heading section, and an edit reopens only its section', () => {
  const { root, file } = draft('intro line\n\n# Title\n\ntext a\n\n## Gate\n\nclaim one\n\n```sh\n# not a heading\n```\n\n## Gate\n\ndup heading\n');
  assert.deepEqual(Object.keys(teachGate.unitHashes(readFileSync(file))), ['sec:preamble', 'sec:title', 'sec:gate', 'sec:gate#']);
  assert.deepEqual(mdUnits(readFileSync(file, 'utf8')).map((u) => [u.unit, u.start, u.end]), [['sec:preamble', 1, 1], ['sec:title', 3, 5], ['sec:gate', 7, 13], ['sec:gate#', 15, 17]]);
  assert.deepEqual(teachGate.unitHashes('no headings here\n'), { all: contentHash('no headings here\n') });
  claimsFixture(teachGate, root, file, 'PASS');
  assert.deepEqual(teachGate.changedUnits(root, file), []);
  writeFileSync(file, readFileSync(file, 'utf8').replace('claim one', 'claim one, revised'));
  assert.deepEqual(teachGate.changedUnits(root, file), ['sec:gate']);
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
  claimsFixture(teachGate, root, file, 'MERIT');
  assert.equal(teachGate.gateStatus(root, file).verdict, 'MERIT');
});

test('a run reviewer row keeps the unchanged unit covered after a Markdown edit', t => {
  const root = tmpVault('rv-gate-run-unit-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'draft.md');
  const text = '# Stable\n\nStill the same.\n\n## Edited\n\nOriginal.\n';
  writeFileSync(file, text);
  const digest = createHash('sha256').update(readFileSync(join(REPO_ROOT, 'agents/run-reviewer.md'))).digest('hex');
  claimsFixture(teachGate, root, file, 'PASS', { run: 'run-abcdef012345', reviewer: digest });
  writeFileSync(file, text.replace('Original.', 'Revised.'));
  assert.deepEqual(teachGate.changedUnits(root, file), ['sec:edited']);
});

test('a Markdown table row is its own unit keyed by its first cell, and gate evidence --changed after a one-row edit lists that row only', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const md = (init) => `# Ref\n\n## Commands\n\nIntro.\n\n| Command | Does |\n|---|---|\n| \`init\` | ${init} |\n| \`gate\` | \`a\\|b\` |\n| \`gate\` | dup |\n\nAfter.\n\n| not | a table |\n`;
  writeFileSync(join(root, 'docs', 'ref.md'), md('Scaffold.'));
  assert.deepEqual(mdUnits(md('Scaffold.')).map((u) => [u.unit, u.start, u.end]), [
    ['sec:ref', 1, 1], ['sec:commands', 3, 15], ['sec:commands/init', 9, 9], ['sec:commands/gate', 10, 10], ['sec:commands/gate#', 11, 11],
  ]);
  assert.deepEqual(teachGate.unitHashes('# A\n\ntext\n'), { 'sec:a': '02693a39b494871a02c1aacb85d37b040593e2b72293a39a4a64ff4fb8aba0ef' }, 'a section without a table includes its context');
  assert.equal(reviewCli(root, vault, 'docs/ref.md').code, 0);
  writeFileSync(join(root, 'docs', 'ref.md'), md('Scaffold a vault.'));
  const r = gateCli(root, vault, 'evidence', 'docs/ref.md', '--changed');
  assert.equal(r.code, 0, r.err);
  assert.equal(listed(r.out), 'changed units: sec:commands/init\nunit sec:commands/init docs/ref.md:9-9 prose evidence:none\n');
  // Prose outside the table still reopens the section, and only the section.
  writeFileSync(join(root, 'docs', 'ref.md'), md('Scaffold.').replace('Intro.', 'Intro, revised.'));
  assert.deepEqual(teachGate.changedUnits(root, join(root, 'docs', 'ref.md')), ['sec:commands']);
});

// Exact unit bytes are a persisted ledger contract: changing these hashes reopens previously reviewed units.
// To print these pins, save the following as /tmp/rv-unit-pins.mjs and run from the repo: node /tmp/rv-unit-pins.mjs
// import { readFileSync } from 'node:fs';
// const { teachGate } = await import(process.cwd() + '/bin/lib/teach-gate.ts');
// console.log(teachGate.unitHashes(readFileSync('test/fixtures/teach/lessons/0001-good.html')));
// console.log(teachGate.unitHashes('# A\n\ntext\n\n## B\n\n| k | v |\n|---|---|\n| x | y |\n', null, 'a.md'));
test('unitHashes over the shared parseBlocks keeps the hashes ledger rows were keyed to (spec 13)', () => {
  const f = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'teach', 'lessons', '0001-good.html');
  assert.deepEqual(teachGate.unitHashes(readFileSync(f)), {
    prereq: 'a2f78466c34816b23168b1d3a8d6197e591900357ac054ade858f1f2f137b06e',
    mission: '1e495a726619cc2b3d278a380870119ef5c906d411b8aa374c949af8c4093b9d',
    model: '829e24c9448fe39cb19782cc284912b594e307fef6f83d248dcc0e85eef744fe',
    'fact:0': 'ad47b501da76642ec606c953af1346f5bff9952302b527710a56a33a5d2de653',
    'fact:1': '3b91005be86f18c73d5e3c7a7cee5036afa1cadd975ca56c22f09632a544b6e0',
    example: '593926b55cc55250c2cae84b875476dec4cdfb6f89d8f2d14e8a60808b4f20bd',
    'quiz:0': 'db7c2f7d4a137ed47e0670825b3e8d2b1c913daf2b230d7c4c8a1784659d396d',
    'quiz:1': '1314fa197610cc4d88eab76955c7178ea233d4c90c577eb5e5468c7cbd9e125c',
    'quiz:2': 'dd6315f923221f2ad643a98e193b61e94037229cec8025ea8d4d6baf322aaf4a',
    step: 'ac86fe13d81803cbc782f402f66bffc4dba25a91e1d21505b1c0a61c38dcff30',
    sources: 'a3139580587c951b4271a1b2aa488e43690dfd6917b3439b6e91a11e7a698451',
    followup: '0d56143cfcdc326c0c4dbc65b9615fc233150b86346e096865780ef9e2dcf81e',
    rest: 'b20889b3a534f72225c05d0e2b915a4c55d8118f8c522fe705b0a988382c920c',
  });
});

test('a Markdown draft is cut into its own sections whatever data-block HTML it quotes, and a lesson page is cut as before', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const md = (rule) => `# Format\n\nWrite a note as \`<p data-block="note">\`.\n\n## Example\n\n\`\`\`html\n<section data-block="mission"><p>m</p></section>\n<section data-block="fact"><p>f</p></section>\n\`\`\`\n\n## Rules\n\n${rule}\n`;
  const file = join(root, 'docs', 'format.md');
  writeFileSync(file, md('One rule.'));
  assert.deepEqual(Object.keys(teachGate.unitHashes(readFileSync(file), null, file)), ['sec:format', 'sec:example', 'sec:rules']);
  assert.equal(reviewCli(root, vault, 'docs/format.md').code, 0);
  writeFileSync(file, md('One rule, revised.'));
  assert.deepEqual(teachGate.changedUnits(root, file), ['sec:rules']);
  const r = gateCli(root, vault, 'evidence', 'docs/format.md', '--changed');
  assert.equal(listed(r.out), 'changed units: sec:rules\nunit sec:rules docs/format.md:12-14 prose evidence:none\n', r.err);
  // Regenerate the persisted ledger pins: node /tmp/rv-unit-pins.mjs (script above the spec 13 test).
  // Markdown sections and table rows include their context in the stored hashes.
  assert.deepEqual(teachGate.unitHashes('# A\n\ntext\n\n## B\n\n| k | v |\n|---|---|\n| x | y |\n', null, join(root, 'a.md')), {
    'sec:a': '02693a39b494871a02c1aacb85d37b040593e2b72293a39a4a64ff4fb8aba0ef',
    'sec:b': '18420a4dcb5667abbf9077b6f87de9735fae9dfda9f7777cdaa3554782ab185c',
    'sec:b/x': '10d09e490264e5c169bb6e96a6786b905e3d61db9fe35aafcd10983861fddee6',
  });
  // An HTML lesson given its path gets the units and hashes pinned above.
  const lesson = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'teach', 'lessons', '0001-good.html');
  assert.deepEqual(teachGate.unitHashes(readFileSync(lesson), null, lesson), { ...teachGate.unitHashes(readFileSync(lesson)), 'script:../assets/quiz.js': 'c88961ca29f62717915122a4abd516711ad16cd1ba0cce1eb03b62409a6d38b7' });
});

// ---- code links (spec 15 D4) ----
import { codeRepo, LUA_A } from './helpers.mjs';
import { LANGS } from '../bin/lib/codelinks.ts';
import { parseProjectConfig } from '../bin/lib/projectconfig.ts';
import { loadSchema } from '../bin/lib/schema.ts';

function codeCli(cwd, ...args) {
  const r = spawnSync(process.execPath, [CLI, 'gate', ...args], { cwd, encoding: 'utf8', timeout: 20_000, env: testEnv({ RESEARCH_VAULT_PATH: '/nonexistent-env-vault' }) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('a linked declaration is a sym: unit: the ledger keys it, an edit outside it passes by unit, a move keeps it', () => {
  const { root, vault } = codeRepo();
  const a = join(root, 'src', 'a.lua');
  assert.deepEqual(teachGate.codeLang(root, a).lang, LANGS['.lua']);
  assert.equal(teachGate.codeLang(root, join(root, 'docs', 'd.md')), null);
  assert.deepEqual(teachGate.changedUnits(root, a), ['sym:f']);
  assert.equal(teachGate.gateStatus(root, a).verdict, null);
  const row = claimsFixture(teachGate, root, a, 'MERIT', { note: 'in-game call not runnable here' });
  assert.deepEqual(Object.keys(row.units), ['sym:f']);
  assert.equal(teachGate.gateStatus(root, a).verdict, 'MERIT');
  // An edit outside every unit (the file header) preserves the verdict; a body edit reopens the unit.
  writeFileSync(a, LUA_A.replace('local _, ns = ...', 'local addon, ns = ...'));
  assert.deepEqual(teachGate.changedUnits(root, a), []);
  assert.equal(teachGate.gateStatus(root, a).verdict, 'MERIT');
  writeFileSync(a, LUA_A.replace('  return 1', '  return 2'));
  assert.deepEqual(teachGate.changedUnits(root, a), ['sym:f']);
  assert.equal(teachGate.gateStatus(root, a).verdict, null);
  // Moving the whole block to the end of the file leaves its hash, and the verdict, in place.
  const block = '-- per 2026-01-01-fx-doc\nlocal function f()\n  return 1\nend\n';
  writeFileSync(a, LUA_A.replace(block, '') + 'function ns.other()\nend\n\n' + block);
  assert.equal(teachGate.gateStatus(root, a).verdict, 'MERIT');
  // A pin bump is not a change to the unit.
  // It now asks for a record of the new version.
  writeFileSync(a, LUA_A.replace('2026-01-01-fx-doc', '2026-01-01-fx-doc@dep=1.2.3'));
  const recorded = reviewCli(root, vault, 'src/a.lua');
  assert.equal(recorded.code, 0, recorded.err);
  writeFileSync(a, LUA_A.replace('2026-01-01-fx-doc', '2026-01-01-fx-doc@dep=9'));
  const status = teachGate.gateStatus(root, a, { vaultPath: vault });
  assert.equal(status.content, 'PASS');
  assert.equal(status.verdict, null);
  assert.deepEqual(status.unverified, [{ unit: 'sym:f', id: '2026-01-01-fx-doc', key: 'dep', version: '9' }]);
  assert.deepEqual(status.unfresh, [{ unit: 'sym:f', id: '2026-01-01-fx-doc', key: 'dep', version: '9', reason: 'dep 9 -> 1.2.3' }]);
});

test('gatedFiles includes a code.globs file only when it has an attached link', () => {
  const { root, vault, cfg } = codeRepo();
  writeFileSync(join(root, 'src', 'plain.lua'), 'local x = 1\n');
  writeFileSync(join(root, 'src', 'loose.lua'), '-- 2026-01-01-fx-doc\n  local function nested() end\n');
  const parsed = parseProjectConfig(readFileSync(join(root, '.research-vault.json'), 'utf8'), loadSchema(REPO_ROOT));
  assert.deepEqual(teachGate.gatedFiles(root, vault, parsed), [join(root, 'src', 'a.lua'), join(root, 'src', 'b.lua')]);
  assert.deepEqual(teachGate.gatedFiles(root, vault, { ...cfg, code: undefined }), [], 'no code block, no code file gated');
});

for (const source of ['gates', 'code']) {
  for (const match of ['absolute glob', 'parent-relative glob', 'file symlink', 'directory symlink']) {
    test(`gatedFiles omits an outside ${source}.globs match (${match})`, (t) => {
      const { root, vault, outside } = gateBoundary(t);
      const ext = source === 'code' ? '.lua' : '.md';
      const bytes = Buffer.from(source === 'code' ? LUA_A : '# Draft\n');
      const inside = join(root, `inside${ext}`);
      const name = `draft${ext}`;
      const target = join(outside, name);
      const expected = [inside];
      const globs = [`inside*${ext}`];
      writeFileSync(inside, bytes);
      writeFileSync(target, bytes);
      if (match === 'absolute glob') globs.push(join(outside, `*${ext}`));
      if (match === 'parent-relative glob') globs.push(`../outside/*${ext}`);
      if (match === 'file symlink') {
        const insideLink = join(root, `inside-link${ext}`);
        if (!gateSymlink(t, inside, insideLink) || !gateSymlink(t, target, join(root, name))) return;
        expected.unshift(insideLink);
        globs.push(name);
      }
      if (match === 'directory symlink') {
        if (!gateSymlink(t, outside, join(root, 'linked'), 'dir')) return;
        globs.push(`linked/${name}`);
      }
      try {
        assert.deepEqual(teachGate.gatedFiles(root, vault, { vault: 'research', [source]: { globs } }), expected);
      } finally {
        assert.deepEqual(readdirSync(outside), [name]);
        assert.deepEqual(readFileSync(target), bytes);
      }
    });
  }
}

for (const source of ['gates', 'code']) {
  for (const match of ['absolute', 'parent-relative']) {
    test(`gatedFiles omits a ${source}.globs match in a same-prefix sibling (${match} glob)`, (t) => {
      const { root, vault } = gateBoundary(t);
      const sibling = join(dirname(root), 'repo-evil');
      const target = join(sibling, 'draft.md');
      const inside = join(root, 'inside.md');
      const bytes = Buffer.from('<!-- 2026-01-01-fx-doc -->\n# Draft\n');
      mkdirSync(sibling);
      writeFileSync(target, bytes);
      writeFileSync(inside, bytes);
      const mtime = statSync(target, { bigint: true }).mtimeNs;
      const globs = ['inside.md', match === 'absolute' ? join(sibling, '*.md') : '../repo-evil/*.md'];
      const languages = { '.md': { comment: /^<!--(.*)-->$/, decl: /^# (\w+)$/ } };
      const cfg = source === 'code'
        ? { vault: 'research', code: { globs, languages } }
        : { gates: { globs } };
      try {
        assert.deepEqual(teachGate.gatedFiles(root, vault, cfg), [inside]);
      } finally {
        assert.deepEqual(readdirSync(sibling), ['draft.md']);
        assert.deepEqual(readFileSync(target), bytes);
        assert.equal(statSync(target, { bigint: true }).mtimeNs, mtime);
      }
    });
  }
}

test('gatedFiles skips an unreadable outside code.globs match before reading it', (t) => {
  const { root, vault, outside } = gateBoundary(t);
  const file = join(outside, 'locked.lua');
  const bytes = Buffer.from(LUA_A);
  writeFileSync(file, bytes);
  chmodSync(file, 0o000);
  try {
    try {
      readFileSync(file);
      return t.skip('File mode 000 does not prevent reads');
    } catch (err) {
      if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err;
    }
    const cfg = { vault: 'research', code: { globs: [file] } };
    let files;
    assert.doesNotThrow(() => { files = teachGate.gatedFiles(root, vault, cfg); });
    assert.deepEqual(files, []);
  } finally {
    chmodSync(file, 0o600);
    assert.deepEqual(readdirSync(outside), ['locked.lua']);
    assert.deepEqual(readFileSync(file), bytes);
  }
});

test('CLI gate evidence --changed on a code file prints the entry lines, the changed sym: units and one unit line each', () => {
  const { root } = codeRepo();
  writeFileSync(join(root, 'src', 'c.lua'), [
    '-- per 2026-01-01-fx-doc@dep=1.0.0', 'function ns.behind()', 'end', '',
    '-- per 2026-01-01-fx-experiment', '-- and 2026-01-01-old', 'function ns.two()', '  return 1', 'end', '',
    'function ns.plain()', 'end', '',
  ].join('\n'));
  const r = codeCli(root, 'evidence', 'src/c.lua', '--changed');
  assert.equal(r.code, 0, r.err);
  assert.equal(listed(r.out), [
    '2026-01-01-fx-doc [source, active]',
    '2026-01-01-fx-experiment [experiment, active]',
    '2026-01-01-old [note, active, STALE]',
    'changed units: sym:ns.behind, sym:ns.two',
    'unit sym:ns.behind src/c.lua:1-3 stale (dep 1.0.0 -> 1.2.3) evidence:whole-draft',
    'verify sym:ns.behind 2026-01-01-fx-doc@dep=1.0.0',
    'unit sym:ns.two src/c.lua:5-9 stale (time) evidence:whole-draft',
  ].join('\n') + '\n');
  const rec = submitGateReply((...args) => codeCli(root, ...args), 'src/c.lua', { changed: false });
  assert.equal(rec.code, 0, rec.err);
  const ledger = JSON.parse(readFileSync(join(root, LEDGER_FILENAME), 'utf8').trim());
  assert.deepEqual(Object.keys(ledger.units), ['sym:ns.behind', 'sym:ns.two']);
  const status = runCli(root, '/nonexistent-env-vault', 'gate', 'status', 'src/c.lua', '--check');
  assert.equal(status.code, 1, status.err);
  assert.match(status.out, /dep 1\.0\.0 -> 1\.2\.3/);
  const j = JSON.parse(codeCli(root, 'evidence', 'src/c.lua', '--json').out);
  assert.deepEqual(j.units.map((u) => u.unit), ['sym:ns.behind', 'sym:ns.two']);
});

// Absent state (spec 15 D7): one argument is today's { all }; a .lua file in a repo without a code
// block is one unit; evidence --changed on a markdown draft is today's output with no unit line.
test('unitHashes and gate evidence without a code block are today\'s', () => {
  assert.deepEqual(teachGate.unitHashes(Buffer.from(LUA_A)), { all: createHash('sha256').update(LUA_A).digest('hex') });
  const { root } = codeRepo({ code: false });
  assert.deepEqual(teachGate.changedUnits(root, join(root, 'src', 'a.lua')), ['all']);
  assert.equal(teachGate.codeLang(root, join(root, 'src', 'a.lua')), null);
  writeFileSync(join(root, 'docs', 'reply.md'), 'See 2026-01-01-fx-experiment and https://nowhere.example/x.\n');
  const r = codeCli(root, 'evidence', 'docs/reply.md', '--changed');
  assert.equal(listed(r.out), '2026-01-01-fx-experiment [experiment, active]\nuncovered: https://nowhere.example/x\nchanged units: all\n');
  assert.match(r.out, /^unit all u1 evidence:whole-draft$/m);
});

test('a row carries the reviewer hash; a row from another reviewer counts for nothing; a row without the field keeps standing (spec 18 D3)', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const file = join(root, 'docs', 'reply.md');
  writeFileSync(file, 'hello\n\n## One\n\ntext\n');
  const row = claimsFixture(teachGate, root, file, 'PASS');
  assert.equal(row.reviewer, contentHash(readFileSync(join(REPO_ROOT, 'agents', 'claims-reviewer.md'))));
  assert.equal(reviewerHash(), row.reviewer);
  assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
  const ledger = join(root, LEDGER_FILENAME);
  writeFileSync(ledger, JSON.stringify({ ...row, reviewer: 'f'.repeat(64) }) + '\n');
  const s = teachGate.gateStatus(root, file);
  assert.equal(s.verdict, null);
  assert.equal(s.reviewerChanged, true);
  assert.deepEqual(teachGate.changedUnits(root, file), ['sec:preamble', 'sec:one'], 'its units cover nothing');
  const r = gateCli(root, vault, 'status', 'docs/reply.md');
  assert.ok(r.out.startsWith('docs/reply.md: none (reviewer changed) @ '), r.out);
  const { reviewer, format, covers, ...old } = row;
  writeFileSync(ledger, JSON.stringify(old) + '\n');
  const t = teachGate.gateStatus(root, file);
  assert.equal(t.verdict, 'PASS');
  assert.ok(!('reviewerChanged' in t));
});

// ---- image units (issue 58) ----
const PNG_A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const PNG_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]);
const RED_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const BLUE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC', 'base64');
function imageRepo({ alt = 'a terminal', cap = 'Figure caption', example = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rv-gate-img-'));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'vault' }) + '\n');
  mkdirSync(join(root, 'ws', 'lessons'), { recursive: true });
  mkdirSync(join(root, 'ws', 'assets'));
  writeFileSync(join(root, 'ws', 'MISSION.md'), '# m\n');
  writeFileSync(join(root, 'ws', 'assets', 'shot.png'), PNG_A);
  const fig = `<figure><img src="../assets/shot.png" alt="${alt}"><figcaption>${cap}</figcaption></figure>`;
  const page = join(root, 'ws', 'lessons', '0001-x.html');
  const write = (o = {}) => writeFileSync(page, `<!doctype html><html><body data-lesson="0001-x">
<section data-block="mission"><p>m</p></section>
<section data-block="fact"><p>one <a data-cite="a">a</a></p>${example ? '' : fig}<p>two <a data-cite="b">b</a></p></section>
<section data-block="example"><p>e</p>${example ? fig : ''}</section>
</body></html>`.replace(/alt="[^"]*"/, `alt="${o.alt ?? alt}"`).replace(/<figcaption>[^<]*/, `<figcaption>${o.cap ?? cap}`));
  write();
  return { root, page, write, png: join(root, 'ws', 'assets', 'shot.png') };
}

test('an image in reference keeps its claims unit hash', (t) => {
  const root = tmpVault('rv-reference-image-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = { gates: { globs: ['site/*.html'] } };
  for (const dir of ['assets', 'reference', 'site']) mkdirSync(join(root, dir));
  writeFileSync(join(root, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(root, 'assets', 'a.js'), 'void 0;\n');
  writeFileSync(join(root, 'reference', 'shot.png'), PNG_A);
  const page = join(root, 'site', 'page.html');
  const html = '<section data-block="note">The plot</section><img src="../reference/shot.png"><script src="../assets/a.js"></script>';
  writeFileSync(page, html);
  assert.deepEqual(teachGate.gatedFiles(root, join(root, 'vault'), cfg), [page]);
  assert.equal(teachGate.unitHashes(html, null, page)['img:../reference/shot.png'],
    '7f343fd2db21fd2c4009edcf1f4abe1498eb6c3f764fb12bd852f31ca10ec8e2');
});

test('image bytes reopen only img; caption and alt between fact paragraphs also reopen rest', () => {
  const { root, page, write, png } = imageRepo();
  assert.deepEqual(Object.keys(teachGate.unitHashes(readFileSync(page), null, page)).sort(), ['example', 'fact:0', 'fact:1', 'img:../assets/shot.png', 'mission', 'rest']);
  claimsFixture(teachGate, root, page, 'PASS');
  assert.deepEqual(teachGate.changedUnits(root, page), []);
  writeFileSync(png, PNG_B);
  assert.deepEqual(teachGate.changedUnits(root, page), ['img:../assets/shot.png']);
  writeFileSync(png, PNG_A);
  write({ cap: 'A new caption' });
  assert.deepEqual(teachGate.changedUnits(root, page), ['rest', 'img:../assets/shot.png']);
  write({ alt: 'a different alt' });
  assert.deepEqual(teachGate.changedUnits(root, page), ['rest', 'img:../assets/shot.png']);
});

test('a figure inside an example block reopens that block as well as its img: unit; an <img> with no <figure> hashes its own tag', () => {
  const { root, page, write } = imageRepo({ example: true });
  claimsFixture(teachGate, root, page, 'PASS');
  write({ cap: 'Changed' });
  assert.deepEqual(teachGate.changedUnits(root, page).sort(), ['example', 'img:../assets/shot.png']);
  const html = readFileSync(page, 'utf8').replace(/<figure>|<\/figure>|<figcaption>[^<]*<\/figcaption>/g, '');
  writeFileSync(page, html);
  const before = teachGate.unitHashes(html, null, page)['img:../assets/shot.png'];
  writeFileSync(page, html.replace('alt="a terminal"', 'alt="b"'));
  assert.notEqual(teachGate.unitHashes(readFileSync(page), null, page)['img:../assets/shot.png'], before);
});

test('a missing image file is still an img: unit and changes when the file appears', () => {
  const { root, page, png } = imageRepo();
  rmSync(png);
  claimsFixture(teachGate, root, page, 'PASS');
  assert.ok('img:../assets/shot.png' in teachGate.unitHashes(readFileSync(page), null, page));
  writeFileSync(png, PNG_A);
  assert.deepEqual(teachGate.changedUnits(root, page), ['img:../assets/shot.png']);
});

test('gate evidence prints one image: line with the workspace-relative path and the file sha256, and none for a lesson without an image', () => {
  const { root, page } = imageRepo();
  const vault = fixtureVault();
  const r = gateCli(root, vault, 'evidence', 'ws/lessons/0001-x.html', '--changed');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`^image: assets/shot\\.png sha256:${contentHash(PNG_A)}$`, 'm'));
  assert.match(r.out, /^changed units: .*img:\.\.\/assets\/shot\.png/m);
  writeFileSync(page, '<section data-block="mission"><p>m</p></section>');
  assert.doesNotMatch(gateCli(root, vault, 'evidence', 'ws/lessons/0001-x.html').out, /^image:/m);
});

function lessonWithHiddenSrc(t) {
  const { root, page } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  writeFileSync(page, '<section data-block="mission"><img src="../assets/ab\u200bc.png"></section>');
  return { root, vault, file: 'ws/lessons/0001-x.html' };
}

function lessonWithHiddenBlock(t) {
  const { root, page } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  writeFileSync(page, '<section data-block="top\u200bic">One.</section>');
  return { root, vault, file: 'ws/lessons/0001-x.html' };
}

for (const verdict of ['PASS', 'MERIT']) {
  test(`gate record refuses ${verdict} for a changed lesson block with a marked name`, (t) => {
    const { root, vault, file } = lessonWithHiddenBlock(t);
    const result = verdict === 'PASS' ? reviewCli(root, vault, file) : manualCli(root, vault, file, 'Decision', 'ws');
    assert.deepEqual([result.code, result.out, result.err, existsSync(join(root, LEDGER_FILENAME))], [1, '',
      'gate: ws/lessons/0001-x.html: has a changed unit whose name cannot be printed as it is ("topic" [name screened]); give it a plain name; nothing recorded\n',
      false]);
  });
}

test('gate record screens the lesson filename when refusing a changed marked unit', (t) => {
  const { root } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  const file = 'ws/lessons/0001-\u200bx.html';
  writeFileSync(join(root, file), '<section data-block="top\u200bic">One.</section>');
  const result = reviewCli(root, vault, file);
  assert.deepEqual([result.code, result.err, existsSync(join(root, LEDGER_FILENAME))], [1,
    'gate: "ws/lessons/0001-x.html" [name screened]: has a changed unit whose name cannot be printed as it is ("topic" [name screened]); give it a plain name; nothing recorded\n',
    false]);
});

test('gate record accepts PASS when only a plain-named lesson unit changed', (t) => {
  const { root, page } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  const file = 'ws/lessons/0001-x.html';
  const before = '<section data-block="top\u200bic">One.</section><section data-block="plain">Two.</section>';
  writeFileSync(page, before);
  // Seed an older passing row with the hashes of the marked block, plain block and rest, in that order.
  appendFileSync(join(root, LEDGER_FILENAME), JSON.stringify({ event: 'claims', file, verdict: 'PASS', units: [
    '70277bfc409b502132d7a48b2a3b386294264b31f7bf024a5fb0cafabb8ac122',
    '1eb32d1ee4458814f94f8b92d1bd3e06e16dca6fab43d53f700840321f27fdf4',
    'c656f13213e1764eeafc60aeaa35437f8b71fc8ec46f9e5ae53766122cd98255',
  ] }) + '\n');
  writeFileSync(page, before.replace('Two.', 'Edited two.'));
  const changed = gateCli(root, vault, 'changed', file);
  assert.deepEqual([changed.code, changed.out], [1, 'changed units: plain\n'], changed.err);
  const recorded = reviewCli(root, vault, file);
  assert.equal(recorded.code, 0, recorded.err);
  assert.equal(recorded.out.split('\n')[0] + '\n', 'recorded claims PASS for ws/lessons/0001-x.html @ 87fe244f76fe\n');
  const status = gateCli(root, vault, 'status', file, '--check');
  assert.equal(status.code, 0, status.err);
});

test('gate record writes FAIL-as-sent for a changed lesson block with a marked name', (t) => {
  const { root, vault, file } = lessonWithHiddenBlock(t);
  const result = reviewCli(root, vault, file, { reject: true });
  assert.deepEqual([result.code, result.out.split('\n')[0] + '\n', result.err], [0,
    'recorded claims FAIL-as-sent for ws/lessons/0001-x.html @ 1c2f1439a915\n', '']);
  assert.deepEqual(ledgerRows(root).map((row) => [row.verdict, row.file]), [['FAIL-as-sent', 'ws/lessons/0001-x.html']]);
});



test('gate evidence --changed screens a lesson image unit in text and preserves it in JSON', (t) => {
  const { root, vault, file } = lessonWithHiddenSrc(t);
  const result = gateCli(root, vault, 'evidence', file, '--changed');
  const json = gateCli(root, vault, 'evidence', file, '--changed', '--json');
  assert.equal(result.code, 0, result.err);
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(JSON.parse(json.out).changed, ['mission', 'rest', 'img:../assets/ab\u200bc.png']);
  assert.equal(listed(result.out), 'changed units: mission, rest, "img:../assets/abc.png" [name screened]\n' +
    'unit "img:../assets/abc.png" [name screened] evidence:whole-draft\n');
});

test('gate evidence --changed lists a screened lesson block and a literal marker name distinctly', (t) => {
  const { root, page } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  const before = '<section data-block="topic\u200b">One.</section><section data-block="topic [name screened]">Two.</section>';
  // Simulate an older passing row covering rest by hash.
  appendFileSync(join(root, LEDGER_FILENAME), JSON.stringify({ event: 'claims', file: 'ws/lessons/0001-x.html', verdict: 'PASS',
    units: ['e01139bef97a0a75a2c2ca97f319f12227b4da2aba20b59649983b945ae7946c'] }) + '\n');
  writeFileSync(page, before.replace('One.', 'Edited one.').replace('Two.', 'Edited two.'));
  const result = gateCli(root, vault, 'evidence', 'ws/lessons/0001-x.html', '--changed');
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out.split('\n').find(line => line.startsWith('changed units: ')),
    'changed units: "topic" [name screened], "topic [name screened]" [name screened]');
});

test('gate changed screens the changed lesson image unit', (t) => {
  const { root, vault, file } = lessonWithHiddenSrc(t);
  const result = gateCli(root, vault, 'changed', file);
  assert.deepEqual([result.code, result.out], [1, 'changed units: mission, rest, "img:../assets/abc.png" [name screened]\n'], result.err);
});

test('gate status screens the changed lesson image unit', (t) => {
  const { root, vault, file } = lessonWithHiddenSrc(t);
  const result = gateCli(root, vault, 'status', file, '--check');
  assert.deepEqual([result.code, result.out], [1, 'ws/lessons/0001-x.html: none @ 760d1a2575c3 (changed units: mission, rest, "img:../assets/abc.png" [name screened])\n'], result.err);
});

test('gate evidence --changed screens the file key on a unit range line', (t) => {
  const root = realpathSync(tmpVault('rv-gate-key-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  const file = 'a\u200bb.md';
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"vault"}\n');
  writeFileSync(join(root, file), '# Claim\n');
  const result = gateCli(root, vault, 'evidence', file, '--changed');
  assert.equal(result.code, 0, result.err);
  assert.equal(listed(result.out), 'changed units: sec:claim\nunit sec:claim "ab.md" [name screened]:1-1 prose evidence:none\n');
});

test('gate evidence --changed screens a code symbol on its unit range line', (t) => {
  const { root, vault, cfg } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cfg.code.languages['.lua'] = { comment: '^\\s*--(.*)', decl: '^local function ([^(]+)\\(' };
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg));
  writeFileSync(join(root, 'src/a.lua'), '-- 2026-01-01-fx-doc\nlocal function f\u200bg()\nend\n');
  const result = gateCli(root, vault, 'evidence', 'src/a.lua', '--changed');
  assert.equal(result.code, 0, result.err);
  assert.equal(listed(result.out), '2026-01-01-fx-doc [source, active]\nchanged units: "sym:fg" [name screened]\nunit "sym:fg" [name screened] src/a.lua:1-3 ok evidence:whole-draft\n');
  const json = gateCli(root, vault, 'evidence', 'src/a.lua', '--changed', '--json');
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(JSON.parse(json.out).units.map(({ unit }) => unit), ['sym:f\u200bg']);
});

test('gate evidence --changed does not carry a multiline captured value into a code unit status', (t) => {
  const { root, vault, cfg } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cfg.code.versions.dep.pattern = '^dep \\[([\\s\\S]+)\\]';
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg));
  writeFileSync(join(root, 'deps.txt'), 'dep [1.2.3\nunit sym:forged src/a.lua:99-99 ok\n2.0.0]\n');
  writeFileSync(join(root, 'src/a.lua'), '-- per 2026-01-01-fx-doc@dep=1.0.0\nlocal function f()\nend\n');
  const result = gateCli(root, vault, 'evidence', 'src/a.lua', '--changed');
  assert.equal(result.code, 0, result.err);
  assert.doesNotMatch(result.out, /^unit sym:forged src\/a\.lua:99-99 ok/m);
  assert.deepEqual(result.out.split('\n').filter((line) => line.startsWith('unit ')), [
    'unit sym:f src/a.lua:1-3 stale (dep 1.0.0 -> (hidden: not a version)) u1 evidence:whole-draft',
  ]);
  const json = gateCli(root, vault, 'evidence', 'src/a.lua', '--changed', '--json');
  assert.equal(json.code, 0, json.err);
  assert.equal(JSON.parse(json.out).units.find(({ unit }) => unit === 'sym:f').status,
    'stale (dep 1.0.0 -> (hidden: not a version))');
});

test('renderChangedUnits prints a code unit status whole beyond the default screen limit', (t) => {
  const { root } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const status = `stale (dep 1.0.0 -> ${'0123456789'.repeat(32)})`;
  const units = [{ unit: 'sym:f', start: 3, end: 6, status }];
  assert.equal(teachGate.renderChangedUnits(root, join(root, 'src/a.lua'), ['sym:f'], units),
    'changed units: sym:f\nunit sym:f src/a.lua:3-6 stale (dep 1.0.0 -> ' +
    '01234567890123456789012345678901234567890123456789012345678901234567890123456789' +
    '01234567890123456789012345678901234567890123456789012345678901234567890123456789' +
    '01234567890123456789012345678901234567890123456789012345678901234567890123456789' +
    '01234567890123456789012345678901234567890123456789012345678901234567890123456789)\n');
});

test('gate status screens its printed file key', (t) => {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = 'docs/a\u200bb.md';
  writeFileSync(join(root, file), '# Claim\n');
  const result = gateCli(root, vault, 'status', file, '--check');
  assert.deepEqual([result.code, result.out], [1, '"docs/ab.md" [name screened]: none @ 0eee241f2891 (changed units: sec:claim)\n'], result.err);
});

test('gate record screens its printed file key and stores the original in the ledger', (t) => {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = 'docs/a  b\u200b.md';
  writeFileSync(join(root, file), '# Claim\n');
  const result = reviewCli(root, vault, file);
  assert.equal(result.code, 0, result.err);
  assert.equal(ledgerRows(root)[0].file, 'docs/a  b\u200b.md');
  assert.equal(result.out.split('\n')[0] + '\n', 'recorded claims PASS for "docs/a b.md" [name screened] @ 0eee241f2891\n');
});

test('gate record screens the user path on a draft-changed refusal', (t) => {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = 'docs/a\u200bb.md';
  writeFileSync(join(root, file), '# Claim\n');
  const result = reviewCli(root, vault, `./${file}`, { expect: '0'.repeat(64) });
  assert.deepEqual([result.code, result.out], [1, '']);
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false);
  assert.match(result.err,
    /^gate: "docs\/ab\.md" \[name screened\]: --expect.*review hash 000000000000, now [0-9a-f]{64}\); nothing recorded\n$/);
});

test('gate screens the user path on an unbound-draft refusal', (t) => {
  const root = realpathSync(tmpVault('rv-gate-unbound-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  writeFileSync(join(root, 'ab\u200b.md'), '# Claim\n');
  const result = reviewCli(root, vault, './ab\u200b.md');
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false);
  assert.equal(existsSync(join(vault, LEDGER_FILENAME)), false);
  assert.deepEqual([result.code, result.out, result.err],
    [2, '', 'gate: "./ab.md" [name screened] is not inside a repo bound with .research-vault.json\n']);
});

test('gate evidence screens the printed packet directory', (t) => {
  const fixture = codeRepo({ code: false });
  const root = realpathSync(fixture.root), vault = join(root, 'research');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const body = '# Packet source\n\n' + 'A stored page sentence.\n'.repeat(400);
  const bodyHash = createHash('sha256').update(body).digest('hex').slice(0, 8);
  put(vault, 'source', '2026-01-01-packet', {
    source_type: 'article', source_url: 'https://example.org/packet',
    verifications: [{ date: '2026-01-01', by_type: 'human', by_id: '', method: 'quote-matched', result: 'confirmed', notes: `00000000 L10@${bodyHash} run-abc123: A stored page sentence.` }],
  }, body);
  writeFileSync(join(root, 'docs/d.md'), 'See 2026-01-01-packet.\n');
  const packet = 'a\u200bb';
  const result = gateCli(root, vault, 'evidence', 'docs/d.md', '--packet', packet, '--run', 'run-abc123');
  assert.equal(result.code, 0, result.err);
  assert.ok(existsSync(join(root, packet, 'sources/2026-01-01-packet.md')));
  assert.equal(listed(result.out), `2026-01-01-packet [source, active]\npacket: "${join(root, 'ab').replace(/[\\"]/g, '\\$&')}" [name screened] (1 of 1 entries cut to the lines around this run's quotes; a round on it can fail the draft and cannot pass it)\n`);
});

test('gate evidence screens a packet refusal message without adding a name marker', (t) => {
  const fixture = codeRepo({ code: false });
  const root = realpathSync(fixture.root), vault = join(root, 'research');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packet = join(root, 'a\u200bb');
  mkdirSync(packet);
  writeFileSync(join(packet, 'keep'), 'Original.\n');
  const result = gateCli(root, vault, 'evidence', 'docs/d.md', '--packet', packet, '--run', 'run-abc123');
  assert.deepEqual(readdirSync(packet), ['keep']);
  assert.equal(readFileSync(join(packet, 'keep'), 'utf8'), 'Original.\n');
  assert.deepEqual([result.code, result.out, result.err], [1, '', `gate: --packet: ${join(root, 'ab')} is not empty\n`]);
});

test('gate evidence prints a packet refusal message whole beyond the default screen limit', (t) => {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const packet = join(root, 'packet');
  const run = 'run-' + '0123456789'.repeat(32);
  const result = gateCli(root, vault, 'evidence', 'docs/d.md', '--packet', packet, '--run', run);
  assert.equal(existsSync(packet), false);
  assert.deepEqual([result.code, result.out, result.err], [1, '',
    'gate: no packet: no listed source holds a quote row of run-' +
    '01234567890123456789012345678901234567890123456789012345678901234567890123456789' +
    '01234567890123456789012345678901234567890123456789012345678901234567890123456789' +
    '01234567890123456789012345678901234567890123456789012345678901234567890123456789' +
    '01234567890123456789012345678901234567890123456789012345678901234567890123456789' +
    ' on a text over 8000 bytes, so there is nothing to cut\n']);
});

test('CLI gate evidence omits an image whose filename has an encoded line feed', (t) => {
  const { root, page } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  writeFileSync(join(root, 'ws', 'assets', 'a\nb.png'), PNG_A);
  writeFileSync(page, '<section data-block="mission"><img src="../assets/a%0Ab.png"></section>');
  const r = gateCli(root, vault, 'evidence', 'ws/lessons/0001-x.html');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /review hash: [a-f0-9]{64}\n$/);
});

test('CLI gate evidence keeps the review hash and omits the image line when screening would name another file', (t) => {
  const { root, page } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  writeFileSync(join(root, 'ws', 'assets', 'a  b.png'), RED_PNG);
  writeFileSync(join(root, 'ws', 'assets', 'a b.png'), BLUE_PNG);
  writeFileSync(page, '<section data-block="mission"><img src="../assets/a%20%20b.png"></section>');
  const r = gateCli(root, vault, 'evidence', 'ws/lessons/0001-x.html');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /review hash: [a-f0-9]{64}\n$/);
});

test('renderEvidence lists an unchanged image path beyond the default screen limit', (t) => {
  const { root, page } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  const dir = `assets/${'a'.repeat(100)}/${'b'.repeat(100)}/${'c'.repeat(100)}`;
  const path = `${dir}/shot.png`;
  mkdirSync(join(root, 'ws', dir), { recursive: true });
  writeFileSync(join(root, 'ws', path), RED_PNG);
  writeFileSync(page, `<section data-block="mission"><img src="../${path}"></section>`);
  assert.equal(renderEvidence(teachGate.evidenceFor(page, vault)), `image: ${path} sha256:b1ff9c8ea3a780bad09b346c423d2d0e46815926879b18e841d928376a946640\n`);
});

test('a reference page shares the path: its images are img: units too', () => {
  const { root } = imageRepo();
  mkdirSync(join(root, 'ws', 'reference'));
  const ref = join(root, 'ws', 'reference', 'r.html');
  writeFileSync(ref, '<div data-block="note"><figure><img src="../assets/shot.png" alt="t"><figcaption>c</figcaption></figure></div>');
  assert.deepEqual(Object.keys(teachGate.unitHashes(readFileSync(ref), null, ref)), ['note', 'rest', 'img:../assets/shot.png']);
});

test('a lesson with no image has the units and hashes it had before image units', () => {
  const f = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'teach', 'lessons', '0001-good.html');
  const u = teachGate.unitHashes(readFileSync(f), null, f);
  // Persisted ledger compatibility; regenerate: node /tmp/rv-unit-pins.mjs (script above the spec 13 test).
  assert.equal(u.mission, '1e495a726619cc2b3d278a380870119ef5c906d411b8aa374c949af8c4093b9d');
  assert.equal(u['fact:0'], 'ad47b501da76642ec606c953af1346f5bff9952302b527710a56a33a5d2de653');
  assert.equal(u.step, 'ac86fe13d81803cbc782f402f66bffc4dba25a91e1d21505b1c0a61c38dcff30');
  assert.ok(!Object.keys(teachGate.unitHashes(readFileSync(f), null, f)).some((k) => k.startsWith('img:')));
});

test('an <img> named in prose with no src is no unit', () => {
  const html = '<section data-block="mission"><p>Use an <img> with a <figcaption>.</p></section>';
  assert.deepEqual(Object.keys(teachGate.unitHashes(html, null, join(tmpdir(), 'ws', 'lessons', 'x.html'))), ['mission', 'rest']);
});

test('gate status, gate staged and the stop hook see an image that changed or vanished, and a draft with no image keeps its exact-bytes verdict', () => {
  const { root, page, png } = imageRepo();
  const vault = fixtureVault();
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { env: testEnv(), encoding: 'utf8' });
  git('init', '-q');
  reviewCli(root, vault, 'ws/lessons/0001-x.html');
  git('add', 'ws/lessons/0001-x.html', 'ws/assets/shot.png');
  assert.equal(gateCli(root, vault, 'status', 'ws/lessons/0001-x.html', '--check').code, 0);
  assert.match(gateCli(root, vault, 'status', 'ws/lessons/0001-x.html').out, /: PASS @ /);
  writeFileSync(png, PNG_B);
  const s = gateCli(root, vault, 'status', 'ws/lessons/0001-x.html', '--check');
  assert.equal(s.code, 1);
  assert.match(s.out, /\(changed units: img:\.\.\/assets\/shot\.png\)/);
  git('add', 'ws/assets/shot.png');
  const st = gateCli(root, vault, 'staged', '--check');
  assert.equal(st.code, 1);
  assert.equal(st.out, 'ws/lessons/0001-x.html: none\n');
  writeFileSync(png, PNG_A);
  git('add', 'ws/assets/shot.png');
  assert.equal(gateCli(root, vault, 'staged', '--check').code, 0);
  rmSync(png);
  const d = gateCli(root, vault, 'status', 'ws/lessons/0001-x.html', '--check');
  assert.equal(d.code, 1);
  assert.match(d.out, /changed units: img:\.\.\/assets\/shot\.png/);
  writeFileSync(png, PNG_A);
  // Only the image is staged (the page is committed unchanged): the page is still looked at.
  git('reset', '-q');
  git('-c', 'user.email=a@b', '-c', 'user.name=t', 'add', '-A');
  git('-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'c');
  writeFileSync(png, PNG_B);
  git('add', 'ws/assets/shot.png');
  const only = gateCli(root, vault, 'staged', '--check');
  assert.equal(only.code, 1, only.out);
  assert.equal(only.out, 'ws/lessons/0001-x.html: none\n');
  // The stop hook: the page is old, only the image is newer than since.
  const old = new Date(Date.now() - 3600000);
  utimesSync(page, old, old);
  rmSync(join(root, '.git'), { recursive: true });
  assert.deepEqual(missingGates(root, vault, {}, Date.now() - 60000).map((m) => m.file), ['ws/lessons/0001-x.html']);
});

test('an <img> pointing at another lesson or a .txt file is no image: no image: line, no throw, a unit hashed as a missing file; a real image prints its own sha256', () => {
  const { root, page, write } = imageRepo();
  const vault = fixtureVault();
  writeFileSync(join(root, 'ws', 'lessons', '0002-y.html'), '<section data-block="mission"><p>other</p></section>');
  writeFileSync(join(root, 'ws', 'assets', 'notes.txt'), 'text');
  writeFileSync(join(root, 'ws', 'assets', 'a b.png'), PNG_B);
  const html = (src) => `<section data-block="fact"><p>x</p><figure><img src="${src}" alt="a"><figcaption>c</figcaption></figure></section>`;
  for (const src of ['0002-y.html', '../assets/notes.txt']) {
    writeFileSync(page, html(src));
    const r = gateCli(root, vault, 'evidence', 'ws/lessons/0001-x.html', '--changed');
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.out, /^image:/m);
    assert.ok(`img:${src}` in teachGate.unitHashes(readFileSync(page), null, page));
    assert.equal(reviewCli(root, vault, 'ws/lessons/0001-x.html').code, 0);
  }
  writeFileSync(page, html('../assets/a%20b.png'));
  assert.match(gateCli(root, vault, 'evidence', 'ws/lessons/0001-x.html').out, new RegExp(`^image: assets/a b\\.png sha256:${contentHash(PNG_B)}$`, 'm'));
});

test('a caption or alt change reopens the figure\'s block or fact paragraph too, a bytes-only change reopens only the img: unit', () => {
  const lesson = (cap, where) => {
    const fig = `<figure><img src="../assets/shot.png" alt="a"><figcaption>${cap}</figcaption></figure>`;
    return `<section data-block="fact"><p>one ${where === 'fact' ? fig : ''}</p><p>two</p></section><section data-block="example"><p>e</p>${where === 'example' ? fig : ''}</section>`;
  };
  for (const [where, unit] of [['fact', 'fact:0'], ['example', 'example']]) {
    const { root, page, png } = imageRepo();
    writeFileSync(page, lesson('c', where));
    claimsFixture(teachGate, root, page, 'PASS');
    writeFileSync(page, lesson('d', where));
    assert.deepEqual(teachGate.changedUnits(root, page).sort(), [unit, 'img:../assets/shot.png'].sort(), where);
    writeFileSync(page, lesson('c', where));
    writeFileSync(png, PNG_B);
    assert.deepEqual(teachGate.changedUnits(root, page), ['img:../assets/shot.png'], where);
  }
});

test('referencedImages lists an image by existence without reading it, and no image for a page it cannot read', (t) => {
  const { root, page, png } = imageRepo();
  chmodSync(png, 0o000);
  t.after(() => { chmodSync(png, 0o644); chmodSync(page, 0o644); });
  assert.deepEqual(teachGate.referencedImages(page), [png]);
  chmodSync(page, 0o000);
  assert.deepEqual(teachGate.referencedImages(page), []);
});

test('an unreadable gated page that is not staged does not stop gate staged, and a staged deletion of its image alone selects nothing', (t) => {
  const { root, page, png } = imageRepo();
  const vault = fixtureVault();
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { env: testEnv(), encoding: 'utf8' });
  git('init', '-q');
  reviewCli(root, vault, 'ws/lessons/0001-x.html');
  git('-c', 'user.email=a@b', '-c', 'user.name=t', 'add', '-A');
  git('-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'c');
  git('rm', '-q', 'ws/assets/shot.png');
  assert.equal(teachGate.gateStatus(root, page).verdict, null, 'gate status sees the deletion');
  const d = gateCli(root, vault, 'staged', '--check');
  assert.deepEqual([d.code, d.out], [0, 'staged gated files: none\n']);
  git('reset', '-q');
  writeFileSync(join(root, 'ws', 'lessons', '0002-z.html'), '<section data-block="mission"><p>z</p></section>');
  git('add', 'ws/lessons/0002-z.html');
  t.after(() => chmodSync(page, 0o644));
  chmodSync(page, 0o000);
  const r = gateCli(root, vault, 'staged', '--check');
  assert.equal(r.code, 1, r.err);
  assert.equal(r.out, 'ws/lessons/0002-z.html: none\n');
});

test('a gates.globs HTML page outside a workspace prints its image: path relative to the page\'s grandparent', () => {
  const root = mkdtempSync(join(tmpdir(), 'rv-gate-nows-'));
  const vault = fixtureVault();
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault, gates: { globs: ['pages/*.html'] } }) + '\n');
  mkdirSync(join(root, 'pages'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'assets', 's.png'), PNG_A);
  writeFileSync(join(root, 'pages', 'p.html'), '<section data-block="note"><figure><img src="../assets/s.png" alt="a"><figcaption>c</figcaption></figure></section>');
  assert.match(gateCli(root, vault, 'evidence', 'pages/p.html').out, /^image: assets\/s\.png sha256:/m);
});

test('an image the gate cannot read is a missing image: status names its img: unit, nothing throws, no image: line, and the verdict counts again once it is readable', (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores mode bits');
  const { root, page, png } = imageRepo();
  const vault = fixtureVault();
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { env: testEnv(), encoding: 'utf8' });
  t.after(() => chmodSync(png, 0o644));
  git('init', '-q');
  reviewCli(root, vault, 'ws/lessons/0001-x.html');
  chmodSync(png, 0o000);
  const s = gateCli(root, vault, 'status', 'ws/lessons/0001-x.html', '--check');
  assert.equal(s.code, 1, s.err);
  assert.match(s.out, /changed units: img:\.\.\/assets\/shot\.png/);
  const c = gateCli(root, vault, 'changed', 'ws/lessons/0001-x.html');
  assert.equal(c.code, 1, c.err);
  const e = gateCli(root, vault, 'evidence', 'ws/lessons/0001-x.html', '--changed');
  assert.equal(e.code, 0, e.err);
  assert.doesNotMatch(e.out, /^image:/m);
  git('add', 'ws/lessons/0001-x.html');
  const st = gateCli(root, vault, 'staged', '--check');
  assert.deepEqual([st.code, st.out], [1, 'ws/lessons/0001-x.html: none (ws/assets/shot.png: staged and working copies differ)\n']);
  chmodSync(png, 0o644);
  assert.equal(gateCli(root, vault, 'status', 'ws/lessons/0001-x.html', '--check').code, 0);
  chmodSync(png, 0o000);
  utimesSync(page, new Date(Date.now() - 3600000), new Date(Date.now() - 3600000));
  assert.deepEqual(missingGates(root, vault, {}, Date.now() - 60000).map((m) => m.file), ['ws/lessons/0001-x.html']);
});

// A short lesson page: two of its steps have the same heading, one defines a term and one holds a command.
const SHORT_PAGE = '/repo/learn/short/0001-first.html';
const shortStep = (kind, cite, heading, inner) => `<section data-step="${kind}" data-cite="${cite}">\n<h1>${heading}</h1>\n${inner}\n</section>\n`;
const SHORT_STEPS = [
  shortStep('open', '2026-01-01-fx-doc', 'Start here', '<p>One line.</p>'),
  shortStep('idea', '2026-01-01-fx-experiment', '<code>ls -a</code> lists files', '<pre class="run">ls -a\n# not a heading\n</pre><p>It lists.</p>'),
  shortStep('idea', '2026-01-01-fx-snippet', 'A pod holds containers', '<p>A <dfn>pod</dfn> is a group.</p><p>It runs.</p>'),
  shortStep('turn', '2026-01-01-old', 'Your turn', '<p>What now?</p>'),
  shortStep('close', '2026-01-01-fx-doc-nobody', 'Start here', '<p>Done.</p>'),
];
const shortPage = (steps = SHORT_STEPS) => `<!DOCTYPE html>\n<html><head><title>T</title></head><body><main>\n${steps.join('\n')}</main></body></html>\n`;
const SHORT_UNITS = ['sec:start-here', 'sec:ls-a-lists-files', 'sec:a-pod-holds-containers', 'sec:your-turn', 'sec:start-here#', 'rest'];
const reopened = (from, to) => {
  assert.ok(shortPage().includes(from), 'the edit changed nothing');
  const [before, after] = [shortPage(), shortPage().replace(from, to)].map((html) => teachGate.unitHashes(html, null, SHORT_PAGE));
  return Object.keys(after).filter((unit) => before[unit] !== after[unit]);
};

test('a short lesson page is one unit for each step, named by its heading, and one for the rest', () => {
  assert.deepEqual(Object.keys(teachGate.unitHashes(shortPage(), null, SHORT_PAGE)), SHORT_UNITS);
});

test('a short lesson page with a step that has no heading is one unit, also with a command line that starts with #', () => {
  assert.deepEqual(Object.keys(teachGate.unitHashes(shortPage().replace('<h1>Your turn</h1>', ''), null, SHORT_PAGE)), ['all']);
});

test('a changed sentence of a short page reopens its step alone', () => {
  assert.deepEqual(reopened('It lists.', 'It lists them.'), ['sec:ls-a-lists-files']);
});

test('a changed data-cite of a short page reopens its step alone', () => {
  assert.deepEqual(reopened('data-cite="2026-01-01-old"', 'data-cite="2026-01-01-fx-doc"'), ['sec:your-turn']);
});

test('a changed command of a short page reopens its step and the steps after it', () => {
  assert.deepEqual(reopened('ls -a\n', 'ls -l\n'), SHORT_UNITS.slice(1, -1));
});

test('a changed definition in a short page reopens its step and the steps after it', () => {
  assert.deepEqual(reopened('is a group', 'is a set'), SHORT_UNITS.slice(2, -1));
});

test('a changed comment inside a command of a short page reopens the steps after it, as the command it leaves changes', () => {
  const [before, after] = ['a<!--x-->b', 'a        b'].map((command) => teachGate.unitHashes(shortPage().replace('ls -a\n', command), null, SHORT_PAGE));
  assert.notEqual(before['sec:your-turn'], after['sec:your-turn']);
});

test('a definition in a list item that holds a list reopens the steps after it', () => {
  const [before, after] = ['one', 'two'].map((word) => teachGate.unitHashes(shortPage().replace('<p>A <dfn>pod</dfn> is a group.</p>', `<ul><li>Outer<ul><li>x</li><li>A <dfn>pod</dfn> is ${word}.</li></ul></li></ul>`), null, SHORT_PAGE));
  assert.notEqual(before['sec:your-turn'], after['sec:your-turn']);
});

test('two steps of a short page that change places are both reopened', () => {
  const plain = ['One', 'Two', 'Three'].map((name) => shortStep('idea', 'x', name, '<p>t</p>'));
  const [before, after] = [plain, [plain[1], plain[0], plain[2]]].map((steps) => teachGate.unitHashes(shortPage(steps), null, SHORT_PAGE));
  assert.deepEqual(Object.keys(after).filter((unit) => before[unit] !== after[unit]), ['sec:two', 'sec:one']);
});

test('text outside the steps of a short page reopens rest alone', () => {
  assert.deepEqual(reopened('<title>T</title>', '<title>U</title>'), ['rest']);
});

// A bound repo with shortPage() at learn/short/0001-first.html; `edit` replaces text in it.
function shortRepo(t) {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  t.after(() => { for (const dir of [vault, root]) rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(root, 'learn/short'), { recursive: true });
  writeFileSync(join(root, 'learn/MISSION.md'), '# m\n');
  const file = join(root, 'learn/short/0001-first.html');
  writeFileSync(file, shortPage());
  const edit = (from, to) => writeFileSync(file, readFileSync(file, 'utf8').replace(from, to));
  const evidence = () => listed(gateCli(root, vault, 'evidence', file, '--changed').out);
  return { root, vault, file, edit, evidence };
}

test('gate evidence --changed on a short page lists what the changed step cites and the step\'s lines', (t) => {
  const { root, file, edit, evidence } = shortRepo(t);
  claimsFixture(teachGate, root, file, 'PASS');
  edit('It lists.', 'It lists them.');
  assert.equal(evidence(), '2026-01-01-fx-experiment [experiment, active]\nchanged units: sec:ls-a-lists-files\nunit sec:ls-a-lists-files learn/short/0001-first.html:8-13 prose evidence:own\n');
});

test('the changed rest of a short page adds no evidence beside a changed step, and alone lists the whole page\'s', (t) => {
  const { root, file, edit, evidence } = shortRepo(t);
  claimsFixture(teachGate, root, file, 'PASS');
  edit('<title>T</title>', '<title>U</title>');
  assert.deepEqual(evidence().split('\n').filter((line) => /^2026-/.test(line)).length, 5);
  edit('It lists.', 'It lists them.');
  assert.deepEqual(evidence().split('\n').filter((line) => /^2026-/.test(line)), ['2026-01-01-fx-experiment [experiment, active]']);
});

// A row as gate record wrote it while a short page was one unit.
function passedWhole({ root, file }) {
  const hash = contentHash(readFileSync(file));
  writeFileSync(join(root, LEDGER_FILENAME), JSON.stringify({ ts: '2026-01-01T00:00:00Z', event: 'claims', file: 'learn/short/0001-first.html', sha256: hash, verdict: 'PASS', units: { all: hash }, reviewer: reviewerHash() }) + '\n');
}

test('a short page passed as one unit has nothing to review while its bytes are the same', (t) => {
  const repo = shortRepo(t);
  passedWhole(repo);
  assert.equal(teachGate.gateStatus(repo.root, repo.file).verdict, 'PASS');
  assert.deepEqual(teachGate.changedUnits(repo.root, repo.file), []);
});

test('a short page with a data-block passed as one unit has nothing to review while its bytes are the same', (t) => {
  const repo = shortRepo(t);
  writeFileSync(repo.file, '<main data-block="model">List files.</main>');
  passedWhole(repo);
  assert.deepEqual(teachGate.changedUnits(repo.root, repo.file), []);
});

test('a short page of blocks passed with the same bytes is reopened by a changed image', (t) => {
  const { root, file } = shortRepo(t);
  writeFileSync(file, '<p data-block="model"><img src="../assets/a.png" alt="A"></p>');
  claimsFixture(teachGate, root, file, 'PASS');
  mkdirSync(join(root, 'learn/assets'));
  writeFileSync(join(root, 'learn/assets/a.png'), 'png');
  assert.deepEqual(teachGate.changedUnits(root, file), ['img:../assets/a.png']);
});

test('a short page is not passed because its text was once passed as a block of another page', (t) => {
  const { root, file } = shortRepo(t);
  const inner = SHORT_STEPS.join('');
  writeFileSync(file, `<main data-block="example">${inner}</main>`);
  claimsFixture(teachGate, root, file, 'PASS');
  writeFileSync(file, inner);
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
});

test('a short page passed as one unit has no verdict after an edit, and every unit is open', (t) => {
  const repo = shortRepo(t);
  passedWhole(repo);
  repo.edit('It lists.', 'It lists them.');
  assert.equal(teachGate.gateStatus(repo.root, repo.file).verdict, null);
  assert.deepEqual(teachGate.changedUnits(repo.root, repo.file), SHORT_UNITS);
});

test('a short lesson page of a workspace is gated, and its course page is not', () => {
  const { root, vault } = workspaceRepo();
  const without = teachGate.gatedFiles(root, vault, {});
  mkdirSync(join(root, 'learn/k8s/short'));
  const page = join(root, 'learn/k8s/short/0001-first.html');
  writeFileSync(page, 'x');
  writeFileSync(join(root, 'learn/k8s/short/index.html'), 'x');
  assert.deepEqual(teachGate.gatedFiles(root, vault, {}).sort(), [...without, page].sort());
});

test('a workspace README.md is gated: an edit after its verdict shows in gate changed and the Stop hook check; no README adds nothing (issue 66)', () => {
  const { root, vault } = workspaceRepo();
  const without = teachGate.gatedFiles(root, vault, {});
  const readme = join(root, 'learn/k8s/README.md');
  writeFileSync(readme, '# Fx\n\n## Lesson map\n\nOne group.\n');
  assert.deepEqual(teachGate.gatedFiles(root, vault, {}).sort(), [...without, readme].sort());
  for (const f of [...without, readme]) claimsFixture(teachGate, root, f, 'PASS');
  assert.deepEqual(missingGates(root, vault, {}, 0), []);
  appendFileSync(readme, 'Edited.\n');
  assert.deepEqual(teachGate.changedUnits(root, readme), ['sec:lesson-map']);
  assert.deepEqual(missingGates(root, vault, {}, 0).map((m) => m.file), ['learn/k8s/README.md']);
});

// ---- per-unit evidence (claims gate plan, item 2): with --changed, a Markdown draft's list is the changed units' citations ----
const EV_MD = [
  '# Ref', '',
  '## Alpha', '<!-- evidence: 2026-01-01-fx-doc -->', '', 'Alpha text.', '',
  '## Beta', '<!-- evidence: 2026-01-01-fx-experiment -->', '', 'Beta text.', '',
  '| Command | Does |', '|---|---|', '| `init` | Init. |', '| `gate` | Gate, per 2026-01-01-old. |', '',
  '## Gamma', '<!-- evidence: 2026-01-01-fx-doc-nobody -->', '', 'Gamma text.', '', '```md', '<!-- evidence: 2026-01-01-fx-snippet -->', '```', '',
  '## Delta', '', 'Delta text.', '', '| k | v |', '|---|---|', '| x | y |', '',
].join('\n');
const EV_ALL = ['2026-01-01-fx-doc [source, active]', '2026-01-01-fx-doc-nobody [source, active, no-body]', '2026-01-01-fx-experiment [experiment, active]', '2026-01-01-old [note, active, STALE]'];

// A bound repo whose docs/ev.md has a PASS for EV_MD, then holds EV_MD with `from` replaced by `to`.
function evRepo(from, to) {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const file = join(root, 'docs', 'ev.md');
  writeFileSync(file, EV_MD);
  assert.equal(reviewCli(root, vault, 'docs/ev.md').code, 0);
  if (from) writeFileSync(file, EV_MD.replace(from, to));
  const ev = (...a) => { const r = gateCli(root, vault, 'evidence', 'docs/ev.md', ...a); assert.equal(r.code, 0, r.err); return r.out; };
  return { root, ev };
}
const evIds = (out) => out.split('\n').filter((l) => /^\d{4}-/.test(l));

test('gate evidence --changed lists the changed section\'s comment ids and --extra, and no unchanged section\'s ids', () => {
  const { ev } = evRepo('Alpha text.', 'Alpha text, revised.');
  assert.equal(listed(ev('--changed')), '2026-01-01-fx-doc [source, active]\nchanged units: sec:alpha\nunit sec:alpha docs/ev.md:3-6 prose evidence:own\n');
  assert.deepEqual(evIds(ev('--changed', '--extra', '2026-01-01-old')), ['2026-01-01-fx-doc [source, active]', '2026-01-01-old [note, active, STALE]']);
});

test('gate evidence --changed: a changed row lists its own ids; a changed row with none lists its section\'s, from the lines outside rows', () => {
  assert.deepEqual(evIds(evRepo('Gate, per', 'Gate the draft, per').ev('--changed')), ['2026-01-01-old [note, active, STALE]']);
  const out = evRepo('Init.', 'Init a vault.').ev('--changed');
  assert.deepEqual(evIds(out), ['2026-01-01-fx-experiment [experiment, active]']);
  assert.match(out, /^changed units: sec:beta\/init$/m);
});

test('gate evidence --changed lists no entries for uncited units or an empty Markdown worklist', () => {
  assert.deepEqual(evIds(evRepo('Delta text.', 'Delta text, revised.').ev('--changed')), []);
  assert.deepEqual(evIds(evRepo('| x | y |', '| x | z |').ev('--changed')), [], 'a row with no id in a section with none');
  const none = evRepo().ev('--changed');
  assert.deepEqual(evIds(none), []);
  assert.match(none, /^changed units: none$/m);
});

test('gate evidence without --changed lists every citation; --json follows the list; an id in a fenced comment is never listed', () => {
  const { ev } = evRepo('Gamma text.', 'Gamma text, revised.');
  assert.deepEqual(evIds(ev()), EV_ALL);
  assert.deepEqual(evIds(ev('--changed')), ['2026-01-01-fx-doc-nobody [source, active, no-body]']);
  assert.deepEqual(JSON.parse(ev('--changed', '--json')).entries.map((e) => e.id), ['2026-01-01-fx-doc-nobody']);
  assert.deepEqual(JSON.parse(ev('--json')).entries.map((e) => e.id), EV_ALL.map((l) => l.split(' ')[0]));
  assert.doesNotMatch(ev() + ev('--changed'), /fx-snippet/);
});

test('gate evidence leaves the ledger file\'s bytes unchanged', () => {
  const { root, ev } = evRepo('Alpha text.', 'Alpha text, revised.');
  const before = readFileSync(join(root, LEDGER_FILENAME));
  ev(); ev('--changed'); ev('--changed', '--json', '--extra', '2026-01-01-old');
  assert.deepEqual(readFileSync(join(root, LEDGER_FILENAME)), before);
});

// Issue 72 item 12: a file with no verdict counts the ids its changed units cite that this vault does not hold, and names each cause.
test('gate staged and gate status count the cited ids of the changed units that this vault does not hold (issue 72 item 12)', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault, gates: { globs: ['docs/*.md'] } }) + '\n');
  writeFileSync(join(root, 'docs', 'elsewhere.md'), '# Elsewhere\n\n<!-- evidence: 2026-09-09-not-here 2026-09-10-nor-here 2026-01-01-fx-experiment -->\n\nA claim.\n');
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { env: testEnv(), encoding: 'utf8' });
  git('init', '-q');
  git('add', 'docs/reply.md', 'docs/elsewhere.md');
  const st = gateCli(root, vault, 'staged', '--check');
  assert.equal(st.code, 1, st.err);
  assert.equal(st.out, 'docs/elsewhere.md: none (2 cited ids not in this vault)\ndocs/reply.md: none\n');
  assert.ok(gateCli(root, vault, 'status', 'docs/elsewhere.md').out.startsWith('docs/elsewhere.md: none (2 cited ids not in this vault) @ '));
  // A row from another reviewer and the missing ids are both named.
  const row = claimsFixture(teachGate, root, join(root, 'docs', 'elsewhere.md'), 'MERIT');
  writeFileSync(join(root, LEDGER_FILENAME), JSON.stringify({ ...row, reviewer: 'f'.repeat(64) }) + '\n');
  assert.ok(gateCli(root, vault, 'status', 'docs/elsewhere.md').out.startsWith('docs/elsewhere.md: none (reviewer changed; 2 cited ids not in this vault) @ '));
  const recorded = manualCli(root, vault, 'docs/elsewhere.md');
  assert.equal(recorded.code, 0, recorded.err);
  assert.ok(gateCli(root, vault, 'staged').out.startsWith('docs/elsewhere.md: MERIT (manual)\n'));
  // Only the changed unit's ids count: section B cites an id the vault holds, section A one it does not.
  writeFileSync(join(root, 'docs', 'split.md'), '# Split\n\n## A\n\n<!-- evidence: 2026-09-09-not-here -->\n\nOne.\n\n## B\n\n<!-- evidence: 2026-01-01-fx-experiment -->\n\nTwo.\n');
  reviewCli(root, vault, 'docs/split.md');
  writeFileSync(join(root, 'docs', 'split.md'), '# Split\n\n## A\n\n<!-- evidence: 2026-09-09-not-here -->\n\nOne.\n\n## B\n\n<!-- evidence: 2026-01-01-fx-experiment -->\n\nTwo, changed.\n');
  assert.ok(gateCli(root, vault, 'status', 'docs/split.md').out.startsWith('docs/split.md: none @ '));
});

// ---- a checked task's requirements file (issue 79 D9) ----
const TASK_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'teach-task');
const TASK_PAGE = 'ws/lessons/0001-files.html';
function taskRepo(vault = 'vault') {
  const root = mkdtempSync(join(tmpdir(), 'rv-gate-task-'));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault }) + '\n');
  cpSync(TASK_FIXTURE, join(root, 'ws'), { recursive: true });
  return { root, page: join(root, TASK_PAGE), req: join(root, 'ws', 'evidence', '0001', 'requirements.json') };
}
const editRequirements = (req) => writeFileSync(req, readFileSync(req, 'utf8').replace('holds the word hello', 'holds the word goodbye'));

test('editing requirements.json changes only the task unit hash', (t) => {
  const { root, page, req } = taskRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const html = readFileSync(page, 'utf8').replace('data-shape="project"', 'data-shape="task"').replace('data-block="step"', 'data-block="task"');
  const { task: before, ...other } = teachGate.unitHashes(html, null, page);
  editRequirements(req);
  const { task: after, ...otherAfter } = teachGate.unitHashes(html, null, page);
  assert.notEqual(after, before);
  assert.deepEqual(otherAfter, other);
});

test('a claims verdict for a task is stale after its requirements change', (t) => {
  const { root, page, req } = taskRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const html = readFileSync(page, 'utf8').replace('data-shape="project"', 'data-shape="task"').replace('data-block="step"', 'data-block="task"');
  writeFileSync(page, html);
  claimsFixture(teachGate, root, page, 'PASS');
  assert.equal(teachGate.gateStatus(root, page).verdict, 'PASS');
  editRequirements(req);
  assert.equal(teachGate.gateStatus(root, page).verdict, null);
});

test('a checked project keeps the unit hashes from before the task shape', () => {
  const page = join(TASK_FIXTURE, 'lessons/0001-files.html');
  // Recorded with unitHashes on base commit 1f179e1.
  assert.deepEqual(teachGate.unitHashes(readFileSync(page), null, page), {
    mission: '73acde4a392d6309b74573c73cecb1ddc000a23a444ed00c7573435eacfcbae0',
    step: 'aa5cf1b604e007f45211766001f84627cad6f7605842d93f38d414202e0634ff',
    sources: '53a2292e807e0468f8e7b352c6101cbd3c52a7affc03b9b4a80ccceac2117029',
    followup: '60713363e743d60699e5abf54b334c91bb2b58ed7ffa2227bfde71eec06f949e',
    rest: 'f1b20cf909b60c0b11841864d8deeadebb8d94bcab8d9eb269fe32f39e0b9216',
    'script:../assets/quiz.js': 'c88961ca29f62717915122a4abd516711ad16cd1ba0cce1eb03b62409a6d38b7',
  });
});

test('an edit to requirements.json reopens the step unit alone, and gate status --check exits 1', () => {
  const vault = fixtureVault();
  const { root, page, req } = taskRepo(vault);
  assert.equal(reviewCli(root, vault, TASK_PAGE).code, 0);
  acceptFixtureFit(root, page);
  assert.equal(gateCli(root, vault, 'status', TASK_PAGE, '--check').code, 0);
  editRequirements(req);
  assert.equal(gateCli(root, vault, 'changed', TASK_PAGE).out, 'changed units: step\n');
  const s = gateCli(root, vault, 'status', TASK_PAGE, '--check');
  assert.equal(s.code, 1, s.out);
});

test('gate staged --check reports the lesson when only its requirements.json is staged', () => {
  const vault = fixtureVault();
  const { root, req } = taskRepo(vault);
  const git = (...a) => spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=t', ...a], { env: testEnv(), encoding: 'utf8' });
  git('init', '-q');
  reviewCli(root, vault, TASK_PAGE);
  git('add', '-A');
  git('commit', '-qm', 'c');
  editRequirements(req);
  git('add', 'ws/evidence/0001/requirements.json');
  const st = gateCli(root, vault, 'staged', '--check');
  assert.equal(st.code, 1, st.out);
  assert.equal(st.out, `${TASK_PAGE}: none\n`);
});

test('a lesson with no requirements.json hashes its step unit as today', () => {
  const { page, req } = taskRepo();
  const html = readFileSync(page);
  const bare = teachGate.unitHashes(html).step;
  assert.notEqual(teachGate.unitHashes(html, null, page).step, bare);
  rmSync(req);
  assert.equal(teachGate.unitHashes(html, null, page).step, bare);
});

test('a row written before units still gives a checked task\'s exact bytes their verdict', () => {
  const { root, page } = taskRepo();
  // Isolate the legacy step exception from the new script requirement.
  writeFileSync(page, readFileSync(page, 'utf8').replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/gi, ''));
  appendFileSync(join(root, LEDGER_FILENAME), JSON.stringify({ event: 'claims', file: TASK_PAGE, sha256: contentHash(readFileSync(page)), verdict: 'PASS' }) + '\n');
  assert.equal(teachGate.gateStatus(root, page).verdict, 'PASS');
});

test('an edit to the step block\'s text alone reopens the step unit, and gate status --check exits 1', () => {
  const vault = fixtureVault();
  const { root, page } = taskRepo(vault);
  assert.equal(reviewCli(root, vault, TASK_PAGE).code, 0);
  writeFileSync(page, readFileSync(page, 'utf8').replace('Reset the task\'s folder', 'Reset the task folder'));
  assert.equal(gateCli(root, vault, 'changed', TASK_PAGE).out, 'changed units: step\n');
  assert.equal(gateCli(root, vault, 'status', TASK_PAGE, '--check').code, 1);
});

test('taskFile is null for a page outside lessons/ and for a lesson with no four-digit number, beside an existing requirements file', () => {
  const { root, page, req } = taskRepo();
  assert.equal(teachGate.taskFile(page), req);
  for (const rel of ['reference/0001-x.html', 'lessons/files/0001-x.html', 'lessons/x.html']) {
    const f = join(root, 'ws', rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, '<section data-block="step"><p>s</p></section>');
    assert.equal(teachGate.taskFile(f), null, rel);
  }
});

// R-10: literal pages keep the regression independent of the lesson fixtures.
function residualDraft(t, html) {
  const root = tmpVault('rv-rest-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'page.html');
  writeFileSync(file, html);
  claimsFixture(teachGate, root, file, 'PASS');
  return { root, file };
}
const differing = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);

test('R10 text between blocks reopens rest', (t) => {
  const html = '<section data-block="note">one</section><section data-block="sources">two</section>';
  const { root, file } = residualDraft(t, html);
  writeFileSync(file, html.replace('</section>', '</section>added'));
  assert.deepEqual(teachGate.changedUnits(root, file), ['rest']);
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
});
test('R10 fact text outside paragraphs reopens rest', (t) => {
  const html = '<section data-block="fact"><p>one</p><p>two</p></section>';
  const { root, file } = residualDraft(t, html);
  writeFileSync(file, html.replace('</section>', 'added</section>'));
  assert.deepEqual(teachGate.changedUnits(root, file), ['rest']);
});
test('R10 quiz heading reopens rest', (t) => {
  const html = '<section data-block="quiz"><h2>Quiz</h2><script data-quiz>{"items":[{"q":"one"}]}</script></section>';
  const { root, file } = residualDraft(t, html);
  writeFileSync(file, html.replace('Quiz', 'Test'));
  assert.deepEqual(teachGate.changedUnits(root, file), ['rest']);
});
test('R10 fact paragraph edit leaves rest covered', () => {
  const html = '<section data-block="fact"><p>one</p><p>two</p></section>';
  const before = teachGate.unitHashes(html);
  assert.ok(before.rest);
  assert.deepEqual(differing(before, teachGate.unitHashes(html.replace('two', 'three'))), ['fact:1']);
});
test('R10 residual separators distinguish moving text across a span', () => {
  const before = '<section data-block="fact">sentence<p>one</p></section>';
  const after = '<section data-block="fact"><p>one</p>sentence</section>';
  assert.deepEqual(differing(teachGate.unitHashes(before), teachGate.unitHashes(after)), ['rest']);
});
test('R10 repeated blocks have independent collision-free units', (t) => {
  const html = '<div data-block="note">one</div><div data-block="note">two</div><div data-block="note#2">three</div>';
  const { root, file } = residualDraft(t, html);
  const before = teachGate.unitHashes(html);
  assert.deepEqual(Object.keys(before), ['note', 'note#3', 'note#2', 'rest']);
  writeFileSync(file, html.replace('two', 'second'));
  assert.deepEqual(teachGate.changedUnits(root, file), ['note#3']);
  writeFileSync(file, html.replace('one', 'first'));
  assert.deepEqual(teachGate.changedUnits(root, file), ['note']);
  assert.deepEqual(differing(before, teachGate.unitHashes(html.replace('two', 'second'))), ['note#3']);
  assert.deepEqual(differing(before, teachGate.unitHashes(html.replace('one', 'first'))), ['note']);
});
test('R10 byte walk covers every raw position outside canonical quiz JSON', (t) => {
  const json = '{"title":"Quiz","items":[{"q":"one"},{"q":"two"}]}';
  const html = 'before<div data-block="note">ordinary</div>between<section data-block="fact">lead<p>one</p>gap<p>two</p>end</section><section data-block="quiz"><h2>Quiz</h2><script data-quiz>' + json + '</script>tail</section><section data-block="step">do</section><figure><img src="assets/a.svg"><figcaption>caption</figcaption></figure><div data-block="note">repeat</div><script src="assets/a.js"></script>after';
  const { root, file } = residualDraft(t, html);
  writeFileSync(join(root, 'MISSION.md'), '# Mission');
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'assets', 'a.svg'), '<svg/>');
  writeFileSync(join(root, 'assets', 'a.js'), 'script');
  const hashes = (text) => teachGate.unitHashes(text, null, file);
  const before = hashes(html);
  const start = html.indexOf(json), end = start + json.length;
  for (let i = 0; i < html.length; i++) {
    if (i >= start && i < end) continue; // Parsed quiz JSON deliberately ignores insignificant whitespace.
    const edited = html.slice(0, i) + (html[i] === 'x' ? 'y' : 'x') + html.slice(i + 1);
    assert.notDeepEqual(hashes(edited), before, `uncovered position ${i}`);
  }

});
test('R10 local script bytes and deletion reopen its page', (t) => {
  const root = tmpVault('rv-script-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'MISSION.md'), '# Mission');
  const asset = join(root, 'assets', 'a.js');
  writeFileSync(asset, 'one');
  const file = join(root, 'page.html');
  writeFileSync(file, '<div data-block="note">one</div><script src="assets/a.js"></script>');
  claimsFixture(teachGate, root, file, 'PASS');
  writeFileSync(asset, 'two');
  assert.deepEqual(teachGate.changedUnits(root, file), ['script:assets/a.js']);
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
  rmSync(asset);
  assert.deepEqual(teachGate.changedUnits(root, file), ['script:assets/a.js']);
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
});
for (const edited of [false, true]) test(`R10 legacy row ${edited ? 'reopens residual edits' : 'retains exact bytes without scripts'}`, (t) => {
  const html = '<div data-block="note">one</div>';
  const { root, file } = residualDraft(t, html);
  writeFileSync(join(root, LEDGER_FILENAME), JSON.stringify({ event: 'claims', file: 'page.html', verdict: 'PASS', sha256: contentHash(html), units: { note: contentHash('one') } }) + '\n');
  if (edited) writeFileSync(file, html + 'added');
  assert.equal(teachGate.gateStatus(root, file).verdict, edited ? null : 'PASS');
  if (edited) assert.deepEqual(teachGate.changedUnits(root, file), ['rest']);
});

test('R10 shipped exemption and passed old copies survive plugin upgrades', async (t) => {
  const root = tmpVault('rv-shipped-script-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Relocation exercises the existing import.meta.url plugin root; never alter installed assets.
  const plugin = join(root, 'plugin');
  cpSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bin'), join(plugin, 'bin'), { recursive: true });
  cpSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'schema'), join(plugin, 'schema'), { recursive: true });
  mkdirSync(join(plugin, 'agents'));
  cpSync(join(REPO_ROOT, 'agents', 'claims-reviewer.md'), join(plugin, 'agents', 'claims-reviewer.md'));
  const assets = join(plugin, 'skills', 'research-teach', 'assets');
  cpSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'research-teach', 'assets'), assets, { recursive: true });
  writeFileSync(join(plugin, 'package.json'), '{"type":"module"}');
  const { teachGate: relocatedGate } = await import(join(plugin, 'bin', 'lib', 'teach-gate.ts'));
  const ws = join(root, 'workspace');
  mkdirSync(join(ws, 'assets'), { recursive: true });
  writeFileSync(join(ws, 'MISSION.md'), '# Mission');
  const file = join(ws, 'page.html');
  const html = '<div data-block="note">one</div><script src="assets/quiz.js"></script>';
  const shipped = join(assets, 'quiz.js'), local = join(ws, 'assets', 'quiz.js');
  writeFileSync(local, readFileSync(shipped));
  writeFileSync(file, html);
  assert.deepEqual(relocatedGate.changedUnits(ws, file), ['note', 'rest']);
  claimsFixture(relocatedGate, ws, file, 'PASS');
  writeFileSync(shipped, 'upgraded script');
  assert.deepEqual(relocatedGate.changedUnits(ws, file), []);
  writeFileSync(local, 'custom script');
  assert.deepEqual(relocatedGate.changedUnits(ws, file), ['script:assets/quiz.js']);
});

function scriptDraft(t, sources) {
  const { root, file } = residualDraft(t, '<div data-block="note">one</div>' + sources.map((src) => `<script src="${src}"></script>`).join(''));
  writeFileSync(join(root, 'MISSION.md'), '# Mission');
  for (const dir of ['assets', 'brand', 'lessons', 'reference']) mkdirSync(join(root, dir));
  return { root, file };
}

test('R10 excluded script targets have no units and outside edits change nothing', (t) => {
  const outsideDir = tmpVault('rv-outside-script-');
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const outside = join(outsideDir, 'outside.js');
  const { root, file } = scriptDraft(t, ['https://host/a.js', '//host/a.js', 'data:text/javascript,one', `../${outsideDir.split('/').at(-1)}/outside.js`, 'private/a.js', 'assets\\a.js']);
  writeFileSync(outside, 'one');
  t.after(() => rmSync(outside, { force: true }));
  mkdirSync(join(root, 'private'));
  writeFileSync(join(root, 'private/a.js'), 'one');
  const before = teachGate.unitHashes(readFileSync(file), null, file);
  assert.deepEqual(Object.keys(before), ['note', 'rest']);
  writeFileSync(outside, 'two');
  writeFileSync(join(root, 'private/a.js'), 'two');
  assert.deepEqual(teachGate.unitHashes(readFileSync(file), null, file), before);
});

test('R10 brand script edit reopens exactly its unit', (t) => {
  const { root, file } = scriptDraft(t, ['brand/b.js']);
  writeFileSync(join(root, 'brand/b.js'), 'one');
  claimsFixture(teachGate, root, file, 'PASS');
  writeFileSync(join(root, 'brand/b.js'), 'two');
  assert.deepEqual(teachGate.changedUnits(root, file), ['script:brand/b.js']);
});

test('R10 swapped script bytes reopen both path identities', (t) => {
  const { root, file } = scriptDraft(t, ['assets/a.js', 'assets/b.js']);
  writeFileSync(join(root, 'assets/a.js'), 'one');
  writeFileSync(join(root, 'assets/b.js'), 'two');
  claimsFixture(teachGate, root, file, 'PASS');
  writeFileSync(join(root, 'assets/a.js'), 'two');
  writeFileSync(join(root, 'assets/b.js'), 'one');
  assert.deepEqual(teachGate.changedUnits(root, file), ['script:assets/a.js', 'script:assets/b.js']);
});

for (const shipped of [false, true]) test(`R10 exact legacy script row ${shipped ? 'accepts current shipped bytes' : 'reopens own script'}`, (t) => {
  const { root, file } = scriptDraft(t, ['assets/quiz.js']);
  writeFileSync(join(root, 'assets/quiz.js'), shipped ? readFileSync(new URL('../skills/research-teach/assets/quiz.js', import.meta.url)) : 'own script');
  const row = claimsFixture(teachGate, root, file, 'PASS');
  delete row.units['script:assets/quiz.js'];
  writeFileSync(join(root, LEDGER_FILENAME), JSON.stringify(row) + '\n');
  assert.equal(teachGate.gateStatus(root, file).verdict, shipped ? 'PASS' : null);
  assert.deepEqual(teachGate.changedUnits(root, file), shipped ? [] : ['script:assets/quiz.js']);
});

test('R10 nested edit changes inner and enclosing raw units only', () => {
  const html = '<div data-block="outer">before<section data-block="inner">one</section>after</div>';
  // Both whole-block hashes hold the inner text; rest holds only the outer tags.
  assert.deepEqual(Object.keys(teachGate.unitHashes(html)), ['outer', 'inner', 'rest']);
  assert.deepEqual(differing(teachGate.unitHashes(html), teachGate.unitHashes(html.replace('one', 'two'))), ['outer', 'inner']);
});

test('R10 rest block reserves the residual name', () => {
  const html = '<div data-block="rest">one</div>outside';
  assert.deepEqual(Object.keys(teachGate.unitHashes(html)), ['rest#2', 'rest']);
  assert.deepEqual(differing(teachGate.unitHashes(html), teachGate.unitHashes(html.replace('one', 'two'))), ['rest#2']);
  assert.deepEqual(differing(teachGate.unitHashes(html), teachGate.unitHashes(html + 'more')), ['rest']);
});

for (const name of ['fact', 'quiz']) test(`R10 second ${name} is a suffixed whole block`, () => {
  const inner = name === 'fact' ? '<p>one</p><p>two</p>' : '<script data-quiz>{"items":[{"q":"one"},{"q":"two"}]}</script>';
  const html = `<div data-block="${name}">${inner}</div><div data-block="${name}">${inner}</div>`;
  const before = teachGate.unitHashes(html);
  assert.deepEqual(Object.keys(before), [`${name}:0`, `${name}:1`, `${name}#2`, 'rest']);
  const at = html.lastIndexOf('two');
  assert.deepEqual(differing(before, teachGate.unitHashes(html.slice(0, at) + 'three' + html.slice(at + 3))), [`${name}#2`]);
});

for (const name of ['fact', 'quiz']) test(`R10 fallback ${name} inner text belongs only to whole block`, () => {
  const inner = name === 'fact' ? 'one' : '<script data-quiz>{one</script>';
  const html = `<div data-block="${name}">${inner}</div>`;
  assert.deepEqual(Object.keys(teachGate.unitHashes(html)), [name, 'rest']);
  assert.deepEqual(differing(teachGate.unitHashes(html), teachGate.unitHashes(html.replace('one', 'two'))), [name]);
});

test('R10 two tags with one src retain two script units', (t) => {
  const { file } = scriptDraft(t, ['assets/a.js', 'assets/a.js']);
  assert.deepEqual(Object.keys(teachGate.unitHashes(readFileSync(file), null, file)), ['note', 'rest', 'script:assets/a.js', 'script:assets/a.js#2']);
});

const quizHtml = '<div data-block="quiz"><script data-quiz>{"title":"Quiz","items":[{"q":"one"},{"q":"two"}]}</script></div>';
test('R10 quiz key beside items changes rest', () => {
  assert.deepEqual(differing(teachGate.unitHashes(quizHtml), teachGate.unitHashes(quizHtml.replace('Quiz', 'Test'))), ['rest']);
});
test('R10 quiz item added or removed changes rest and item units', () => {
  assert.deepEqual(differing(teachGate.unitHashes(quizHtml), teachGate.unitHashes(quizHtml.replace(',{"q":"two"}', ''))).sort(), ['quiz:1', 'rest']);
  assert.deepEqual(differing(teachGate.unitHashes(quizHtml), teachGate.unitHashes(quizHtml.replace('}]', '},{"q":"three"}]'))).sort(), ['quiz:2', 'rest']);
});
test('R10 quiz insignificant whitespace is exempt', () => {
  assert.deepEqual(teachGate.unitHashes(quizHtml.replace('"items":', '"items" : ')), teachGate.unitHashes(quizHtml));
});
test('R10 quiz item edit changes only that item', () => {
  assert.deepEqual(differing(teachGate.unitHashes(quizHtml), teachGate.unitHashes(quizHtml.replace('two', 'three'))), ['quiz:1']);
});

test('R10 staged script alone selects its page without verdict', (t) => {
  const { root, page } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault();
  const git = (...a) => {
    const r = spawnSync('git', ['-C', root, ...a], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
  };
  appendFileSync(page, '<script src="../assets/a.js"></script>');
  const script = join(root, 'ws/assets/a.js');
  writeFileSync(script, 'one');
  claimsFixture(teachGate, root, page, 'PASS');
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'fixture');
  writeFileSync(script, 'two');
  git('add', 'ws/assets/a.js');
  const before = readFileSync(page), ledger = readFileSync(join(root, LEDGER_FILENAME));
  const result = gateCli(root, vault, 'staged', '--check');
  assert.equal(result.code, 1);
  assert.equal(result.out, 'ws/lessons/0001-x.html: none\n');
  assert.deepEqual(readFileSync(page), before);
  assert.deepEqual(readFileSync(join(root, LEDGER_FILENAME)), ledger);
});

test('R10 proto block retains a suffixed unit covering its bytes', () => {
  const html = '<div data-block="__proto__">one</div>';
  const before = teachGate.unitHashes(html);
  assert.deepEqual(Object.keys(before), ['__proto__#2', 'rest']);
  assert.deepEqual(differing(before, teachGate.unitHashes(html.replace('one', 'two'))), ['__proto__#2']);
});

test('R10 fact paragraph names cannot overwrite a real block', () => {
  const html = '<div data-block="fact:0">block</div><section data-block="fact"><p>one</p><p>two</p></section>';
  const before = teachGate.unitHashes(html);
  assert.deepEqual(Object.keys(before), ['fact:0', 'fact:0#2', 'fact:1', 'rest']);
  assert.deepEqual(differing(before, teachGate.unitHashes(html.replace('block</div>', 'edited</div>'))), ['fact:0']);
});

test('R10 image names cannot overwrite a real block or repeated image', (t) => {
  const { root, page, png } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const html = '<div data-block="img:../assets/shot.png">block</div><img src="../assets/shot.png"><img src="../assets/shot.png">';
  const before = teachGate.unitHashes(html, null, page);
  assert.deepEqual(Object.keys(before), ['img:../assets/shot.png', 'rest', 'img:../assets/shot.png#', 'img:../assets/shot.png##']);
  writeFileSync(png, PNG_B);
  assert.deepEqual(differing(before, teachGate.unitHashes(html, null, page)), ['img:../assets/shot.png#', 'img:../assets/shot.png##']);
});

test('a pending ordinary block named img:x defeats an exact-hash pass', (t) => {
  const root = tmpVault('rv-image-block-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'page.html');
  const html = '<main data-block="img:x">List files.</main>';
  writeFileSync(file, html);
  const ledger = join(root, LEDGER_FILENAME);
  const row = JSON.stringify({
    event: 'claims', file: 'page.html', sha256: createHash('sha256').update(html).digest('hex'), verdict: 'PASS',
  }) + '\n';
  writeFileSync(ledger, row);
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
  assert.equal(readFileSync(ledger, 'utf8'), row);
});

test('R10 page without a teach workspace has no script unit', (t) => {
  const root = tmpVault('rv-no-workspace-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'assets'));
  mkdirSync(join(root, 'lessons'));
  writeFileSync(join(root, 'assets/a.js'), 'one');
  const html = '<div data-block="note">one</div><script src="../assets/a.js"></script>';
  assert.deepEqual(Object.keys(teachGate.unitHashes(html, null, join(root, 'lessons/page.html'))), ['note', 'rest']);
});

test('R10 outer text after a nested block changes only the outer unit', () => {
  const html = '<div data-block="outer">before<section data-block="inner">one</section>after</div>';
  assert.deepEqual(differing(teachGate.unitHashes(html), teachGate.unitHashes(html.replace('after', 'edited'))), ['outer']);
});

test('R10 encoded script folders track served file bytes', (t) => {
  const { root } = scriptDraft(t, []);
  const page = join(root, 'lessons/page.html');
  const sources = ['../%61ssets/a.js', '/%61ssets/a.js', '../assets%2Fa.js'];
  const html = '<div data-block="note">one</div>' + sources.map((src) => `<script src="${src}"></script>`).join('') + '<script src="../%ZZssets/a.js"></script>';
  writeFileSync(join(root, 'assets/a.js'), 'one');
  const before = teachGate.unitHashes(html, null, page);
  assert.deepEqual(Object.keys(before), ['note', 'rest', ...sources.map((src) => `script:${src}`)]);
  writeFileSync(join(root, 'assets/a.js'), 'two');
  assert.deepEqual(differing(before, teachGate.unitHashes(html, null, page)), sources.map((src) => `script:${src}`));
});

test('R10 encoded image folders track served file bytes', (t) => {
  const { root, page, png } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sources = ['../%61ssets/shot.png', '/%61ssets/shot.png', '../assets%2Fshot.png'];
  const html = '<div data-block="note">one</div>' + sources.map((src) => `<img src="${src}">`).join('') + '<img src="../%ZZssets/shot.png">';
  const before = teachGate.unitHashes(html, null, page);
  writeFileSync(png, PNG_B);
  assert.deepEqual(differing(before, teachGate.unitHashes(html, null, page)), sources.map((src) => `img:${src}`));
});

// ---- R-12: a recorded verdict is bound to the bytes gate evidence saw ----
// The value of the last line of gate evidence output, `review hash: <hex>`; null when that is not the last line.
const reviewHashOf = (out) => /(?:^|\n)review hash: ([0-9a-f]{64})\n$/.exec(out)?.[1] ?? null;
const ledgerRows = (root) => readFileSync(join(root, LEDGER_FILENAME), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('gate evidence prints a review hash that changes with one byte of the draft, and for a lesson with only the bytes of an image it references', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const before = reviewHashOf(gateCli(root, vault, 'evidence', 'docs/reply.md').out);
  assert.match(String(before), /^[0-9a-f]{64}$/);
  assert.equal(reviewHashOf(gateCli(root, vault, 'evidence', 'docs/reply.md', '--changed').out), before, 'the same state prints the same hash');
  writeFileSync(join(root, 'docs', 'reply.md'), readFileSync(join(root, 'docs', 'reply.md'), 'utf8').replace('See', 'Sea'));
  const after = reviewHashOf(gateCli(root, vault, 'evidence', 'docs/reply.md').out);
  assert.match(String(after), /^[0-9a-f]{64}$/);
  assert.notEqual(after, before);
  const { root: lroot, page, png } = imageRepo();
  const pageBytes = readFileSync(page);
  const one = reviewHashOf(gateCli(lroot, vault, 'evidence', 'ws/lessons/0001-x.html').out);
  writeFileSync(png, PNG_B);
  const two = reviewHashOf(gateCli(lroot, vault, 'evidence', 'ws/lessons/0001-x.html').out);
  assert.deepEqual(readFileSync(page), pageBytes, 'the page itself is unchanged');
  assert.match(String(one), /^[0-9a-f]{64}$/);
  assert.match(String(two), /^[0-9a-f]{64}$/);
  assert.notEqual(two, one);
});

test('gate record --expect with the printed review hash appends the verdict with no manual field, and gate status --check passes', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const hash = reviewHashOf(gateCli(root, vault, 'evidence', 'docs/reply.md', '--changed').out);
  assert.ok(hash, 'evidence printed a review hash');
  const rec = reviewCli(root, vault, 'docs/reply.md', { expect: hash });
  assert.equal(rec.code, 0, rec.err);
  const rows = ledgerRows(root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].verdict, 'PASS');
  assert.equal(rows[0].file, 'docs/reply.md');
  assert.ok(!('manual' in rows[0]), 'a record with --expect is not manual');
  assert.equal(gateCli(root, vault, 'status', 'docs/reply.md', '--check').code, 0);
});

test('gate record --expect refuses, with one stderr line and the ledger unchanged, when the draft or an image it references changed since gate evidence', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const draftFile = join(root, 'docs', 'reply.md');
  const old = reviewHashOf(gateCli(root, vault, 'evidence', 'docs/reply.md').out);
  assert.ok(old, 'evidence printed a review hash');
  writeFileSync(draftFile, readFileSync(draftFile, 'utf8') + 'An edit after the review.\n');
  const current = gateCli(root, vault, 'evidence', 'docs/reply.md', '--changed', '--json');
  assert.equal(current.code, 0, current.err);
  const { reviewHash: now } = JSON.parse(current.out);
  assert.match(now, /^[0-9a-f]{64}$/);
  const r = reviewCli(root, vault, 'docs/reply.md', { expect: old });
  assert.equal(r.code, 1, r.err);
  assert.equal(r.out, '');
  assert.match(r.err, /^[^\n]+\n$/, 'one stderr line');
  assert.ok(r.err.includes(old.slice(0, 12)) && r.err.includes(now), r.err);
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false, 'no ledger is created');
  // A ledger that exists keeps its bytes; the page is the same, only its image changed.
  const { root: lroot, png } = imageRepo();
  assert.equal(reviewCli(lroot, vault, 'ws/lessons/0001-x.html', { reject: true }).code, 0);
  const ledger = readFileSync(join(lroot, LEDGER_FILENAME));
  const before = reviewHashOf(gateCli(lroot, vault, 'evidence', 'ws/lessons/0001-x.html', '--changed').out);
  assert.ok(before, 'evidence printed a review hash');
  writeFileSync(png, PNG_B);
  const img = reviewCli(lroot, vault, 'ws/lessons/0001-x.html', { expect: before });
  assert.equal(img.code, 1, img.err);
  assert.match(img.err, /^[^\n]+\n$/, 'one stderr line');
  assert.deepEqual(readFileSync(join(lroot, LEDGER_FILENAME)), ledger, 'the ledger bytes are unchanged');
});

test('gate record --expect with a value that is not 64 hex characters, or with no value, exits 2 and writes no ledger', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const names = readdirSync(root).sort();
  for (const tail of [['--expect', 'a'.repeat(63)], ['--expect', 'g'.repeat(64)], ['--expect']]) {
    const r = gateCli(root, vault, 'record', 'docs/reply.md', 'PASS', ...tail);
    assert.equal(r.code, 2, `${tail.join(' ')}: ${r.err}`);
    // R-23: --expect with no value is refused by the parser before gate runs.
    assert.match(r.err, tail.length === 1 ? /^research-vault gate: option --expect needs a value$/m : /^usage: research-vault gate /m);
    assert.equal(existsSync(join(root, LEDGER_FILENAME)), false, `${tail.join(' ')}: no ledger`);
    assert.deepEqual(readdirSync(root).sort(), names);
  }
});

test('gate record without --expect marks the row manual, and a manual row passes gate status as a hand-written old-style row does', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const rec = manualCli(root, vault, 'docs/reply.md', 'a note');
  assert.equal(rec.code, 0, rec.err);
  const [row] = ledgerRows(root);
  assert.equal(row.manual, true);
  assert.equal(row.verdict, 'MERIT');
  assert.equal(gateCli(root, vault, 'status', 'docs/reply.md', '--check').code, 0);
  const old = boundRepo(vault);
  const sha256 = createHash('sha256').update(readFileSync(join(old, 'docs', 'reply.md'))).digest('hex');
  writeFileSync(join(old, LEDGER_FILENAME), JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', event: 'claims', file: 'docs/reply.md', sha256, verdict: 'PASS' }) + '\n');
  assert.equal(gateCli(old, vault, 'status', 'docs/reply.md', '--check').code, 0, 'a row with neither manual nor a review hash keeps its verdict');
});

test('gate evidence --json carries reviewHash, the value of the printed review hash line', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const printed = reviewHashOf(gateCli(root, vault, 'evidence', 'docs/reply.md', '--changed').out);
  assert.ok(printed, 'evidence printed a review hash');
  assert.equal(JSON.parse(gateCli(root, vault, 'evidence', 'docs/reply.md', '--changed', '--json').out).reviewHash, printed);
});

test('the review hash of a lesson changes when only its loaded script changes, and again when only its requirements file does', () => {
  const vault = fixtureVault();
  const { root, page, req } = taskRepo(vault);
  const script = join(root, 'ws', 'assets', 'quiz.js');
  mkdirSync(dirname(script));
  writeFileSync(script, 'one\n');
  const hash = () => {
    const r = gateCli(root, vault, 'evidence', TASK_PAGE);
    assert.equal(r.code, 0, r.err);
    return reviewHashOf(r.out);
  };
  const pageBytes = readFileSync(page);
  const first = hash();
  writeFileSync(script, 'two\n');
  const second = hash();
  editRequirements(req);
  const third = hash();
  assert.deepEqual(readFileSync(page), pageBytes, 'the page itself is unchanged');
  for (const h of [first, second, third]) assert.match(String(h), /^[0-9a-f]{64}$/);
  assert.notEqual(second, first, 'the script bytes are in the hash');
  assert.notEqual(third, second, 'the requirements file bytes are in the hash');
});

test('gate record --expect takes the printed review hash in upper case', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const hash = reviewHashOf(gateCli(root, vault, 'evidence', 'docs/reply.md').out);
  assert.ok(hash, 'evidence printed a review hash');
  assert.notEqual(hash.toUpperCase(), hash);
  const rec = reviewCli(root, vault, 'docs/reply.md', { expect: hash.toUpperCase() });
  assert.equal(rec.code, 0, rec.err);
  const [row] = ledgerRows(root);
  assert.equal(row.verdict, 'PASS');
  assert.ok(!('manual' in row), 'a record with --expect is not manual');
});

// R-23 (D5): --expect=<hash> is the space form: a wrong hash is refused with exit 1 and no ledger, the right one records.
test('gate record --expect=<hash> refuses a wrong hash with exit 1 and no ledger, and records with the right one', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const hash = reviewHashOf(gateCli(root, vault, 'evidence', 'docs/reply.md').out);
  assert.ok(hash, 'evidence printed a review hash');
  const evidence = gateCli(root, vault, 'evidence', 'docs/reply.md', '--json');
  assert.equal(evidence.code, 0, evidence.err);
  writeFileSync(join(root, 'reply.json'), gateReplyText(JSON.parse(evidence.out)));
  const names = readdirSync(root).sort();
  const wrong = gateCli(root, vault, 'record', 'docs/reply.md', '--reply', 'reply.json', `--expect=${'0'.repeat(64)}`);
  assert.equal(wrong.code, 1, `${wrong.out}${wrong.err}`);
  assert.equal(wrong.out, '');
  assert.match(wrong.err, /^[^\n]+\n$/, 'one stderr line');
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false, 'no ledger');
  assert.deepEqual(readdirSync(root).sort(), names);
  const right = gateCli(root, vault, 'record', 'docs/reply.md', '--reply', 'reply.json', `--expect=${hash}`);
  assert.equal(right.code, 0, right.err);
  const [row] = ledgerRows(root);
  assert.equal(row.verdict, 'PASS');
  assert.ok(!('manual' in row), 'a record with --expect= is not manual');
});

for (const [kind, line] of [['null', 'null'], ['number', '42'], ['text', '"claims"'], ['list', '["claims"]']]) {
  test(`gateStatus skips a JSON ${kind} ledger line before a passing row`, (t) => {
    const { root, file } = draft();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, LEDGER_FILENAME), line + '\n');
    claimsFixture(teachGate, root, file, 'PASS');
    assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
  });
}

test('CLI gate status --check reports the passing verdict after a null ledger line', (t) => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(vault, { recursive: true, force: true });
  });
  writeFileSync(join(root, LEDGER_FILENAME), 'null\n');
  claimsFixture(teachGate, root, join(root, 'docs/reply.md'), 'PASS');
  const result = gateCli(root, vault, 'status', 'docs/reply.md', '--check');
  assert.deepEqual([result.code, result.out], [0, 'docs/reply.md: PASS @ 42038b17e13b\n'], result.err);
});

test('gateStatus reads the recorded ledger timestamp', (t) => {
  const { root, file } = draft();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  claimsFixture(teachGate, root, file, 'PASS', { now: new Date('2006-05-04T03:02:01.123Z') });
  const row = JSON.parse(readFileSync(join(root, LEDGER_FILENAME), 'utf8'));
  assert.equal(row.ts, '2006-05-04T03:02:01.123Z');
});

test('evidenceFor lists a source as STALE only after its freshness window on the supplied day', (t) => {
  const vault = fixtureVault();
  const { root, file } = draft('See 2026-01-01-fx-doc.\n');
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(vault, { recursive: true, force: true });
  });
  const stale = (now) => teachGate.evidenceFor(file, vault, { now: new Date(now) }).entries.filter((e) => e.stale).map((e) => e.id);
  assert.deepEqual([stale('2027-01-01T23:59:59Z'), stale('2027-01-02T00:00:00Z')], [[], ['2026-01-01-fx-doc']]);
});

async function gateWithSteppingClock(args, firstRead) {
  const RealDate = globalThis.Date;
  const start = RealDate.parse(firstRead);
  const write = process.stdout.write;
  let reads = 0;
  let out = '';
  let pending;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [start + 86400000 * reads++]));
    }
  };
  process.stdout.write = (chunk) => { out += chunk; return true; };
  try {
    pending = gateRun(args);
  } finally {
    process.stdout.write = write;
    globalThis.Date = RealDate;
  }
  return { code: await pending, reads, out };
}

test('gate record reads the clock once and timestamps the row with that read', async (t) => {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'GATE-LOG.md'), '## Decision\n');
  const result = await gateWithSteppingClock(
    { _: ['gate', 'record', 'docs/d.md', 'MERIT', 'Decision'], cwd: root, vault, manual: true }, '2006-05-04T03:02:01.123Z');
  assert.equal(result.code, 0);
  assert.equal(ledgerRows(root)[0].ts, '2006-05-04T03:02:01.123Z');
  assert.equal(result.reads, 1);
});

test('gate evidence reads the clock once and lists freshness on that day', async (t) => {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await gateWithSteppingClock(
    { _: ['gate', 'evidence', 'docs/d.md'], cwd: root, vault }, '2027-01-01T23:59:59Z');
  assert.equal(result.code, 0);
  assert.equal(listed(result.out), '2026-01-01-fx-doc [source, active]\n');
  assert.equal(result.reads, 1);
});

// One more day from this instant would produce an invalid Date and suppress the count.
const LAST_DATE = '+275760-09-13T00:00:00.000Z';

test('gate status reports missing evidence using the first clock read', async (t) => {
  const { root } = draft('See 2026-09-09-not-here.\n');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await gateWithSteppingClock(
    { _: ['gate', 'status', 'draft.md'], cwd: root, vault: root }, LAST_DATE);
  assert.match(result.out, /^draft\.md: none \(1 cited id not in this vault\) @ /);
});

test('gate staged reports missing evidence using the first clock read', async (t) => {
  const { root: draftRoot } = draft('See 2026-09-09-not-here.\n');
  const root = realpathSync(draftRoot);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'research');
  mkdirSync(vault);
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"research","gates":{"globs":["*.md"]}}');
  for (const args of [['init', '-q'], ['update-index', '--add', 'draft.md']]) {
    const result = spawnSync('git', ['-C', root, ...args], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
  const result = await gateWithSteppingClock({ _: ['gate', 'staged'], cwd: root, vault }, LAST_DATE);
  assert.equal(result.out, 'draft.md: none (1 cited id not in this vault)\n');
});

function packetRepo(t) {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const body = '# Packet source\n\n' + 'A stored page sentence.\n'.repeat(400);
  const bodyHash = createHash('sha256').update(body).digest('hex').slice(0, 8);
  put(vault, 'source', '2026-01-01-packet', {
    source_type: 'article',
    verifications: [{ date: '2026-01-01', method: 'quote-matched', result: 'confirmed', notes: `00000000 L10@${bodyHash} run-abc123: A stored page sentence.` }],
  }, body);
  writeFileSync(join(root, 'docs/d.md'), 'See 2026-01-01-packet.\n');
  return { root, vault };
}

test('gate evidence uses the same clock read for the packet manifest', async (t) => {
  const { root, vault } = packetRepo(t);
  const result = await gateWithSteppingClock(
    { _: ['gate', 'evidence', 'docs/d.md'], cwd: root, vault, packet: 'packet', run: 'run-abc123' }, '2027-01-01T23:59:59Z');
  assert.equal(result.code, 0);
  const manifest = JSON.parse(readFileSync(join(root, 'packet/.vault-manifest.json'), 'utf8'));
  assert.equal(manifest.generated, '2027-01-01');
  assert.equal(result.reads, 1);
});

test('gate evidence JSON places changed units and packet metadata before the review hash', (t) => {
  const { root: fixtureRoot, vault } = packetRepo(t);
  const root = realpathSync(fixtureRoot);
  const result = gateCli(root, vault, 'evidence', 'docs/d.md', '--changed', '--json', '--packet', 'packet', '--run', 'run-abc123');
  assert.equal(result.code, 0, result.err);
  const json = JSON.parse(result.out);
  assert.deepEqual(Object.keys(json), ['entries', 'uncovered', 'units', 'size', 'changed', 'packet', 'reviewHash']);
  assert.deepEqual(json.packet, { dir: join(root, 'packet'), entries: 1, excerpted: 1 });
});

test('missingEvidence leaves its manifest cache empty when the supplied Date is invalid', (t) => {
  const { root, file } = draft('See 2026-09-09-not-here.\n');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = {};
  assert.equal(teachGate.missingEvidence(root, file, root, [], cache, null, new Date(NaN)), 0);
  assert.deepEqual(cache, {});
});

test('stagedGates omits the missing-evidence count when the supplied Date is invalid', (t) => {
  const { root: draftRoot, file } = draft('See 2026-09-09-not-here.\n');
  const root = realpathSync(draftRoot);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, ...args], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q');
  git('update-index', '--add', 'draft.md');
  assert.deepEqual(teachGate.stagedGates(root, root, { gates: { globs: ['*.md'] } }, root, new Date(NaN)),
    [{ file: 'draft.md', verdict: null }]);
  assert.equal(readFileSync(file, 'utf8'), 'See 2026-09-09-not-here.\n');
});

test('stagedGates reports the last line of Git stderr when repository discovery fails', (t) => {
  const root = realpathSync(tmpVault('rv-norepo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Node's normal exit error appends stderr to its message. Keep the real Git
  // diagnostic and give the process error its own message to distinguish them.
  t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    const result = spawnSync(file, args, {
      ...options, env: testEnv({ GIT_CEILING_DIRECTORIES: dirname(root), GIT_TRACE: '1', LC_ALL: 'C' }),
      timeout: 20_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 128);
    assert.match(result.stderr, /trace:[^\r\n]*\r?\nfatal: /);
    throw Object.assign(new Error('Git process failed'), { stderr: result.stderr });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => teachGate.stagedGates(root, root, {}), {
      message: /^git rev-parse --show-toplevel failed in [^\r\n]+: fatal: not a git repository\b[^\r\n]*$/,
    });
    assert.deepEqual(readdirSync(root), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const [kind, script] of [['null', 'null'], ['number', '42'], ['list', '[{"items":[1]}]']]) {
  test(`unitHashes keeps a quiz with a JSON ${kind} script as a single quiz unit`, () => {
    const page = `<div data-block="quiz"><script data-quiz>${script}</script></div>`;
    assert.deepEqual(Object.keys(teachGate.unitHashes(page)), ['quiz', 'rest']);
  });
}

for (const [kind, script] of [['missing', '{"x":1}'], ['numeric', '{"items":3}']]) {
  test(`unitHashes keeps a quiz with ${kind} items as a single quiz unit`, () => {
    const page = `<div data-block="quiz"><script data-quiz>${script}</script></div>`;
    assert.deepEqual(Object.keys(teachGate.unitHashes(page)), ['quiz', 'rest']);
  });
}

test('three equal Markdown headings keep the released unit names', () => {
  assert.deepEqual(mdUnits('# Repeat\n# Repeat\n# Repeat\n').map(unit => unit.unit),
    ['sec:repeat', 'sec:repeat#', 'sec:repeat##']);
});

test('repeated Markdown headings keep their suffixes without rescanning prior units', { timeout: 4000 }, async t => {
  // The previous repeated search examines all earlier headings for each candidate suffix.
  const result = await inTestWorker(t, async url => {
    const { mdUnits } = await import(url);
    const headings = mdUnits('# Repeat\n'.repeat(8000));
    return [headings.slice(0, 3).map(unit => unit.unit), headings.at(-1).unit.length];
  }, new URL('../bin/lib/gate-markdown.ts', import.meta.url).href);
  assert.deepEqual(result, [['sec:repeat', 'sec:repeat#', 'sec:repeat##'], 'sec:repeat'.length + 7999]);
});

test('mdUnits drops a blank line before the first heading', () => {
  assert.deepEqual(mdUnits('\n# A\n'), [{ unit: 'sec:a', start: 2, end: 2 }]);
});

test('unitHashes excludes a protocol-relative script URL that matches a local asset path', (t) => {
  const { root, file } = scriptDraft(t, ['//assets/a.js']);
  writeFileSync(join(root, 'assets/a.js'), 'one');
  assert.deepEqual(Object.keys(teachGate.unitHashes(readFileSync(file), null, file)), ['note', 'rest']);
});

function ledgerPair(t) {
  const root = tmpVault('rv-keys-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const literal = join(root, 'a\\b');
  const nested = join(root, 'a', 'b');
  mkdirSync(nested, { recursive: true });
  if (existsSync(literal)) return t.skip('backslash separates folders here');
  try { mkdirSync(literal); } catch (err) {
    if (err.code !== 'EINVAL') throw err;
    return t.skip('filesystem rejects a backslash in a folder name');
  }
  return { root, literal, nested };
}

test('ledger keys keep a claims verdict in the literal backslash folder', (t) => {
  const pair = ledgerPair(t);
  if (!pair) return;
  const { root, literal, nested } = pair;
  const file = join(literal, 'draft.md');
  const other = join(nested, 'draft.md');
  for (const path of [file, other]) writeFileSync(path, '# Same draft\n');
  claimsFixture(teachGate, root, file, 'PASS');
  assert.equal(teachGate.gateStatus(root, other).verdict, null);
  assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
});

test('ledger keys keep a pending replay in the literal backslash folder', async (t) => {
  const pair = ledgerPair(t);
  if (!pair) return;
  const { recordShort, storedRuns } = await import('../bin/lib/short-checks.ts');
  const { root, literal, nested } = pair;
  const page = workspace => {
    const file = 'short/0001-page.html';
    const abs = join(workspace, file);
    mkdirSync(dirname(abs));
    writeFileSync(abs, '<p>Same page</p>');
    return { workspace, file, abs };
  };
  const first = page(literal);
  const other = page(nested);
  const run = { run: 'run', snippet: 'snippet', experiment: 'experiment' };
  recordShort(first, root, { event: 'replay', verdict: 'PASS', blocks: 'blocks', network: false, pending: true, ...run }, new Date());
  assert.deepEqual(storedRuns(other, root), []);
  assert.deepEqual(storedRuns(first, root), [run]);
});

function oldClaims(file, body) {
  const sha256 = createHash('sha256').update(body).digest('hex');
  return JSON.stringify({ ts: '2026-01-01T00:00:00Z', event: 'claims', file, sha256, verdict: 'PASS' }) + '\n';
}

test('ledger keys still match an ordinary hand-written claims row', (t) => {
  const root = tmpVault('rv-old-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'));
  const file = join(root, 'docs', 'draft.md');
  writeFileSync(file, '# Draft\n');
  writeFileSync(join(root, LEDGER_FILENAME), oldClaims('docs/draft.md', '# Draft\n'));
  assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
});

for (const place of ['inside', 'outside']) {
  test(`ledger file refuses a symbolic link ${place} the root`, (t) => {
    const { root, file } = draft();
    const folder = place === 'inside' ? root : tmpVault('rv-outside-');
    t.after(() => {
      rmSync(root, { recursive: true, force: true });
      if (folder !== root) rmSync(folder, { recursive: true, force: true });
    });
    const target = join(folder, 'source.md');
    const bytes = Buffer.from(oldClaims('draft.md', 'draft body\n'));
    writeFileSync(target, bytes);
    const ledger = join(root, LEDGER_FILENAME);
    try { symlinkSync(target, ledger, 'file'); } catch (err) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
      return t.skip(`File symlink unavailable (${err.code})`);
    }
    const names = readdirSync(folder).sort();
    const status = gateCli(root, root, 'status', file);
    const record = reviewCli(root, root, file);
    assert.deepEqual(readFileSync(target), bytes);
    assert.deepEqual(readdirSync(folder).sort(), names);
    assert.equal(readlinkSync(ledger), target);
    for (const result of [status, record]) {
      assert.deepEqual([result.code, result.out], [2, '']);
      assert.ok(result.err.includes(LEDGER_FILENAME), result.err);
      assert.match(result.err, /symbolic link.*replace it with a regular file/);
    }
  });
}

test('ledger file reports a symbolic link substituted at open', async (t) => {
  if (!fs.constants.O_NOFOLLOW) return t.skip('O_NOFOLLOW unavailable');
  const { appendLedgerRow } = await import('../bin/lib/gate-ledger.ts');
  const { root, file } = draft();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, LEDGER_FILENAME);
  writeFileSync(ledger, '');
  const names = readdirSync(root).sort();
  const bytes = readFileSync(file);
  const link = join(root, 'replacement');
  symlinkSync(file, link);
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (path, ...args) => {
    if (path === ledger) fs.renameSync(link, ledger);
    return open(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => appendLedgerRow(root, { event: 'fit' }), {
      message: `${ledger}: symbolic link, replace it with a regular file`,
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(readdirSync(root).sort(), names);
    assert.equal(readlinkSync(ledger), file);
  }
});

test('ledger file refuses a directory', (t) => {
  const { root, file } = draft();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, LEDGER_FILENAME);
  mkdirSync(ledger);
  const result = reviewCli(root, root, file);
  assert.deepEqual(readdirSync(ledger), []);
  assert.equal(result.code, 2);
  assert.ok(result.err.includes(LEDGER_FILENAME), result.err);
  assert.match(result.err, /directory.*replace it with a regular file/);
});

test('ledger keys never fall back to a flattened old path', (t) => {
  const pair = ledgerPair(t);
  if (!pair) return;
  const { root, literal, nested } = pair;
  for (const folder of [literal, nested]) writeFileSync(join(folder, 'draft.md'), '# Same draft\n');
  writeFileSync(join(root, LEDGER_FILENAME), oldClaims('a/b/draft.md', '# Same draft\n'));
  assert.equal(teachGate.gateStatus(root, join(nested, 'draft.md')).verdict, 'PASS');
  assert.equal(teachGate.gateStatus(root, join(literal, 'draft.md')).verdict, null);
});

test('gate status shows no verdict for a unit a finding reopened', t => {
  const { root, file } = draft('# Claim\n\nAn assertion.\n');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  claimsFixture(teachGate, root, file, 'PASS');
  assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
  reopenClaimsFixture(teachGate, root, file, 'sec:claim');
  assert.equal(teachGate.gateStatus(root, file).verdict, null);
  assert.deepEqual(teachGate.gateStatus(root, file).units, ['sec:claim']);
});
