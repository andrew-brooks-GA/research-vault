import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testEnv, vaultSnapshot, watchFs } from './helpers.mjs';
import { isInside } from '../bin/lib/containment.ts';
import { ledgerRoot } from '../bin/lib/gate-ledger.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { resolveVault } from '../bin/lib/resolve.ts';
import * as store from '../bin/lib/teach.ts';
import { imageTarget, serveFile } from '../bin/lib/serve-file.ts';
import * as exported from '../bin/lib/teach-export.ts';
import * as server from '../bin/lib/teach-server.ts';

const teach = { ...store, ...exported, ...server };
const { createServer } = teach;

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(ROOT, 'bin', 'research-vault.mjs');
const MARKER = 'S-06 outside marker';
const REFUSAL = 'teach export: paths resolve outside their allowed locations or cannot be resolved; nothing written\n';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-containment-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'workspace');
  const outside = join(root, 'outside');
  const vault = join(root, 'vault');
  for (const dir of [ws, outside, vault]) mkdirSync(dir);
  mkdirSync(join(ws, 'short'));
  writeFileSync(join(ws, 'short', 'index.html'), '<title>Course</title>');
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(outside, 'marker.txt'), MARKER);
  return { root, ws, outside, vault, out: join(root, 'export') };
}

function link(t, target, name, type = 'file') {
  try { symlinkSync(target, name, type); t.diagnostic(`${type} symlink`); } catch (e) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(e.code)) throw e;
    if (type === 'dir') { symlinkSync(target, name, 'junction'); t.diagnostic(`directory junction (${e.code})`); }
    else { t.skip(`Windows file links are unavailable (${e.code})`); return false; }
  }
  return true;
}

async function listen(t, ws, options) {
  const server = createServer(ws, options);
  t.after(() => new Promise((done) => server.close(done)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function fetchPath(port, path, body) {
  return new Promise((resolve, reject) => {
    const headers = body === undefined ? undefined : {
      Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
    };
    const req = request({ host: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST', headers }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

function teachCli({ root, ws }, verb, ...args) {
  return teachWords(root, verb, ws, ...args);
}

function teachWords(root, ...words) {
  const result = spawnSync(process.execPath, [BIN, 'teach', ...words], {
    cwd: root, env: testEnv(), encoding: 'utf8', timeout: 10000,
  });
  if (result.error) throw result.error;
  return result;
}

function exportCli(f) {
  const vaultArgs = f.vault ? ['--vault', f.vault] : [];
  return teachCli(f, 'export', ...vaultArgs, '--out', f.out);
}

function assertExportRefused(f, path) {
  const result = exportCli(f);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, `unservable ${JSON.stringify(path)}\n`);
  assert.equal(result.stderr, REFUSAL);
  assert.equal(existsSync(f.out), false);
}

function assertExportedFile(f, path) {
  const r = exportCli(f);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^wrote \d+ files to /);
  assert.equal(readFileSync(join(f.out, path), 'utf8'), 'contained file\n');
  assertNoMarkerInExport(readdirSync(f.out, { recursive: true, withFileTypes: true }));
}

function assertNoMarkerInExport(entries, marker = MARKER) {
  for (const file of entries.filter((d) => d.isFile())) {
    assert.ok(!readFileSync(join(file.parentPath, file.name)).includes(marker), file.name);
  }
}

for (const folder of ['assets']) {
  test(`serve refuses an outside ${folder}/ folder`, async (t) => {
    const { ws, outside } = fixture(t);
    const before = readFileSync(join(outside, 'marker.txt'));
    link(t, outside, join(ws, folder), 'dir');
    const path = `/${folder}/marker.txt`;
    assert.deepEqual(serveFile(ws, path), { status: 404 });
    assert.deepEqual(await fetchPath(await listen(t, ws), path), { status: 404, text: 'not found\n' });
    assert.deepEqual(readFileSync(join(outside, 'marker.txt')), before);
  });

  test(`export refuses an outside ${folder}/ folder and writes nothing`, (t) => {
    const f = fixture(t);
    link(t, f.outside, join(f.ws, folder), 'dir');
    assertExportRefused(f, folder);
  });
}

test('serve and export refuse an outside file link in assets/', async (t) => {
  const f = fixture(t);
  const dir = join(f.ws, 'assets');
  const target = join(dir, 'marker.txt');
  mkdirSync(dir);
  if (!link(t, join(f.outside, 'marker.txt'), target)) return;
  assert.equal(isInside(dir, target), false);
  assert.deepEqual(serveFile(f.ws, '/assets/marker.txt'), { status: 404 });
  assert.deepEqual(await fetchPath(await listen(t, f.ws), '/assets/marker.txt'), { status: 404, text: 'not found\n' });
  assertExportRefused(f, 'assets/marker.txt');
});

test('serve and export accept a file link within the same allowed folder', async (t) => {
  const f = fixture(t);
  const dir = join(f.ws, 'assets');
  mkdirSync(dir);
  writeFileSync(join(dir, 'local.txt'), 'contained file\n');
  if (!link(t, join(dir, 'local.txt'), join(dir, 'linked.txt'))) return;
  assert.deepEqual(await fetchPath(await listen(t, f.ws), '/assets/linked.txt'), { status: 200, text: 'contained file\n' });
  assertExportedFile(f, 'assets/linked.txt');
});

test('serve and export accept a workspace reached through a linked root', async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.ws, 'assets'));
  writeFileSync(join(f.ws, 'assets', 'local.txt'), 'contained file\n');
  const alias = join(f.root, 'workspace-link');
  link(t, f.ws, alias, 'dir');
  assert.deepEqual(await fetchPath(await listen(t, alias), '/assets/local.txt'), { status: 200, text: 'contained file\n' });
  assertExportedFile({ ...f, ws: alias }, 'assets/local.txt');
});

for (const [folder, name] of [['media', 'local.txt'], ['learning-records', '0001-record.md']]) {
  test(`serve and export refuse assets/ linked to the workspace's ${folder}/ folder`, async (t) => {
    const f = fixture(t);
    const storage = join(f.ws, folder);
    mkdirSync(storage);
    writeFileSync(join(storage, name), MARKER);
    link(t, storage, join(f.ws, 'assets'), 'dir');
    const r = await fetchPath(await listen(t, f.ws), `/assets/${name}`);
    assert.equal(r.status, 404);
    assert.equal(r.text.includes(MARKER), false);
    assertExportRefused(f, 'assets');
  });
}

test('serve and export check the stored spelling of the assets/ directory', async (t) => {
  const f = fixture(t);
  const stored = join(f.ws, 'Assets');
  const requested = join(f.ws, 'assets');
  mkdirSync(stored);
  writeFileSync(join(stored, 'local.txt'), 'contained file\n');
  const port = await listen(t, f.ws);
  if (existsSync(requested)) {
    t.diagnostic('case-insensitive fixture directory');
    assert.equal(realpathSync.native(requested), stored);
    assert.deepEqual(await fetchPath(port, '/assets/local.txt'), { status: 200, text: 'contained file\n' });
    assertExportedFile(f, 'assets/local.txt');
  } else {
    t.diagnostic('case-sensitive fixture directory');
    link(t, stored, requested, 'dir');
    assert.deepEqual(await fetchPath(port, '/assets/local.txt'), { status: 404, text: 'not found\n' });
    assertExportRefused(f, 'assets');
  }
});

test('serve and export refuse an allowed folder linked to the workspace root itself', async (t) => {
  const f = fixture(t);
  link(t, f.ws, join(f.ws, 'assets'), 'dir');
  assert.deepEqual(await fetchPath(await listen(t, f.ws), '/assets/MISSION.md'), { status: 404, text: 'not found\n' });
  assertExportRefused(f, 'assets');
});

test('serve and export refuse a file link to another allowed folder', async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.ws, 'assets'));
  const target = join(f.ws, 'short', 'index.html');
  if (!link(t, target, join(f.ws, 'assets', 'linked.html'))) return;
  const before = readFileSync(target);
  const port = await listen(t, f.ws);
  assert.deepEqual(await fetchPath(port, '/short/index.html'), { status: 200, text: '<title>Course</title>' });
  assert.deepEqual(await fetchPath(port, '/assets/linked.html'), { status: 404, text: 'not found\n' });
  assertExportRefused(f, 'assets/linked.html');
  assert.deepEqual(readFileSync(target), before);
});

test('export refuses a nested outside directory link without writing into an empty output folder', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.ws, 'assets'));
  mkdirSync(f.out);
  link(t, f.outside, join(f.ws, 'assets', 'linked'), 'dir');
  const r = exportCli(f);
  assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, {
    status: 1, stdout: 'unservable "assets/linked"\n', stderr: REFUSAL,
  });
  assert.deepEqual(readdirSync(f.out), []);
});

test('export omits and serve refuses dot-prefixed entries under static folders', async (t) => {
  const f = fixture(t);
  for (const folder of ['lessons', 'assets']) mkdirSync(join(f.ws, folder));
  const names = ['lessons/.#0001-a.html', 'assets/.cache', 'assets/.hidden.txt'];
  const marker = 0xff;
  const bytes = Buffer.alloc(8, marker);
  writeFileSync(join(f.outside, 'marker.txt'), bytes);
  if (!link(t, join(f.outside, 'absent.html'), join(f.ws, names[0]))) return;
  link(t, f.outside, join(f.ws, names[1]), 'dir');
  writeFileSync(join(f.ws, names[2]), bytes);

  const port = await listen(t, f.ws);
  for (const name of names) {
    const path = '/' + name.split('/').map(encodeURIComponent).join('/');
    assert.deepEqual(await fetchPath(port, path), { status: 404, text: 'not found\n' });
  }
  assert.deepEqual(await fetchPath(port, '/assets/.cache/marker.txt'), { status: 404, text: 'not found\n' });

  const r = exportCli(f);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const entries = readdirSync(f.out, { recursive: true, withFileTypes: true });
  for (const name of names) assert.ok(!entries.some((d) => join(d.parentPath, d.name) === join(f.out, name)), name);
  assertNoMarkerInExport(entries, marker);
});

for (const name of ['PATH.md', 'GLOSSARY.md']) {
  test(`export refuses an outside ${name} link and writes nothing`, (t) => {
    const f = fixture(t);
    if (!link(t, join(f.outside, 'marker.txt'), join(f.ws, name))) return;
    const r = exportCli(f);
    assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, {
      status: 1, stdout: `unservable "${name}"\n`, stderr: REFUSAL,
    });
    assert.equal(existsSync(f.out), false);
  });
}

test('export reports unresolved fixed-name files together with static path refusals', (t) => {
  const f = fixture(t);
  const names = ['PATH.md', 'GLOSSARY.md'];
  for (const name of names) {
    if (!link(t, join(f.outside, 'absent.md'), join(f.ws, name))) return;
  }
  link(t, f.outside, join(f.ws, 'assets'), 'dir');
  mkdirSync(f.out);
  const r = exportCli(f);
  assert.deepEqual({ status: r.status, stdout: r.stdout, stderr: r.stderr }, {
    status: 1, stdout: ['assets', ...names].map((name) => `unservable "${name}"\n`).join(''), stderr: REFUSAL,
  });
  assert.deepEqual(readdirSync(f.out), []);
});

test('export leaves out contained README and GLOSSARY links and accepts a contained PATH link', (t) => {
  const f = fixture(t);
  const path = join(f.ws, 'local-path.md');
  const prose = join(f.ws, 'local-prose.md');
  writeFileSync(path, '1. First line\n');
  writeFileSync(prose, `# ${MARKER}\n`);
  for (const [name, source] of [['PATH.md', path], ['README.md', prose], ['GLOSSARY.md', prose]]) {
    if (!link(t, source, join(f.ws, name))) return;
  }
  const r = exportCli(f);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(join(f.out, 'GLOSSARY.md')), false);
  assert.equal(readFileSync(join(f.out, 'index.html'), 'utf8').includes(MARKER), false);
});

test('export quotes refusal paths and escapes Unicode controls and format characters', () => {
  assert.equal(teach.unservableLine('assets/plain.txt'), 'unservable "assets/plain.txt"');
  const name = 'assets/"\\\n\u007f\u0085\u00ad\u202e\u2028\u2029\ud800\u{e0001}é.txt';
  assert.equal(teach.unservableLine(name), String.raw`unservable "assets/\"\\\n\u007f\u0085\u00ad\u202e\u2028\u2029\ud800\udb40\udc01é.txt"`);
});

test('the workspace index ignores an outside learning-records folder', async (t) => {
  const { ws, outside } = fixture(t);
  writeFileSync(join(outside, '0001-refused-record.md'),
    '---\ntype: learning-record\ntitle: Outside\nstatus: active\nkind: understanding\ndate: 2026-01-01\n---\n');
  const records = join(ws, 'learning-records');
  link(t, outside, records, 'dir');
  const before = vaultSnapshot(outside);
  const access = await watchFs(t, ['readdirSync'], () => assert.deepEqual(teach.teachIndex(ws).records, []));
  assert.ok(!access.some(([, path]) => path === records));
  assert.deepEqual(vaultSnapshot(outside), before);
});

test('the index ignores an outside MISSION.md link', (t) => {
  const f = fixture(t);
  const mission = join(f.ws, 'MISSION.md');
  const source = join(f.outside, 'MISSION.md');
  writeFileSync(source, `# Mission\n\n## Success looks like\n\n- ${MARKER}\n`);
  rmSync(mission);
  if (!link(t, source, mission)) return;
  assert.deepEqual(teach.teachIndex(f.ws).criteria, []);
});

test('serve refuses decoded paths containing a backslash', async (t) => {
  const { ws } = fixture(t);
  mkdirSync(join(ws, 'assets'));
  mkdirSync(join(ws, 'lessons'));
  writeFileSync(join(ws, 'assets', 'local.txt'), 'contained file\n');
  const port = await listen(t, ws);
  for (const path of ['/lessons/..%5Csecret', '/assets%5C..%5Cx', '/assets%5Clocal.txt']) {
    assert.deepEqual(serveFile(ws, path), { status: 404 });
    assert.deepEqual(await fetchPath(port, path), { status: 404, text: 'not found\n' });
  }
});

test('image and claims-gate lookups treat outside file links as absent', (t) => {
  const { ws, outside } = fixture(t);
  const lessons = join(ws, 'lessons');
  const assets = join(ws, 'assets');
  for (const dir of [lessons, assets]) mkdirSync(dir, { recursive: true });
  const file = join(outside, 'marker.txt');
  for (const path of [join(assets, 'linked.svg')]) {
    if (!link(t, file, path)) return;
  }
  const page = join(lessons, '0001-lesson.html');
  writeFileSync(page, '<img src="../assets/linked.svg">');
  const dirs = ['assets'];
  assert.equal(imageTarget(ws, lessons, '../assets/linked.svg', { bytes: false, dirs }).ok, false);
  assert.deepEqual(teachGate.referencedImages(page), []);
  assert.deepEqual(readdirSync(outside), ['marker.txt']);
  assert.equal(readFileSync(file, 'utf8'), MARKER);
});

test('vault resolution skips an outside workspace binding and uses the parent binding', (t) => {
  const { root, ws, outside, vault } = fixture(t);
  const config = '.research-vault.json';
  writeFileSync(join(root, config), JSON.stringify({ vault: 'vault' }));
  writeFileSync(join(outside, config), MARKER);
  if (!link(t, join(outside, config), join(ws, config))) return;
  assert.deepEqual(resolveVault({ cwd: ws, workspaceDir: ws, env: testEnv() }), { path: vault, source: 'project' });
});

test('ledger root skips an outside workspace binding and uses the parent ledger root', (t) => {
  const { root, ws, outside, vault } = fixture(t);
  const parent = join(root, '.research-vault.json');
  const binding = join(ws, '.research-vault.json');
  const source = join(outside, '.research-vault.json');
  writeFileSync(parent, JSON.stringify({ vault: 'vault' }));
  writeFileSync(source, MARKER);
  if (!link(t, source, binding)) return;
  const file = join(ws, 'draft.md');
  writeFileSync(file, '# Draft\n');
  const openSync = fs.openSync;
  const readSync = fs.readSync;
  const closeSync = fs.closeSync;
  let parentFd;
  let parentReads = 0;
  const open = t.mock.method(fs, 'openSync', (name, ...args) => {
    const fd = openSync(name, ...args);
    if (name === parent) parentFd = fd;
    return fd;
  });
  const readFile = t.mock.method(fs, 'readFileSync');
  const read = t.mock.method(fs, 'readSync', (fd, ...args) => {
    const count = readSync(fd, ...args);
    if (fd === parentFd && count > 0) parentReads++;
    return count;
  });
  const close = t.mock.method(fs, 'closeSync', (fd) => {
    closeSync(fd);
    if (fd === parentFd) parentFd = undefined;
  });
  syncBuiltinESMExports();
  try {
    const selected = ledgerRoot(file, vault, { workspaceDir: ws });
    assert.equal(selected, root);
    assert.equal(teachGate.gateStatus(selected, file, { vaultPath: vault }).verdict, null);
    const parentOpen = open.mock.calls.find(({ arguments: [name] }) => name === parent);
    assert.ok(parentOpen);
    assert.ok(parentReads > 0, 'expected a read before closing the parent binding');
    for (const tracer of [open, readFile]) {
      assert.ok(tracer.mock.calls.every(({ arguments: [name] }) => name !== binding && name !== source));
    }
  } finally {
    for (const tracer of [open, readFile, read, close]) tracer.mock.restore();
    syncBuiltinESMExports();
  }
});

test('teach export skips an outside workspace binding on both output streams', (t) => {
  const { vault, ...f } = fixture(t);
  const source = join(f.outside, '.research-vault.json');
  writeFileSync(join(f.root, '.research-vault.json'), JSON.stringify({ vault: 'vault' }));
  const marker = 'S06-marker';
  writeFileSync(source, marker);
  if (!link(t, source, join(f.ws, '.research-vault.json'))) return;
  const r = exportCli(f);
  assert.equal(r.stdout.includes(marker), false);
  assert.equal(r.stderr.includes(marker), false);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^wrote \d+ files to /);
  assert.ok(existsSync(join(f.out, 'index.html')));
});

test('teach next ignores an outside workspace binding on both output streams', (t) => {
  const f = fixture(t);
  const config = '.research-vault.json';
  const source = join(f.outside, config);
  const outsideVault = join(f.outside, MARKER);
  mkdirSync(outsideVault);
  writeFileSync(source, JSON.stringify({ vault: outsideVault }));
  if (!link(t, source, join(f.ws, config))) return;
  writeFileSync(join(f.root, config), JSON.stringify({ vault: 'vault' }));
  writeFileSync(join(f.ws, 'MISSION.md'), '# Mission\n\n## Success looks like\n\n- Finish the lesson\n');
  writeFileSync(join(f.ws, 'PATH.md'), '1. First line | after: floor | lesson: 0001-a\n');
  fs.copyFileSync(join(ROOT, 'skills/research-teach/short-examples/reading.html'), join(f.ws, 'short/0001-a.html'));
  const before = readFileSync(source);

  const r = teachCli(f, 'next');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.ok(!r.stdout.includes(MARKER));
  assert.match(r.stdout, /^fringe: complete\ninner: 1\. First line \| after: floor$/m);
  assert.deepEqual(readFileSync(source), before);
});

function missionWithGoal(ws) {
  writeFileSync(join(ws, 'MISSION.md'), '# Mission: A topic\n\n## Success looks like\n\n- Finish the lesson\n');
}

function linkedInput(t, { ws, outside }, name, kind) {
  const target = join(outside, 'target');
  const path = join(ws, name);
  rmSync(path, { recursive: true, force: true });
  if (kind === 'folder') {
    mkdirSync(target);
    writeFileSync(join(target, '0001-marked.md'), MARKER);
  } else {
    const body = name === 'MISSION.md' ? `## New to me\n- ${MARKER}\n`
      : name === 'PATH.md' ? `1. ${MARKER} | after: floor\n`
        : `---\ntype: learning-record\nstatus: ${MARKER}\n---\n`;
    writeFileSync(target, body);
  }
  return link(t, target, path, kind === 'folder' ? 'dir' : 'file');
}

const linkReason = (name, kind) => `${name} is a link to a ${kind} ${kind === 'file' ? 'outside the workspace' : 'in another place'}, which teach does not read; put the ${kind} itself there`;
const workspaceBytes = (root) => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => {
  const path = join(entry.parentPath, entry.name);
  return [path, entry.isSymbolicLink() ? fs.readlinkSync(path) : entry.isDirectory() ? null : readFileSync(path)];
}));

const pathVerbs = [
  ['next', 'PATH.md'],
  ['path candidates', 'short', () => ['--topic', 'testing']],
  ['path edges', 'PATH.md'],
  ['serve', 'MISSION.md'],
  ['export', 'MISSION.md', ({ out }) => ['--out', out]],
  ['course', 'MISSION.md'],
  ['learner', 'MISSION.md', () => ['--confirm']],
  ['publish', 'MISSION.md', () => ['short/0001-marked.html']],
];
function runWorkspaceVerb(f, verb, extra = () => []) {
  return teachWords(f.root, ...verb.split(' '), f.ws, '--vault', f.vault, ...extra(f));
}

for (const [verb, name, extra] of pathVerbs) {
  test(`teach ${verb} refuses an outside ${name} link`, (t) => {
    const f = fixture(t);
    missionWithGoal(f.ws);
    const kind = name === 'short' ? 'folder' : 'file';
    if (!linkedInput(t, f, name, kind)) return;
    const before = workspaceBytes(f.root);
    const result = runWorkspaceVerb(f, verb, extra);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `teach ${verb}: ${linkReason(name, kind)}\n`);
    assert.equal(result.status, 2);
    assert.deepEqual(workspaceBytes(f.root), before);
  });
}

for (const [verb, , extra] of [...pathVerbs, ['lint']]) {
  test(`teach ${verb} names a missing mission`, (t) => {
    const f = fixture(t);
    rmSync(join(f.ws, 'MISSION.md'));
    const before = workspaceBytes(f.root);
    const result = runWorkspaceVerb(f, verb, extra);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `teach ${verb}: no MISSION.md in ${f.ws}\n`);
    assert.equal(result.status, 2);
    assert.deepEqual(workspaceBytes(f.root), before);
  });
}

for (const name of ['MISSION.md', 'PATH.md', 'GLOSSARY.md', 'short', 'learning-records', 'learning-records/0001-marked.md']) {
  test(`teach lint reports WORKSPACE_LINK for ${name}`, (t) => {
    const f = fixture(t);
    const kind = name.endsWith('.md') ? 'file' : 'folder';
    if (name.includes('/')) mkdirSync(join(f.ws, 'learning-records'));
    if (!linkedInput(t, f, name, kind)) return;
    const before = workspaceBytes(f.root);
    const result = runWorkspaceVerb(f, 'lint');
    assert.equal(result.stderr, '');
    assert.ok(result.stdout.includes(`WORKSPACE_LINK  ${name}: ${linkReason(name, kind)}\n`), result.stdout);
    assert.ok(!result.stdout.includes(MARKER));
    assert.equal(result.status, 1);
    assert.deepEqual(workspaceBytes(f.root), before);
  });
}

test('teach next identifies a broken PATH.md link', (t) => {
  const f = fixture(t);
  missionWithGoal(f.ws);
  const target = join(f.outside, 'absent');
  if (!link(t, target, join(f.ws, 'PATH.md'))) return;
  const before = workspaceBytes(f.root);
  const result = runWorkspaceVerb(f, 'next');
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'teach next: PATH.md cannot be resolved; put the file itself there\n');
  assert.equal(result.status, 2);
  assert.deepEqual(workspaceBytes(f.root), before);
});

test('teach lint --fix checks a linked record folder before linting', (t) => {
  const f = fixture(t);
  if (!link(t, f.outside, join(f.ws, 'learning-records'), 'dir')) return;
  const before = workspaceBytes(f.root);
  const result = runWorkspaceVerb(f, 'lint', () => ['--fix']);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /learning-records.*path is outside its workspace folder or cannot be resolved/);
  assert.ok(!result.stderr.includes(MARKER));
  assert.deepEqual(workspaceBytes(f.root), before);
});

test('teach edges works beside a linked glossary', (t) => {
  const f = fixture(t);
  if (!linkedInput(t, f, 'GLOSSARY.md', 'file')) return;
  writeFileSync(join(f.ws, 'PATH.md'), '1. Introduce nodes | terms: node | after: floor\n2. Use a node | after: floor\n');
  const before = workspaceBytes(f.root);
  const result = runWorkspaceVerb(f, 'path edges');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /after: 1 \| title names "node" \| line 1 introduces it/);
  assert.ok(!result.stdout.includes(MARKER));
  assert.deepEqual(workspaceBytes(f.root), before);
});

function linkLocalPath(t, f) {
  missionWithGoal(f.ws);
  const local = join(f.ws, 'path-copy.md');
  writeFileSync(local, '1. First line | after: floor\n');
  return link(t, local, join(f.ws, 'PATH.md'));
}

test('teach next reads a PATH.md link within its workspace', (t) => {
  const f = fixture(t);
  if (!linkLocalPath(t, f)) return;
  const result = runWorkspaceVerb(f, 'next');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^fringe: 1\. First line \| after: floor$/m);
});

test('teach course still refuses a PATH.md link within its workspace', (t) => {
  const f = fixture(t);
  if (!linkLocalPath(t, f)) return;
  rmSync(join(f.ws, 'short', 'index.html'));
  const before = workspaceBytes(f.root);
  const result = runWorkspaceVerb(f, 'course');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'teach course: PATH.md is not a regular file\n');
  assert.deepEqual(workspaceBytes(f.root), before);
});

test('teach export refuses an unreadable glossary on an otherwise clean course', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, (t) => {
  const f = fixture(t);
  const glossary = join(f.ws, 'GLOSSARY.md');
  writeFileSync(glossary, MARKER);
  const before = workspaceBytes(f.root);
  fs.chmodSync(glossary, 0o000);
  let result;
  try { result = exportCli(f); }
  finally { fs.chmodSync(glossary, 0o600); }
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'unservable "GLOSSARY.md"\n');
  assert.equal(result.stderr, REFUSAL);
  assert.deepEqual(workspaceBytes(f.root), before);
});

test('readMissionList ignores an outside mission before reading it', async (t) => {
  const f = fixture(t);
  if (!linkedInput(t, f, 'MISSION.md', 'file')) return;
  const before = workspaceBytes(f.root);
  const reads = await watchFs(t, ['readFileSync'], () => {
    assert.equal(store.readMissionList(f.ws, /^## New to me/), null);
  });
  assert.deepEqual(reads, []);
  assert.deepEqual(workspaceBytes(f.root), before);
});
