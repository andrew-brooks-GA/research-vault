import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, mkdtempSync, cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, relative, join } from 'node:path';
import { obsidianView, run } from '../bin/commands/obsidian.ts';
import { compileVault } from '../bin/commands/compile.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { escapePathControls, VAULT_PATH_OUTSIDE } from '../bin/lib/containment.ts';
import { codeNote, entryNote, moc } from '../bin/lib/obsidianview.ts';
import { loadSchema } from '../bin/lib/schema.ts';
import { REPO_ROOT, tmpVault, put, codeRepo, testEnv, parseArgs, vaultSnapshot } from './helpers.mjs';

const NOW = new Date('2026-06-01');

function freshVault() {
  const dir = join(mkdtempSync(join(tmpdir(), 'rv-')), 'v');
  cpSync(fileURLToPath(new URL('./fixtures/vault', import.meta.url)), dir, { recursive: true });
  return dir;
}

test('obsidian writes a derived stub note with a backlink wikilink', () => {
  const dir = freshVault();
  obsidianView(dir, '_obsidian', { now: NOW });
  const p = join(dir, '_obsidian', '2026-01-01-a.md');
  assert.ok(existsSync(p), 'expected _obsidian/2026-01-01-a.md to exist');
  const body = readFileSync(p, 'utf8');
  assert.ok(body.includes('[[2026-01-02-b]]'), 'note should include backlink wikilink');
  assert.ok(body.startsWith('---\ntags:\n'), 'stub starts with a tags frontmatter block');
  assert.ok(body.includes('  - type/source\n'));
  assert.ok(body.includes('  - freshness/fresh\n'), 'fixture source verified in-window is fresh');
  assert.ok(body.includes('Freshness as of 2026-06-01'));
});

test('obsidian never mutates the canonical entry (byte-identical)', () => {
  const dir = freshVault();
  const canon = join(dir, 'sources', '2026-01-01-a.md');
  const before = readFileSync(canon);
  obsidianView(dir);
  const after = readFileSync(canon);
  assert.equal(before.toString(), after.toString(), 'canonical entry must be byte-identical');
});

test('obsidian does not pollute the manifest and writes MOC.md', () => {
  const dir = freshVault();
  const before = buildManifest(dir).entries.length;
  obsidianView(dir);
  assert.equal(buildManifest(dir).entries.length, before, '_obsidian/ must not change manifest entry count');
  const moc = join(dir, '_obsidian', 'MOC.md');
  assert.ok(existsSync(moc), 'expected _obsidian/MOC.md to exist');
  assert.ok(readFileSync(moc, 'utf8').includes('[[2026-01-02-b]]'), 'MOC should list the synthesis entry');
});

test('obsidian groups forward Links by rel, one wikilink per rel', () => {
  const dir = freshVault();
  obsidianView(dir);
  const body = readFileSync(join(dir, '_obsidian', '2026-01-02-b.md'), 'utf8');
  const section = h => body.split(`### ${h}\n`)[1]?.split('###')[0] || '';
  for (const rel of ['related', 'contributing_ids']) {
    assert.equal(section(rel).split('[[2026-01-01-a]]').length - 1, 1, `source must appear exactly once under ### ${rel}`);
  }
});

test('obsidian snippet stub links its source under ### source_id', () => {
  const dir = tmpVault();
  put(dir, 'source', '2026-01-01-s', { source_type: 'article', source_url: 'https://e.com/s' });
  put(dir, 'snippet', '2026-01-02-p', { language: 'js', tested: false, source_id: '2026-01-01-s' });
  obsidianView(dir);
  const body = readFileSync(join(dir, '_obsidian', '2026-01-02-p.md'), 'utf8');
  assert.ok(body.includes('### source_id'));
  assert.ok(body.includes('[[2026-01-01-s]]'));
});

test('obsidian --out refuses canonical folders / escapes; default still works', () => {
  const dir = freshVault();
  const canon = join(dir, 'sources', '2026-01-01-a.md');
  const before = readFileSync(canon);
  assert.throws(() => obsidianView(dir, 'sources'), /refused/);
  assert.ok(readFileSync(canon).equals(before), 'canonical entry untouched after refused --out sources');
  assert.throws(() => obsidianView(dir, '..'), /refused/);
  assert.throws(() => obsidianView(dir, '.'), /refused/);
  assert.doesNotThrow(() => obsidianView(dir), 'default _obsidian still works');
});

const stub = (dir, id) => readFileSync(join(dir, '_obsidian', `${id}.md`), 'utf8');
const ver = date => [{ date, by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }];

test('obsidian run uses its first clock read for the manifest and written note', async t => {
  const vault = tmpVault('rv-obsidian-clock-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  put(vault, 'source', '2026-01-01-clock', { volatility: 'fast' });
  const args = parseArgs(['obsidian', '--vault', vault, '--out', '_view']);
  const RealDate = globalThis.Date;
  const firstDay = RealDate.UTC(2026, 3, 1);
  const days = [];
  let reads = 0, result;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [firstDay + reads++ * 86400000]));
    }

    toISOString() {
      const iso = super.toISOString();
      // The manifest's generation date is computed before writing the note.
      days.push(iso.slice(0, 10));
      return iso;
    }
  };
  try { result = run(args); }
  finally { globalThis.Date = RealDate; }

  assert.equal(await result, 0);
  assert.deepEqual(days, ['2026-04-01', '2026-04-01']);
  assert.equal(reads, 1);
  const note = readFileSync(join(vault, '_view', '2026-01-01-clock.md'), 'utf8');
  assert.match(note, /Freshness as of 2026-04-01;/);
  assert.match(note, /^  - freshness\/fresh$/m);
});

test('obsidian run uses the default folder with an empty --out=', async t => {
  const vault = tmpVault('rv-obsidian-default-out-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  put(vault, 'source', '2026-01-01-default-out');
  const args = parseArgs(['obsidian', '--vault', vault, '--out=']);
  const stdout = t.mock.method(process.stdout, 'write', () => true);
  let result;
  try { result = run(args); }
  finally { stdout.mock.restore(); }

  assert.equal(await result, 0);
  assert.ok(existsSync(join(vault, '_obsidian', 'MOC.md')));
  assert.equal(stdout.mock.calls[0]?.arguments[0], `wrote Obsidian view for 1 entries → ${join(vault, '_obsidian')}/\n`);
});

test('obsidianView rejects an invalid Date through the manifest before writing', t => {
  const vault = tmpVault('rv-obsidian-invalid-now-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  put(vault, 'source', '2026-01-01-clock');
  const checkVault = unchanged(vault, join(vault, 'sources', '2026-01-01-clock.md'));

  assert.throws(() => obsidianView(vault, '_obsidian', { now: new Date(NaN) }), {
    message: 'buildManifest: now must be a Date',
  });
  checkVault();
});

test('freshness tag: fast entry 200 days old is stale, volatile is stale, no volatility is unassessed', () => {
  const dir = tmpVault('rv-tags-');
  put(dir, 'source', '2026-01-01-old', { source_type: 'article', source_url: 'https://e.com/old', volatility: 'fast', verifications: ver('2026-01-01') });
  put(dir, 'source', '2026-01-02-vol', { source_type: 'article', source_url: 'https://e.com/vol', volatility: 'volatile', verifications: ver('2026-07-19') });
  put(dir, 'source', '2026-01-03-nov', { source_type: 'article', source_url: 'https://e.com/nov', volatility: undefined });
  obsidianView(dir, '_obsidian', { now: new Date('2026-07-20') });
  assert.ok(stub(dir, '2026-01-01-old').includes('  - freshness/stale\n'), 'string-vs-Date regression: 200 days past a 90-day window is stale');
  assert.ok(stub(dir, '2026-01-02-vol').includes('  - freshness/stale\n'));
  assert.ok(stub(dir, '2026-01-03-nov').includes('  - freshness/unassessed\n'));
});

test('topic tags are normalised to Obsidian-safe ASCII, deduplicated and sorted', () => {
  const dir = tmpVault('rv-tags-');
  put(dir, 'source', '2026-01-01-t', { source_type: 'article', source_url: 'https://e.com/t',
    topics: ['C++ Build Tools', 'a/b', 'snake_case-ok', 'Kubernetes', 'kubernetes!', '???', 'café'] });
  obsidianView(dir, '_obsidian', { now: NOW });
  const topics = stub(dir, '2026-01-01-t').split('---')[1].split('\n').filter(l => l.includes('topic/')).map(l => l.trim().slice(2));
  assert.deepEqual(topics, ['topic/a-b', 'topic/c-build-tools', 'topic/caf', 'topic/kubernetes', 'topic/snake_case-ok']);
});

test('obsidian writes one code note per linked file of the bound repo, wikilinks per symbol, pin as text', () => {
  const { vault } = codeRepo();
  const r = obsidianView(vault, '_obsidian', { now: NOW });
  assert.equal(r.code, 2);
  const a = readFileSync(join(vault, '_obsidian', 'code', 'src', 'a.lua.md'), 'utf8');
  assert.ok(a.includes('  - type/code\n'));
  assert.ok(a.includes('## f\n\n- [[2026-01-01-fx-doc]] (line 3)\n'));
  const b = readFileSync(join(vault, '_obsidian', 'code', 'src', 'b.lua.md'), 'utf8');
  assert.ok(b.includes('## ns.g\n\n- [[2026-01-01-fx-missing]] @dep=1.2.3 (line 1)\n'));
  assert.ok(readFileSync(join(vault, '_obsidian', 'MOC.md'), 'utf8').includes('## code (2)\n\n- [[code/src/a.lua]]\n- [[code/src/b.lua]]\n'));
  assert.equal(obsidianView(codeRepo({ code: false }).vault).code, 0, 'no code block, no code notes');
});

test('obsidian seeds .obsidian/graph.json once and never overwrites it', () => {
  const dir = freshVault();
  obsidianView(dir);
  const p = join(dir, '_obsidian', '.obsidian', 'graph.json');
  const g = JSON.parse(readFileSync(p, 'utf8'));
  assert.equal(g.search, '-file:MOC');
  assert.ok(g.colorGroups.some(c => c.query === 'tag:#type/code'));
  writeFileSync(p, '{"search":"mine"}');
  obsidianView(dir);
  assert.equal(readFileSync(p, 'utf8'), '{"search":"mine"}', 'a user-edited graph.json is kept');
});

test('obsidian seeds graph colour groups with the configured colours in order', t => {
  const dir = freshVault();
  t.after(() => rmSync(dirname(dir), { recursive: true, force: true }));
  obsidianView(dir);

  const graph = JSON.parse(readFileSync(join(dir, '_obsidian', '.obsidian', 'graph.json'), 'utf8'));
  assert.deepEqual(graph.colorGroups, [
    { query: 'tag:#freshness/stale', color: { a: 1, rgb: 0xe74c3c } },
    { query: 'tag:#type/code', color: { a: 1, rgb: 0xff9f43 } },
    { query: 'tag:#type/snippet', color: { a: 1, rgb: 0x9b59b6 } },
    { query: 'tag:#type/note', color: { a: 1, rgb: 0x2ecc71 } },
    { query: 'tag:#type/experiment', color: { a: 1, rgb: 0xf1c40f } },
    { query: 'tag:#type/source', color: { a: 1, rgb: 0x4c8bf5 } },
  ]);
});

function viewFixture(t, bound = false) {
  const repo = bound ? codeRepo() : null;
  const root = realpathSync(repo?.root ?? tmpVault('rv-view-links-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'research');
  const id = bound ? '2026-01-01-fx-doc' : '2026-01-01-view';
  if (!bound) put(vault, 'source', id, { source_type: 'article', source_url: 'https://example.org/view' });
  const out = join(vault, '_obsidian');
  const outside = join(root, 'outside');
  mkdirSync(out);
  mkdirSync(outside);
  const sentinel = join(outside, 'sentinel');
  writeFileSync(sentinel, Buffer.from('unchanged\r\n\0fixture'));
  return { root, vault, out, outside, sentinel, id };
}

function viewLink(t, target, path, type = 'file') {
  try { symlinkSync(target, path, type); }
  catch (err) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(err.code)) throw err;
    if (type === 'dir') symlinkSync(target, path, 'junction');
    else { t.skip(`File symlink unavailable (${err.code})`); return false; }
  }
  return true;
}

const obsidianCli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
function runView(cwd, vault, out) {
  const result = spawnSync(process.execPath, [obsidianCli, 'obsidian', '--vault', vault, '--out', out], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 20000,
  });
  assert.ifError(result.error);
  return result;
}

test('obsidian --out writes to an absolute path inside the vault', t => {
  const { root, vault, out, id } = viewFixture(t);
  const result = runView(root, vault, out);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(out).sort(), ['.obsidian', `${id}.md`, 'MOC.md']);
  assert.equal(result.stdout, `wrote Obsidian view for 1 entries → ${out}/\n`);
});

test('obsidian --out prints the full destination for a relative path', t => {
  const { root, vault } = viewFixture(t);
  const result = runView(root, 'research', 'views/local');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `wrote Obsidian view for 1 entries → ${join(vault, 'views', 'local')}/\n`);
});

test('obsidian --out refuses an absolute path outside the vault without writing', t => {
  const { root, vault, outside } = viewFixture(t);
  const before = vaultSnapshot(root);
  const result = runView(root, vault, outside);
  assert.deepEqual(vaultSnapshot(root), before);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `error: obsidian refused: --out must be inside the vault (got ${outside})\n`);
});

function unchanged(folder, file) {
  const names = readdirSync(folder).sort();
  const bytes = readFileSync(file);
  return () => {
    assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(readdirSync(folder).sort(), names);
  };
}

const refusalMessage = (vault, path) => `${escapePathControls(relative(vault, path))}: path is outside the output directory or cannot be resolved`;
const viewRefused = (vault, path) => err => err.code === VAULT_PATH_OUTSIDE && err.message === refusalMessage(vault, path);

for (const layout of ['MOC', 'entry', 'settings directory', 'existing settings directory', 'dangling graph', 'existing graph', 'code directory', 'canonical entry']) {
  test(`obsidian destination refuses ${layout} resolving outside the output directory`, t => {
    const { vault, out, outside, sentinel, id } = viewFixture(t, layout === 'code directory');
    let target = sentinel;
    let path = join(out, layout === 'entry' || layout === 'canonical entry' ? `${id}.md` : 'MOC.md');
    let checked = path;
    let type = 'file';
    if (layout.includes('settings directory')) {
      target = outside;
      path = join(out, '.obsidian');
      checked = join(path, 'graph.json');
      type = 'dir';
      if (layout.startsWith('existing')) writeFileSync(join(outside, 'graph.json'), 'existing graph\r\n');
    } else if (layout.includes('graph')) {
      mkdirSync(join(out, '.obsidian'));
      path = checked = join(out, '.obsidian', 'graph.json');
      target = layout === 'dangling graph' ? join(outside, 'missing.json') : sentinel;
    } else if (layout === 'code directory') {
      target = outside;
      path = join(out, 'code');
      checked = join(path, 'src');
      type = 'dir';
    } else if (layout === 'canonical entry') {
      target = join(vault, 'sources', `${id}.md`);
    }
    if (!viewLink(t, target, path, type)) return;
    const checkOutside = unchanged(outside, sentinel);
    const checkTarget = layout === 'canonical entry' ? unchanged(dirname(target), target)
      : layout === 'existing settings directory' ? unchanged(outside, join(outside, 'graph.json')) : () => {};
    assert.throws(() => obsidianView(vault), viewRefused(vault, checked));
    checkOutside();
    checkTarget();
    if (layout === 'MOC') {
      assert.ok(existsSync(join(out, `${id}.md`)), 'earlier derived note remains');
      assert.equal(existsSync(join(out, '.obsidian')), false);
    }
  });
}

test('obsidian destination refuses a code note path leaving the output directory', t => {
  const { root, vault, outside, sentinel } = viewFixture(t, true);
  const nested = join(root, 'nested', 'repo');
  mkdirSync(nested, { recursive: true });
  const nestedVault = join(nested, 'research');
  cpSync(vault, nestedVault, { recursive: true });
  const code = join(outside, 'linked.lua');
  writeFileSync(code, '-- per 2026-01-01-fx-doc\nlocal function f()\nend\n');
  writeFileSync(join(nested, '.research-vault.json'), JSON.stringify({ vault: 'research', code: { globs: ['../../outside/*.lua'] } }));
  const checkOutside = unchanged(outside, sentinel);
  const checkVault = unchanged(nestedVault, join(nestedVault, 'sources', '2026-01-01-fx-doc.md'));
  // Two parent segments escape code/ and then the output directory.
  const destination = join(nestedVault, '_obsidian', 'code', '../../outside/linked.lua.md');
  assert.throws(() => obsidianView(nestedVault), viewRefused(nestedVault, dirname(destination)));
  checkOutside();
  checkVault();
  assert.equal(existsSync(destination), false);
  assert.deepEqual(readdirSync(join(nestedVault, '_obsidian')).sort(), buildManifest(nestedVault).entries.map(e => `${e.id}.md`).sort());
});

test('obsidian destination refuses an outside MOC through the CLI', t => {
  const { vault, out, outside, sentinel, id } = viewFixture(t);
  const path = join(out, 'MOC.md');
  if (!viewLink(t, sentinel, path)) return;
  const checkOutside = unchanged(outside, sentinel);
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'obsidian', '--vault', vault], { cwd: vault, env: testEnv(), encoding: 'utf8' });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, `error: ${refusalMessage(vault, path)}\n`);
  assert.equal(result.stdout, '');
  assert.throws(() => obsidianView(vault), viewRefused(vault, path));
  checkOutside();
  assert.ok(existsSync(join(out, `${id}.md`)));
});

test('obsidian destination refuses an outside MOC with escaped output path controls', t => {
  const { vault, outside, sentinel } = viewFixture(t);
  const name = '_view\u2028';
  const out = join(vault, name);
  mkdirSync(out);
  const path = join(out, 'MOC.md');
  if (!viewLink(t, sentinel, path)) return;
  const checkOutside = unchanged(outside, sentinel);
  assert.throws(() => obsidianView(vault, name), err => {
    assert.equal(err.code, VAULT_PATH_OUTSIDE);
    assert.equal(err.message, '_view\\u2028/MOC.md: path is outside the output directory or cannot be resolved');
    assert.equal(err.message.includes('\u2028'), false);
    return true;
  });
  checkOutside();
});

for (const layout of ['MOC', 'settings directory', 'graph', 'vault root']) {
  test(`obsidian destination allows an inside ${layout} link`, t => {
    const { root, vault, out, id } = viewFixture(t);
    let viewRoot = vault;
    let target;
    if (layout === 'vault root') {
      viewRoot = join(root, 'alias');
      viewLink(t, vault, viewRoot, 'dir');
    } else if (layout === 'settings directory') {
      target = join(out, 'settings');
      mkdirSync(target);
      viewLink(t, target, join(out, '.obsidian'), 'dir');
    } else {
      target = join(out, 'saved');
      writeFileSync(target, 'saved bytes\r\n');
      if (layout === 'graph') mkdirSync(join(out, '.obsidian'));
      if (!viewLink(t, target, layout === 'MOC' ? join(out, 'MOC.md') : join(out, '.obsidian', 'graph.json'))) return;
    }
    obsidianView(viewRoot);
    assert.ok(existsSync(join(out, `${id}.md`)));
    assert.ok(existsSync(join(out, '.obsidian', 'graph.json')));
    if (layout === 'MOC') assert.ok(readFileSync(target, 'utf8').includes(`[[${id}]]`));
    if (layout === 'graph') assert.equal(readFileSync(target, 'utf8'), 'saved bytes\r\n');
  });
}

for (const layout of ['vault root', 'index', 'nested parent', 'file']) {
  test(`obsidian output location refuses ${layout}`, t => {
    const { vault, out, id } = viewFixture(t);
    rmSync(out, { recursive: true });
    const entry = join(vault, 'sources', `${id}.md`);
    let name = '_obsidian';
    let checkTarget = () => {};
    if (layout === 'vault root') {
      if (!viewLink(t, entry, join(vault, `${id}.md`))) return;
      viewLink(t, '.', out, 'dir');
    } else if (layout === 'file') {
      writeFileSync(out, 'not a directory');
      checkTarget = unchanged(vault, out);
    } else {
      const target = join(vault, '_index');
      mkdirSync(target);
      const file = join(target, 'keep');
      writeFileSync(file, 'index bytes\r\n');
      if (layout === 'nested parent') name = 'a/b';
      viewLink(t, target, layout === 'index' ? out : join(vault, 'a'), 'dir');
      checkTarget = unchanged(target, file);
    }
    const checkVault = unchanged(vault, entry);
    assert.throws(() => obsidianView(vault, name), {
      code: VAULT_PATH_OUTSIDE,
      message: `obsidian refused: --out must be a directory and must not be or pass through a link (got ${name})`,
    });
    checkVault();
    checkTarget();
  });
}

test('obsidian refuses a canonical folder linked inside output before overwriting an entry', t => {
  const { vault, out } = viewFixture(t, true);
  const target = join(out, 'code', 'src');
  mkdirSync(target, { recursive: true });
  const entry = join(target, 'a.lua.md');
  cpSync(join(vault, 'notes', '2026-01-01-old.md'), entry);
  rmSync(join(vault, 'notes'), { recursive: true });
  viewLink(t, target, join(vault, 'notes'), 'dir');
  const checkEntry = unchanged(target, entry);
  const names = readdirSync(out, { recursive: true }).sort();
  assert.throws(() => obsidianView(vault), {
    message: 'obsidian refused: canonical folder notes must not be inside --out',
  });
  checkEntry();
  assert.deepEqual(readdirSync(out, { recursive: true }).sort(), names);
});

test('obsidian output location allows missing nested directories after normalization', t => {
  const { vault, id } = viewFixture(t);
  obsidianView(vault, 'unused/../a/b');
  assert.ok(existsSync(join(vault, 'a', 'b', `${id}.md`)));
  assert.ok(existsSync(join(vault, 'a', 'b', '.obsidian', 'graph.json')));
  assert.equal(existsSync(join(vault, 'unused')), false);
});

test('obsidian destination refuses a code note file link outside output', t => {
  const { vault, out, outside, sentinel } = viewFixture(t, true);
  const path = join(out, 'code', 'src', 'a.lua.md');
  mkdirSync(dirname(path), { recursive: true });
  if (!viewLink(t, sentinel, path)) return;
  const checkOutside = unchanged(outside, sentinel);
  assert.throws(() => obsidianView(vault), viewRefused(vault, path));
  checkOutside();
});

test('obsidian destination refuses MOC linked to a non-entry vault file', t => {
  const { vault, out } = viewFixture(t);
  const file = join(vault, 'keep.txt');
  writeFileSync(file, 'vault root bytes\r\n');
  const path = join(out, 'MOC.md');
  if (!viewLink(t, file, path)) return;
  const checkVault = unchanged(vault, file);
  assert.throws(() => obsidianView(vault), viewRefused(vault, path));
  checkVault();
});

for (const outside of [false, true]) {
  test(`obsidian output location escapes controls in ${outside ? 'outside' : 'linked'} refusal`, t => {
    const { vault } = viewFixture(t);
    const name = outside ? '../outside\u2028' : '_view\u2028';
    if (!outside) viewLink(t, '.', join(vault, name), 'dir');
    assert.throws(() => obsidianView(vault, name), err => {
      assert.equal(err.message, outside
        ? 'obsidian refused: --out must be inside the vault (got ../outside\\u2028)'
        : 'obsidian refused: --out must be a directory and must not be or pass through a link (got _view\\u2028)');
      assert.equal(err.message.includes('\u2028'), false);
      if (!outside) assert.equal(err.code, VAULT_PATH_OUTSIDE);
      return true;
    });
  });
}

// S-13: an entry id, an entry type or a code symbol that names an Object.prototype member is shown as any other name
// in the Obsidian view and the index, and export counts records of such a type. Each run builds the same vault with
// `name` in those places; a run with a prototype name must match the run with an ordinary name byte for byte.
const S13_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
function s13Vault(t, name) {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(vault, 'question', name, { created: '2026-01-01', verifications: ver('2026-01-01'), question: 'q?', state: 'open' });
  const typed = join(vault, 'notes', `${put(vault, 'note', '2026-01-02-typed', { sources: [], confidence: 'medium', related: [name] })}.md`);
  writeFileSync(typed, readFileSync(typed, 'utf8').replace(/^type: note$/m, `type: ${name}`));
  writeFileSync(join(root, 'src', 'c.lua'), `-- per 2026-01-01-fx-doc\nlocal function ${name}()\n  return 1\nend\n`);
  return { root, vault };
}

test('S-13: obsidian takes an id, a type or a symbol named after an Object.prototype member as any other name', t => {
  const run = name => {
    const { root, vault } = s13Vault(t, name);
    obsidianView(vault, '_obsidian', { now: NOW });
    const views = [`_obsidian/${name}.md`, '_obsidian/2026-01-02-typed.md', '_obsidian/code/src/c.lua.md', '_obsidian/MOC.md'].map(f => readFileSync(join(vault, f), 'utf8'));
    return JSON.stringify(views).replaceAll(root, 'ROOT').replaceAll(name, 'NAME');
  };
  const plain = run('plainname');
  assert.match(plain, /## Backlinks\\n\\n- \[\[2026-01-02-typed\]\]/);
  assert.match(plain, /## NAME\\n\\n- \[\[2026-01-01-fx-doc\]\]/);
  for (const name of S13_NAMES) assert.equal(run(name), plain, name);
});

test('S-13: obsidian shows an entry whose id names an Object.prototype member and has no backlinks as any other entry', t => {
  const run = name => {
    const dir = tmpVault('rv-s13-obs-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    put(dir, 'question', name, { created: '2026-01-01', verifications: ver('2026-01-01'), question: 'q?', state: 'open' });
    obsidianView(dir, '_obsidian', { now: NOW });
    return JSON.stringify([`_obsidian/${name}.md`, '_obsidian/MOC.md'].map(f => readFileSync(join(dir, f), 'utf8'))).replaceAll(name, 'NAME');
  };
  const plain = run('plainname');
  assert.match(plain, /^\["---\\ntags:.*# NAME\\n/);
  assert.doesNotMatch(plain, /## Backlinks/);
  for (const name of S13_NAMES) assert.equal(run(name), plain, name);
});

test('S-13: compile takes an id or a type named after an Object.prototype member as any other name', t => {
  const run = name => {
    const { root, vault } = s13Vault(t, name);
    compileVault(vault);
    return readFileSync(join(vault, '_index/INDEX.md'), 'utf8').replaceAll(root, 'ROOT').replaceAll(name, 'NAME');
  };
  const plain = run('plainname');
  assert.match(plain, /## questions \(1\)\n\n- NAME — NAME \[active\]/);
  for (const name of S13_NAMES) assert.equal(run(name), plain, name);
});

test('S-13: export counts records of a type named after an Object.prototype member as any other type', t => {
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const run = name => {
    const { root, vault } = s13Vault(t, name);
    const ex = spawnSync(process.execPath, [cli, 'export', '--vault', vault, '--scope', name, '--out', join(root, 'out.jsonl')], { env: testEnv(), encoding: 'utf8', timeout: 20000 });
    return JSON.stringify([ex.status, ex.stdout.replace(/\(\d+ bytes\)/, '(N bytes)'), ex.stderr]).replaceAll(root, 'ROOT').replaceAll(name, 'NAME');
  };
  const plain = run('plainname');
  assert.match(plain, /wrote 1 records \(N bytes\) to ROOT\/out.jsonl — \{\\"NAME\\":1\}/);
  for (const name of S13_NAMES) assert.equal(run(name), plain, name);
});

const viewEntry = {
  id: 'source-id', type: 'source', title: 'Plain title', status: 'active',
  domain: ['security'], volatility: 'slow', last_verified: '2026-01-01', topics: ['Build Tools'],
};
const viewOptions = { schema: loadSchema(REPO_ROOT), now: NOW };
const noteFor = fields => entryNote({ edges: [], backlinks: {} }, { ...viewEntry, ...fields }, viewOptions);
const frontMatter = note => note.slice(0, note.indexOf('\n# ') + 1);
const validFrontMatter = '---\ntags:\n  - type/source\n  - status/active\n  - domain/security\n  - volatility/slow\n  - freshness/fresh\n  - topic/build-tools\n---\n';

test('entryNote escapes an image and wikilink in the heading title', () => {
  const note = noteFor({ title: '![x](https://h/p.png) [[other]]' });
  assert.equal(note.split('\n').find(l => l.startsWith('# ')), String.raw`# \!\[x\]\(https://h/p.png\) \[\[other\]\]`);
});

test('moc escapes an image and wikilink in the title after the entry link', () => {
  const map = moc({ entries: [{ ...viewEntry, title: '![x](https://h/p.png) [[other]]' }] });
  assert.equal(map.split('\n').find(l => l.startsWith('- ')), String.raw`- [[source-id]] \!\[x\]\(https://h/p.png\) \[\[other\]\]`);
});

test('moc lists entries under the folder heading for their type text', () => {
  const map = moc({ entries: [{ ...viewEntry, type: ['source'] }] });
  assert.ok(map.includes('## sources (1)\n\n- [[source-id]] Plain title\n'));
});

test('entryNote keeps a title containing a line break on one heading line below the same front matter', () => {
  const note = noteFor({ title: 'First\nSecond' });
  assert.equal(note.split('\n\n', 1)[0], `${validFrontMatter}# First Second`);
});

test('entryNote escapes the id used as a missing-title fallback in the heading', () => {
  const note = noteFor({ id: 'source-[id]', title: '' });
  assert.equal(note.split('\n').find(l => l.startsWith('# ')), String.raw`# source-\[id\]`);
});

for (const [field, fields, expected] of [
  ['status', { status: 'active\n  - inserted' }, '---\ntags:\n  - type/source\n  - domain/security\n  - volatility/slow\n  - freshness/fresh\n  - topic/build-tools\n---\n'],
  ['type', { type: 'source\n  - inserted' }, '---\ntags:\n  - status/active\n  - domain/security\n  - volatility/slow\n  - freshness/fresh\n  - topic/build-tools\n---\n'],
  ['domain', { domain: ['security', 'learning\n  - inserted'] }, '---\ntags:\n  - type/source\n  - status/active\n  - domain/security\n  - volatility/slow\n  - freshness/fresh\n  - topic/build-tools\n---\n'],
  ['volatility', { volatility: 'slow\n  - inserted' }, '---\ntags:\n  - type/source\n  - status/active\n  - domain/security\n  - freshness/unassessed\n  - topic/build-tools\n---\n'],
]) {
  test(`entryNote omits a non-schema ${field} tag and its injected YAML list item`, () => {
    assert.equal(frontMatter(noteFor(fields)), expected);
  });
}

test('entryNote omits a tag-safe status absent from the schema', () => {
  assert.equal(frontMatter(noteFor({ status: 'draft' })), '---\ntags:\n  - type/source\n  - domain/security\n  - volatility/slow\n  - freshness/fresh\n  - topic/build-tools\n---\n');
});

test('entryNote preserves the tags for schema values', () => {
  assert.equal(frontMatter(noteFor({})), validFrontMatter);
});

function boundDomainFrontMatter(t, domain) {
  const project = tmpVault('rv-obsidian-domain-');
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const vault = join(project, 'vault');
  writeFileSync(join(project, '.research-vault.json'), JSON.stringify({ vault: 'vault', taxonomy_extensions: { domain: [domain] } }));
  const id = put(vault, 'source', '2026-01-01-domain', { domain: [domain] });
  obsidianView(vault, '_obsidian', { now: NOW });
  return frontMatter(stub(vault, id));
}

test('obsidian omits an extended domain that would inject YAML lines into a stub', t => {
  const actual = boundDomainFrontMatter(t, 'evil\n  - injected\nfoo: bar');
  assert.equal(actual, '---\ntags:\n  - type/source\n  - status/active\n  - volatility/slow\n  - freshness/fresh\n---\n');
});

test('obsidian emits the tag for a tag-safe extended domain', t => {
  const actual = boundDomainFrontMatter(t, 'robotics-lab');
  assert.equal(actual, '---\ntags:\n  - type/source\n  - status/active\n  - domain/robotics-lab\n  - volatility/slow\n  - freshness/fresh\n---\n');
});

test('obsidian omits the tag for an extended domain containing a space', t => {
  const actual = boundDomainFrontMatter(t, 'robotics lab');
  assert.equal(actual, '---\ntags:\n  - type/source\n  - status/active\n  - volatility/slow\n  - freshness/fresh\n---\n');
});

const lineStarting = (text, prefix) => text.split('\n').find(line => line.startsWith(prefix));

for (const [name, fields, prefix, expected] of [
  ['escapes an id in the Canonical line', { id: 'source]]\n# injected' }, '_Derived', String.raw`_Derived Obsidian view — do not edit. Canonical: sources/source\]\] \# injected.md. Freshness as of 2026-06-01; regenerate to refresh._`],
  ['preserves a plain id in the Canonical line', {}, '_Derived', '_Derived Obsidian view — do not edit. Canonical: sources/source-id.md. Freshness as of 2026-06-01; regenerate to refresh._'],
  ['escapes a status that would define a reference', { status: 'active\n[active]: <https://example.org>' }, '- status:', String.raw`- status: active \[active\]: \<https://example.org\>`],
  ['preserves a plain status line', {}, '- status:', '- status: active'],
  ['escapes a verification date containing Markdown', { last_verified: '2026-01-01\n![x](image.png)' }, '- verified:', String.raw`- verified: 2026-01-01 \!\[x\]\(image.png\)`],
  ['preserves a plain verification date line', {}, '- verified:', '- verified: 2026-01-01'],
  ['escapes a type containing a heading', { type: 'source\n# injected' }, '- type:', String.raw`- type: source \# injected`],
  ['preserves a plain type line', {}, '- type:', '- type: source'],
  ['escapes Obsidian comment delimiters in the title heading', { title: '%%hidden%%' }, '# ', String.raw`# \%\%hidden\%\%`],
  ['prints a fallback for a status with a non-callable toString', { status: { toString: 'x' } }, '- status:', String.raw`- status: \(unreadable value\)`],
]) {
  test(`entryNote ${name}`, () => {
    assert.equal(lineStarting(noteFor(fields), prefix), expected);
  });
}

test('entryNote escapes Markdown in a relation heading', () => {
  const manifest = { edges: [{ from: 'source-id', rel: 'related\n## injected', to: 'target' }], backlinks: {} };
  assert.equal(lineStarting(entryNote(manifest, viewEntry, viewOptions), '### '), String.raw`### related \#\# injected`);
});

test('entryNote writes a relation heading named toString', () => {
  const manifest = { edges: [{ from: 'source-id', rel: 'toString', to: 'target' }], backlinks: {} };
  assert.equal(lineStarting(entryNote(manifest, viewEntry, viewOptions), '### '), '### toString');
});

test('entryNote displays an unsafe forward target as text under Links', () => {
  const manifest = { edges: [{ from: 'source-id', rel: 'related', to: 'target]]\n# injected' }], backlinks: {} };
  const note = entryNote(manifest, viewEntry, viewOptions);
  const links = note.slice(note.indexOf('## Links'));
  assert.equal(links, '## Links\n\n### related\n\n- target\\]\\] \\# injected\n');
});

test('entryNote displays an unsafe backlink id as text under Backlinks', () => {
  const manifest = { edges: [], backlinks: { 'source-id': ['target]]\n# injected'] } };
  const note = entryNote(manifest, viewEntry, viewOptions);
  const backlinks = note.slice(note.indexOf('## Backlinks'));
  assert.equal(backlinks, '## Backlinks\n\n- target\\]\\] \\# injected\n');
});

for (const [name, id, expected] of [
  ['an opening bracket', 'source[id', String.raw`- source\[id Plain title`],
  ['a closing bracket', 'source]id', String.raw`- source\]id Plain title`],
  ['a pipe', 'source|id', String.raw`- source\|id Plain title`],
  ['a hash', 'source#id', String.raw`- source\#id Plain title`],
  ['a caret', 'source^id', '- source^id Plain title'],
  ['a backtick', 'source`id', '- source\\`id Plain title'],
  ['a comment delimiter', 'source%%id', String.raw`- source\%\%id Plain title`],
  ['a backslash', 'source\\id', String.raw`- source\\id Plain title`],
  ['a slash', 'source/id', '- source/id Plain title'],
  ['a leading dot', '.source-id', '- .source-id Plain title'],
  ['a line break', 'source\nid', '- source id Plain title'],
  ['an empty id', '', '-  Plain title'],
]) {
  test(`moc displays an entry id with ${name} as text`, () => {
    assert.equal(lineStarting(moc({ entries: [{ ...viewEntry, id }] }), '- '), expected);
  });
}

test('moc escapes Obsidian comment delimiters in a title after a safe wikilink', () => {
  const map = moc({ entries: [{ ...viewEntry, title: '%%hidden%%' }] });
  assert.equal(lineStarting(map, '- '), String.raw`- [[source-id]] \%\%hidden\%\%`);
});

const viewCodeLink = { id: 'source-id', symbol: 'ns.g', key: 'dep', version: '1.2.3', line: 7 };
for (const [name, file, fields, prefix, expected] of [
  ['escapes the code path in the heading', 'src/a]]\n# injected.lua', {}, '# ', String.raw`# src/a\]\] \# injected.lua`],
  ['preserves a plain code path in the heading', 'src/a.lua', {}, '# ', '# src/a.lua'],
  ['escapes the code path in the Canonical line', 'src/a]]\n# injected.lua', {}, '_Derived', String.raw`_Derived Obsidian view — do not edit. Canonical: src/a\]\] \# injected.lua._`],
  ['preserves a plain code path in the Canonical line', 'src/a.lua', {}, '_Derived', '_Derived Obsidian view — do not edit. Canonical: src/a.lua._'],
  ['escapes Markdown in the symbol heading', 'src/a.lua', { symbol: 'fn`\n# injected' }, '## ', '## fn\\` \\# injected'],
  ['displays an unsafe code link id as text before its pin', 'src/a.lua', { id: 'source]]\n# injected' }, '- ', String.raw`- source\]\] \# injected @dep=1.2.3 (line 7)`],
  ['escapes Markdown in a key', 'src/a.lua', { key: 'dep\n# injected' }, '- ', String.raw`- [[source-id]] @dep \# injected=1.2.3 (line 7)`],
  ['escapes Markdown in a version pin', 'src/a.lua', { version: '1.2.3![x](<image.png>)' }, '- ', String.raw`- [[source-id]] @dep=1.2.3\!\[x\]\(\<image.png\>\) (line 7)`],
  ['escapes Markdown in the line field', 'src/a.lua', { line: '7\n# injected' }, '- ', String.raw`- [[source-id]] @dep=1.2.3 (line 7 \# injected)`],
]) {
  test(`codeNote ${name}`, () => {
    assert.equal(lineStarting(codeNote(file, [{ ...viewCodeLink, ...fields }]), prefix), expected);
  });
}

test('codeNote places a later unattached group after a named symbol', () => {
  const note = codeNote('src/a.lua', [
    { ...viewCodeLink, symbol: 'f' },
    { id: 'loose-id', symbol: null, line: 2 },
  ]);
  assert.equal(note, `---
tags:
  - type/code
---
# src/a.lua

_Derived Obsidian view — do not edit. Canonical: src/a.lua._

## f

- [[source-id]] @dep=1.2.3 (line 7)

## (unattached)

- [[loose-id]] (line 2)
`);
});

test('codeNote places an index-like symbol before an earlier named symbol', () => {
  const note = codeNote('src/a.lua', [
    { ...viewCodeLink, symbol: 'f' },
    { id: 'index-id', symbol: '42', line: 2 },
  ]);
  assert.equal(note, `---
tags:
  - type/code
---
# src/a.lua

_Derived Obsidian view — do not edit. Canonical: src/a.lua._

## 42

- [[index-id]] (line 2)

## f

- [[source-id]] @dep=1.2.3 (line 7)
`);
});

test('codeNote preserves the unattached heading for a missing symbol', () => {
  const note = codeNote('src/a.lua', [{ ...viewCodeLink, symbol: null }]);
  assert.equal(lineStarting(note, '## '), '## (unattached)');
});

test('codeNote gives a missing symbol and a real (unattached) symbol their own sections', () => {
  const note = codeNote('src/a.lua', [
    { id: 'loose-id', symbol: null, line: 2 },
    { ...viewCodeLink, symbol: '(unattached)' },
  ]);
  assert.equal(note, String.raw`---
tags:
  - type/code
---
# src/a.lua

_Derived Obsidian view — do not edit. Canonical: src/a.lua._

## (unattached)

- [[loose-id]] (line 2)

## \(unattached\)

- [[source-id]] @dep=1.2.3 (line 7)
`);
});

test('codeNote escapes the heading for a real (unattached) symbol on its own', () => {
  const note = codeNote('src/a.lua', [{ ...viewCodeLink, symbol: '(unattached)' }]);
  assert.deepEqual(note.split('\n').filter(line => line.startsWith('## ')), [String.raw`## \(unattached\)`]);
});

test('moc displays a code path with an unsafe nested segment as text', () => {
  const map = moc({ entries: [] }, [{ file: 'src/internal#part/a.lua' }]);
  assert.equal(lineStarting(map, '- '), String.raw`- code/src/internal\#part/a.lua`);
});

test('moc displays a code path with a dot segment as text', () => {
  const map = moc({ entries: [] }, [{ file: 'src/../a.lua' }]);
  assert.equal(lineStarting(map, '- '), '- code/src/../a.lua');
});

function vaultWithViewEntry(t, id, frontmatter) {
  const vault = tmpVault('rv-obsidian-markdown-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  mkdirSync(join(vault, 'sources'));
  try { writeFileSync(join(vault, 'sources', `${id}.md`), `---\n${frontmatter}\n---\n`); }
  catch (err) {
    if (!id.includes('\n') || !['EINVAL', 'ENOENT', 'ENOTSUP'].includes(err.code)) throw err;
    t.skip(`Filesystem rejected an entry filename containing LF and closing brackets (${err.code})`);
    return null;
  }
  return vault;
}

for (const [file, expected] of [
  ['MOC.md', String.raw`- source\]\] \# injected Plain title`],
  ['source]]\n# injected.md', String.raw`_Derived Obsidian view — do not edit. Canonical: sources/source\]\] \# injected.md. Freshness as of 2026-06-01; regenerate to refresh._`],
]) {
  test(`obsidianView keeps a filename with a line break and closing brackets on one line in ${file === 'MOC.md' ? 'MOC.md' : 'the entry note'}`, t => {
    const vault = vaultWithViewEntry(t, 'source]]\n# injected', 'title: Plain title\ntype: source');
    if (!vault) return;
    obsidianView(vault, '_obsidian', { now: NOW });

    const lines = readFileSync(join(vault, '_obsidian', file), 'utf8').split('\n');
    assert.deepEqual(lines.filter(line => line.includes('injected')), [expected]);
  });
}

for (const [name, title] of [
  ['a map', 'title:\n  toString: x'],
  ['a map inside a list', 'title:\n  - toString: x'],
]) {
  for (const [file, prefix, expected] of [
    ['source-id.md', '# ', String.raw`# \(unreadable value\)`],
    ['MOC.md', '- ', String.raw`- [[source-id]] \(unreadable value\)`],
  ]) {
    test(`obsidianView writes a fallback title in ${file} for ${name} with a non-callable toString`, t => {
      const vault = vaultWithViewEntry(t, 'source-id', `${title}\ntype: source`);
      obsidianView(vault, '_obsidian', { now: NOW });

      assert.equal(lineStarting(readFileSync(join(vault, '_obsidian', file), 'utf8'), prefix), expected);
    });
  }
}

test('obsidianView writes a fallback type for a map with a non-callable toString', t => {
  const vault = vaultWithViewEntry(t, 'source-id', 'title: Plain title\ntype:\n  toString: x');
  obsidianView(vault, '_obsidian', { now: NOW });

  assert.equal(lineStarting(stub(vault, 'source-id'), '- type:'), String.raw`- type: \(unreadable value\)`);
});

test('entryNote leaves freshness unassessed for volatility with a non-callable toString', () => {
  assert.equal(lineStarting(noteFor({ volatility: { toString: 'x' } }), '  - freshness/'), '  - freshness/unassessed');
});

test('entryNote omits the tag for a topic with a non-callable toString', () => {
  assert.equal(lineStarting(noteFor({ topics: [{ toString: 'x' }] }), '  - topic/'), undefined);
});

for (const [field, fields, expected] of [
  ['type', { type: 'memo' }, '---\ntags:\n  - status/active\n  - domain/security\n  - volatility/slow\n  - freshness/fresh\n  - topic/build-tools\n---\n'],
  ['domain', { domain: ['security', 'robotics'] }, validFrontMatter],
  ['volatility', { volatility: 'steady' }, '---\ntags:\n  - type/source\n  - status/active\n  - domain/security\n  - freshness/unassessed\n  - topic/build-tools\n---\n'],
]) {
  test(`entryNote omits a tag-safe ${field} absent from the schema`, () => {
    assert.equal(frontMatter(noteFor(fields)), expected);
  });
}

test('obsidian emits a tag for a bound domain with a Unicode letter', t => {
  assert.equal(boundDomainFrontMatter(t, 'énergie'),
    '---\ntags:\n  - type/source\n  - status/active\n  - domain/énergie\n  - volatility/slow\n  - freshness/fresh\n---\n');
});

test('obsidian emits a tag for a bound domain with a Unicode digit', t => {
  assert.equal(boundDomainFrontMatter(t, 'capteur٢'),
    '---\ntags:\n  - type/source\n  - status/active\n  - domain/capteur٢\n  - volatility/slow\n  - freshness/fresh\n---\n');
});

test('obsidian omits a tag for a bound domain containing a colon', t => {
  assert.equal(lineStarting(boundDomainFrontMatter(t, 'robotics:lab'), '  - domain/'), undefined);
});

test('obsidian omits a tag for a bound domain containing a combining mark', t => {
  assert.equal(lineStarting(boundDomainFrontMatter(t, 'e\u0301'), '  - domain/'), undefined);
});

test('obsidian emits a tag for a bound domain containing an underscore', t => {
  assert.equal(lineStarting(boundDomainFrontMatter(t, 'lab_notes'), '  - domain/'), '  - domain/lab_notes');
});

for (const [name, domain] of [['a slash', 'robotics/lab'], ['a dot', 'robotics.lab']]) {
  test(`obsidian omits a tag for a bound domain containing ${name}`, t => {
    assert.equal(boundDomainFrontMatter(t, domain),
      '---\ntags:\n  - type/source\n  - status/active\n  - volatility/slow\n  - freshness/fresh\n---\n');
  });
}

for (const [kind, id, expected] of [
  ['inline HTML', 'proof<img src=rv-inline.png>', String.raw`- proof\<img src\=rv-inline.png\> Plain title`],
  ['an autolink', '<https:example.invalid>', String.raw`- \<https:example.invalid\> Plain title`],
  ['strikethrough', '~~s~~', String.raw`- \~\~s\~\~ Plain title`],
  ['math', '$x$', String.raw`- \$x\$ Plain title`],
  ['highlighting', '==h==', String.raw`- \=\=h\=\= Plain title`],
]) {
  test(`moc displays an entry id containing ${kind} as escaped text`, () => {
    assert.equal(lineStarting(moc({ entries: [{ ...viewEntry, id }] }), '- '), expected);
  });
}

test('entryNote displays an id containing inline HTML as escaped text under Links', () => {
  const manifest = { edges: [{ from: 'source-id', rel: 'related', to: 'proof<img src=rv-inline.png>' }], backlinks: {} };
  const note = entryNote(manifest, viewEntry, viewOptions);
  assert.equal(lineStarting(note.slice(note.indexOf('## Links')), '- '), String.raw`- proof\<img src\=rv-inline.png\>`);
});

test('moc displays a nested code path containing inline HTML as escaped text', () => {
  const map = moc({ entries: [] }, [{ file: 'src/path<img src=x>.lua' }]);
  assert.equal(lineStarting(map, '- '), String.raw`- code/src/path\<img src\=x\>.lua`);
});

function repoWithBackslashFile(t) {
  if (process.platform === 'win32') {
    t.skip('Windows treats backslash as a path separator');
    return null;
  }
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src', 'nest'));
  writeFileSync(join(root, 'src', 'nest', 'piece.lua'), '-- per 2026-01-01-fx-doc\nlocal function nested()\nend\n');
  try {
    writeFileSync(join(root, 'src', 'nest\\piece.lua'), '-- per 2026-01-01-fx-doc\nlocal function literal()\nend\n');
  } catch (err) {
    if (!['EINVAL', 'ENOENT', 'ENOTSUP'].includes(err.code)) throw err;
    t.skip(`Filesystem rejected a literal backslash in a filename (${err.code})`);
    return null;
  }
  obsidianView(vault, '_obsidian', { now: NOW });
  return join(vault, '_obsidian');
}

test('obsidian lists literal-backslash and nested code paths as distinct MOC rows', t => {
  const out = repoWithBackslashFile(t);
  if (!out) return;
  const rows = readFileSync(join(out, 'MOC.md'), 'utf8').split('\n').filter(line => line.startsWith('- ') && line.includes('piece.lua'));
  assert.deepEqual(rows, ['- [[code/src/nest/piece.lua]]', String.raw`- code/src/nest\\piece.lua`]);
});

test('obsidian writes each literal-backslash or nested code note with only its own symbol', t => {
  const out = repoWithBackslashFile(t);
  if (!out) return;
  const src = join(out, 'code', 'src');
  const headings = file => readFileSync(join(src, file), 'utf8').split('\n').filter(line => line.startsWith('## '));
  assert.deepEqual(headings('nest/piece.lua.md'), ['## nested']);
  assert.deepEqual(headings('nest\\piece.lua.md'), ['## literal']);
});

// A hash forces a text fallback at every wikilink site.
for (const [kind, id, text] of [
  ['a bullet marker', '- nested#', String.raw`\- nested\#`],
  ['an ordered marker', '1. x#', String.raw`1\. x\#`],
  ['five leading spaces', '     padded#', String.raw`padded\#`],
]) {
  test(`moc renders an unsafe id starting with ${kind} as list item text`, () => {
    const map = moc({ entries: [{ ...viewEntry, id }] });
    assert.equal(lineStarting(map, '- '), `- ${text} Plain title`);
  });
  test(`entryNote renders a Links target starting with ${kind} as list item text`, () => {
    const manifest = { edges: [{ from: 'source-id', rel: 'related', to: id }], backlinks: {} };
    const note = entryNote(manifest, viewEntry, viewOptions);
    assert.equal(lineStarting(note.slice(note.indexOf('## Links')), '- '), `- ${text}`);
  });
  test(`entryNote renders a Backlinks target starting with ${kind} as list item text`, () => {
    const note = entryNote({ edges: [], backlinks: { 'source-id': [id] } }, viewEntry, viewOptions);
    assert.equal(lineStarting(note.slice(note.indexOf('## Backlinks')), '- '), `- ${text}`);
  });
  test(`codeNote renders a target starting with ${kind} as list item text`, () => {
    const note = codeNote('src/a.lua', [{ ...viewCodeLink, id }]);
    assert.equal(lineStarting(note, '- '), `- ${text} @dep=1.2.3 (line 7)`);
  });
}

test('moc escapes an entry id made of three asterisks followed by a line break', () => {
  const map = moc({ entries: [{ ...viewEntry, id: '***\n', title: '' }] });
  assert.equal(lineStarting(map, '- '), String.raw`- \***`);
});

test('entryNote propagates a TypeError from the freshness clock', () => {
  const failure = new TypeError('clock conversion failed');
  const now = new Date(NOW);
  now.valueOf = now.getTime = () => { throw failure; };
  assert.throws(() => entryNote({ edges: [], backlinks: {} }, viewEntry, { ...viewOptions, now }), err => err === failure);
});

test('entryNote skips an unreadable topic alongside a readable one in an in-memory entry', () => {
  assert.equal(frontMatter(noteFor({ topics: [{ toString: 'x' }, 'Build Tools'] })),
    '---\ntags:\n  - type/source\n  - status/active\n  - domain/security\n  - volatility/slow\n  - freshness/fresh\n  - topic/build-tools\n---\n');
});

test('obsidianView writes only the readable topic tag from mixed literal front matter', t => {
  const vault = vaultWithViewEntry(t, 'source-id', 'title: Plain title\ntype: source\ntopics:\n  - toString: x\n  - Build Tools');
  obsidianView(vault, '_obsidian', { now: NOW });

  const topicTags = frontMatter(stub(vault, 'source-id')).split('\n').filter(line => line.startsWith('  - topic/'));
  assert.deepEqual(topicTags, ['  - topic/build-tools']);
});
