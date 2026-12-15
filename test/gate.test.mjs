import { lessonChecks, lessonReply } from './teach-gate-fixture.mjs';
import { inTestWorker } from './helpers.mjs';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, existsSync, readFileSync, mkdirSync, chmodSync, mkdtempSync, rmSync, utimesSync, cpSync, realpathSync, readdirSync, symlinkSync, readlinkSync, statSync } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { REPO_ROOT, tmpVault, put, fixtureVault, testEnv } from './helpers.mjs';
import { acceptFixtureFit } from './fit-fixture.mjs';
import { missingGates } from '../hooks/stop-gate.ts';
import { run as gateRun } from '../bin/commands/gate.ts';
import { VAULT_PATH_OUTSIDE } from '../bin/lib/containment.ts';
import { insideFileFilter } from '../bin/lib/files.ts';
import { missingEvidence, stagedGates } from '../bin/lib/gate.ts';
import {
  unitHashes, changedUnits, draftState, mdUnits,
  LEDGER_FILENAME, contentHash, ledgerKey, recordVerdict, gateStatus, reviewerHash,
  evidenceFor, renderEvidence, findWorkspaces, gatedFiles, referencedImages, taskFile,
  renderChangedUnits,
} from '../bin/lib/gate.ts';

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
    await assert.rejects(gateRun({ _: ['gate', 'record', file, 'PASS'], cwd: vault, vault }), { code: VAULT_PATH_OUTSIDE });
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
  const { appendLedgerRow } = await import('../bin/lib/gate.ts');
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
  const { ledgerRows: readLedgerRows } = await import('../bin/lib/gate.ts');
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

  assert.equal(gateStatus(root, file).verdict, null);
});

test('gateStatus keeps a passing claims verdict and timestamp after a newer fit row with PASS', (t) => {
  const { root, file } = draft();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claimsTime = new Date('2006-05-04T03:02:01.123Z');
  recordVerdict(root, file, 'PASS', undefined, undefined, claimsTime);
  const expected = ['PASS', claimsTime.toISOString()];
  const before = gateStatus(root, file);
  assert.deepEqual([before.verdict, before.ts], expected);

  appendFitFixture(root, file);

  const after = gateStatus(root, file);
  assert.deepEqual([after.verdict, after.ts], expected);
});

test('recordVerdict appends a row keyed to the current hash and gateStatus finds it', () => {
  const { root, file } = draft('hello\n');
  const row = recordVerdict(root, file, 'PASS', 'checked');
  assert.equal(row.event, 'claims');
  assert.equal(row.file, 'draft.md');
  assert.equal(row.note, 'checked');
  const lines = readFileSync(join(root, LEDGER_FILENAME), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), row);
  const s = gateStatus(root, file);
  assert.equal(s.verdict, 'PASS');
  assert.equal(s.sha256, contentHash('hello\n'));
  assert.equal(s.ts, row.ts);
  assert.ok(!('note' in recordVerdict(root, file, 'MERIT')), 'note omitted when absent');
});

test('gateStatus skips a malformed ledger line', () => {
  const { root, file } = draft('hello\n');
  appendFileSync(join(root, LEDGER_FILENAME), '{not json\n');
  recordVerdict(root, file, 'PASS');
  assert.equal(gateStatus(root, file).verdict, 'PASS');
});

test('gateStatus returns null after the file changes', () => {
  const { root, file } = draft();
  recordVerdict(root, file, 'PASS');
  assert.equal(gateStatus(root, file).verdict, 'PASS');
  appendFileSync(file, 'x');
  const s = gateStatus(root, file);
  assert.equal(s.verdict, null);
  assert.equal(s.ts, null);
  assert.equal(s.sha256, contentHash(readFileSync(file, 'utf8')));
});

test('a FAIL-as-sent row never satisfies gateStatus', () => {
  const { root, file } = draft();
  recordVerdict(root, file, 'FAIL-as-sent');
  assert.equal(gateStatus(root, file).verdict, null);
  recordVerdict(root, file, 'MERIT');
  assert.equal(gateStatus(root, file).verdict, 'MERIT');
});

test('recordVerdict rejects an unknown verdict and writes nothing', () => {
  const { root, file } = draft();
  assert.throws(() => recordVerdict(root, file, 'pass'),
    { message: 'verdict must be one of PASS, FAIL-as-sent, MERIT' });
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false);
});

test('ledgerKey is repo-relative with forward slashes', () => {
  const root = tmpVault('rv-gate-');
  mkdirSync(join(root, 'docs', 'drafts'), { recursive: true });
  assert.equal(ledgerKey(root, join(root, 'docs', 'drafts', 'a.md')), 'docs/drafts/a.md');
  assert.equal(ledgerKey(root, './docs/drafts/a.md'), 'docs/drafts/a.md');
  assert.equal(ledgerKey(root, 'docs\\drafts\\a.md'), 'docs/drafts/a.md');
});

test('evidenceFor resolves cited ids and URLs, flags stale and no-body, lists uncovered', () => {
  const vault = fixtureVault();
  const { file } = draft([
    'See [doc](https://example.org/fx), 2026-01-01-fx-doc-nobody, 2026-01-01-fx-experiment,',
    '2026-01-01-old and https://nowhere.example/x.',
  ].join('\n'));
  const r = evidenceFor(file, vault);
  assert.deepEqual(r.entries.map((e) => e.id),
    ['2026-01-01-fx-doc', '2026-01-01-fx-doc-nobody', '2026-01-01-fx-experiment', '2026-01-01-old']);
  assert.deepEqual(r.entries.filter((e) => e.noBody).map((e) => e.id), ['2026-01-01-fx-doc-nobody']);
  assert.deepEqual(r.entries.filter((e) => e.stale).map((e) => e.id), ['2026-01-01-old']);
  assert.deepEqual(r.entries[0], { id: '2026-01-01-fx-doc', type: 'source', status: 'active', stale: false, noBody: false });
  assert.deepEqual(r.uncovered, [{ type: 'url', value: 'https://nowhere.example/x' }]);
});

test('evidenceFor merges --extra ids and does not throw on a malformed URL', () => {
  const vault = fixtureVault();
  const { file } = draft('Broken link http://[bad and 2026-01-01-fx-experiment.\n');
  const r = evidenceFor(file, vault, { extra: ['2026-01-01-fx-doc', '2026-01-01-fx-experiment', '2026-09-09-missing'] });
  assert.deepEqual(r.entries.map((e) => e.id), ['2026-01-01-fx-doc', '2026-01-01-fx-experiment']);
  assert.deepEqual(r.uncovered, [{ type: 'url', value: 'http://[bad' }, { type: 'id', value: '2026-09-09-missing' }]);
  const fx = evidenceFor(join(FIXTURES, 'lesson-ok.html'), vault);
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
  assert.equal(renderEvidence(evidenceFor(file, vault)), 'uncovered: https://nowhere.example/a bc\n');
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
  assert.equal(renderEvidence(evidenceFor(page, vault)), '');
});

test('renderEvidence prints the whole uncovered value beyond the default screen limit', (t) => {
  const url = `https://nowhere.example/${'a'.repeat(300)}z`;
  const { root, file } = draft(`See ${url}.\n`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  assert.equal(renderEvidence(evidenceFor(file, vault)), `uncovered: ${url}\n`);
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
  assert.deepEqual(findWorkspaces(root, vault).sort(), [join(root, 'learn/k8s'), join(root, 'top')]);
});

test('findWorkspaces skips .idea and _attachments', () => {
  const { root, vault } = workspaceRepo();
  for (const d of ['.idea/ws', '_attachments/ws']) {
    mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, d, 'MISSION.md'), '# m\n');
  }
  const found = findWorkspaces(root, vault);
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
    assert.deepEqual(findWorkspaces(root, vault).sort(), [join(root, 'learn/k8s'), join(root, 'top')]);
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
  assert.deepEqual(gatedFiles(root, vault, {}).sort(), want);
  assert.deepEqual(gatedFiles(root, vault, { gates: { globs: ['docs/drafts/*.md'] } }).sort(),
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
    assert.deepEqual(gatedFiles(root, vault), [inside]);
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
    assert.deepEqual(gatedFiles(root, vault, cfg), [
      join(root, 'learn', 'lessons', 'inside.html'), join(root, 'inside.md'),
    ]);
    assert.deepEqual(gatedFiles(linked + ending, join(linked, 'research'), cfg), [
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

// gate evidence output without its last line, `review hash: <hex>`. Output with no hash line comes back unchanged, so a
// comparison through this helper passes without one (the R-12 tests below pin that the line is present); a hash line
// that is not last is left in, so an exact comparison fails.
const listed = (out) => out.replace(/(^|\n)review hash: [0-9a-f]{64}\n$/, '$1');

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
  const rec = gateCli(root, vault, 'record', 'docs/reply.md', 'PASS', 'checked');
  assert.equal(rec.code, 0, rec.err);
  assert.equal(rec.out, `recorded claims PASS for docs/reply.md @ ${sha}\n`);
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
  const rec = gateCli(root, vault, 'record', rel, 'PASS');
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
  gateCli(root, vault, 'record', 'docs/reply.md', 'PASS');
  const half = gateCli(join(root, 'docs'), vault, 'staged', '--check');
  assert.equal(half.code, 1, 'one of two still has no verdict');
  assert.equal(half.out, 'docs/reply.md: PASS\ndocs/second.md: none\n');
  gateCli(root, vault, 'record', 'docs/second.md', 'MERIT');
  const ok = gateCli(join(root, 'docs'), vault, 'staged', '--check');
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.out, 'docs/reply.md: PASS\ndocs/second.md: MERIT\n');
  git('reset', '-q');
  assert.equal(gateCli(root, vault, 'staged', '--check').out, 'staged gated files: none\n');
});

test('CLI gate record rejects a bad verdict with exit 2 and no ledger', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const r = gateCli(root, vault, 'record', 'docs/reply.md', 'pass');
  assert.equal(r.code, 2);
  assert.match(r.err, /^usage: research-vault gate evidence <draft> \[--extra ids\] \[--changed\] \[--json\] \[--packet <dir> --run <key>\] \| changed <draft> \| record <file> <PASS\|FAIL-as-sent\|MERIT> \[note\] \[--expect <hash>\] \| rubric <lesson page> \| fit <lesson page> \| status <file> \[--check\] \| staged \[--check\]$/m);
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
  const ids = (o) => evidenceFor(draft, dir, o).entries.map((e) => e.id);
  assert.deepEqual(ids(), ['2026-01-01-fx-doc', '2026-01-01-fx-doc-nobody', '2026-01-02-inner', '2026-01-02-n']);
  assert.equal(evidenceFor(draft, dir).entries.find((e) => e.id === '2026-01-01-fx-doc-nobody').noBody, true);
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
  const rec = gateCli(parent, vault, 'record', file, 'PASS');
  assert.equal(rec.code, 0, rec.err);
  assert.equal(rec.out, `recorded claims PASS for ${rel} @ ${sha}\n`);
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
  const u = unitHashes(readFileSync(f));
  assert.deepEqual(Object.keys(u).sort(), ['fact:0', 'fact:1', 'mission', 'quiz:0', 'quiz:1', 'rest', 'step']);
  assert.deepEqual(changedUnits(repo, f).sort(), ['fact:0', 'fact:1', 'mission', 'quiz:0', 'quiz:1', 'rest', 'step'], 'nothing recorded yet: every unit is pending');
  recordVerdict(repo, f, 'PASS');
  assert.equal(gateStatus(repo, f).verdict, 'PASS');
  assert.deepEqual(changedUnits(repo, f), []);
  // Edit the second fact paragraph only.
  writeFileSync(f, lesson('two, revised'));
  assert.deepEqual(changedUnits(repo, f), ['fact:1']);
  const s1 = gateStatus(repo, f);
  assert.equal(s1.verdict, null);
  assert.deepEqual(s1.units, ['fact:1']);
  recordVerdict(repo, f, 'MERIT', 'fact:1 reviewed');
  assert.equal(gateStatus(repo, f).verdict, 'MERIT');
  // Revert that paragraph: these exact bytes have no row, but every unit was passed in some row.
  writeFileSync(f, lesson('two'));
  assert.deepEqual(changedUnits(repo, f), []);
  assert.equal(gateStatus(repo, f).verdict, 'PASS');
  // A FAIL row covers nothing.
  writeFileSync(f, lesson('three'));
  recordVerdict(repo, f, 'FAIL-as-sent');
  assert.deepEqual(changedUnits(repo, f), ['fact:1']);
  assert.equal(gateStatus(repo, f).verdict, null);
  // A draft without data-block elements is one unit.
  writeFileSync(f, '<p>plain</p>');
  assert.deepEqual(Object.keys(unitHashes(readFileSync(f))), ['all']);
});

test('a Markdown draft is one unit per heading section, and an edit reopens only its section', () => {
  const { root, file } = draft('intro line\n\n# Title\n\ntext a\n\n## Gate\n\nclaim one\n\n```sh\n# not a heading\n```\n\n## Gate\n\ndup heading\n');
  assert.deepEqual(Object.keys(unitHashes(readFileSync(file))), ['sec:preamble', 'sec:title', 'sec:gate', 'sec:gate#']);
  assert.deepEqual(mdUnits(readFileSync(file, 'utf8')).map((u) => [u.unit, u.start, u.end]), [['sec:preamble', 1, 1], ['sec:title', 3, 5], ['sec:gate', 7, 13], ['sec:gate#', 15, 17]]);
  assert.deepEqual(unitHashes('no headings here\n'), { all: contentHash('no headings here\n') });
  recordVerdict(root, file, 'PASS');
  assert.deepEqual(changedUnits(root, file), []);
  writeFileSync(file, readFileSync(file, 'utf8').replace('claim one', 'claim one, revised'));
  assert.deepEqual(changedUnits(root, file), ['sec:gate']);
  assert.equal(gateStatus(root, file).verdict, null);
  recordVerdict(root, file, 'MERIT');
  assert.equal(gateStatus(root, file).verdict, 'MERIT');
});

test('a run reviewer row keeps the unchanged unit covered after a Markdown edit', t => {
  const root = tmpVault('rv-gate-run-unit-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'draft.md');
  const text = '# Stable\n\nStill the same.\n\n## Edited\n\nOriginal.\n';
  writeFileSync(file, text);
  const digest = createHash('sha256').update(readFileSync(join(REPO_ROOT, 'agents/run-reviewer.md'))).digest('hex');
  recordVerdict(root, file, 'PASS', undefined, undefined, new Date(), { run: 'run-abcdef012345', reviewer: digest });
  writeFileSync(file, text.replace('Original.', 'Revised.'));
  assert.deepEqual(changedUnits(root, file), ['sec:edited']);
});

test('a Markdown table row is its own unit keyed by its first cell, and gate evidence --changed after a one-row edit lists that row only', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const md = (init) => `# Ref\n\n## Commands\n\nIntro.\n\n| Command | Does |\n|---|---|\n| \`init\` | ${init} |\n| \`gate\` | \`a\\|b\` |\n| \`gate\` | dup |\n\nAfter.\n\n| not | a table |\n`;
  writeFileSync(join(root, 'docs', 'ref.md'), md('Scaffold.'));
  assert.deepEqual(mdUnits(md('Scaffold.')).map((u) => [u.unit, u.start, u.end]), [
    ['sec:ref', 1, 1], ['sec:commands', 3, 15], ['sec:commands/init', 9, 9], ['sec:commands/gate', 10, 10], ['sec:commands/gate#', 11, 11],
  ]);
  assert.deepEqual(unitHashes('# A\n\ntext\n'), { 'sec:a': contentHash('# A\n\ntext') }, 'a section without a table hashes as before');
  assert.equal(gateCli(root, vault, 'record', 'docs/ref.md', 'PASS').code, 0);
  writeFileSync(join(root, 'docs', 'ref.md'), md('Scaffold a vault.'));
  const r = gateCli(root, vault, 'evidence', 'docs/ref.md', '--changed');
  assert.equal(r.code, 0, r.err);
  assert.equal(listed(r.out), 'changed units: sec:commands/init\nunit sec:commands/init docs/ref.md:9-9 prose\n');
  // Prose outside the table still reopens the section, and only the section.
  writeFileSync(join(root, 'docs', 'ref.md'), md('Scaffold.').replace('Intro.', 'Intro, revised.'));
  assert.deepEqual(changedUnits(root, join(root, 'docs', 'ref.md')), ['sec:commands']);
});

// Exact unit bytes are a persisted ledger contract: changing these hashes reopens previously reviewed units.
// To print these pins, save the following as /tmp/rv-unit-pins.mjs and run from the repo: node /tmp/rv-unit-pins.mjs
// import { readFileSync } from 'node:fs';
// const { unitHashes } = await import(process.cwd() + '/bin/lib/gate.ts');
// console.log(unitHashes(readFileSync('test/fixtures/teach/lessons/0001-good.html')));
// console.log(unitHashes('# A\n\ntext\n\n## B\n\n| k | v |\n|---|---|\n| x | y |\n', null, 'a.md'));
test('unitHashes over the shared parseBlocks keeps the hashes ledger rows were keyed to (spec 13)', () => {
  const f = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'teach', 'lessons', '0001-good.html');
  assert.deepEqual(unitHashes(readFileSync(f)), {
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
    // Fixture follow-up line changed on 2026-12-13.
    followup: '5792a1fa0fcc43dcd2323bf12f7eedb5b780485da4aad4d5239fabbdecff826a',
    // Fixture labels changed on 2026-12-13.
    rest: '20af1f98117ffce003a7a826ed31fc9faa6b58431ba34927e6c48e26a960dad5',
  });
});

test('a Markdown draft is cut into its own sections whatever data-block HTML it quotes, and a lesson page is cut as before', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const md = (rule) => `# Format\n\nWrite a note as \`<p data-block="note">\`.\n\n## Example\n\n\`\`\`html\n<section data-block="mission"><p>m</p></section>\n<section data-block="fact"><p>f</p></section>\n\`\`\`\n\n## Rules\n\n${rule}\n`;
  const file = join(root, 'docs', 'format.md');
  writeFileSync(file, md('One rule.'));
  assert.deepEqual(Object.keys(unitHashes(readFileSync(file), null, file)), ['sec:format', 'sec:example', 'sec:rules']);
  assert.equal(gateCli(root, vault, 'record', 'docs/format.md', 'PASS').code, 0);
  writeFileSync(file, md('One rule, revised.'));
  assert.deepEqual(changedUnits(root, file), ['sec:rules']);
  const r = gateCli(root, vault, 'evidence', 'docs/format.md', '--changed');
  assert.equal(listed(r.out), 'changed units: sec:rules\nunit sec:rules docs/format.md:12-14 prose\n', r.err);
  // Regenerate the persisted ledger pins: node /tmp/rv-unit-pins.mjs (script above the spec 13 test).
  // A Markdown file with no data-block text keeps the hashes its ledger rows were keyed to.
  assert.deepEqual(unitHashes('# A\n\ntext\n\n## B\n\n| k | v |\n|---|---|\n| x | y |\n', null, join(root, 'a.md')), {
    'sec:a': 'd22b769515dfe6ca62b802e396c03708b2d0992608de48bbdcaf3544a31e4f12',
    'sec:b': '5cf51c0783ce360dcec432f24b59c128437d5880a453afae3e941e0c8a26dbd8',
    'sec:b/x': '149f958a2ac77025c943700ae54fa157052ab0a2d3ae363e2613b0bf011e7e06',
  });
  // An HTML lesson given its path gets the units and hashes pinned above.
  const lesson = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'teach', 'lessons', '0001-good.html');
  assert.deepEqual(unitHashes(readFileSync(lesson), null, lesson), { ...unitHashes(readFileSync(lesson)), 'script:../assets/quiz.js': 'c88961ca29f62717915122a4abd516711ad16cd1ba0cce1eb03b62409a6d38b7' });
});

// ---- code links (spec 15 D4) ----
import { codeRepo, LUA_A } from './helpers.mjs';
import { codeLang } from '../bin/lib/gate.ts';
import { LANGS } from '../bin/lib/codelinks.ts';
import { parseProjectConfig } from '../bin/lib/projectconfig.ts';
import { loadSchema } from '../bin/lib/schema.ts';

function codeCli(cwd, ...args) {
  const r = spawnSync(process.execPath, [CLI, 'gate', ...args], { cwd, encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: '/nonexistent-env-vault' }) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('a linked declaration is a sym: unit: the ledger keys it, an edit outside it passes by unit, a move keeps it', () => {
  const { root } = codeRepo();
  const a = join(root, 'src', 'a.lua');
  assert.deepEqual(codeLang(root, a).lang, LANGS['.lua']);
  assert.equal(codeLang(root, join(root, 'docs', 'd.md')), null);
  assert.deepEqual(changedUnits(root, a), ['sym:f']);
  assert.equal(gateStatus(root, a).verdict, null);
  const row = recordVerdict(root, a, 'MERIT', 'in-game call not runnable here');
  assert.deepEqual(Object.keys(row.units), ['sym:f']);
  assert.equal(gateStatus(root, a).verdict, 'MERIT');
  // An edit outside every unit (the file header) passes by unit; a body edit reopens the unit.
  writeFileSync(a, LUA_A.replace('local _, ns = ...', 'local addon, ns = ...'));
  assert.deepEqual(changedUnits(root, a), []);
  assert.equal(gateStatus(root, a).verdict, 'MERIT (by unit)');
  writeFileSync(a, LUA_A.replace('  return 1', '  return 2'));
  assert.deepEqual(changedUnits(root, a), ['sym:f']);
  assert.equal(gateStatus(root, a).verdict, null);
  // Moving the whole block to the end of the file leaves its hash, and the verdict, in place.
  const block = '-- per 2026-01-01-fx-doc\nlocal function f()\n  return 1\nend\n';
  writeFileSync(a, LUA_A.replace(block, '') + 'function ns.other()\nend\n\n' + block);
  assert.equal(gateStatus(root, a).verdict, 'MERIT (by unit)');
  // A pin bump is not a change to the unit.
  writeFileSync(a, LUA_A.replace('2026-01-01-fx-doc', '2026-01-01-fx-doc@dep=1.2.3'));
  recordVerdict(root, a, 'PASS');
  writeFileSync(a, LUA_A.replace('2026-01-01-fx-doc', '2026-01-01-fx-doc@dep=9'));
  assert.equal(gateStatus(root, a).verdict, 'PASS (by unit)');
});

test('gatedFiles includes a code.globs file only when it has an attached link', () => {
  const { root, vault, cfg } = codeRepo();
  writeFileSync(join(root, 'src', 'plain.lua'), 'local x = 1\n');
  writeFileSync(join(root, 'src', 'loose.lua'), '-- 2026-01-01-fx-doc\n  local function nested() end\n');
  const parsed = parseProjectConfig(readFileSync(join(root, '.research-vault.json'), 'utf8'), loadSchema(REPO_ROOT));
  assert.deepEqual(gatedFiles(root, vault, parsed), [join(root, 'src', 'a.lua'), join(root, 'src', 'b.lua')]);
  assert.deepEqual(gatedFiles(root, vault, { ...cfg, code: undefined }), [], 'no code block, no code file gated');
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
        assert.deepEqual(gatedFiles(root, vault, { vault: 'research', [source]: { globs } }), expected);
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
        assert.deepEqual(gatedFiles(root, vault, cfg), [inside]);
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
    assert.doesNotThrow(() => { files = gatedFiles(root, vault, cfg); });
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
    'unit sym:ns.behind src/c.lua:1-3 stale (dep 1.0.0 -> 1.2.3)',
    'unit sym:ns.two src/c.lua:5-9 stale (time)',
  ].join('\n') + '\n');
  const rec = codeCli(root, 'record', 'src/c.lua', 'PASS');
  assert.equal(rec.code, 0, rec.err);
  const ledger = JSON.parse(readFileSync(join(root, LEDGER_FILENAME), 'utf8').trim());
  assert.deepEqual(Object.keys(ledger.units), ['sym:ns.behind', 'sym:ns.two']);
  assert.equal(codeCli(root, 'status', 'src/c.lua', '--check').code, 0);
  const j = JSON.parse(codeCli(root, 'evidence', 'src/c.lua', '--json').out);
  assert.deepEqual(j.units.map((u) => u.unit), ['sym:ns.behind', 'sym:ns.two']);
});

// Absent state (spec 15 D7): one argument is today's { all }; a .lua file in a repo without a code
// block is one unit; evidence --changed on a markdown draft is today's output with no unit line.
test('unitHashes and gate evidence without a code block are today\'s', () => {
  assert.deepEqual(unitHashes(Buffer.from(LUA_A)), { all: createHash('sha256').update(LUA_A).digest('hex') });
  const { root } = codeRepo({ code: false });
  assert.deepEqual(changedUnits(root, join(root, 'src', 'a.lua')), ['all']);
  assert.equal(codeLang(root, join(root, 'src', 'a.lua')), null);
  writeFileSync(join(root, 'docs', 'reply.md'), 'See 2026-01-01-fx-experiment and https://nowhere.example/x.\n');
  const r = codeCli(root, 'evidence', 'docs/reply.md', '--changed');
  assert.equal(listed(r.out), '2026-01-01-fx-experiment [experiment, active]\nuncovered: https://nowhere.example/x\nchanged units: all\n');
  assert.doesNotMatch(r.out, /^unit /m);
});

test('a row carries the reviewer hash; a row from another reviewer counts for nothing; a row without the field keeps standing (spec 18 D3)', () => {
  const vault = fixtureVault();
  const root = boundRepo(vault);
  const file = join(root, 'docs', 'reply.md');
  writeFileSync(file, 'hello\n\n## One\n\ntext\n');
  const row = recordVerdict(root, file, 'PASS');
  assert.equal(row.reviewer, contentHash(readFileSync(join(REPO_ROOT, 'agents', 'claims-reviewer.md'))));
  assert.equal(reviewerHash(), row.reviewer);
  assert.equal(gateStatus(root, file).verdict, 'PASS');
  const ledger = join(root, LEDGER_FILENAME);
  writeFileSync(ledger, JSON.stringify({ ...row, reviewer: 'f'.repeat(64) }) + '\n');
  const s = gateStatus(root, file);
  assert.equal(s.verdict, null);
  assert.equal(s.reviewerChanged, true);
  assert.deepEqual(changedUnits(root, file), ['sec:preamble', 'sec:one'], 'its units cover nothing');
  const r = gateCli(root, vault, 'status', 'docs/reply.md');
  assert.ok(r.out.startsWith('docs/reply.md: none (reviewer changed) @ '), r.out);
  const { reviewer, ...old } = row;
  writeFileSync(ledger, JSON.stringify(old) + '\n');
  const t = gateStatus(root, file);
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

test('image bytes reopen only img; caption and alt between fact paragraphs also reopen rest', () => {
  const { root, page, write, png } = imageRepo();
  assert.deepEqual(Object.keys(unitHashes(readFileSync(page), null, page)).sort(), ['example', 'fact:0', 'fact:1', 'img:../assets/shot.png', 'mission', 'rest']);
  recordVerdict(root, page, 'PASS');
  assert.deepEqual(changedUnits(root, page), []);
  writeFileSync(png, PNG_B);
  assert.deepEqual(changedUnits(root, page), ['img:../assets/shot.png']);
  writeFileSync(png, PNG_A);
  write({ cap: 'A new caption' });
  assert.deepEqual(changedUnits(root, page), ['rest', 'img:../assets/shot.png']);
  write({ alt: 'a different alt' });
  assert.deepEqual(changedUnits(root, page), ['rest', 'img:../assets/shot.png']);
});

test('a figure inside an example block reopens that block as well as its img: unit; an <img> with no <figure> hashes its own tag', () => {
  const { root, page, write } = imageRepo({ example: true });
  recordVerdict(root, page, 'PASS');
  write({ cap: 'Changed' });
  assert.deepEqual(changedUnits(root, page).sort(), ['example', 'img:../assets/shot.png']);
  const html = readFileSync(page, 'utf8').replace(/<figure>|<\/figure>|<figcaption>[^<]*<\/figcaption>/g, '');
  writeFileSync(page, html);
  const before = unitHashes(html, null, page)['img:../assets/shot.png'];
  writeFileSync(page, html.replace('alt="a terminal"', 'alt="b"'));
  assert.notEqual(unitHashes(readFileSync(page), null, page)['img:../assets/shot.png'], before);
});

test('a missing image file is still an img: unit and changes when the file appears', () => {
  const { root, page, png } = imageRepo();
  rmSync(png);
  recordVerdict(root, page, 'PASS');
  assert.ok('img:../assets/shot.png' in unitHashes(readFileSync(page), null, page));
  writeFileSync(png, PNG_A);
  assert.deepEqual(changedUnits(root, page), ['img:../assets/shot.png']);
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
    const result = gateCli(root, vault, 'record', file, verdict);
    assert.deepEqual([result.code, result.out, result.err, existsSync(join(root, LEDGER_FILENAME))], [1, '',
      'gate: ws/lessons/0001-x.html has a changed unit whose name cannot be printed as it is ("topic" [name screened]); give it a plain name; nothing recorded\n',
      false]);
  });
}

test('gate record screens the lesson filename when refusing a changed marked unit', (t) => {
  const { root } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  const file = 'ws/lessons/0001-\u200bx.html';
  writeFileSync(join(root, file), '<section data-block="top\u200bic">One.</section>');
  const result = gateCli(root, vault, 'record', file, 'PASS');
  assert.deepEqual([result.code, result.err, existsSync(join(root, LEDGER_FILENAME))], [1,
    'gate: "ws/lessons/0001-x.html" [name screened] has a changed unit whose name cannot be printed as it is ("topic" [name screened]); give it a plain name; nothing recorded\n',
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
  const recorded = gateCli(root, vault, 'record', file, 'PASS');
  assert.equal(recorded.code, 0, recorded.err);
  assert.equal(recorded.out, 'recorded claims PASS for ws/lessons/0001-x.html @ 87fe244f76fe\n');
  const status = gateCli(root, vault, 'status', file, '--check');
  assert.equal(status.code, 0, status.err);
});

test('gate record writes FAIL-as-sent for a changed lesson block with a marked name', (t) => {
  const { root, vault, file } = lessonWithHiddenBlock(t);
  const result = gateCli(root, vault, 'record', file, 'FAIL-as-sent');
  assert.deepEqual([result.code, result.out, result.err], [0,
    'recorded claims FAIL-as-sent for ws/lessons/0001-x.html @ 1c2f1439a915\n', '']);
  assert.deepEqual(ledgerRows(root).map((row) => [row.verdict, row.file]), [['FAIL-as-sent', 'ws/lessons/0001-x.html']]);
});

test('recordVerdict throws UNIT_NAME_SCREENED without creating a ledger for a changed marked name', (t) => {
  const { root, file } = lessonWithHiddenBlock(t);
  assert.throws(() => recordVerdict(root, file, 'PASS'), { code: 'UNIT_NAME_SCREENED' });
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false);
});

test('gate evidence --changed screens a lesson image unit in text and preserves it in JSON', (t) => {
  const { root, vault, file } = lessonWithHiddenSrc(t);
  const result = gateCli(root, vault, 'evidence', file, '--changed');
  const json = gateCli(root, vault, 'evidence', file, '--changed', '--json');
  assert.equal(result.code, 0, result.err);
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(JSON.parse(json.out).changed, ['mission', 'rest', 'img:../assets/ab\u200bc.png']);
  assert.equal(listed(result.out), 'changed units: mission, rest, "img:../assets/abc.png" [name screened]\n');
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
  assert.equal(listed(result.out), 'changed units: sec:claim\nunit sec:claim "ab.md" [name screened]:1-1 prose\n');
});

test('gate evidence --changed screens a code symbol on its unit range line', (t) => {
  const { root, vault, cfg } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cfg.code.languages['.lua'] = { comment: '^\\s*--(.*)', decl: '^local function ([^(]+)\\(' };
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg));
  writeFileSync(join(root, 'src/a.lua'), '-- 2026-01-01-fx-doc\nlocal function f\u200bg()\nend\n');
  const result = gateCli(root, vault, 'evidence', 'src/a.lua', '--changed');
  assert.equal(result.code, 0, result.err);
  assert.equal(listed(result.out), '2026-01-01-fx-doc [source, active]\nchanged units: "sym:fg" [name screened]\nunit "sym:fg" [name screened] src/a.lua:1-3 ok\n');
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
    'unit sym:f src/a.lua:1-3 stale (dep 1.0.0 -> (hidden: not a version))',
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
  assert.equal(renderChangedUnits(root, join(root, 'src/a.lua'), ['sym:f'], units),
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
  const result = gateCli(root, vault, 'record', file, 'PASS');
  assert.equal(result.code, 0, result.err);
  assert.equal(ledgerRows(root)[0].file, 'docs/a  b\u200b.md');
  assert.equal(result.out, 'recorded claims PASS for "docs/a b.md" [name screened] @ 0eee241f2891\n');
});

test('gate record screens the user path on a draft-changed refusal', (t) => {
  const { root, vault } = codeRepo({ code: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = 'docs/a\u200bb.md';
  writeFileSync(join(root, file), '# Claim\n');
  const result = gateCli(root, vault, 'record', `./${file}`, 'PASS', '--expect', '0'.repeat(64));
  assert.deepEqual([result.code, result.out], [1, '']);
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false);
  assert.equal(result.err,
    'gate: "./docs/ab.md" [name screened] or a file beside it changed since gate evidence (review hash 000000000000, now e9ab7c00e97f); nothing recorded\n');
});

test('gate screens the user path on an unbound-draft refusal', (t) => {
  const root = realpathSync(tmpVault('rv-gate-unbound-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'vault'));
  writeFileSync(join(root, 'ab\u200b.md'), '# Claim\n');
  const result = gateCli(root, vault, 'record', './ab\u200b.md', 'PASS');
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
  assert.equal(r.out, 'review hash: a2a7b38f2f20a8e7ba9e3ebb648c85d375a80b1777b3612ca795c33859bc1bb2\n');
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
  assert.equal(r.out, 'review hash: b68ffc80500e5567dedfa8046d145bc8b398dfd672bd42b84a077bb46d5fdbe2\n');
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
  assert.equal(renderEvidence(evidenceFor(page, vault)), `image: ${path} sha256:b1ff9c8ea3a780bad09b346c423d2d0e46815926879b18e841d928376a946640\n`);
});

test('a reference page shares the path: its images are img: units too', () => {
  const { root } = imageRepo();
  mkdirSync(join(root, 'ws', 'reference'));
  const ref = join(root, 'ws', 'reference', 'r.html');
  writeFileSync(ref, '<div data-block="note"><figure><img src="../assets/shot.png" alt="t"><figcaption>c</figcaption></figure></div>');
  assert.deepEqual(Object.keys(unitHashes(readFileSync(ref), null, ref)), ['note', 'rest', 'img:../assets/shot.png']);
});

test('a lesson with no image has the units and hashes it had before image units', () => {
  const f = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'teach', 'lessons', '0001-good.html');
  const u = unitHashes(readFileSync(f), null, f);
  // Persisted ledger compatibility; regenerate: node /tmp/rv-unit-pins.mjs (script above the spec 13 test).
  assert.equal(u.mission, '1e495a726619cc2b3d278a380870119ef5c906d411b8aa374c949af8c4093b9d');
  assert.equal(u['fact:0'], 'ad47b501da76642ec606c953af1346f5bff9952302b527710a56a33a5d2de653');
  assert.equal(u.step, 'ac86fe13d81803cbc782f402f66bffc4dba25a91e1d21505b1c0a61c38dcff30');
  assert.ok(!Object.keys(unitHashes(readFileSync(f), null, f)).some((k) => k.startsWith('img:')));
});

test('an <img> named in prose with no src is no unit', () => {
  const html = '<section data-block="mission"><p>Use an <img> with a <figcaption>.</p></section>';
  assert.deepEqual(Object.keys(unitHashes(html, null, join(tmpdir(), 'ws', 'lessons', 'x.html'))), ['mission', 'rest']);
});

test('gate status, gate staged and the stop hook see an image that changed or vanished, and a draft with no image keeps its exact-bytes verdict', () => {
  const { root, page, png } = imageRepo();
  const vault = fixtureVault();
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { env: testEnv(), encoding: 'utf8' });
  git('init', '-q');
  gateCli(root, vault, 'record', 'ws/lessons/0001-x.html', 'PASS');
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
    assert.ok(`img:${src}` in unitHashes(readFileSync(page), null, page));
    assert.equal(gateCli(root, vault, 'record', 'ws/lessons/0001-x.html', 'PASS').code, 0);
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
    recordVerdict(root, page, 'PASS');
    writeFileSync(page, lesson('d', where));
    assert.deepEqual(changedUnits(root, page).sort(), [unit, 'img:../assets/shot.png'].sort(), where);
    writeFileSync(page, lesson('c', where));
    writeFileSync(png, PNG_B);
    assert.deepEqual(changedUnits(root, page), ['img:../assets/shot.png'], where);
  }
});

test('referencedImages lists an image by existence without reading it, and no image for a page it cannot read', (t) => {
  const { root, page, png } = imageRepo();
  chmodSync(png, 0o000);
  t.after(() => { chmodSync(png, 0o644); chmodSync(page, 0o644); });
  assert.deepEqual(referencedImages(page), [png]);
  chmodSync(page, 0o000);
  assert.deepEqual(referencedImages(page), []);
});

test('an unreadable gated page that is not staged does not stop gate staged, and a staged deletion of its image alone selects nothing', (t) => {
  const { root, page, png } = imageRepo();
  const vault = fixtureVault();
  const git = (...a) => spawnSync('git', ['-C', root, ...a], { env: testEnv(), encoding: 'utf8' });
  git('init', '-q');
  gateCli(root, vault, 'record', 'ws/lessons/0001-x.html', 'PASS');
  git('-c', 'user.email=a@b', '-c', 'user.name=t', 'add', '-A');
  git('-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'c');
  git('rm', '-q', 'ws/assets/shot.png');
  assert.equal(gateStatus(root, page).verdict, null, 'gate status sees the deletion');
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
  gateCli(root, vault, 'record', 'ws/lessons/0001-x.html', 'PASS');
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

test('a workspace README.md is gated: an edit after its verdict shows in gate changed and the Stop hook check; no README adds nothing (issue 66)', () => {
  const { root, vault } = workspaceRepo();
  const without = gatedFiles(root, vault, {});
  const readme = join(root, 'learn/k8s/README.md');
  writeFileSync(readme, '# Fx\n\n## Lesson map\n\nOne group.\n');
  assert.deepEqual(gatedFiles(root, vault, {}).sort(), [...without, readme].sort());
  for (const f of [...without, readme]) recordVerdict(root, f, 'PASS');
  assert.deepEqual(missingGates(root, vault, {}, 0), []);
  appendFileSync(readme, 'Edited.\n');
  assert.deepEqual(changedUnits(root, readme), ['sec:lesson-map']);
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
  assert.equal(gateCli(root, vault, 'record', 'docs/ev.md', 'PASS').code, 0);
  if (from) writeFileSync(file, EV_MD.replace(from, to));
  const ev = (...a) => { const r = gateCli(root, vault, 'evidence', 'docs/ev.md', ...a); assert.equal(r.code, 0, r.err); return r.out; };
  return { root, ev };
}
const evIds = (out) => out.split('\n').filter((l) => /^\d{4}-/.test(l));

test('gate evidence --changed lists the changed section\'s comment ids and --extra, and no unchanged section\'s ids', () => {
  const { ev } = evRepo('Alpha text.', 'Alpha text, revised.');
  assert.equal(listed(ev('--changed')), '2026-01-01-fx-doc [source, active]\nchanged units: sec:alpha\nunit sec:alpha docs/ev.md:3-6 prose\n');
  assert.deepEqual(evIds(ev('--changed', '--extra', '2026-01-01-old')), ['2026-01-01-fx-doc [source, active]', '2026-01-01-old [note, active, STALE]']);
});

test('gate evidence --changed: a changed row lists its own ids; a changed row with none lists its section\'s, from the lines outside rows', () => {
  assert.deepEqual(evIds(evRepo('Gate, per', 'Gate the draft, per').ev('--changed')), ['2026-01-01-old [note, active, STALE]']);
  const out = evRepo('Init.', 'Init a vault.').ev('--changed');
  assert.deepEqual(evIds(out), ['2026-01-01-fx-experiment [experiment, active]']);
  assert.match(out, /^changed units: sec:beta\/init$/m);
});

test('gate evidence --changed: a changed unit with no citation in range, or no changed unit, lists the whole file\'s', () => {
  assert.deepEqual(evIds(evRepo('Delta text.', 'Delta text, revised.').ev('--changed')), EV_ALL);
  assert.deepEqual(evIds(evRepo('| x | y |', '| x | z |').ev('--changed')), EV_ALL, 'a row with no id in a section with none');
  const none = evRepo().ev('--changed');
  assert.deepEqual(evIds(none), EV_ALL);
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
  const row = recordVerdict(root, join(root, 'docs', 'elsewhere.md'), 'MERIT');
  writeFileSync(join(root, LEDGER_FILENAME), JSON.stringify({ ...row, reviewer: 'f'.repeat(64) }) + '\n');
  assert.ok(gateCli(root, vault, 'status', 'docs/elsewhere.md').out.startsWith('docs/elsewhere.md: none (reviewer changed; 2 cited ids not in this vault) @ '));
  gateCli(root, vault, 'record', 'docs/elsewhere.md', 'MERIT');
  assert.ok(gateCli(root, vault, 'staged').out.startsWith('docs/elsewhere.md: MERIT\n'));
  // Only the changed unit's ids count: section B cites an id the vault holds, section A one it does not.
  writeFileSync(join(root, 'docs', 'split.md'), '# Split\n\n## A\n\n<!-- evidence: 2026-09-09-not-here -->\n\nOne.\n\n## B\n\n<!-- evidence: 2026-01-01-fx-experiment -->\n\nTwo.\n');
  gateCli(root, vault, 'record', 'docs/split.md', 'PASS');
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
  const { task: before, ...other } = unitHashes(html, null, page);
  editRequirements(req);
  const { task: after, ...otherAfter } = unitHashes(html, null, page);
  assert.notEqual(after, before);
  assert.deepEqual(otherAfter, other);
});

test('a claims verdict for a task is stale after its requirements change', (t) => {
  const { root, page, req } = taskRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const html = readFileSync(page, 'utf8').replace('data-shape="project"', 'data-shape="task"').replace('data-block="step"', 'data-block="task"');
  writeFileSync(page, html);
  recordVerdict(root, page, 'PASS');
  assert.equal(gateStatus(root, page).verdict, 'PASS');
  editRequirements(req);
  assert.equal(gateStatus(root, page).verdict, null);
});

test('a checked project keeps the unit hashes from before the task shape', () => {
  const page = join(TASK_FIXTURE, 'lessons/0001-files.html');
  // Recorded with unitHashes on base commit 1f179e1.
  assert.deepEqual(unitHashes(readFileSync(page), null, page), {
    mission: '73acde4a392d6309b74573c73cecb1ddc000a23a444ed00c7573435eacfcbae0',
    step: 'aa5cf1b604e007f45211766001f84627cad6f7605842d93f38d414202e0634ff',
    sources: '53a2292e807e0468f8e7b352c6101cbd3c52a7affc03b9b4a80ccceac2117029',
    // Fixture follow-up line changed on 2026-12-13.
    followup: 'd07904d361835a349d52d73d322d56855ca09ff0a012c5b98a59eb786c6e7166',
    rest: 'f1b20cf909b60c0b11841864d8deeadebb8d94bcab8d9eb269fe32f39e0b9216',
    'script:../assets/quiz.js': 'c88961ca29f62717915122a4abd516711ad16cd1ba0cce1eb03b62409a6d38b7',
  });
});

test('an edit to requirements.json reopens the step unit alone, and gate status --check exits 1', () => {
  const vault = fixtureVault();
  const { root, page, req } = taskRepo(vault);
  assert.equal(gateCli(root, vault, 'record', TASK_PAGE, 'PASS').code, 0);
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
  gateCli(root, vault, 'record', TASK_PAGE, 'PASS');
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
  const bare = unitHashes(html).step;
  assert.notEqual(unitHashes(html, null, page).step, bare);
  rmSync(req);
  assert.equal(unitHashes(html, null, page).step, bare);
});

test('a row written before units still gives a checked task\'s exact bytes their verdict', () => {
  const { root, page } = taskRepo();
  // Isolate the legacy step exception from the new script requirement.
  writeFileSync(page, readFileSync(page, 'utf8').replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/gi, ''));
  appendFileSync(join(root, LEDGER_FILENAME), JSON.stringify({ event: 'claims', file: TASK_PAGE, sha256: contentHash(readFileSync(page)), verdict: 'PASS' }) + '\n');
  assert.equal(gateStatus(root, page).verdict, 'PASS');
});

test('an edit to the step block\'s text alone reopens the step unit, and gate status --check exits 1', () => {
  const vault = fixtureVault();
  const { root, page } = taskRepo(vault);
  assert.equal(gateCli(root, vault, 'record', TASK_PAGE, 'PASS').code, 0);
  writeFileSync(page, readFileSync(page, 'utf8').replace('Reset the task\'s folder', 'Reset the task folder'));
  assert.equal(gateCli(root, vault, 'changed', TASK_PAGE).out, 'changed units: step\n');
  assert.equal(gateCli(root, vault, 'status', TASK_PAGE, '--check').code, 1);
});

test('taskFile is null for a page outside lessons/ and for a lesson with no four-digit number, beside an existing requirements file', () => {
  const { root, page, req } = taskRepo();
  assert.equal(taskFile(page), req);
  for (const rel of ['reference/0001-x.html', 'lessons/files/0001-x.html', 'lessons/x.html']) {
    const f = join(root, 'ws', rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, '<section data-block="step"><p>s</p></section>');
    assert.equal(taskFile(f), null, rel);
  }
});

// R-10: literal pages keep the regression independent of the lesson fixtures.
function residualDraft(t, html) {
  const root = tmpVault('rv-rest-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'page.html');
  writeFileSync(file, html);
  recordVerdict(root, file, 'PASS');
  return { root, file };
}
const differing = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);

test('R10 text between blocks reopens rest', (t) => {
  const html = '<section data-block="note">one</section><section data-block="sources">two</section>';
  const { root, file } = residualDraft(t, html);
  writeFileSync(file, html.replace('</section>', '</section>added'));
  assert.deepEqual(changedUnits(root, file), ['rest']);
  assert.equal(gateStatus(root, file).verdict, null);
});
test('R10 fact text outside paragraphs reopens rest', (t) => {
  const html = '<section data-block="fact"><p>one</p><p>two</p></section>';
  const { root, file } = residualDraft(t, html);
  writeFileSync(file, html.replace('</section>', 'added</section>'));
  assert.deepEqual(changedUnits(root, file), ['rest']);
});
test('R10 quiz heading reopens rest', (t) => {
  const html = '<section data-block="quiz"><h2>Quiz</h2><script data-quiz>{"items":[{"q":"one"}]}</script></section>';
  const { root, file } = residualDraft(t, html);
  writeFileSync(file, html.replace('Quiz', 'Test'));
  assert.deepEqual(changedUnits(root, file), ['rest']);
});
test('R10 fact paragraph edit leaves rest covered', () => {
  const html = '<section data-block="fact"><p>one</p><p>two</p></section>';
  const before = unitHashes(html);
  assert.ok(before.rest);
  assert.deepEqual(differing(before, unitHashes(html.replace('two', 'three'))), ['fact:1']);
});
test('R10 residual separators distinguish moving text across a span', () => {
  const before = '<section data-block="fact">sentence<p>one</p></section>';
  const after = '<section data-block="fact"><p>one</p>sentence</section>';
  assert.deepEqual(differing(unitHashes(before), unitHashes(after)), ['rest']);
});
test('R10 repeated blocks have independent collision-free units', (t) => {
  const html = '<div data-block="note">one</div><div data-block="note">two</div><div data-block="note#2">three</div>';
  const { root, file } = residualDraft(t, html);
  const before = unitHashes(html);
  assert.deepEqual(Object.keys(before), ['note', 'note#3', 'note#2', 'rest']);
  writeFileSync(file, html.replace('two', 'second'));
  assert.deepEqual(changedUnits(root, file), ['note#3']);
  writeFileSync(file, html.replace('one', 'first'));
  assert.deepEqual(changedUnits(root, file), ['note']);
  assert.deepEqual(differing(before, unitHashes(html.replace('two', 'second'))), ['note#3']);
  assert.deepEqual(differing(before, unitHashes(html.replace('one', 'first'))), ['note']);
});
test('R10 byte walk covers every raw position outside canonical quiz JSON', (t) => {
  const json = '{"title":"Quiz","items":[{"q":"one"},{"q":"two"}]}';
  const html = 'before<div data-block="note">ordinary</div>between<section data-block="fact">lead<p>one</p>gap<p>two</p>end</section><section data-block="quiz"><h2>Quiz</h2><script data-quiz>' + json + '</script>tail</section><section data-block="step">do</section><figure><img src="assets/a.svg"><figcaption>caption</figcaption></figure><div data-block="note">repeat</div><script src="assets/a.js"></script>after';
  const { root, file } = residualDraft(t, html);
  writeFileSync(join(root, 'MISSION.md'), '# Mission');
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'assets', 'a.svg'), '<svg/>');
  writeFileSync(join(root, 'assets', 'a.js'), 'script');
  const hashes = (text) => unitHashes(text, null, file);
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
  recordVerdict(root, file, 'PASS');
  writeFileSync(asset, 'two');
  assert.deepEqual(changedUnits(root, file), ['script:assets/a.js']);
  assert.equal(gateStatus(root, file).verdict, null);
  rmSync(asset);
  assert.deepEqual(changedUnits(root, file), ['script:assets/a.js']);
  assert.equal(gateStatus(root, file).verdict, null);
});
for (const edited of [false, true]) test(`R10 legacy row ${edited ? 'reopens residual edits' : 'retains exact bytes without scripts'}`, (t) => {
  const html = '<div data-block="note">one</div>';
  const { root, file } = residualDraft(t, html);
  writeFileSync(join(root, LEDGER_FILENAME), JSON.stringify({ event: 'claims', file: 'page.html', verdict: 'PASS', sha256: contentHash(html), units: { note: contentHash('one') } }) + '\n');
  if (edited) writeFileSync(file, html + 'added');
  assert.equal(gateStatus(root, file).verdict, edited ? null : 'PASS');
  if (edited) assert.deepEqual(changedUnits(root, file), ['rest']);
});

test('R10 shipped exemption and passed old copies survive plugin upgrades', async (t) => {
  const root = tmpVault('rv-shipped-script-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Relocation exercises the existing import.meta.url plugin root; never alter installed assets.
  const plugin = join(root, 'plugin');
  cpSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bin'), join(plugin, 'bin'), { recursive: true });
  cpSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'schema'), join(plugin, 'schema'), { recursive: true });
  const assets = join(plugin, 'skills', 'research-teach', 'assets');
  cpSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'research-teach', 'assets'), assets, { recursive: true });
  writeFileSync(join(plugin, 'package.json'), '{"type":"module"}');
  const { changedUnits: pending, recordVerdict: record } = await import(join(plugin, 'bin', 'lib', 'gate.ts'));
  const ws = join(root, 'workspace');
  mkdirSync(join(ws, 'assets'), { recursive: true });
  writeFileSync(join(ws, 'MISSION.md'), '# Mission');
  const file = join(ws, 'page.html');
  const html = '<div data-block="note">one</div><script src="assets/quiz.js"></script>';
  const shipped = join(assets, 'quiz.js'), local = join(ws, 'assets', 'quiz.js');
  writeFileSync(local, readFileSync(shipped));
  writeFileSync(file, html);
  assert.deepEqual(pending(ws, file), ['note', 'rest']);
  record(ws, file, 'PASS');
  writeFileSync(shipped, 'upgraded script');
  assert.deepEqual(pending(ws, file), []);
  writeFileSync(local, 'custom script');
  assert.deepEqual(pending(ws, file), ['script:assets/quiz.js']);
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
  const before = unitHashes(readFileSync(file), null, file);
  assert.deepEqual(Object.keys(before), ['note', 'rest']);
  writeFileSync(outside, 'two');
  writeFileSync(join(root, 'private/a.js'), 'two');
  assert.deepEqual(unitHashes(readFileSync(file), null, file), before);
});

test('R10 brand script edit reopens exactly its unit', (t) => {
  const { root, file } = scriptDraft(t, ['brand/b.js']);
  writeFileSync(join(root, 'brand/b.js'), 'one');
  recordVerdict(root, file, 'PASS');
  writeFileSync(join(root, 'brand/b.js'), 'two');
  assert.deepEqual(changedUnits(root, file), ['script:brand/b.js']);
});

test('R10 swapped script bytes reopen both path identities', (t) => {
  const { root, file } = scriptDraft(t, ['assets/a.js', 'assets/b.js']);
  writeFileSync(join(root, 'assets/a.js'), 'one');
  writeFileSync(join(root, 'assets/b.js'), 'two');
  recordVerdict(root, file, 'PASS');
  writeFileSync(join(root, 'assets/a.js'), 'two');
  writeFileSync(join(root, 'assets/b.js'), 'one');
  assert.deepEqual(changedUnits(root, file), ['script:assets/a.js', 'script:assets/b.js']);
});

for (const shipped of [false, true]) test(`R10 exact legacy script row ${shipped ? 'accepts current shipped bytes' : 'reopens own script'}`, (t) => {
  const { root, file } = scriptDraft(t, ['assets/quiz.js']);
  writeFileSync(join(root, 'assets/quiz.js'), shipped ? readFileSync(new URL('../skills/research-teach/assets/quiz.js', import.meta.url)) : 'own script');
  const row = recordVerdict(root, file, 'PASS');
  delete row.units['script:assets/quiz.js'];
  writeFileSync(join(root, LEDGER_FILENAME), JSON.stringify(row) + '\n');
  assert.equal(gateStatus(root, file).verdict, shipped ? 'PASS' : null);
  assert.deepEqual(changedUnits(root, file), shipped ? [] : ['script:assets/quiz.js']);
});

test('R10 nested edit changes inner and enclosing raw units only', () => {
  const html = '<div data-block="outer">before<section data-block="inner">one</section>after</div>';
  // Both whole-block hashes hold the inner text; rest holds only the outer tags.
  assert.deepEqual(Object.keys(unitHashes(html)), ['outer', 'inner', 'rest']);
  assert.deepEqual(differing(unitHashes(html), unitHashes(html.replace('one', 'two'))), ['outer', 'inner']);
});

test('R10 rest block reserves the residual name', () => {
  const html = '<div data-block="rest">one</div>outside';
  assert.deepEqual(Object.keys(unitHashes(html)), ['rest#2', 'rest']);
  assert.deepEqual(differing(unitHashes(html), unitHashes(html.replace('one', 'two'))), ['rest#2']);
  assert.deepEqual(differing(unitHashes(html), unitHashes(html + 'more')), ['rest']);
});

for (const name of ['fact', 'quiz']) test(`R10 second ${name} is a suffixed whole block`, () => {
  const inner = name === 'fact' ? '<p>one</p><p>two</p>' : '<script data-quiz>{"items":[{"q":"one"},{"q":"two"}]}</script>';
  const html = `<div data-block="${name}">${inner}</div><div data-block="${name}">${inner}</div>`;
  const before = unitHashes(html);
  assert.deepEqual(Object.keys(before), [`${name}:0`, `${name}:1`, `${name}#2`, 'rest']);
  const at = html.lastIndexOf('two');
  assert.deepEqual(differing(before, unitHashes(html.slice(0, at) + 'three' + html.slice(at + 3))), [`${name}#2`]);
});

for (const name of ['fact', 'quiz']) test(`R10 fallback ${name} inner text belongs only to whole block`, () => {
  const inner = name === 'fact' ? 'one' : '<script data-quiz>{one</script>';
  const html = `<div data-block="${name}">${inner}</div>`;
  assert.deepEqual(Object.keys(unitHashes(html)), [name, 'rest']);
  assert.deepEqual(differing(unitHashes(html), unitHashes(html.replace('one', 'two'))), [name]);
});

test('R10 two tags with one src retain two script units', (t) => {
  const { file } = scriptDraft(t, ['assets/a.js', 'assets/a.js']);
  assert.deepEqual(Object.keys(unitHashes(readFileSync(file), null, file)), ['note', 'rest', 'script:assets/a.js', 'script:assets/a.js#2']);
});

const quizHtml = '<div data-block="quiz"><script data-quiz>{"title":"Quiz","items":[{"q":"one"},{"q":"two"}]}</script></div>';
test('R10 quiz key beside items changes rest', () => {
  assert.deepEqual(differing(unitHashes(quizHtml), unitHashes(quizHtml.replace('Quiz', 'Test'))), ['rest']);
});
test('R10 quiz item added or removed changes rest and item units', () => {
  assert.deepEqual(differing(unitHashes(quizHtml), unitHashes(quizHtml.replace(',{"q":"two"}', ''))).sort(), ['quiz:1', 'rest']);
  assert.deepEqual(differing(unitHashes(quizHtml), unitHashes(quizHtml.replace('}]', '},{"q":"three"}]'))).sort(), ['quiz:2', 'rest']);
});
test('R10 quiz insignificant whitespace is exempt', () => {
  assert.deepEqual(unitHashes(quizHtml.replace('"items":', '"items" : ')), unitHashes(quizHtml));
});
test('R10 quiz item edit changes only that item', () => {
  assert.deepEqual(differing(unitHashes(quizHtml), unitHashes(quizHtml.replace('two', 'three'))), ['quiz:1']);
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
  recordVerdict(root, page, 'PASS');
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
  const before = unitHashes(html);
  assert.deepEqual(Object.keys(before), ['__proto__#2', 'rest']);
  assert.deepEqual(differing(before, unitHashes(html.replace('one', 'two'))), ['__proto__#2']);
});

test('R10 fact paragraph names cannot overwrite a real block', () => {
  const html = '<div data-block="fact:0">block</div><section data-block="fact"><p>one</p><p>two</p></section>';
  const before = unitHashes(html);
  assert.deepEqual(Object.keys(before), ['fact:0', 'fact:0#2', 'fact:1', 'rest']);
  assert.deepEqual(differing(before, unitHashes(html.replace('block</div>', 'edited</div>'))), ['fact:0']);
});

test('R10 image names cannot overwrite a real block or repeated image', (t) => {
  const { root, page, png } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const html = '<div data-block="img:../assets/shot.png">block</div><img src="../assets/shot.png"><img src="../assets/shot.png">';
  const before = unitHashes(html, null, page);
  assert.deepEqual(Object.keys(before), ['img:../assets/shot.png', 'rest', 'img:../assets/shot.png#', 'img:../assets/shot.png##']);
  writeFileSync(png, PNG_B);
  assert.deepEqual(differing(before, unitHashes(html, null, page)), ['img:../assets/shot.png#', 'img:../assets/shot.png##']);
});

test('R10 page without a teach workspace has no script unit', (t) => {
  const root = tmpVault('rv-no-workspace-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'assets'));
  mkdirSync(join(root, 'lessons'));
  writeFileSync(join(root, 'assets/a.js'), 'one');
  const html = '<div data-block="note">one</div><script src="../assets/a.js"></script>';
  assert.deepEqual(Object.keys(unitHashes(html, null, join(root, 'lessons/page.html'))), ['note', 'rest']);
});

test('R10 outer text after a nested block changes only the outer unit', () => {
  const html = '<div data-block="outer">before<section data-block="inner">one</section>after</div>';
  assert.deepEqual(differing(unitHashes(html), unitHashes(html.replace('after', 'edited'))), ['outer']);
});

test('R10 encoded script folders track served file bytes', (t) => {
  const { root } = scriptDraft(t, []);
  const page = join(root, 'lessons/page.html');
  const sources = ['../%61ssets/a.js', '/%61ssets/a.js', '../assets%2Fa.js'];
  const html = '<div data-block="note">one</div>' + sources.map((src) => `<script src="${src}"></script>`).join('') + '<script src="../%ZZssets/a.js"></script>';
  writeFileSync(join(root, 'assets/a.js'), 'one');
  const before = unitHashes(html, null, page);
  assert.deepEqual(Object.keys(before), ['note', 'rest', ...sources.map((src) => `script:${src}`)]);
  writeFileSync(join(root, 'assets/a.js'), 'two');
  assert.deepEqual(differing(before, unitHashes(html, null, page)), sources.map((src) => `script:${src}`));
});

test('R10 encoded image folders track served file bytes', (t) => {
  const { root, page, png } = imageRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sources = ['../%61ssets/shot.png', '/%61ssets/shot.png', '../assets%2Fshot.png'];
  const html = '<div data-block="note">one</div>' + sources.map((src) => `<img src="${src}">`).join('') + '<img src="../%ZZssets/shot.png">';
  const before = unitHashes(html, null, page);
  writeFileSync(png, PNG_B);
  assert.deepEqual(differing(before, unitHashes(html, null, page)), sources.map((src) => `img:${src}`));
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
  const rec = gateCli(root, vault, 'record', 'docs/reply.md', 'PASS', '--expect', hash);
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
  const now = reviewHashOf(gateCli(root, vault, 'evidence', 'docs/reply.md').out);
  const r = gateCli(root, vault, 'record', 'docs/reply.md', 'PASS', '--expect', old);
  assert.equal(r.code, 1, r.err);
  assert.equal(r.out, '');
  assert.match(r.err, /^[^\n]+\n$/, 'one stderr line');
  assert.ok(r.err.includes(old.slice(0, 12)) && r.err.includes(now.slice(0, 12)), r.err);
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false, 'no ledger is created');
  // A ledger that exists keeps its bytes; the page is the same, only its image changed.
  const { root: lroot, png } = imageRepo();
  assert.equal(gateCli(lroot, vault, 'record', 'ws/lessons/0001-x.html', 'FAIL-as-sent').code, 0);
  const ledger = readFileSync(join(lroot, LEDGER_FILENAME));
  const before = reviewHashOf(gateCli(lroot, vault, 'evidence', 'ws/lessons/0001-x.html', '--changed').out);
  assert.ok(before, 'evidence printed a review hash');
  writeFileSync(png, PNG_B);
  const img = gateCli(lroot, vault, 'record', 'ws/lessons/0001-x.html', 'PASS', '--expect', before);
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
  const rec = gateCli(root, vault, 'record', 'docs/reply.md', 'MERIT', 'a note');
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
  const rec = gateCli(root, vault, 'record', 'docs/reply.md', 'PASS', '--expect', hash.toUpperCase());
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
  const names = readdirSync(root).sort();
  const wrong = gateCli(root, vault, 'record', 'docs/reply.md', 'MERIT', `--expect=${'0'.repeat(64)}`, 'a note');
  assert.equal(wrong.code, 1, `${wrong.out}${wrong.err}`);
  assert.equal(wrong.out, '');
  assert.match(wrong.err, /^[^\n]+\n$/, 'one stderr line');
  assert.equal(existsSync(join(root, LEDGER_FILENAME)), false, 'no ledger');
  assert.deepEqual(readdirSync(root).sort(), names);
  const right = gateCli(root, vault, 'record', 'docs/reply.md', 'MERIT', `--expect=${hash}`, 'a note');
  assert.equal(right.code, 0, right.err);
  const [row] = ledgerRows(root);
  assert.equal(row.verdict, 'MERIT');
  assert.ok(!('manual' in row), 'a record with --expect= is not manual');
});

for (const [kind, line] of [['null', 'null'], ['number', '42'], ['text', '"claims"'], ['list', '["claims"]']]) {
  test(`gateStatus skips a JSON ${kind} ledger line before a passing row`, (t) => {
    const { root, file } = draft();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, LEDGER_FILENAME), line + '\n');
    recordVerdict(root, file, 'PASS');
    assert.equal(gateStatus(root, file).verdict, 'PASS');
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
  recordVerdict(root, join(root, 'docs/reply.md'), 'PASS');
  const result = gateCli(root, vault, 'status', 'docs/reply.md', '--check');
  assert.deepEqual([result.code, result.out], [0, 'docs/reply.md: PASS @ 42038b17e13b\n'], result.err);
});

test('recordVerdict writes the supplied now as the ledger timestamp', (t) => {
  const { root, file } = draft();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  recordVerdict(root, file, 'PASS', undefined, undefined, new Date('2006-05-04T03:02:01.123Z'));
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
  const stale = (now) => evidenceFor(file, vault, { now: new Date(now) }).entries.filter((e) => e.stale).map((e) => e.id);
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
  const result = await gateWithSteppingClock(
    { _: ['gate', 'record', 'docs/d.md', 'PASS'], cwd: root, vault }, '2006-05-04T03:02:01.123Z');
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
  assert.deepEqual(Object.keys(json), ['entries', 'uncovered', 'changed', 'packet', 'reviewHash']);
  assert.deepEqual(json.packet, { dir: join(root, 'packet'), entries: 1, excerpted: 1 });
});

test('missingEvidence leaves its manifest cache empty when the supplied Date is invalid', (t) => {
  const { root, file } = draft('See 2026-09-09-not-here.\n');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = {};
  assert.equal(missingEvidence(root, file, root, [], cache, null, new Date(NaN)), 0);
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
  assert.deepEqual(stagedGates(root, root, { gates: { globs: ['*.md'] } }, root, new Date(NaN)),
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
    assert.throws(() => stagedGates(root, root, {}), {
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
    assert.deepEqual(Object.keys(unitHashes(page)), ['quiz', 'rest']);
  });
}

for (const [kind, script] of [['missing', '{"x":1}'], ['numeric', '{"items":3}']]) {
  test(`unitHashes keeps a quiz with ${kind} items as a single quiz unit`, () => {
    const page = `<div data-block="quiz"><script data-quiz>${script}</script></div>`;
    assert.deepEqual(Object.keys(unitHashes(page)), ['quiz', 'rest']);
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
  }, new URL('../bin/lib/gate.ts', import.meta.url).href);
  assert.deepEqual(result, [['sec:repeat', 'sec:repeat#', 'sec:repeat##'], 'sec:repeat'.length + 7999]);
});

test('mdUnits drops a blank line before the first heading', () => {
  assert.deepEqual(mdUnits('\n# A\n'), [{ unit: 'sec:a', start: 2, end: 2 }]);
});

test('unitHashes excludes a protocol-relative script URL that matches a local asset path', (t) => {
  const { root, file } = scriptDraft(t, ['//assets/a.js']);
  writeFileSync(join(root, 'assets/a.js'), 'one');
  assert.deepEqual(Object.keys(unitHashes(readFileSync(file), null, file)), ['note', 'rest']);
});

const segmentedQuestion = { id: 'q-open', role: 'opening', tests: 't-rule', q: 'Which rule?', options: ['Multiply', 'Add', 'Divide'], correct: 0, why: ['Factor.', 'Other rule.', 'Inverse.'] };
function segmentedPage(question = segmentedQuestion) {
  return `<body data-lesson-format="2"><h1>Rule</h1><div data-block="mission">Learn.</div>
<section data-segment id="s-one"><h2>One</h2><div data-block="model" data-key-point>Same.</div><div data-block="fact"><p>First.</p><p>Second.</p></div><div data-block="predict"><script type="application/json" data-quiz>${JSON.stringify({ items: [question] })}</script><p>Choose.</p></div></section>
<section data-segment id="s-two"><h2>Two</h2><div data-block="model" data-key-point>Same.</div></section><p>Outside.</p></body>`;
}

test('format 2 claims name segment blocks, facts, questions and frame units with qualified hashes', () => {
  const units = unitHashes(segmentedPage());
  assert.deepEqual(Object.keys(units).sort(), ['frame:mission', 'question:q-open', 'rest', 'segment:s-one/fact:0', 'segment:s-one/fact:1', 'segment:s-one/model', 'segment:s-one/predict', 'segment:s-two/model']);
  const hash = value => createHash('sha256').update(value).digest('hex');
  assert.equal(units['segment:s-one/model'], hash('segment:s-one/model\0Same.'));
  assert.equal(units['segment:s-two/model'], hash('segment:s-two/model\0Same.'));
  assert.equal(units['question:q-open'], hash('question:q-open\0' + JSON.stringify(segmentedQuestion)));
});

test('format 2 claims reopen the complete changed question and preserve other units', t => {
  const root = mkdtempSync(join(tmpdir(), 'rv-segment-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'lesson.html');
  writeFileSync(file, segmentedPage());
  recordVerdict(root, file, 'PASS');
  for (const change of [{ role: 'retrieval' }, { tests: 't-other' }, { extra: 'claim' }]) {
    writeFileSync(file, segmentedPage({ ...segmentedQuestion, ...change }));
    assert.deepEqual(changedUnits(root, file), ['question:q-open']);
    assert.deepEqual(gateStatus(root, file).units, ['question:q-open']);
    assert.equal(draftState(root, file).units['question:q-open'], createHash('sha256').update('question:q-open\0' + JSON.stringify({ ...segmentedQuestion, ...change })).digest('hex'));
  }
});

test('format 2 rest tracks wrappers, headings, unit order and outside prose', () => {
  const first = JSON.stringify(segmentedQuestion);
  const second = JSON.stringify({ ...segmentedQuestion, id: 'q-second' });
  const html = segmentedPage().replace(first, first + ',' + second);
  const before = unitHashes(html);
  for (const changed of [html.replace('<h2>One', '<h2>First'), html.replace('data-segment id="s-one"', 'data-segment class="wide" id="s-one"'), html.replace('Outside.', 'Other.'), html.replace(first + ',' + second, second + ',' + first), html.replace('id="s-one"', 'id="s-new"')]) {
    assert.notEqual(unitHashes(changed).rest, before.rest);
  }
});

test('format 2 checked activity dependencies reopen claims when checker or requirements bytes change', t => {
  const root = mkdtempSync(join(tmpdir(), 'rv-segment-task-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'lessons'));
  mkdirSync(join(root, 'evidence', '0001'), { recursive: true });
  writeFileSync(join(root, 'MISSION.md'), '# Mission\n');
  const page = join(root, 'lessons', '0001-task.html');
  const requirements = join(root, 'evidence', '0001', 'requirements.json');
  const checker = join(root, 'evidence', '0001', 'check.sh');
  writeFileSync(page, '<body data-lesson-format="2" data-shape="task"><section data-segment id="s-do"><div data-block="task" data-key-point>Do it.</div></section></body>');
  writeFileSync(requirements, '{"requirements":[]}');
  writeFileSync(checker, 'echo ok first\n');
  writeFileSync(join(root, 'PATH.md'), '1. Fixture | procedures: none | lesson: 0001-task\n');
  mkdirSync(join(root, 'assets/teach-2'), { recursive: true });
  writeFileSync(join(root, 'assets/teach-2/bundle.json'), '{}');
  mkdirSync(join(root, 'evidence/0001'), { recursive: true });
  writeFileSync(join(root, 'evidence/0001/PLAN.md'), '# Plan\n## Inventory\n');
  recordVerdict(root, page, 'PASS');
  writeFileSync(checker, 'echo ok second\n');
  assert.deepEqual(gateStatus(root, page).units, ['script:evidence/0001/check.sh']);
  recordVerdict(root, page, 'PASS');
  writeFileSync(requirements, '{"requirements":["changed"]}');
  assert.deepEqual(gateStatus(root, page).units, ['segment:s-do/task']);
});

test('format 2 image and script dependency hashes include each qualified unit identity', t => {
  const root = mkdtempSync(join(tmpdir(), 'rv-segment-assets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'lessons')); mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(root, 'assets', 'picture.svg'), '<svg/>');
  writeFileSync(join(root, 'assets', 'custom.js'), 'void 0;');
  const file = join(root, 'lessons', '0001-assets.html');
  const html = '<body data-lesson-format="2"><div data-block="mission">See.</div><img src="../assets/picture.svg"><img src="../assets/picture.svg"><script src="../assets/custom.js"></script><script src="../assets/custom.js"></script></body>';
  writeFileSync(file, html);
  const units = unitHashes(html, null, file);
  assert.notEqual(units['img:../assets/picture.svg'], units['img:../assets/picture.svg#']);
  assert.notEqual(units['script:../assets/custom.js'], units['script:../assets/custom.js#2']);
  writeFileSync(join(root, 'PATH.md'), '1. Fixture | procedures: none | lesson: 0001-assets\n');
  mkdirSync(join(root, 'assets/teach-2'), { recursive: true });
  writeFileSync(join(root, 'assets/teach-2/bundle.json'), '{}');
  mkdirSync(join(root, 'evidence/0001'), { recursive: true });
  writeFileSync(join(root, 'evidence/0001/PLAN.md'), '# Plan\n## Inventory\n');
  recordVerdict(root, file, 'PASS');
  writeFileSync(join(root, 'assets', 'picture.svg'), '<svg>changed</svg>');
  assert.deepEqual(changedUnits(root, file), ['img:../assets/picture.svg', 'img:../assets/picture.svg#']);
  recordVerdict(root, file, 'PASS');
  writeFileSync(join(root, 'assets', 'custom.js'), 'void 1;');
  assert.deepEqual(changedUnits(root, file), ['script:../assets/custom.js', 'script:../assets/custom.js#2']);
});

test('a format 2 review has a fit subject and only mission scope terms and constraint rubric lines', async t => {
  const { fitSubject } = await import('../bin/lib/fit.ts');
  const { buildRubric } = await import('../bin/lib/rubric.ts');
  const root = mkdtempSync(join(tmpdir(), 'review-fit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'drafts'));
  writeFileSync(join(root, 'MISSION.md'), '## Success looks like\n- Explain totals\n## Out of scope\n- Fractions\n## Constraints\n- Depth: tasks first\n- Session: short\n');
  writeFileSync(join(root, 'PATH.md'), '1. Recall totals | terms: total | procedures: none | lesson: 0001-review-total\n');
  const page = join(root, 'drafts/0001-review-total.html');
  writeFileSync(page, '<body data-lesson-format="2" data-shape="review">Recall totals.</body>');
  const subject = fitSubject(page);
  assert.ok(subject, 'review needs a fit subject');
  assert.deepEqual(buildRubric(root, subject.line).map(row => row.id), ['path-terms', 'success', 'out-of-scope', 'constraint-1']);
});

for (const kind of ['lesson', 'depth']) test(`${kind} receipt captures its verdict and ignores unrelated learner activity`, async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  assert.equal(typeof gates.lessonReaderPrompt, 'function');
  const prepared = gates.lessonReaderPrompt(ws, '1', kind, vault);
  const reply = kind === 'lesson' ? lessonReply() : 'The inventory is covered.\nVERDICT: COMPLETE';
  assert.equal(gates.recordLessonReader(ws, ws, '1', kind, prepared.reader, reply, vault).verdict, 'PASS');
  gatePut(ws, '.teach-state/answers.json', '{"answer":2}');
  gatePut(ws, 'attempts/unrelated.md', 'unrelated attempt');
  assert.equal(gates.lessonGateStatus(ws, join(ws, 'drafts/0001-total.html'), vault).gates.find(row => row.gate === kind).status, 'PASS');
});

for (const kind of ['lesson', 'depth']) for (const cause of ['malformed', 'repair', 'other lesson']) test(`${kind} recorder refuses ${cause} without writes or processes`, async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  assert.equal(typeof gates.lessonReaderPrompt, 'function');
  const prepared = gates.lessonReaderPrompt(ws, '1', kind, vault);
  let selector = '1';
  if (cause === 'repair') gatePut(ws, 'GLOSSARY.md', 'Repaired terms');
  if (cause === 'other lesson') {
    selector = '2';
    gatePut(ws, 'drafts/0002-other.html', '<body data-lesson-format="2">Other</body>');
    gatePut(ws, 'evidence/0002/PLAN.md', '# Plan');
    gatePut(ws, 'PATH.md', readFileSync(join(ws, 'PATH.md'), 'utf8') + '2. Other | procedures: none | lesson: 0002-other\n');
  }
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  const reply = cause === 'malformed' ? 'Looks fine' : kind === 'lesson' ? lessonReply() : 'Covered.\nVERDICT: COMPLETE';
  assert.throws(() => gates.recordLessonReader(ws, ws, selector, kind, prepared.reader, reply, vault), cause === 'malformed' ? /verdict/ : /snapshot/);
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

test('design hashes survive the draft to publication rename', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture } = await import('./teach-gate-fixture.mjs');
  const { renameSync } = await import('node:fs');
  const ws = gateFixture(t);
  const before = gates.designSnapshot(ws, '1');
  mkdirSync(join(ws, 'lessons'));
  renameSync(join(ws, 'drafts/0001-total.html'), join(ws, 'lessons/0001-total.html'));
  const after = gates.designSnapshot(ws, '1');
  assert.equal(after.inputHash, before.inputHash);
  assert.equal(after.repairHash, before.repairHash);
});

test('lint records lesson findings and stales on context repairs but not unrelated attempts', async t => {
  const { gateFixture, gatePut } = await import('./teach-gate-fixture.mjs');
  const { lintWorkspace } = await import('../bin/lib/lesson.ts');
  const { loadSchema, loadTeachSchema } = await import('../bin/lib/schema.ts');
  const gates = await import('../bin/lib/gate.ts');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  lintWorkspace(ws, { entries: [], schema: loadSchema(REPO_ROOT), teachSchema: loadTeachSchema(REPO_ROOT), vaultPath: vault, recordReceipts: true });
  const row = gates.ledgerRows(ws).find(row => row.gate === 'lint');
  assert.ok(row, 'lint must record its lesson findings');
  assert.equal(row.verdict, 'FAIL');
  assert.ok(row.evidence.findings.some(finding => finding.code === 'LESSON_SHAPE_BLOCK_MISSING'));
  gatePut(ws, 'attempts/unrelated.md', 'unrelated');
  const { lessonLintSnapshot } = await import('../bin/lib/lesson.ts');
  assert.equal(lessonLintSnapshot(ws, '1', vault).inputHash, row.inputHash);
  gatePut(ws, 'MISSION.md', '# Changed mission');
  assert.notEqual(lessonLintSnapshot(ws, '1', vault).inputHash, row.inputHash);
});

test('format 2 claims require a complete current snapshot after a context repair', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), page = join(ws, 'drafts/0001-total.html');
  const row = gates.recordVerdict(ws, page, 'PASS');
  assert.match(row.inputHash, /^[a-f0-9]{64}$/);
  assert.equal(gates.gateStatus(ws, page).verdict, 'PASS');
  gatePut(ws, 'MISSION.md', '# Repair');
  assert.equal(gates.gateStatus(ws, page).verdict, null);
});

test('a repair to format 2 context requires fresh fit readers', async t => {
  const { fitSubject, recordFit, fitStatus } = await import('../bin/lib/fit.ts');
  const { gateFixture, gatePut } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), subject = fitSubject(join(ws, 'drafts/0001-total.html'));
  const recorded = recordFit(ws, subject);
  assert.equal(recorded.verdict, 'FITS');
  gatePut(ws, 'GLOSSARY.md', '# Repair');
  assert.equal(fitStatus(ws, subject).verdict, null);
});


test('published gate status reads the publication even while its same-id draft differs', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut, acceptLessonGates } = await import('./teach-gate-fixture.mjs');
  const { publishLesson } = await import('../bin/commands/teach.ts');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  await acceptLessonGates(ws, join(ws, 'drafts/0001-total.html'), vault);
  publishLesson(ws, '1', vault);
  gatePut(ws, 'drafts/0001-total.html', '<body data-lesson-format="2">Changed draft.</body>');
  assert.equal(gates.lessonGateStatus(ws, join(ws, 'lessons/0001-total.html'), vault).pass, true);
});

test('format 2 claims hash extra source evidence and refuse its changed body', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault'), page = join(ws, 'drafts/0001-total.html');
  put(vault, 'source', '2026-01-01-extra', { source_type: 'article', source_url: 'https://example.org' }, 'First source body.');
  const options = { vaultPath: vault, extra: ['2026-01-01-extra'] };
  const first = gates.draftState(ws, page, options);
  const row = gates.recordVerdict(ws, page, 'PASS', undefined, first.reviewHash, new Date(), undefined, options);
  assert.deepEqual(row.extra, options.extra);
  assert.equal(gates.gateStatus(ws, page).verdict, 'PASS');
  appendFileSync(join(vault, 'sources/2026-01-01-extra.md'), '\nChanged source body.');
  assert.equal(gates.gateStatus(ws, page).verdict, null);
});

test('fit hashes procedure records only when their evidence omits a worked example', async t => {
  const { gateFixture, gatePut } = await import('./teach-gate-fixture.mjs');
  const { writeAttempt, writeRecord } = await import('../bin/lib/teach.ts');
  const { fitSubject, fitHash } = await import('../bin/lib/fit.ts');
  const { loadTeachSchema } = await import('../bin/lib/schema.ts');
  const { parseFrontmatter } = await import('../bin/lib/frontmatter.ts');
  const ws = gateFixture(t), page = join(ws, 'lessons/0001-total.html');
  gatePut(ws, 'PATH.md', '1. Total | procedures: sum-v1 | lesson: 0001-total\n');
  gatePut(ws, 'lessons/0001-total.html', '<body data-lesson-format="2"><div data-block="example" data-procedure="sum-v1">Add two values.</div></body>');
  const schema = loadTeachSchema(REPO_ROOT), now = new Date('2026-01-01T00:00:00Z');
  const attempt = writeAttempt(ws, { lesson: '0001-total', conversation: { procedures: ['sum-v1'], check_prompt: 'Add two values', observed_response: 'Added correctly', pass_decision: 'pass' }, now }, schema);
  const digest = parseFrontmatter(readFileSync(attempt.path, 'utf8')).data.check_digest;
  const record = writeRecord(ws, { title: 'Sum', kind: 'understanding', lesson: '0001-total', procedures: ['sum-v1'], checkAttempt: attempt.id, checkDigest: digest, now }, schema);
  const subject = fitSubject(page), before = fitHash(subject);
  appendFileSync(record.path, '\nMore detail about the passed check.');
  assert.equal(fitHash(subject), before, 'the visible example uses no omission evidence');
  gatePut(ws, 'lessons/0001-total.html', '<body data-lesson-format="2">Attempt the known procedure.</body>');
  const omitted = fitHash(subject);
  appendFileSync(record.path, '\nChanged omission evidence.');
  assert.notEqual(fitHash(subject), omitted);
});

test('depth refuses COMPLETE when a deferred item is needed here without writes or processes', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  put(vault, 'source', '2026-01-01-factor', { source_type: 'article', source_url: 'https://example.org' }, 'A factor multiplies the input.');
  gatePut(ws, 'evidence/0001/PLAN.md', '# Plan\n## Inventory\n- I1 | 2026-01-01-factor | fact | A factor multiplies | line 2\n');
  const prepared = gates.lessonReaderPrompt(ws, '1', 'depth', vault);
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  assert.throws(() => gates.recordLessonReader(ws, ws, '1', 'depth', prepared.reader, 'I1 | fact | line 2 | needed here | first action needs it\nLacking: none\nVERDICT: COMPLETE', vault), /deferral/);
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

test('lint stores the exact lesson findings in its own capture namespace', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture } = await import('./teach-gate-fixture.mjs');
  const { lintWorkspace } = await import('../bin/lib/lesson.ts');
  const { loadSchema, loadTeachSchema } = await import('../bin/lib/schema.ts');
  const ws = gateFixture(t);
  lintWorkspace(ws, { entries: [], schema: loadSchema(REPO_ROOT), teachSchema: loadTeachSchema(REPO_ROOT), vaultPath: join(ws, 'vault'), recordReceipts: true });
  const receipt = gates.ledgerRows(ws).find(row => row.gate === 'lint');
  const capture = join(ws, '.teach-fit/readers/lint', receipt.inputHash + '.reply.json');
  assert.ok(existsSync(capture), 'lint findings need a capture');
  assert.deepEqual(JSON.parse(readFileSync(capture, 'utf8')).reply, receipt.evidence);
});

test('design status validates the rendering record selected by its captured prompt', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, acceptLessonGates } = await import('./teach-gate-fixture.mjs');
  const { renameSync } = await import('node:fs');
  const ws = gateFixture(t), vault = join(ws, 'vault'), page = join(ws, 'drafts/0001-total.html');
  await acceptLessonGates(ws, page, vault);
  renameSync(join(ws, 'evidence/0001/rendering.json'), join(ws, 'evidence/0001/custom-rendering.json'));
  const prepared = gates.designPrompt(ws, '1', { rendering: 'evidence/0001/custom-rendering.json' });
  const reply = { version: 1, criteria: ['V01', 'V02', 'V03', 'V04', 'V05', 'V06', 'V07', 'V08', 'V09', 'V10', 'V11', 'V12'].map(id => ({ id, status: 'MET', reason: 'Synthetic fixture evidence.', evidence: [{ file: 'workspace/drafts/0001-total.html', location: 'h1', quote: 'Total' }] })) };
  gates.recordDesign(ws, ws, '1', prepared.reader, reply);
  assert.equal(gates.lessonGateStatus(ws, page, vault).gates.find(row => row.gate === 'design').status, 'PASS');
});

test('lesson status uses the selected vault for the claims evidence snapshot', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'selected-vault'), page = join(ws, 'drafts/0001-total.html');
  mkdirSync(vault);
  put(vault, 'source', '2026-01-01-selected', { source_type: 'article', source_url: 'https://example.org' }, 'Selected evidence.');
  gatePut(ws, 'drafts/0001-total.html', '<body data-lesson-format="2"><a data-cite="2026-01-01-selected">Evidence</a></body>');
  gates.recordVerdict(ws, page, 'PASS', undefined, undefined, new Date(), undefined, { vaultPath: vault });
  assert.equal(gates.lessonGateStatus(ws, page, vault).gates.find(row => row.gate === 'claims').status, 'PASS');
});

test('depth snapshots include an assigned destination plan before its page is built', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  put(vault, 'source', '2026-01-01-factor', { source_type: 'article', source_url: 'https://example.org' }, 'A factor multiplies the input.');
  gatePut(ws, 'PATH.md', '1. Total | procedures: none | lesson: 0001-total\n2. Later | procedures: none | lesson: 0002-later\n');
  gatePut(ws, 'evidence/0001/PLAN.md', '# Plan\n## Inventory\n- I1 | 2026-01-01-factor | fact | A factor multiplies | line 2\n');
  gatePut(ws, 'evidence/0002/PLAN.md', '# Later plan');
  const prepared = gates.lessonReaderPrompt(ws, '1', 'depth', vault);
  assert.match(prepared.prompt, /evidence\/0002\/PLAN.md/);
  const { lessonReaderSnapshot } = await import('../bin/lib/lesson-inputs.ts');
  const before = lessonReaderSnapshot(ws, '1', 'depth', vault).inputHash;
  gatePut(ws, 'evidence/0002/PLAN.md', '# Changed destination plan');
  assert.notEqual(lessonReaderSnapshot(ws, '1', 'depth', vault).inputHash, before);
});

test('format 2 claims include source bodies selected by URL citations', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault'), page = join(ws, 'drafts/0001-total.html');
  put(vault, 'source', '2026-01-01-linked', { source_type: 'article', source_url: 'https://example.org/linked' }, 'First body.');
  gatePut(ws, 'drafts/0001-total.html', '<body data-lesson-format="2"><a href="https://example.org/linked">Evidence</a></body>');
  gates.recordVerdict(ws, page, 'PASS');
  appendFileSync(join(vault, 'sources/2026-01-01-linked.md'), '\nChanged body.');
  assert.equal(gates.gateStatus(ws, page).verdict, null);
});

test('lint reports an unresolved receipt dependency without writing a capture or starting a process', async t => {
  const { gateFixture, gatePut, gateTree, forbidProcesses } = await import('./teach-gate-fixture.mjs');
  const { lintWorkspace } = await import('../bin/lib/lesson.ts');
  const { loadSchema, loadTeachSchema } = await import('../bin/lib/schema.ts');
  const ws = gateFixture(t);
  gatePut(ws, 'drafts/0001-total.html', '<body data-lesson-format="2"><link rel="stylesheet" href="../assets/missing.css"></body>');
  const before = gateTree(ws), noProcesses = forbidProcesses(t);
  const findings = lintWorkspace(ws, { entries: [], schema: loadSchema(REPO_ROOT), teachSchema: loadTeachSchema(REPO_ROOT), vaultPath: join(ws, 'vault'), recordReceipts: true });
  assert.ok(findings.some(finding => finding.code === 'LESSON_GATE_RECEIPT' && !finding.warning));
  assert.deepEqual(gateTree(ws), before); noProcesses();
});

for (const kind of ['lint', 'depth']) test(`${kind} receipt becomes stale when course research changes its lesson items`, async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut, seedLessonReceipts } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault'), page = join(ws, 'drafts/0001-total.html');
  put(vault, 'note', '2026-01-01-total', {}, 'Add the values.');
  gatePut(ws, 'RESEARCH.md', 'Synthesis: summary\n## Inventory\n- I1 | 2026-01-01-total | fact | Add the values. | line 1\n');
  seedLessonReceipts(ws, page, vault);
  assert.equal(gates.lessonGateStatus(ws, page, vault).gates.find(row => row.gate === kind).status, 'PASS');
  gatePut(ws, 'RESEARCH.md', 'Synthesis: summary\n## Inventory\n- I1 | 2026-01-01-total | fact | Add all the values. | line 1\n');
  assert.notEqual(gates.lessonGateStatus(ws, page, vault).gates.find(row => row.gate === kind).status, 'PASS');
});

for (const result of ['PASS', 'FAIL', 'CANNOT JUDGE']) test(`lesson recorder records JSON ${result} checks with the agreeing verdict`, async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gateTree } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  const checks = lessonChecks();
  checks[2] = result === 'FAIL' ? { id: 'L03', result, findings: [{ location: 's-model, t-folder', quote: 'cat file | sort', problem: 'Used before definition' }] }
    : result === 'CANNOT JUDGE' ? { id: 'L03', result, reason: 'Text unreadable' } : { id: 'L03', result };
  const reply = lessonReply(checks);
  const prepared = gates.lessonReaderPrompt(ws, '1', 'lesson', vault);
  const expected = result === 'PASS' ? 'PASS' : 'FAIL';
  assert.equal(gates.recordLessonReader(ws, ws, '1', 'lesson', prepared.reader, reply, vault).verdict, expected);
  const row = gates.ledgerRows(ws).at(-1);
  assert.equal(row.verdict, expected);
  assert.equal(row.evidence.reply, reply);
  const stored = gateTree(ws).find(([name]) => name.endsWith(prepared.reader + '.reply.json'));
  assert.equal(JSON.parse(Buffer.from(stored[1], 'base64')).reply, reply);
});

for (const [fault, change] of [
  ['missing location', checks => { delete checks[2].findings[0].location; }],
  ['unknown ID', checks => { checks[2].id = 'L12'; }],
  ['missing quote', checks => { delete checks[2].findings[0].quote; }],
  ['duplicate ID', checks => { checks[2].id = 'L01'; }],
  ['missing check', checks => { checks.pop(); }],
  ['empty findings', checks => { checks[2].findings = []; }],
  ['invalid result', checks => { checks[2].result = 'MET'; }],
  ['missing reason', checks => { checks[2] = { id: 'L03', result: 'CANNOT JUDGE' }; }],
  ['PASS with findings', checks => { checks[2].result = 'PASS'; }],
  ['disagreeing READS', () => {}],
  ['disagreeing REVISE', checks => { checks[2] = { id: 'L03', result: 'PASS' }; }],
]) test(`lesson recorder refuses ${fault} without changing ledger bytes or captures`, async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gateTree } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  gates.appendLedgerRow(ws, { event: 'fixture' });
  const prepared = gates.lessonReaderPrompt(ws, '1', 'lesson', vault);
  const checks = lessonChecks();
  checks[2] = { id: 'L03', result: 'FAIL', findings: [{ location: 'model', quote: 'folder', problem: 'Undefined' }] };
  change(checks);
  const reply = lessonReply(checks, fault === 'disagreeing READS' ? 'READS' : 'REVISE');
  const ledger = join(ws, gates.LEDGER_FILENAME), before = readFileSync(ledger), tree = gateTree(ws);
  assert.throws(() => gates.recordLessonReader(ws, ws, '1', 'lesson', prepared.reader, reply, vault), /^Error: reader reply:/);
  assert.deepEqual(readFileSync(ledger), before);
  assert.deepEqual(gateTree(ws), tree);
});

test('lesson recorder accepts blank lines between the JSON block and the verdict line', async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  const prepared = gates.lessonReaderPrompt(ws, '1', 'lesson', vault);
  const reply = lessonReply().replace('\n```\nVERDICT:', '\n```\n\n\nVERDICT:');
  assert.match(reply, /```\n\n\nVERDICT: READS$/);
  assert.equal(gates.recordLessonReader(ws, ws, '1', 'lesson', prepared.reader, reply, vault).verdict, 'PASS');
  assert.equal(gates.ledgerRows(ws).at(-1).evidence.reply, reply);
});

test("lesson recorder refuses a reply after the mission's Known terms change, without writes", async t => {
  const gates = await import('../bin/lib/gate.ts');
  const { gateFixture, gatePut, gateTree } = await import('./teach-gate-fixture.mjs');
  const ws = gateFixture(t), vault = join(ws, 'vault');
  gatePut(ws, 'MISSION.md', '# Mission\n## Floor\n### Known terms\n- binary\n- compile\n');
  const prepared = gates.lessonReaderPrompt(ws, '1', 'lesson', vault);
  gatePut(ws, 'MISSION.md', readFileSync(join(ws, 'MISSION.md'), 'utf8') + '- shell\n');
  const before = gateTree(ws);
  assert.throws(() => gates.recordLessonReader(ws, ws, '1', 'lesson', prepared.reader, lessonReply(), vault), /snapshot/);
  assert.deepEqual(gateTree(ws), before);
});
