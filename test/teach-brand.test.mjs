// Spec 50 commit 1: a workspace's brand/ on every served and exported page, on workspaces built here (nothing under
// test/fixtures/teach/); each test removes the directories it makes.
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, cpSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fixtureVault, put, testEnv } from './helpers.mjs';
import { recordVerdict } from '../bin/lib/gate.ts';
import { acceptFixtureFit } from './fit-fixture.mjs';
import { exportWorkspace } from '../bin/lib/teach-export.ts';
import { createServer } from '../bin/lib/teach-server.ts';
import { readBrand, withBrand, BRAND_TOKENS, contrast } from '../bin/lib/brand.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { loadSchema, loadTeachSchema } from '../bin/lib/schema.ts';
import { lintWorkspace } from '../bin/lib/lesson.ts';
import { neighbours, pathPosition } from '../skills/research-teach/assets/quiz.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'research-vault.mjs');
const FIX = join(ROOT, 'test', 'fixtures', 'teach');
const ASSETS = join(ROOT, 'skills', 'research-teach', 'assets');
const NOW = new Date('2026-10-26T09:00:00Z');
const sha = (b) => createHash('sha256').update(b).digest('hex');

// A bound repo holding learn-ws: the fixture lessons with the plugin's three assets, every lesson and reference page
// passed by the gate, and, when `brand` is given, brand/brand.json (an object, or a string written as it is) and `files`.
function brandRepo(brand, files = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'rv-teach-brand-'));
  const vault = fixtureVault(join(repo, 'research'));
  put(vault, 'source', '2026-01-01-nope', { source_type: 'article', source_url: 'https://example.org/nope' });
  writeFileSync(join(repo, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  const ws = join(repo, 'learn-ws');
  cpSync(FIX, ws, { recursive: true });
  mkdirSync(join(ws, 'assets'), { recursive: true });
  for (const f of ['lesson.css', 'quiz.js', 'reading.html']) cpSync(join(ASSETS, f), join(ws, 'assets', f));
  for (const f of [...readdirSync(join(ws, 'lessons')).map((f) => `lessons/${f}`), 'reference/good.html']) {
    const page = join(ws, f);
    recordVerdict(repo, page, 'PASS');
    acceptFixtureFit(repo, page);
  }
  if (brand !== undefined) setBrand(ws, brand, files);
  return { repo, vault, ws };
}
function setBrand(ws, brand, files = {}) {
  rmSync(join(ws, 'brand'), { recursive: true, force: true });
  mkdirSync(join(ws, 'brand'));
  writeFileSync(join(ws, 'brand', 'brand.json'), typeof brand === 'string' ? brand : JSON.stringify(brand, null, 2));
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(ws, 'brand', p)), { recursive: true });
    writeFileSync(join(ws, 'brand', p), body);
  }
}
const LESSONS = ['0001-good', '0002-bad', '0003-review-good', '0004-tool-fxctl', '0005-diagnose-fx', '0006-project-fx', '0007-task-fx'].map((id) => `/lessons/${id}.html`);
const HTML_PATHS = ['/', '/progress', ...LESSONS, '/reference/good.html', '/assets/reading.html'];
const get = (port, path) => new Promise((res) => request({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}` }, setHost: false }, (r) => {
  const c = [];
  r.on('data', (d) => c.push(d));
  r.on('end', () => res({ status: r.statusCode, contentType: r.headers['content-type'], body: Buffer.concat(c) }));
}).end());
// Each path's reply from a server on `ws` at NOW: text, or status, content type and bytes with raw.
async function served(ws, paths = HTML_PATHS, { raw = false } = {}) {
  const { server } = createServer(ws, { schema: loadTeachSchema(ROOT), now: () => NOW });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const out = {};
    for (const p of paths) {
      const r = await get(server.address().port, p);
      assert.equal(r.status, 200, p);
      out[p] = raw ? r : r.body.toString('utf8');
    }
    return out;
  } finally { await new Promise((resolve) => server.close(resolve)); }
}
const exported = (repo) => exportWorkspace(join(repo.repo, 'learn-ws'), { vaultPath: repo.vault, entries: buildManifest(repo.vault).entries, env: {} });

test('contrast computes the ratio for colours that differ in every sRGB channel', () => {
  assert.equal(contrast('#18e', '#093212'), 3.9144951013946523);
});

test('contrast reads the red, green and blue channels in order', (t) => {
  const parseChannel = t.mock.method(globalThis, 'parseInt');
  contrast('#18e', '#093212');
  assert.deepEqual(parseChannel.mock.calls.map(({ arguments: [hex] }) => hex), ['11', '88', 'ee', '09', '32', '12']);
});

test('exportWorkspace uses the supplied year in the brand copyright on the index page', (t) => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-export-year-')));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  setBrand(ws, { footer: { copyright: 'Copyright {year}' } });
  const result = exportWorkspace(ws, { vaultPath: ws, entries: [], env: {}, now: new Date('1997-06-01T12:00:00Z') });
  assert.equal(result.code, 0);
  assert.equal(result.files.get('index.html').match(/<footer[^>]*>.*?<\/footer>/)?.[0],
    '<footer class="brand-footer"><span>Copyright 1997</span></footer>');
});

const styleOf = (html) => /<style>\n([\s\S]*?)<\/style><\/head>/.exec(html)?.[1];
// teach lint's lines for the workspace, as the CLI prints them.
const lintLines = (repo) => lintWorkspace(repo.ws, {
  workspaceDir: repo.ws, vaultPath: repo.vault, entries: buildManifest(repo.vault).entries, schema: loadSchema(ROOT, { vaultPath: repo.vault }),
  teachSchema: loadTeachSchema(ROOT), now: NOW,
}).map((f) => `${f.warning ? 'warning ' : ''}${f.code}  ${f.file}: ${f.message}`);
// Replace `from`, which must occur once in the workspace file `rel`, with `to`.
const edit = (ws, rel, from, to) => {
  const t = readFileSync(join(ws, rel), 'utf8');
  assert.equal(t.split(from).length, 2, from);
  writeFileSync(join(ws, rel), t.replace(from, to));
};
const treeHash = (dir) => readdirSync(dir, { recursive: true }).sort().map((p) => { try { return `${p} ${sha(readFileSync(join(dir, p)))}`; } catch { return p; } }).join('\n');

const BASE_EXPORTED = [
  'lessons/0001-good.html',
  'lessons/0002-bad.html',
  'lessons/0003-review-good.html',
  'lessons/0004-tool-fxctl.html',
  'lessons/0005-diagnose-fx.html',
  'lessons/0006-project-fx.html',
  'lessons/0007-task-fx.html',
  'evidence/0007/setup.sh',
  'reference/good.html',
  'index.html',
  'progress.html',
  'assets/reading.html',
  'assets/quiz.js',
  'assets/lesson.css',
  'assets/fxctl.cast',
  'GLOSSARY.md',
  'sources.html',
];

const SVG = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="${fill}"/></svg>`;
const LOGO_FILES = { 'logo.svg': SVG('#c2410c'), 'img/logo-dark.svg': SVG('#fdba74'), 'favicon.png': 'png' };
const TWO_COLOURS = {
  name: 'Acme <A&B> "Co"', favicon: 'favicon.png',
  logo: { light: 'logo.svg', dark: 'img/logo-dark.svg', alt: 'Acme <logo> & "mark"' },
  color: { light: { '--link': '#c2410c', '--bg': '#fafaf0' } },
};

// These pages promise usable unbranded output, not a particular HTML serialization.
function unbranded(html, path) {
  assert.match(html, /<body\b/, path);
  assert.doesNotMatch(html, /<(?:header|footer)\b[^>]*class=["'][^"']*brand-/, path);
  assert.doesNotMatch(html, /(?:href|src)=["'][^"']*brand\//, path);
}

test('an empty brand folder reports brand.json as missing', () => {
  const repo = brandRepo();
  const dir = join(repo.ws, 'brand');
  try {
    mkdirSync(dir);
    assert.deepEqual(readBrand(repo.ws), {
      brand: null, problems: [{ code: 'BRAND_INVALID', message: 'brand/brand.json is missing' }],
    });
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('a JSON array is refused as the brand object', () => {
  const repo = brandRepo('[]');
  const dir = join(repo.ws, 'brand');
  try {
    assert.deepEqual(readBrand(repo.ws), {
      brand: null, problems: [{ code: 'BRAND_INVALID', message: 'brand.json must be an object' }],
    });
    assert.deepEqual(readdirSync(dir), ['brand.json']);
    assert.equal(readFileSync(join(dir, 'brand.json'), 'utf8'), '[]');
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('a colour reference resolves through an empty dotted-path segment', () => {
  const repo = brandRepo({ tokens: 'tokens.json', color: { dark: { '--bg': '{palette.}' } } },
    { 'tokens.json': '{"palette":{"":{"$value":"#369"}}}' });
  try {
    assert.deepEqual(readBrand(repo.ws).brand?.color, { dark: { '--bg': '#369' } });
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('a list of family names resolves to a comma-separated code font', () => {
  const repo = brandRepo({ tokens: 'tokens.json', font: { code: '{mono}' } },
    { 'tokens.json': '{"mono":{"$value":["Commit Mono","monospace"]}}' });
  try {
    assert.deepEqual(readBrand(repo.ws).brand?.font, { code: 'Commit Mono, monospace' });
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('an empty audience selects the classification stored under the empty key', () => {
  const repo = brandRepo({ footer: { classification: { '': 'General' } }, audience: '' });
  try {
    const html = withBrand('<body></body>', readBrand(repo.ws).brand);
    assert.equal(/<footer.*<\/footer>/.exec(html)?.[0], '<footer class="brand-footer"><span>General</span></footer>');
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('a logo with no alt renders an empty alt attribute', () => {
  const html = withBrand('<body></body>', { logo: { light: 'logo.svg' } });
  assert.equal(/<img[^>]*>/.exec(html)?.[0], '<img class="brand-logo-light" src="/brand/logo.svg" alt="">');
});

test('with no brand folder exported pages stay unbranded and workspace assets are copied (spec 50 test 1)', () => {
  const repo = brandRepo();
  try {
    const ex = exported(repo);
    assert.equal(ex.code, 0, ex.lines.join('\n'));
    assert.deepEqual([...ex.files.keys()].sort(), [...BASE_EXPORTED].sort());
    assert.equal(/<title>[\s\S]*?<\/title>/.exec(ex.files.get('index.html').toString('utf8'))?.[0], '<title>Lessons</title>');
    for (const [p, bytes] of ex.files) {
      if (p.endsWith('.html')) {
        const html = bytes.toString('utf8');
        unbranded(html, p);
        assert.match(html, /<body\b[^>]*\bdata-export=["'][^"']+["']/, p);
      } else if (p === 'assets/quiz.js') {
        // Source-copy guard: export must preserve the whole plugin runtime except line-leading export keywords.
        const classic = readFileSync(join(ASSETS, 'quiz.js'), 'utf8').replace(/^export /gm, '');
        assert.deepEqual(Buffer.from(bytes), Buffer.from(classic), p);
        // The exported classic script must execute without module syntax and grade a known answer.
        assert.equal(runInNewContext(bytes + '\ngrade([{ correct: 1 }], [1]).wrong.length', {}, { timeout: 1000 }), 0);
      } else assert.deepEqual(Buffer.from(bytes), readFileSync(join(repo.ws, p)), p);
    }
    assert.deepEqual(readBrand(repo.ws), { brand: null, problems: [] });
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('with no brand folder served pages stay unbranded and the lesson index keeps its paths (spec 50 test 1)', { timeout: 10000 }, async () => {
  const repo = brandRepo();
  try {
    const s = await served(repo.ws, [...HTML_PATHS, '/lessons.json']);
    assert.equal(/<title>[\s\S]*?<\/title>/.exec(s['/'])?.[0], '<title>Lessons</title>');
    for (const p of HTML_PATHS) unbranded(s[p], p);
    assert.deepEqual(JSON.parse(s['/lessons.json']).lessons.map((l) => l.path), LESSONS);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('a logo and two colours reach every served page and every exported page, logo and favicon relative, nothing fetched; lessons/ and assets/ unchanged (spec 50 test 2)', async () => {
  const repo = brandRepo(TWO_COLOURS, LOGO_FILES);
  try {
    const before = treeHash(join(repo.ws, 'lessons')) + treeHash(join(repo.ws, 'assets'));
    const s = await served(repo.ws);
    const header = '<header class="brand-header"><a href="/"><img class="brand-logo-light" src="/brand/logo.svg" alt="Acme &lt;logo&gt; &amp; &quot;mark&quot;">' +
      '<img class="brand-logo-dark" src="/brand/img/logo-dark.svg" alt="Acme &lt;logo&gt; &amp; &quot;mark&quot;"></a><span class="brand-name">Acme &lt;A&amp;B&gt; &quot;Co&quot;</span></header>';
    for (const [p, html] of Object.entries(s)) {
      assert.match(styleOf(html), /^:root \{ --link: #c2410c; --bg: #fafaf0; \}$/m, p);
      assert.ok(html.includes('<link rel="icon" href="/brand/favicon.png"><style>'), p);
      assert.equal(html.split(header).length, 2, `${p}: one header`);
      assert.ok(!html.includes('<A&B>'), p);
      // After the nav bar the server put there, or right after <body> on a page that loads quiz.js (which prepends its bar).
      if (/<script[^>]*quiz\.js/.test(html)) assert.match(html, /<body\b[^>]*>(<header class="brand-header">)/, p);
      else assert.ok(html.includes(`</nav>${header}`), p);
    }
    const files = await served(repo.ws, ['/brand/logo.svg', '/brand/img/logo-dark.svg', '/brand/brand.json']);
    assert.equal(files['/brand/logo.svg'], LOGO_FILES['logo.svg']);
    const ex = exported(repo);
    assert.equal(ex.code, 0, ex.lines.join('\n'));
    for (const p of ['brand/brand.json', 'brand/logo.svg', 'brand/img/logo-dark.svg', 'brand/favicon.png']) assert.ok(ex.files.has(p), p);
    for (const [p, body] of ex.files) {
      if (!p.endsWith('.html')) continue;
      const html = body.toString('utf8');
      const up = '../'.repeat(p.split('/').length - 1);
      assert.match(styleOf(html), /^:root \{ --link: #c2410c; --bg: #fafaf0; \}$/m, p);
      assert.ok(html.includes(`<link rel="icon" href="${up}brand/favicon.png">`), p);
      assert.ok(html.includes(`<a href="${up}index.html"><img class="brand-logo-light" src="${up}brand/logo.svg"`), p);
      assert.ok(html.includes(`src="${up}brand/img/logo-dark.svg"`), p);
      assert.match(html, /<\/nav><header class="brand-header">/, `${p}: the bar first`);
      const brandParts = styleOf(html) + /<header class="brand-header">[\s\S]*?<\/header>/.exec(html)[0];
      assert.doesNotMatch(brandParts, /url\(|\/\/|src="\/|href="\//, p);
    }
    assert.equal(treeHash(join(repo.ws, 'lessons')) + treeHash(join(repo.ws, 'assets')), before);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('light values under :root, dark values under both dark selectors, a light-only token in no dark rule; lesson.css names colours in the quiz, progress-table and figure rules only through var(-- (spec 50 test 3)', async () => {
  const repo = brandRepo({ color: { light: { '--link': '#c2410c', '--c-quiz': '#0f766e' }, dark: { '--link': '#fdba74', '--bg': '#101010' } } });
  try {
    const style = styleOf((await served(repo.ws, ['/']))['/']);
    const dark = '--link: #fdba74; --bg: #101010;';
    assert.ok(style.startsWith(`:root { --link: #c2410c; --c-quiz: #0f766e; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${dark} } }
:root[data-theme="dark"] { ${dark} }
`), style);
    assert.equal(style.split('--c-quiz').length, 2, 'set for light only: in the :root rule only');
    assert.equal(BRAND_TOKENS.length, 23);
    const css = readFileSync(join(ASSETS, 'lesson.css'), 'utf8');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, sel]) => /quiz|table\.progress|figure/.test(sel) && !sel.includes(':root'));
    assert.ok(rules.length > 10, `${rules.length} rules`);
    for (const [, sel, body] of rules) assert.doesNotMatch(body, /#[0-9a-f]{3}|rgb\(|hsl\(/i, sel.trim());
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('the footer: the audience\'s classification, the copyright with the server\'s year, and lesson N of M on a lesson; a new audience changes the classification only (spec 50 test 4)', async () => {
  const footer = { classification: { internal: 'Internal <only>', customer: 'Customer copy' }, copyright: '(c) {year} Acme & Co' };
  const repo = brandRepo({ footer, audience: 'internal' });
  try {
    const one = await served(repo.ws);
    for (const [p, html] of Object.entries(one)) {
      const i = LESSONS.indexOf(p);
      const pos = i === -1 ? '' : `<span>lesson ${i + 1} of ${LESSONS.length}</span>`;
      assert.ok(html.includes(`<footer class="brand-footer"><span>Internal &lt;only&gt;</span> <span>(c) 2026 Acme &amp; Co</span>${pos && ` ${pos}`}</footer></body>`), p);
      assert.equal(html.split('brand-footer').length, 3, `${p}: one footer element (the class is also in the style)`);
    }
    assert.doesNotMatch(one['/'], /<header/, 'no name and no logo: no header');
    setBrand(repo.ws, { footer, audience: 'customer' });
    const two = await served(repo.ws);
    for (const p of HTML_PATHS) assert.equal(two[p], one[p].replace('<span>Internal &lt;only&gt;</span>', '<span>Customer copy</span>'), p);
    const ex = exported(repo);
    assert.equal(ex.code, 0, ex.lines.join('\n'));
    assert.ok(ex.files.get('lessons/0002-bad.html').includes(`<span>(c) ${new Date().getFullYear()} Acme &amp; Co</span> <span>lesson 2 of 7</span></footer></body>`));
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('colours and families written as references into a design-tokens file, one through two aliases, serve the same bytes as written by hand; a cycle is BRAND_INVALID (spec 50 test 6)', async () => {
  const tokens = {
    color: { orange: { $type: 'color', $value: '#ff6600' }, primary: { $value: '{color.orange}' }, link: { $value: '{color.primary}' }, night: { $value: { hex: '#101010' } } },
    font: { body: { $value: ['Georgia', 'serif'] }, code: { $value: 'Menlo, monospace' } },
  };
  const byRef = { tokens: 'tokens.json', color: { light: { '--link': '{color.link}' }, dark: { '--bg': '{color.night}' } }, font: { body: '{font.body}', code: '{font.code}' } };
  const byHand = { color: { light: { '--link': '#ff6600' }, dark: { '--bg': '#101010' } }, font: { body: 'Georgia, serif', code: 'Menlo, monospace' } };
  const repo = brandRepo(byRef, { 'tokens.json': JSON.stringify(tokens) });
  try {
    const a = await served(repo.ws);
    setBrand(repo.ws, byHand);
    const b = await served(repo.ws);
    assert.deepEqual(a, b);
    assert.match(styleOf(a['/']), /^body, a\.cite, a\[data-cite\]:not\(\.cite\):not\(\[href\]\) \{ font-family: Georgia, serif; \}$/m);
    assert.match(styleOf(a['/']), /^code, pre \{ font-family: Menlo, monospace; \}$/m);
    setBrand(repo.ws, { tokens: 'tokens.json', color: { light: { '--link': '{a}' } } }, { 'tokens.json': JSON.stringify({ a: { $value: '{b}' }, b: { $value: '{a}' } }) });
    const { brand, problems } = readBrand(repo.ws);
    assert.equal(brand, null);
    assert.deepEqual(problems, [{ code: 'BRAND_INVALID', message: 'color.light.--link: {a}: more than eight aliases' }]);
    // Eight aliases are followed; a ninth is too many.
    const chain = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`t${i}`, { $value: i === 9 ? '#123456' : `{t${i + 1}}` }]));
    setBrand(repo.ws, { tokens: 'tokens.json', color: { light: { '--link': '{t1}' } } }, { 'tokens.json': JSON.stringify(chain) });
    assert.equal(readBrand(repo.ws).brand.color.light['--link'], '#123456');
    setBrand(repo.ws, { tokens: 'tokens.json', color: { light: { '--link': '{t0}' } } }, { 'tokens.json': JSON.stringify(chain) });
    assert.equal(readBrand(repo.ws).problems[0].message, 'color.light.--link: {t0}: more than eight aliases');
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('brand lint: each BRAND_ code an error naming the path, token, colour or term; a term in <code> or <pre> is not reported; without brand/ the findings are as before and a figure colour is WARN_FIGURE_COLOR (spec 50 test 7)', () => {
  const repo = brandRepo();
  const L = 'lessons/0001-good.html';
  try {
    edit(repo.ws, L, '<p>The body of fx is <code>return n * 6;</code>.', '<p>The Zorblax body of fx is <code>Quuxly n * 6;</code>.');
    edit(repo.ws, L, 'export function fx(n)', 'export function Quuxly(n)');
    edit(repo.ws, L, '<rect x="70" y="15" width="60" height="30" fill="none"', '<rect x="70" y="15" width="60" height="30" fill="#ff0000"');
    edit(repo.ws, L, '</head>', '<style>#abc { color: rgb(1, 2, 3); }\n@media print { p { background: #ABCDEF; } }</style></head>');
    edit(repo.ws, 'reference/good.html', '<h1>The fixture note</h1>', '<h1 style="color: hsl(10, 50%, 50%); content: \'&#160;\'; background: #123456">The fixture note</h1>');
    const base = lintLines(repo);
    const figure = `${L}: figure 1: fill or stroke #ff0000; use currentColor, none or var(--muted)`;
    assert.ok(base.includes(`warning WARN_FIGURE_COLOR  ${figure}`), base.join('\n'));
    assert.ok(!base.some((l) => l.includes('BRAND_')));
    const offPalette = [
      `BRAND_OFF_PALETTE  ${figure}`,
      `BRAND_OFF_PALETTE  ${L}: colour rgb(1, 2, 3) in a style attribute or <style> element; use a var(--token) the brand sets`,
      `BRAND_OFF_PALETTE  ${L}: colour #ABCDEF in a style attribute or <style> element; use a var(--token) the brand sets`,
      'BRAND_OFF_PALETTE  reference/good.html: colour hsl(10, 50%, 50%) in a style attribute or <style> element; use a var(--token) the brand sets',
      // A numeric entity (&#160;) in the same attribute is not a colour; #123456 is.
      'BRAND_OFF_PALETTE  reference/good.html: colour #123456 in a style attribute or <style> element; use a var(--token) the brand sets',
    ];
    // The lines a brand adds to the base, and the base lines it takes away.
    const diff = (brand, files) => {
      setBrand(repo.ws, brand, files);
      const got = lintLines(repo);
      return { added: got.filter((l) => !base.includes(l)), removed: base.filter((l) => !got.includes(l)) };
    };
    const brandOnly = (brand, files) => {
      const { added, removed } = diff(brand, files);
      assert.deepEqual(removed, [`warning WARN_FIGURE_COLOR  ${figure}`]);
      assert.deepEqual(added.filter((l) => l.startsWith('BRAND_OFF_PALETTE')).sort(), offPalette.slice().sort());
      assert.ok(added.every((l) => l.startsWith('BRAND_')), added.join('\n'));
      return added.filter((l) => !l.startsWith('BRAND_OFF_PALETTE'));
    };
    const J = 'brand/brand.json';
    assert.deepEqual(brandOnly({}), []);
    assert.deepEqual(brandOnly({ logo: { light: 'img/logo.svg', alt: 'Logo' } }), [`BRAND_FILE_MISSING  ${J}: logo.light: brand/img/logo.svg is not a regular file`]);
    assert.deepEqual(brandOnly({ name: 'X', colour: {} }), [`BRAND_INVALID  ${J}: brand.json: unknown key colour`]);
    assert.deepEqual(brandOnly({ color: { light: { '--brand-primary': '#ff6600' } } }), [`BRAND_TOKEN_UNKNOWN  ${J}: color.light: --brand-primary is not a token of lesson.css`]);
    assert.deepEqual(brandOnly({ logo: { light: 'logo.svg' } }, { 'logo.svg': SVG('#000') }), [`BRAND_ALT_MISSING  ${J}: logo has no non-empty alt; set logo.alt to the text the logo shows`]);
    const contrast = brandOnly({ color: { light: { '--ink': '#f6f7fa' } } });
    assert.equal(contrast.length, 7, contrast.join('\n'));
    assert.ok(contrast.includes(`BRAND_CONTRAST  ${J}: light: --ink #f6f7fa on --bg #f6f7fa is 1.00:1, under 4.5:1`), contrast.join('\n'));
    assert.ok(contrast.every((l) => l.startsWith(`BRAND_CONTRAST  ${J}: light: --ink #f6f7fa on --`)));
    assert.deepEqual(brandOnly({ color: { light: { '--link': '#777777' } } }), [
      `BRAND_CONTRAST  ${J}: light: --link #777777 on --bg #f6f7fa is 4.18:1, under 4.5:1`,
      `BRAND_CONTRAST  ${J}: light: --link #777777 on --card #ffffff is 4.48:1, under 4.5:1`,
      `BRAND_CONTRAST  ${J}: light: --link #777777 on --mark #fcefb4 is 3.87:1, under 4.5:1`,
    ]);
    assert.deepEqual(brandOnly({ color: { dark: { '--link': '#333' } } }), [
      `BRAND_CONTRAST  ${J}: dark: --link #333 on --bg #0b1020 is 1.50:1, under 4.5:1`,
      `BRAND_CONTRAST  ${J}: dark: --link #333 on --card #131a33 is 1.36:1, under 4.5:1`,
      `BRAND_CONTRAST  ${J}: dark: --link #333 on --mark #4d4012 is 1.24:1, under 4.5:1`,
    ]);
    // Case-sensitive and whole-word; Quuxly is only in a <code> and a <pre>.
    assert.deepEqual(brandOnly({ voice: { avoid: [{ term: 'Zorblax', use: 'the' }, { term: 'Quuxly' }, { term: 'ZORBLAX' }, { term: 'Zorbla' }] } }),
      [`BRAND_VOICE  ${L}: uses "Zorblax"; use "the" (brand voice.avoid)`]);
    // teach lint exits 1 on an invalid brand.json and prints the code.
    setBrand(repo.ws, '{');
    const r = spawnSync(process.execPath, [BIN, 'teach', 'lint', repo.ws], { env: testEnv(), encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.ok(r.stdout.split('\n').includes(`BRAND_INVALID  ${J}: brand/brand.json is not JSON`), r.stdout);
    rmSync(join(repo.ws, 'brand'), { recursive: true });
    assert.deepEqual(lintLines(repo), base);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('two unrelated brands serve, export and lint through the same code (spec 50 test 8)', async () => {
  const brands = [
    { name: 'Quillfeather Guild', color: { light: { '--ink': '#1a2b3c' }, dark: { '--ink': '#d4e5f6' } }, font: { body: 'Gill Sans, sans-serif' }, voice: { avoid: [{ term: 'Frobnicator', use: 'tool' }] } },
    { name: 'Brightmoor Assembly', color: { light: { '--mark': '#f1e2d3' } }, font: { code: 'Courier New' }, voice: { avoid: [{ term: 'Wibblewidget' }] } },
  ];
  const repo = brandRepo();
  try {
    for (const b of brands) {
      setBrand(repo.ws, b);
      const s = await served(repo.ws, ['/', LESSONS[0]]);
      for (const html of Object.values(s)) assert.ok(html.includes(`<span class="brand-name">${b.name}</span>`) && styleOf(html).includes(Object.values(b.color.light)[0]));
      const ex = exported(repo);
      assert.equal(ex.code, 0, ex.lines.join('\n'));
      assert.ok(ex.files.get('index.html').toString().includes(b.name));
    }
    // Lint: each brand's own term, and its own colour on lesson.css's background, through the same code.
    edit(repo.ws, 'lessons/0001-good.html', '<p>The body of fx is', '<p>The Frobnicator and the Wibblewidget: the body of fx is');
    brands[0].color.light['--muted'] = '#c9d8e7';
    brands[1].color.dark = { '--link': '#0a1b2c' };
    const linted = brands.map((b) => { setBrand(repo.ws, b); return lintLines(repo).filter((l) => l.startsWith('BRAND_')); });
    assert.deepEqual(linted, [
      ['BRAND_CONTRAST  brand/brand.json: light: --muted #c9d8e7 on --bg #f6f7fa is 1.36:1, under 4.5:1',
        'BRAND_CONTRAST  brand/brand.json: light: --muted #c9d8e7 on --card #ffffff is 1.45:1, under 4.5:1',
        'BRAND_CONTRAST  brand/brand.json: light: --muted #c9d8e7 on --code-bg #eef1f6 is 1.28:1, under 4.5:1',
        'BRAND_VOICE  lessons/0001-good.html: uses "Frobnicator"; use "tool" (brand voice.avoid)'],
      ['BRAND_CONTRAST  brand/brand.json: light: --link #2b6cb0 on --mark #f1e2d3 is 4.27:1, under 4.5:1',
       'BRAND_CONTRAST  brand/brand.json: dark: --link #0a1b2c on --bg #0b1020 is 1.09:1, under 4.5:1',
        'BRAND_CONTRAST  brand/brand.json: dark: --link #0a1b2c on --card #131a33 is 1.01:1, under 4.5:1',
        'BRAND_CONTRAST  brand/brand.json: dark: --link #0a1b2c on --mark #4d4012 is 1.71:1, under 4.5:1',
        'BRAND_VOICE  lessons/0001-good.html: uses "Wibblewidget" (brand voice.avoid)'],
    ]);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

// Guard brand independence throughout the implementation and shipped assets; serving two brands
// cannot show that an unvisited branch or asset never hardcodes their names, colours or terms.
test('source scan: fixture brand names, colours and terms stay out of bin and plugin assets', () => {
  const needles = ['Quillfeather', 'Brightmoor', '1a2b3c', 'd4e5f6', 'f1e2d3', 'Frobnicator', 'Wibblewidget', 'Gill Sans', 'Courier New', 'c9d8e7', '0a1b2c'];
  for (const dir of [join(ROOT, 'bin'), ASSETS]) {
    for (const f of readdirSync(dir, { recursive: true })) {
      let text;
      try { text = readFileSync(join(dir, f), 'utf8').toLowerCase(); } catch { continue; }
      for (const n of needles) assert.ok(!text.includes(n.toLowerCase()), `${n} in ${f}`);
    }
  }
});

test('an invalid brand.json: pages served unbranded with one start line from teach serve; teach export refuses and writes nothing', { timeout: 10000 }, async (t) => {
  const repo = brandRepo();
  const out = join(repo.repo, 'site');
  try {
    const paths = [...HTML_PATHS, '/lessons.json'];
    const baseline = await served(repo.ws, paths, { raw: true });
    setBrand(repo.ws, { name: 'X', colour: {} });
    assert.deepEqual(readBrand(repo.ws).problems, [{ code: 'BRAND_INVALID', message: 'brand.json: unknown key colour' }]);
    const s = await served(repo.ws, paths, { raw: true });
    for (const p of paths) assert.deepEqual(s[p], baseline[p], p);
    const ex = exported(repo);
    assert.deepEqual([ex.code, ex.lines.filter((l) => l.startsWith('brand'))], [1, ['brand brand/brand.json: invalid; run teach lint']]);
    const r = spawnSync(process.execPath, [BIN, 'teach', 'export', repo.ws, '--out', out], { env: testEnv(), encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout.split('\n').filter((l) => l.startsWith('brand')), existsSync(out)], [1, ['brand brand/brand.json: invalid; run teach lint'], false]);
    const child = spawn(process.execPath, [BIN, 'teach', 'serve', repo.ws], { env: testEnv({ RESEARCH_VAULT_PATH: repo.vault }), stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await once(child, 'exit');
      }
    });
    let stdout = '', stderr = '';
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.stdout.setEncoding('utf8');
    await new Promise((ok, fail) => {
      child.stdout.on('data', (c) => { stdout += c; if (stdout.includes('\n')) ok(); });
      child.on('exit', (code) => fail(new Error(`serve exited ${code}`)));
    });
    child.kill('SIGTERM');
    await once(child, 'exit');
    assert.equal(stderr, 'brand: brand/brand.json is invalid; run teach lint\n');
    assert.match(stdout, /^serving /);
    // Each kind of problem readBrand reports.
    const cases = [
      ['{', 'brand/brand.json is not JSON'],
      [{ logo: { light: '../x.svg' } }, 'logo.light must be a path under brand/ whose segments are [A-Za-z0-9._-], none starting with .'],
      [{ color: { light: { '--nope': '#fff' } } }, 'color.light: --nope is not a token of lesson.css'],
      [{ color: { dark: { '--bg': 'red' } } }, 'color.dark.--bg must be #rgb, #rrggbb or a {reference}'],
      [{ font: { body: '"Inter", serif' } }, 'font.body must be comma-separated names of letters, digits, spaces and hyphens, or a {reference}'],
      [{ footer: { classification: { a: 'A' } }, audience: 'b' }, 'audience "b" is not a key of footer.classification'],
      [{ audience: 'b' }, 'audience needs a footer.classification by audience'],
      [{ color: { light: { '--bg': '{x.y}' } } }, 'color.light.--bg: {x.y}: no tokens file'],
    ];
    for (const [b, message] of cases) {
      setBrand(repo.ws, b);
      assert.equal(readBrand(repo.ws).problems[0]?.message, message, JSON.stringify(b));
    }
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('brand text in the header and footer is read by the export\'s phrase check (spec 50 D8)', () => {
  const repo = brandRepo({ footer: { classification: 'Ask in the terminal' } });
  try {
    const ex = exported(repo);
    assert.equal(ex.code, 1);
    for (const p of ['index.html', 'progress.html', 'lessons/0001-good.html', 'reference/good.html']) assert.ok(ex.lines.some((l) => l.startsWith(`mention ${p}: Ask in the terminal`)), ex.lines.join('\n'));
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

// Spec 51: section divider pages. groupRepo is brandRepo's workspace with PATH.md given a second Project: line after line 3
// (so 0001 to 0003 close on it and 0004 to 0006 on line 9) and an extra lesson on no PATH.md line, gated PASS.
function groupRepo(brand, files) {
  const r = brandRepo();
  edit(r.ws, 'PATH.md', '| lesson: 0003-review-good\n', '| lesson: 0003-review-good\n10. Project: Use fx on <one> & "two" | after: 3\n');
  const l1 = readFileSync(join(r.ws, 'lessons/0001-good.html'), 'utf8');
  writeFileSync(join(r.ws, 'lessons/0008-extra.html'), l1.replace(/<title>[\s\S]*?<\/title>/, '<title>An extra lesson</title>'));
  recordVerdict(r.repo, join(r.ws, 'lessons/0008-extra.html'), 'PASS');
  if (brand !== undefined) setBrand(r.ws, brand, files);
  return r;
}
const GROUP_LESSONS = [...LESSONS, '/lessons/0008-extra.html'].sort();
const DIVIDED = { ...TWO_COLOURS, footer: { copyright: '(c) {year} Acme' }, dividers: { image: 'divider.svg', alt: 'Section <art> & "co"' } };
const DIVIDER_FILES = { ...LOGO_FILES, 'divider.svg': SVG('#fdba74') };
const TITLE_1 = 'Project: Use fx on &lt;one&gt; &amp; &quot;two&quot;';
// Each path's status from a server on `ws`.
async function statuses(ws, paths) {
  const { server } = createServer(ws, { schema: loadTeachSchema(ROOT), now: () => NOW });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const out = [];
    for (const p of paths) out.push((await get(server.address().port, p)).status);
    return out;
  } finally { server.close(); }
}
const bar = (html) => /<nav class="lesson-nav">[\s\S]*?<\/nav>/.exec(html)[0];
const hrefOf = (html, cls) => new RegExp(`<a class="${cls}" href="([^"]*)"`).exec(html)?.[1] ?? null;

const GROUP_EXPORTED = [
  'lessons/0001-good.html',
  'lessons/0002-bad.html',
  'lessons/0003-review-good.html',
  'lessons/0004-tool-fxctl.html',
  'lessons/0005-diagnose-fx.html',
  'lessons/0006-project-fx.html',
  'lessons/0007-task-fx.html',
  'lessons/0008-extra.html',
  'evidence/0007/setup.sh',
  'reference/good.html',
  'index.html',
  'progress.html',
  'assets/reading.html',
  'assets/quiz.js',
  'assets/lesson.css',
  'assets/fxctl.cast',
  'brand/brand.json',
  'brand/favicon.png',
  'brand/img/logo-dark.svg',
  'brand/logo.svg',
  'GLOSSARY.md',
  'sources.html',
];

test('a brand with no dividers key exports branded pages without divider files or links (spec 51 test 1)', () => {
  const repo = groupRepo(TWO_COLOURS, LOGO_FILES);
  try {
    const ex = exported(repo);
    assert.equal(ex.code, 0, ex.lines.join('\n'));
    assert.deepEqual([...ex.files.keys()].sort(), [...GROUP_EXPORTED].sort());
    assert.equal(/<title>[\s\S]*?<\/title>/.exec(ex.files.get('index.html').toString('utf8'))?.[0], '<title>Lessons</title>');
    for (const [p, bytes] of ex.files) {
      if (p.endsWith('.html')) {
        const html = bytes.toString('utf8');
        assert.match(html, /<header\b[^>]*class="brand-header"/, p);
        assert.match(html, /<img\b[^>]*src="(?:\.\.\/)*brand\/logo\.svg"/, p);
        assert.doesNotMatch(html, /(?:href|src)=["'][^"']*dividers\//, p);
      } else if (p === 'assets/quiz.js') {
        // Source-copy guard: export must preserve the whole plugin runtime except line-leading export keywords.
        const classic = readFileSync(join(ASSETS, 'quiz.js'), 'utf8').replace(/^export /gm, '');
        assert.deepEqual(Buffer.from(bytes), Buffer.from(classic), p);
        // The exported classic script must execute without module syntax and grade a known answer.
        assert.equal(runInNewContext(bytes + '\ngrade([{ correct: 1 }], [1]).wrong.length', {}, { timeout: 1000 }), 0);
      } else assert.deepEqual(Buffer.from(bytes), readFileSync(join(repo.ws, p)), p);
    }
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('a brand with no dividers key serves only lesson entries and /dividers/1.html is 404 (spec 51 test 1)', { timeout: 10000 }, async () => {
  const repo = groupRepo(TWO_COLOURS, LOGO_FILES);
  try {
    const s = await served(repo.ws, [...HTML_PATHS, '/lessons/0008-extra.html', '/lessons.json']);
    assert.equal(/<title>[\s\S]*?<\/title>/.exec(s['/'])?.[0], '<title>Lessons</title>');
    assert.deepEqual(JSON.parse(s['/lessons.json']).lessons.map((l) => l.path), GROUP_LESSONS);
    for (const [p, html] of Object.entries(s)) {
      if (p === '/lessons.json') continue;
      assert.match(html, /<header\b[^>]*class="brand-header"/, p);
      assert.doesNotMatch(html, /(?:href|src)=["'][^"']*dividers\//, p);
    }
    assert.deepEqual(await statuses(repo.ws, ['/dividers/1.html']), [404]);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('with dividers, /lessons.json lists a divider entry of id, title and path before each group with a Project: line; an unknown or non-canonical number is 404 (spec 51 test 2)', async () => {
  const repo = groupRepo(DIVIDED, DIVIDER_FILES);
  try {
    const index = JSON.parse((await served(repo.ws, ['/lessons.json']))['/lessons.json']);
    assert.deepEqual(index.lessons.map((e) => e.id), ['divider-1', '0001-good', '0002-bad', '0003-review-good', 'divider-2', '0004-tool-fxctl', '0005-diagnose-fx', '0006-project-fx', '0007-task-fx', '0008-extra']);
    assert.deepEqual(index.lessons[0], { id: 'divider-1', title: 'Project: Use fx on <one> & "two"', path: '/dividers/1.html' });
    assert.deepEqual(Object.keys(index.lessons[4]), ['id', 'title', 'path']);
    assert.deepEqual(Object.keys(index), ['lines', 'lessons', 'reference']);
    assert.deepEqual(await statuses(repo.ws, ['/dividers/1.html', '/dividers/2.html', '/dividers/3.html', '/dividers/0.html', '/dividers/01.html']), [200, 200, 404, 404, 404]);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('served, previous and next pass through a divider page; line N of M is unchanged and a divider page has none (spec 51 test 3)', async () => {
  const repo = groupRepo(DIVIDED, DIVIDER_FILES);
  try {
    const s = await served(repo.ws, ['/lessons.json', '/dividers/1.html', '/dividers/2.html']);
    const index = JSON.parse(s['/lessons.json']);
    assert.equal(neighbours(index.lessons, '0003-review-good').next.path, '/dividers/2.html');
    assert.equal(neighbours(index.lessons, '0004-tool-fxctl').prev.path, '/dividers/2.html');
    assert.equal(pathPosition(index, '0003-review-good'), 'line 3 of 10');
    const two = bar(s['/dividers/2.html']);
    assert.deepEqual([hrefOf(two, 'lesson-nav-prev'), hrefOf(two, 'lesson-nav-next')], ['/lessons/0003-review-good.html', '/lessons/0004-tool-fxctl.html']);
    assert.ok(!two.includes('lesson-nav-line'), two);
    assert.deepEqual([hrefOf(bar(s['/dividers/1.html']), 'lesson-nav-prev'), hrefOf(bar(s['/dividers/1.html']), 'lesson-nav-next')], [null, '/lessons/0001-good.html']);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('exported, previous and next pass through a divider page with relative links (spec 51 test 4)', () => {
  const repo = groupRepo(DIVIDED, DIVIDER_FILES);
  try {
    const ex = exported(repo);
    assert.equal(ex.code, 0, ex.lines.join('\n'));
    const f = (p) => ex.files.get(p).toString('utf8');
    assert.equal(hrefOf(f('lessons/0003-review-good.html'), 'lesson-nav-next'), '../dividers/2.html');
    assert.equal(hrefOf(f('lessons/0004-tool-fxctl.html'), 'lesson-nav-prev'), '../dividers/2.html');
    assert.deepEqual([hrefOf(f('dividers/2.html'), 'lesson-nav-prev'), hrefOf(f('dividers/2.html'), 'lesson-nav-next')], ['../lessons/0003-review-good.html', '../lessons/0004-tool-fxctl.html']);
    // The footer's lesson N of M counts the lessons only, as served.
    assert.ok(f('lessons/0004-tool-fxctl.html').includes(`<span>lesson 4 of 8</span></footer>`));
    assert.ok(!f('dividers/2.html').includes('<span>lesson'));
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('a divider page carries the brand: the two divider rules, the header after the bar, the footer without lesson N of M; the image, the escaped title and the group\'s lessons; each lesson still carries its position (spec 51 test 5)', async () => {
  const repo = groupRepo(DIVIDED, DIVIDER_FILES);
  try {
    const s = await served(repo.ws, ['/dividers/1.html', ...GROUP_LESSONS]);
    const d = s['/dividers/1.html'];
    assert.match(styleOf(d), /^\.brand-divider \{ grid-column: 1 \/ -1; margin: 0; \}\n\.brand-divider img \{ width: 100%; height: auto; \}$/m);
    assert.match(d, /<\/nav><header class="brand-header">/);
    assert.ok(d.includes('<footer class="brand-footer"><span>(c) 2026 Acme</span></footer></body>'), d);
    assert.ok(d.includes(`<figure class="brand-divider"><img src="/brand/divider.svg" alt="Section &lt;art&gt; &amp; &quot;co&quot;"></figure><h1>${TITLE_1}</h1>`), d);
    assert.ok(d.includes(`<title>${TITLE_1}</title>`));
    const list = /<section data-block="index">([\s\S]*?)<\/section>/.exec(d)[1];
    assert.deepEqual([...list.matchAll(/<li><a href="([^"]*)"/g)].map((m) => m[1]), ['/lessons/0001-good.html', '/lessons/0002-bad.html', '/lessons/0003-review-good.html']);
    GROUP_LESSONS.forEach((p, i) => assert.ok(s[p].includes(`<span>lesson ${i + 1} of 8</span></footer>`), p));
    // Without dividers the style has neither rule.
    setBrand(repo.ws, TWO_COLOURS, LOGO_FILES);
    assert.doesNotMatch(styleOf((await served(repo.ws, ['/']))['/']), /brand-divider/);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('the index links each group heading to its divider page, served and exported (spec 51 test 6)', async () => {
  const repo = groupRepo(DIVIDED, DIVIDER_FILES);
  try {
    const headings = (html) => [...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]);
    assert.deepEqual(headings((await served(repo.ws, ['/']))['/']), [`<a href="/dividers/1.html">${TITLE_1}</a>`, '<a href="/dividers/2.html">Project: Predict, then run</a>']);
    const ex = exported(repo);
    assert.deepEqual(headings(ex.files.get('index.html').toString('utf8')), [`<a href="dividers/1.html">${TITLE_1}</a>`, '<a href="dividers/2.html">Project: Predict, then run</a>']);
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('the export holds the divider pages with relative links; --skip-ungated drops the page of a group with no exported lesson (spec 51 test 7)', () => {
  const repo = groupRepo(DIVIDED, DIVIDER_FILES);
  try {
    const ex = exported(repo);
    assert.equal(ex.code, 0, ex.lines.join('\n'));
    for (const p of ['dividers/1.html', 'dividers/2.html', 'brand/divider.svg']) assert.ok(ex.files.has(p), p);
    for (const p of ['dividers/1.html', 'dividers/2.html']) assert.doesNotMatch(ex.files.get(p).toString('utf8'), /\s(?:href|src)\s*=\s*["']\//, p);
    for (const id of ['0004-tool-fxctl', '0005-diagnose-fx', '0006-project-fx']) edit(repo.ws, `lessons/${id}.html`, 'aria-label="why this lesson">\n<p>', 'aria-label="why this lesson">\n<p>Changed after the verdict. ');
    const sk = exportWorkspace(repo.ws, { vaultPath: repo.vault, entries: buildManifest(repo.vault).entries, skipUngated: true, env: {} });
    assert.equal(sk.code, 0, sk.lines.join('\n'));
    assert.deepEqual([...sk.files.keys()].filter((p) => p.startsWith('dividers/')), ['dividers/1.html']);
    assert.equal(sk.files.get('index.html').toString('utf8').split('<h2><a href=').length, 2);
    assert.equal(hrefOf(sk.files.get('lessons/0003-review-good.html').toString('utf8'), 'lesson-nav-next'), '../lessons/0007-task-fx.html');
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('the export\'s phrase check reads a divider page (spec 51 test 8)', () => {
  const repo = groupRepo(DIVIDED, DIVIDER_FILES);
  try {
    edit(repo.ws, 'PATH.md', 'Project: Use fx on <one> & "two"', 'Project: Use fx with teach serve');
    const ex = exported(repo);
    assert.equal(ex.code, 1);
    assert.ok(ex.lines.some((l) => l.startsWith('mention dividers/1.html:')), ex.lines.join('\n'));
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('dividers lint: no image or an unknown key BRAND_INVALID, a missing file BRAND_FILE_MISSING, no alt BRAND_ALT_MISSING, each an error; a valid dividers no BRAND_ finding (spec 51 test 9)', () => {
  const repo = groupRepo();
  const J = 'brand/brand.json';
  try {
    const brandLines = (b, files) => { setBrand(repo.ws, b, files); return lintLines(repo).filter((l) => l.includes('BRAND_')); };
    const svg = { 'divider.svg': SVG('#000') };
    assert.deepEqual(brandLines({ dividers: { alt: 'Art' } }, svg), [`BRAND_INVALID  ${J}: dividers.image must be a path under brand/ whose segments are [A-Za-z0-9._-], none starting with .`]);
    assert.deepEqual(brandLines({ dividers: { image: 'divider.svg', alt: 'Art', size: 2 } }, svg), [`BRAND_INVALID  ${J}: dividers: unknown key size`]);
    assert.deepEqual(brandLines({ dividers: { image: 'img/none.svg', alt: 'Art' } }, svg), [`BRAND_FILE_MISSING  ${J}: dividers.image: brand/img/none.svg is not a regular file`]);
    assert.deepEqual(brandLines({ dividers: { image: 'divider.svg' } }, svg), [`BRAND_ALT_MISSING  ${J}: dividers has no non-empty alt; set dividers.alt to the text the image shows`]);
    assert.deepEqual(brandLines({ dividers: { image: 'divider.svg', alt: 'Art' } }, svg), []);
    // readBrand's other two shapes.
    for (const [dividers, message] of [['divider.svg', 'dividers must be an object'], [{ image: 'divider.svg', alt: 3 }, 'dividers.alt must be a string']]) {
      setBrand(repo.ws, { dividers });
      assert.deepEqual(readBrand(repo.ws).problems, [{ code: 'BRAND_INVALID', message }]);
    }
  } finally { rmSync(repo.repo, { recursive: true, force: true }); }
});

test('brand contrast covers figure text and captions on code backgrounds', t => {
  const repo = brandRepo({ color: { light: { '--code-bg': '#5b6270' } } });
  t.after(() => rmSync(repo.repo, { recursive: true, force: true }));
  const before = treeHash(repo.ws);
  const lines = lintLines(repo).filter(line => line.startsWith('BRAND_CONTRAST'));
  for (const token of ['--ink', '--muted']) assert.ok(lines.some(line => line.includes(`light: ${token} `) && line.includes('on --code-bg ')), token);
  assert.equal(treeHash(repo.ws), before);
});

test('brand contrast covers inline command controls on page and card backgrounds', t => {
  const repo = brandRepo({ color: { light: { '--code-ink': '#fff', '--code-bg': '#000', '--ink': '#767676', '--muted': '#767676' } } });
  t.after(() => rmSync(repo.repo, { recursive: true, force: true }));
  const before = treeHash(repo.ws);
  const lines = lintLines(repo).filter(line => line.startsWith('BRAND_CONTRAST'));
  for (const token of ['--bg', '--card']) assert.ok(lines.some(line => line.includes('light: --code-ink ') && line.includes(`on ${token} `)), token);
  assert.equal(treeHash(repo.ws), before);
});

test('brand contrast covers controls and expected results inside a marked step', t => {
  const repo = brandRepo({ color: { light: { '--mark': '#5b6270' } } });
  t.after(() => rmSync(repo.repo, { recursive: true, force: true }));
  const before = treeHash(repo.ws);
  const lines = lintLines(repo).filter(line => line.startsWith('BRAND_CONTRAST'));
  for (const token of ['--ink', '--link', '--code-ink']) assert.ok(lines.some(line => line.includes(`light: ${token} `) && line.includes('on --mark ')), token);
  assert.equal(treeHash(repo.ws), before);
});
