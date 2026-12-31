import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { testEnv } from './helpers.mjs';
import { ID_RE } from '../bin/lib/citations.ts';
import * as codelinks from '../bin/lib/codelinks.ts';
import { parseProjectConfig, compilePattern } from '../bin/lib/projectconfig.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { LANGS, LINK_RE, langFor, codeFiles, extractCodeLinks, unitRange, unitText, codeUnits, codeUnitHashes, readVersions, checkCodeLinks, worstStatus, pinProblem } = codelinks;
const LUA = LANGS['.lua'];
const SCHEMA = { taxonomy: { volatility: { fast: { refresh_after_days: 90 }, stable: { refresh_after_days: 1095 }, volatile: { refresh_after_days: 0 } } } };
const ID = '2026-01-01-some-entry';
const ID2 = '2026-02-02-other-entry';
const links = (text) => extractCodeLinks(text, LUA).map(({ id, key, version, symbol }) => ({ id, key, version, symbol }));

test('a long pin value ending in a letter is read within five seconds', { timeout: 30_000 }, () => {
  const codeLinksModule = new URL('../bin/lib/codelinks.ts', import.meta.url).href;
  const script = `
    import { extractCodeLinks, LANGS } from ${JSON.stringify(codeLinksModule)};
    const text = '// ${ID}@dep=' + '.'.repeat(200_000) + 'x';
    const [link] = extractCodeLinks(text, LANGS['.js']);
    process.stdout.write(String(link.version.length));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: testEnv(), encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '200001');
});

// One input per supported form and the link or symbol it must yield; no count floors.
const SAMPLES = [
  [`-- see ${ID}\nfunction ns.X(a)\nend\n`, [{ id: ID, key: null, version: null, symbol: 'ns.X' }]],
  [`-- see ${ID}\nlocal function f()\nend\n`, [{ id: ID, key: null, version: null, symbol: 'f' }]],
  [`-- see ${ID}\nlocal T = {\n}\n`, [{ id: ID, key: null, version: null, symbol: 'T' }]],
  [`-- see ${ID}\nns.X = function(a) end\n`, [{ id: ID, key: null, version: null, symbol: 'ns.X' }]],
  [`-- see ${ID}\nfunction a.b:c(x)\nend\n`, [{ id: ID, key: null, version: null, symbol: 'a.b:c' }]],
  [`-- see ${ID}\nns.GrayLevel = grayLevel\n`, [{ id: ID, key: null, version: null, symbol: 'ns.GrayLevel' }]],
  [`-- per ${ID}@dep=1.2.3\nfunction ns.X()\nend\n`, [{ id: ID, key: 'dep', version: '1.2.3', symbol: 'ns.X' }]],
  [`-- per ${ID}@dep=1.2.3.\nfunction ns.X()\nend\n`, [{ id: ID, key: 'dep', version: '1.2.3', symbol: 'ns.X' }]],
  [`-- ${ID} and ${ID2}@dep=7\nfunction ns.X()\nend\n`, [{ id: ID, key: null, version: null, symbol: 'ns.X' }, { id: ID2, key: 'dep', version: '7', symbol: 'ns.X' }]],
  [`-- ${ID}\n-- ${ID2}\nfunction ns.X()\nend\n`, [{ id: ID, key: null, version: null, symbol: 'ns.X' }, { id: ID2, key: null, version: null, symbol: 'ns.X' }]],
  [`-- ${ID}\n\nfunction ns.X()\nend\n`, [{ id: ID, key: null, version: null, symbol: 'ns.X' }]],
];
test('every supported link form yields its link and symbol', () => {
  for (const [text, want] of SAMPLES) assert.deepEqual(links(text), want, text);
});

test('extractCodeLinks treats a comment with an unmatched text group as empty', () => {
  const lang = { comment: /^(?:#(.*)|!)$/, decl: /^def (\w+)/ };
  const text = '# 2026-01-01-some-entry\n!\ndef first():\n# 2026-02-02-other-entry@dep=7\ndef second():\n';
  assert.deepEqual(extractCodeLinks(text, lang), [
    { line: 1, id: '2026-01-01-some-entry', key: null, version: null, symbol: 'first', declLine: 3 },
    { line: 4, id: '2026-02-02-other-entry', key: 'dep', version: '7', symbol: 'second', declLine: 5 },
  ]);
});

test('comment text uses the first defined group even when it is empty', () => {
  const lang = { comment: /^%()(.*)$/, decl: /^def (\w+)/ };
  assert.deepEqual(extractCodeLinks(`% per ${ID}\ndef item():\n`, lang), []);
});

test('declaration names use the first non-empty group', () => {
  const lang = { comment: /^#(.*)$/, decl: /^def ()(\w+)\((.*)\):$/ };
  assert.deepEqual(extractCodeLinks(`# per ${ID}\ndef item(arg):\n`, lang), [
    { line: 1, id: ID, key: null, version: null, symbol: 'item', declLine: 2 },
  ]);
});

const LINKED_JS = `// per ${ID}@dep=1.2.3\nfunction first() {\n  return 1;\n}\n`;
// Computed by running codeUnitHashes at de3eadc on LINKED_JS, with and without pin punctuation.
const FIRST_UNIT_HASH = 'fb7ee73ffc9647f451ac3da127122f2f1401d061370396a1bd9d0f8f70c76316';
const crlf = text => text.replaceAll('\n', '\r\n');

test('extractCodeLinks attaches a pin in CRLF text', () => {
  assert.deepEqual(extractCodeLinks(crlf(LINKED_JS), LANGS['.js']), [
    { line: 1, id: ID, key: 'dep', version: '1.2.3', symbol: 'first', declLine: 2 },
  ]);
});

test("a CRLF unit range ends before the next declaration's comment", () => {
  const text = crlf(LINKED_JS + `\n// per ${ID2}\nfunction second() {}\n`);
  assert.deepEqual(unitRange(text, LANGS['.js'], 2), { start: 1, end: 4 });
});

test('a CRLF unit keeps the literal hash of the LF unit', () => {
  const hashes = { 'sym:first': FIRST_UNIT_HASH };
  assert.deepEqual(codeUnitHashes(LINKED_JS, LANGS['.js']), hashes);
  assert.deepEqual(codeUnitHashes(crlf(LINKED_JS), LANGS['.js']), hashes);
});

// One row per "cannot see" item of spec 15 D1: no link, or a link with no symbol.
const NEGATIVE = [
  [`local x = 1 -- see ${ID}\n`, []],
  [`--[[ long comment ${ID} ]]\nfunction f()\nend\n`, []],
  [`--[[\n  ${ID}\n]]\nfunction f()\nend\n`, []],
  [`-- ${ID}\n  local function nested()\n  end\n`, [{ id: ID, key: null, version: null, symbol: null }]],
  [`local s = "${ID}"\n`, []],
  [`-- ${ID}\nx == 1\n`, [{ id: ID, key: null, version: null, symbol: null }]],
  [`-- ${ID}\nlocal a, b = f()\n`, [{ id: ID, key: null, version: null, symbol: null }]],
  [`-- ${ID}\nlocal pending\n`, [{ id: ID, key: null, version: null, symbol: null }]],
  [`-- ${ID}\n`, [{ id: ID, key: null, version: null, symbol: null }]],
];
test('what the Lua row cannot see yields no link or an unattached one', () => {
  for (const [text, want] of NEGATIVE) assert.deepEqual(links(text), want, text);
});

test('a link on the last line stays unattached even if the declaration pattern matches undefined', () => {
  const lang = { comment: /^#(.*)$/, decl: /^(undefined)$/ };
  assert.equal(extractCodeLinks('# 2026-01-01-some-entry', lang)[0].declLine, null);
});

test('a string literal on a declaration line declares the variable, nothing else', () => {
  assert.deepEqual(links(`-- ${ID}\nlocal s = "function fake("\n`), [{ id: ID, key: null, version: null, symbol: 's' }]);
});

// Hash invariants, from one inline file: what the unit hash sees and does not see.
const BASE = [
  'local _, ns = ...', '',
  '-- header', `-- per ${ID}`, 'local function clear()', '  return 1', 'end', '',
  'local function pinWorld(a)', '  return false', 'end', '',
  `-- per ${ID}@dep=1`, 'function ns.PinRoute(r)', '  local s = r[1]', '  return clear()', 'end', '',
  'function ns.TogglePin()', '  return 2', 'end', '',
].join('\n');
const swap = (from, to) => BASE.replace(from, to);
test('unit hashes see a body edit and nothing else: a move, a neighbour edit, a pin bump, a pinned neighbour', () => {
  const base = codeUnitHashes(BASE, LUA);
  assert.deepEqual(Object.keys(base), ['sym:clear', 'sym:ns.PinRoute']);
  const block = `-- per ${ID}@dep=1\nfunction ns.PinRoute(r)\n  local s = r[1]\n  return clear()\nend\n`;
  const moved = BASE.replace(block + '\n', '') + '\n' + block;
  assert.equal(codeUnitHashes(moved, LUA)['sym:ns.PinRoute'], base['sym:ns.PinRoute'], 'moved block');
  assert.equal(codeUnitHashes(swap('  return false', '  return nil'), LUA)['sym:ns.PinRoute'], base['sym:ns.PinRoute'], 'neighbour edit');
  assert.notEqual(codeUnitHashes(swap('  local s = r[1]', '  local s = r[2]'), LUA)['sym:ns.PinRoute'], base['sym:ns.PinRoute'], 'body edit');
  assert.equal(codeUnitHashes(swap('@dep=1', '@dep=2'), LUA)['sym:ns.PinRoute'], base['sym:ns.PinRoute'], 'pin bump');
  const second = swap('function ns.TogglePin()', `-- per ${ID2}@dep=1\nfunction ns.TogglePin()`);
  const two = codeUnitHashes(second, LUA);
  assert.equal(two['sym:ns.PinRoute'], base['sym:ns.PinRoute'], 'a pinned declaration below');
  const bumped = codeUnitHashes(second.replace(`${ID2}@dep=1`, `${ID2}@dep=2`), LUA);
  assert.deepEqual(bumped, two, 'its pin bump');
  assert.equal(codeUnitHashes(swap('-- header', '-- header, edited'), LUA)['sym:clear'] === base['sym:clear'], false, 'a header contiguous with the citing comment is in the unit');
});

test('unitText runs from the comment block to the next declaration block, pins stripped, and a repeated name gets #', () => {
  assert.equal(unitText(BASE, LUA, 5), `-- header\n-- per ${ID}\nlocal function clear()\n  return 1\nend`);
  assert.equal(unitText(BASE, LUA, 14), `-- per ${ID}@dep\nfunction ns.PinRoute(r)\n  local s = r[1]\n  return clear()\nend`);
  assert.deepEqual(codeUnits(BASE, LUA).map((u) => [u.unit, u.start, u.end]), [['sym:clear', 3, 7], ['sym:ns.PinRoute', 13, 17]]);
  const dup = `-- ${ID}\nlocal function f()\nend\n-- ${ID2}\nlocal function f()\nend\n`;
  assert.deepEqual(Object.keys(codeUnitHashes(dup, LUA)), ['sym:f', 'sym:f#']);
  // A column-0 statement between two declarations belongs to the unit above it.
  const handler = `-- ${ID}\nlocal f = CreateFrame("Frame")\nf:RegisterEvent("X")\n\nfunction g()\nend\n`;
  assert.deepEqual(codeUnits(handler, LUA).map((u) => [u.start, u.end]), [[1, 3]]);
});

test('a pin value that is not version-shaped on a comment line is inside the unit hash', () => {
  const javascript = LANGS['.js'];
  const first = `/* ${ID}@lib=1*/first()\nfunction handler() {}\n`;
  const second = `/* ${ID}@lib=1*/second()\nfunction handler() {}\n`;
  const firstHashes = codeUnitHashes(first, javascript);
  const secondHashes = codeUnitHashes(second, javascript);
  assert.deepEqual(Object.keys(firstHashes), ['sym:handler']);
  assert.deepEqual(Object.keys(secondHashes), ['sym:handler']);
  assert.notEqual(firstHashes['sym:handler'], secondHashes['sym:handler']);
});

test('unitText keeps a pin pattern on a code line as written', () => {
  const text = `// per ${ID}@dep=1.2.3.,;:)\nfunction handler() {\n  return "${ID}@dep=1";\n}\n`;
  assert.equal(unitText(text, LANGS['.js'], 2), `// per ${ID}@dep\nfunction handler() {\n  return "${ID}@dep=1";\n}`);
});

test('unitText strips pin versions from the matched comment alternative', () => {
  const lang = { comment: /^#(.*)$|^%(.*)$/, decl: /^def (\w+)/ };
  const text = `% per ${ID}@dep=1.2.3\ndef item():\n  return 1\n`;
  assert.equal(unitText(text, lang, 2), `% per ${ID}@dep\ndef item():\n  return 1`);
});

const BODY_PIN = `${ID2}@dep=1.2.3`;
const bodies = [
  ['a body comment', `  // per ${BODY_PIN}\n  return 1;`],
  ['code after a closed comment', `  /* generated */ return "${BODY_PIN} sample";`],
  ['a code line starting with *', `  return width\n  * height("${BODY_PIN} sample");`],
  ['a JavaScript template literal', `  return \`\n// ${BODY_PIN}\n\`;`],
];
for (const [place, body] of bodies) {
  test(`changing a pin in ${place} changes the unit hash`, () => {
    const text = `// per ${ID}\nfunction first() {\n${body}\n}\n`;
    const before = codeUnitHashes(text, LANGS['.js']);
    const after = codeUnitHashes(text.replace('@dep=1.2.3', '@dep=2.0.0'), LANGS['.js']);
    assert.deepEqual(Object.keys(before), ['sym:first']);
    assert.deepEqual(Object.keys(after), ['sym:first']);
    assert.notEqual(after['sym:first'], before['sym:first']);
  });
}

test('changing a pin in a Python triple-quoted string changes the unit hash', () => {
  const text = `# per ${ID}\ndef first():\n    return """\n# ${BODY_PIN}\n"""\n`;
  const before = codeUnitHashes(text, LANGS['.py']);
  const after = codeUnitHashes(text.replace('@dep=1.2.3', '@dep=2.0.0'), LANGS['.py']);
  assert.deepEqual(Object.keys(before), ['sym:first']);
  assert.deepEqual(Object.keys(after), ['sym:first']);
  assert.notEqual(after['sym:first'], before['sym:first']);
});

test('changing a punctuated pin above the declaration preserves the old unit hash', () => {
  const original = LINKED_JS.replace('@dep=1.2.3', '@dep=1.2.3.');
  const changed = original.replace('@dep=1.2.3.', '@dep=2.0.0.');
  for (const text of [original, changed]) {
    assert.deepEqual(codeUnitHashes(text, LANGS['.js']), { 'sym:first': FIRST_UNIT_HASH });
  }
});

test('unitText lists bare key positions on a final line', () => {
  const header = `// ${ID} ${ID2}@dep`;
  const body = `  // ${ID}@other ${ID2}@dep= ${ID}@third.`;
  const text = `\n${header}\nfunction first() {\n${body}\n  return 1;\n}\n`;
  assert.equal(unitText(text, LANGS['.js'], 3),
    `${header}\nfunction first() {\n${body}\n  return 1;\n}\n0:1,2:0\n`);
});

// ---- statuses ----
const ENTRIES = [
  { id: ID, volatility: 'fast', last_verified: '2026-05-20', status: 'active', superseded_by: null },
  { id: ID2, volatility: 'fast', last_verified: '2020-01-01', status: 'active', superseded_by: null },
  { id: '2026-03-03-gone', volatility: 'fast', last_verified: '2026-05-20', status: 'superseded', superseded_by: '2026-03-04-new' },
  { id: '2026-03-03-hot', volatility: 'volatile', last_verified: '2026-05-30', status: 'active', superseded_by: null },
];
const NOW = '2026-06-01';
const link = (id, key = null, version = null, symbol = 'f') => ({ line: 1, id, key, version, symbol, declLine: symbol ? 2 : null });
const status = (l, versions = { dep: '2' }) => { const r = checkCodeLinks([l], ENTRIES, SCHEMA, versions, NOW)[0]; return r.reason ? `${r.status} (${r.reason})` : r.status; };

test('checkCodeLinks: ok, uncovered, unattached and every stale reason', () => {
  assert.equal(status(link(ID)), 'ok');
  assert.equal(status(link(ID, 'dep', '2')), 'ok');
  assert.equal(status(link('2099-01-01-nope')), 'uncovered');
  assert.equal(status(link(ID, null, null, null)), 'unattached');
  assert.equal(status(link(ID2)), 'stale (time)');
  assert.equal(status(link(ID2, 'dep', '2')), 'ok', 'a pin selects the version rule over the time rule');
  assert.equal(status(link(ID, 'dep', '1')), 'stale (dep 1 -> 2)');
  assert.equal(status(link(ID, 'other', '1')), 'stale (no key other in code.versions)');
  assert.equal(status(link('2026-03-03-gone')), 'stale (superseded by 2026-03-04-new)');
  assert.equal(status(link('2026-03-03-hot', 'dep', '2')), 'stale (time)', 'a volatile entry is always stale, pinned or not');
  const row = checkCodeLinks([link(ID, 'dep', '1', 'ns.X')], ENTRIES, SCHEMA, { dep: '2' }, NOW)[0];
  assert.deepEqual(row, { type: 'id', value: ID, symbol: 'ns.X', line: 1, key: 'dep', version: '1', id: ID, volatility: 'fast', status: 'stale', reason: 'dep 1 -> 2' });
  assert.equal(worstStatus(checkCodeLinks([link(ID), link(ID, 'dep', '1'), link('2099-01-01-nope')], ENTRIES, SCHEMA, { dep: '2' }, NOW)), 'stale (dep 1 -> 2)');
  assert.equal(worstStatus([]), 'ok');
});

test('a matched pin uses the undefined taxonomy key when the entry has no volatility', () => {
  const schema = { taxonomy: { volatility: { undefined: { refresh_after_days: 0 } } } };
  const [row] = checkCodeLinks([link(ID, 'dep', '2')], [{ id: ID }], schema, { dep: '2' }, NOW);
  assert.equal(row.reason, 'time');
});

test('checkCodeLinks names the reason for a superseded entry without a replacement', () => {
  const [row] = checkCodeLinks([link(ID)], [{ id: ID, status: 'superseded', superseded_by: null }], SCHEMA, {}, NOW);
  assert.equal(row.status, 'stale');
  assert.equal(row.reason, 'marked outdated, no replacement named');
});

// ---- the binding ----
// vault null: the key is absent from the file.
const cfg = (code, vault = 'research') => parseProjectConfig(JSON.stringify(vault === null ? { code } : { vault, code }), SCHEMA);
const PY = { '.pyi': { comment: '^\\s*#(.*)$', decl: '^(?:async\\s+)?def\\s+(\\w+)|^class\\s+(\\w+)|^(\\w+)\\s*=(?!=)' } };

test('parseProjectConfig accepts the code block on a relative vault and compiles its patterns', () => {
  const c = cfg({ globs: ['src/**/*.lua'], languages: PY, versions: { dep: { file: 'deps.txt', pattern: '^dep (\\S+)' } } });
  assert.deepEqual(c.code.globs, ['src/**/*.lua']);
  assert.ok(c.code.languages['.pyi'].comment instanceof RegExp);
  assert.equal(c.code.versions.dep.file, 'deps.txt');
  assert.equal(c.code.versions.dep.pattern.flags, 'm');
  assert.deepEqual(cfg({}).code, { globs: [], languages: {}, versions: {} });
  assert.deepEqual(Object.keys(cfg({})), ['vault', 'defaults', 'references', 'gates', 'capture', 'usage', 'taxonomyExtensions', 'code']);
});

test('parseProjectConfig rejects the code block on an absolute, empty, .. or absent vault', () => {
  const re = /invalid \.research-vault\.json: code links need a project-specific vault inside the repo \(a relative vault path\); this binding points at /;
  for (const vault of ['/home/me/Research', '', '../Research', 'a/../../b', null]) {
    assert.throws(() => cfg({ globs: [] }, vault), re, String(vault));
  }
  assert.throws(() => cfg({ globs: [] }, '/abs'), /this binding points at \/abs$/);
  assert.throws(() => cfg({ globs: [] }, null), /this binding points at \(none\)$/);
  assert.throws(() => cfg({ globs: 'x' }), /code\.globs must be an array of strings/);
  assert.throws(() => cfg([]), /code must be an object/);
  assert.throws(() => cfg({ versions: { dep: { pattern: 'x' } } }), /code\.versions\.dep must be \{ file, pattern \}/);
});

test('compilePattern names the field for a pattern that does not compile or has no capture group', () => {
  assert.throws(() => cfg({ languages: { '.py': { comment: '^#(.*)$', decl: '^def \\w+' } } }), /^Error: invalid \.research-vault\.json: code\.languages\["\.py"\]\.decl: pattern has no capture group$/);
  assert.throws(() => cfg({ languages: { '.py': { comment: '^#', decl: '^def (\\w+)' } } }), /code\.languages\["\.py"\]\.comment: pattern has no capture group/);
  assert.throws(() => cfg({ versions: { dep: { file: 'f', pattern: 'v(\\d+' } } }), /code\.versions\.dep\.pattern: Invalid regular expression/);
  assert.throws(() => cfg({ versions: { dep: { file: 'f', pattern: 'v\\d+' } } }), /code\.versions\.dep\.pattern: pattern has no capture group/);
  assert.equal(compilePattern('f', '(a)(b)', { groups: 2 }).source, '(a)(b)');
  assert.throws(() => compilePattern('f', '(a)', { groups: 2 }), /f: pattern has no capture group/);
  assert.throws(() => compilePattern('f', 7), /f must be a string/);
});

test('pinProblem returns null for equal versions', () => {
  assert.equal(pinProblem({ key: 'dep', version: '1.2.3' }, { dep: '1.2.3' }), null);
});

test('pinProblem returns the arrow reason for different versions', () => {
  assert.equal(pinProblem({ key: 'dep', version: '1.2.3' }, { dep: '2.0.0' }), 'dep 1.2.3 -> 2.0.0');
});

test('pinProblem returns the no-key reason for an absent key', () => {
  assert.equal(pinProblem({ key: 'dep', version: '1.2.3' }, {}), 'no key dep in code.versions');
});

test('pinProblem treats inherited constructor as an absent key', () => {
  assert.equal(pinProblem({ key: 'constructor', version: '1.2.3' }, {}), 'no key constructor in code.versions');
});

test('readVersions uses the supplied reader for a file absent from disk', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'rv-versions-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const config = { code: { versions: { dep: { file: 'deps.txt', pattern: /^dep (\S+)/m } } } };
  const readFile = (absolutePath) => {
    assert.equal(absolutePath, join(repo, 'deps.txt'));
    return 'dep 1.2.3\n';
  };
  assert.deepEqual(readVersions(config, repo, readFile), { dep: '1.2.3' });
});

test('readVersions reports cannot read when the supplied reader throws', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'rv-versions-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, 'deps.txt'), 'dep 1.2.3\n');
  const config = { code: { versions: { dep: { file: 'deps.txt', pattern: /^dep (\S+)/m } } } };
  const readFile = () => { throw new Error('reader failed'); };
  assert.throws(() => readVersions(config, repo, readFile), { message: 'versions.dep: cannot read deps.txt' });
});

test('readVersions refuses an outside link before calling the supplied reader', (t) => {
  const { repo, outsideDir, outside } = versionCanary();
  t.after(() => rmSync(dirname(repo), { recursive: true, force: true }));
  try {
    symlinkSync(outsideDir, join(repo, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(err.code)) return t.skip(`cannot create directory link (${err.code})`);
    throw err;
  }
  const pattern = /^dep (\S+)/m;
  const config = { code: { versions: { dep: { file: 'linked/outside.txt', pattern } } } };
  const calls = [];
  const readFile = (absolutePath) => {
    calls.push(absolutePath);
    return 'dep 1.2.3\n';
  };
  const outsideNames = readdirSync(outsideDir);
  const outsideBytes = readFileSync(outside);
  assert.throws(() => readVersions(config, repo, readFile), {
    message: 'versions.dep: linked/outside.txt resolves outside the repository',
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(readdirSync(outsideDir), outsideNames);
  assert.deepEqual(readFileSync(outside), outsideBytes);

  // Confirm the same reader is consulted for a path that passes containment.
  readVersions({ code: { versions: { dep: { file: 'deps.txt', pattern } } } }, repo, readFile);
  assert.deepEqual(calls, [join(repo, 'deps.txt')]);
});

test('readVersions reads the first capture of the first match per key; a missing file or no match is a configuration error', () => {
  const repo = mkdtempSync(join(tmpdir(), 'rv-versions-'));
  writeFileSync(join(repo, 'deps.txt'), '# deps\nname: thing\ndep 4.2.0, 4.3.0\n');
  const c = (file) => cfg({ versions: { dep: { file, pattern: '^dep\\s*(\\S+?),?\\s' } } });
  assert.deepEqual(readVersions(c('deps.txt'), repo), { dep: '4.2.0' });
  assert.throws(() => readVersions(c('missing.txt'), repo), /^Error: versions\.dep: cannot read missing\.txt$/);
  assert.throws(() => readVersions(cfg({ versions: { dep: { file: 'deps.txt', pattern: '^nothing (\\d+)' } } }), repo), /^Error: versions\.dep: pattern matched nothing in deps\.txt$/);
  assert.deepEqual(readVersions(cfg({}), repo), {});
  assert.deepEqual(readVersions({}, repo), {});
});

test('readVersions hands on only a version-shaped capture; any other captured value becomes a fixed marker', () => {
  const repo = mkdtempSync(join(tmpdir(), 'rv-versions-'));
  const read = (line) => {
    writeFileSync(join(repo, 'v.txt'), `dep ${line}\n`);
    return readVersions({ code: { versions: { dep: { file: 'v.txt', pattern: /^dep (.*)$/m } } } }, repo).dep;
  };
  for (const version of ['1', '1.2.3', 'v24.12.0', '2026.12.11', '1.2.3-rc.1', '0.17.0+build.5']) assert.equal(read(version), version);
  for (const other of ['FAKE-CANARY-sk-12345', 'sk-live-0123456789abcdef', '9f86d081884c7d659a2feaa0c55ad015', '1.2.3 and more', '', '123456789']) assert.equal(read(other), '(hidden: not a version)', other);
});

function versionCanary() {
  const dir = mkdtempSync(join(tmpdir(), 'rv-version-file-'));
  const repo = join(dir, 'repo');
  const outsideDir = join(dir, 'outside');
  const outside = join(outsideDir, 'outside.txt');
  mkdirSync(repo);
  mkdirSync(outsideDir);
  writeFileSync(outside, 'dep s02-version-canary\n');
  return { repo, outsideDir, outside };
}

function assertVersionFileRefused(repo, file, message) {
  const config = { code: { versions: { dep: { file, pattern: /^dep (\S+)/m } } } };
  let versions;
  assert.throws(() => { versions = readVersions(config, repo); }, { message });
  assert.equal(versions, undefined);
}

for (const kind of ['absolute', 'parent']) {
  test(`readVersions refuses an outside ${kind} path`, () => {
    const { repo, outside } = versionCanary();
    const file = kind === 'absolute' ? outside : '../outside/outside.txt';
    assertVersionFileRefused(repo, file, `versions.dep: ${file} must be relative and contain no .. segment`);
  });
}

for (const kind of ['file', 'directory']) {
  test(`readVersions refuses a ${kind} link outside the repository`, (t) => {
    const { repo, outsideDir, outside } = versionCanary();
    const link = join(repo, 'linked');
    const windows = process.platform === 'win32';
    try {
      if (kind === 'file') symlinkSync(outside, link, 'file');
      else symlinkSync(outsideDir, link, windows ? 'junction' : 'dir');
    } catch (err) {
      if (windows && ['EPERM', 'EACCES'].includes(err.code)) return t.skip(`cannot create ${kind} link (${err.code})`);
      throw err;
    }
    const file = kind === 'file' ? 'linked' : 'linked/outside.txt';
    assertVersionFileRefused(repo, file, `versions.dep: ${file} resolves outside the repository`);
  });
}

test('readVersions refuses paths with a drive specifier', () => {
  const repo = mkdtempSync(join(tmpdir(), 'rv-version-file-'));
  for (const file of ['C:..\\outside.txt', 'C:name.txt', 'c:/name.txt']) {
    assertVersionFileRefused(repo, file, `versions.dep: ${file} must be relative and contain no .. segment`);
  }
});

test('readVersions refuses a file that native resolution places outside the repository', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rv-version-file-'));
  const repo = join(root, 'repo');
  const file = 'versions.txt';
  const candidate = join(repo, file);
  mkdirSync(repo);
  writeFileSync(candidate, 'dep s02-version-canary\n');
  const native = realpathSync.native;
  t.mock.method(realpathSync, 'native', (p) => p === candidate ? join(root, file) : native(p));
  assertVersionFileRefused(repo, file, `versions.dep: ${file} resolves outside the repository`);
});

test('readVersions refuses a file link with a parent traversal after a directory link', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rv-version-file-'));
  const repo = join(root, 'repo');
  const outside = join(root, 'outside');
  mkdirSync(repo);
  mkdirSync(join(outside, 'deep'), { recursive: true });
  writeFileSync(join(repo, 'x'), 'dep inside\n');
  writeFileSync(join(outside, 'x'), 'dep outside\n');
  const link = join(repo, 'ver');
  try {
    symlinkSync('../outside/deep', join(repo, 'd'), 'dir');
    symlinkSync('d/../x', link, 'file');
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(err.code)) {
      return t.skip('cannot create links (' + err.code + ')');
    }
    throw err;
  }
  if (process.platform === 'win32' && realpathSync.native(link) === realpathSync.native(join(repo, 'x'))) {
    return t.skip('Windows resolves this link to the file inside the repository');
  }
  assertVersionFileRefused(repo, 'ver', 'versions.dep: ver resolves outside the repository');
});

// ---- D0 contracts ----
test('D0: the engine runs on a .pyi file whose only language row comes from code.languages', () => {
  const c = cfg({ globs: ['**/*.pyi'], languages: PY });
  assert.equal(LANGS['.pyi'], undefined, 'the plugin ships no .pyi row');
  const lang = langFor('.pyi', c);
  const text = `import os\n\n# per ${ID}@dep=3\ndef handler(evt):\n    return 1\n\n\nclass Thing:\n    pass\n\nLIMIT = 7\n`;
  assert.deepEqual(extractCodeLinks(text, lang).map(({ id, key, version, symbol, declLine }) => ({ id, key, version, symbol, declLine })),
    [{ id: ID, key: 'dep', version: '3', symbol: 'handler', declLine: 4 }]);
  assert.deepEqual(codeUnits(text, lang).map((u) => [u.unit, u.start, u.end]), [['sym:handler', 3, 5]]);
  assert.equal(unitText(text, lang, 4), `# per ${ID}@dep\ndef handler(evt):\n    return 1`);
});

test('D0: a project .lua row overrides the shipped one; a .py glob with no row is a configuration error', () => {
  const strict = cfg({ globs: ['**/*.lua'], languages: { '.lua': { comment: '^\\s*--(.*)$', decl: '^function\\s+([\\w.:]+)\\s*\\(' } } });
  assert.notEqual(langFor('.lua', strict), LUA);
  assert.deepEqual(extractCodeLinks(`-- ${ID}\nlocal T = {}\n`, langFor('.lua', strict)).map((l) => l.symbol), [null], 'the stricter row sees no table declaration');
  assert.equal(langFor('.lua', cfg({ globs: [] })), LUA);
  assert.equal(langFor('.lua', null), LUA);
  assert.throws(() => langFor('.pyi', cfg({ globs: ['**/*.pyi'] })), { message: 'no language for .pyi in code.globs; add code.languages[".pyi"] = { comment, decl }' });
});

// One declaration form per shipped row, with the symbol it must yield; `#` marks the comment prefix for the row.
const SHIPPED = {
  '.js': ['// ', ['export default async function* gen() {', 'gen'], ['class Foo extends Bar {', 'Foo'], ['const x = 1;', 'x'], ['let y: number = 2;', 'y'],
    ['module.exports.handler = () => {};', 'handler'], ['exports.util = 1;', 'util'], ['export interface Shape {', 'Shape'], ['type Id<T> = string;', 'Id'],
    ['export enum Color {', 'Color'], ['declare namespace NS {', 'NS'], ['export abstract class Base {', 'Base']],
  '.py': ['# ', ['def f(x):', 'f'], ['async def g():', 'g'], ['class C(Base):', 'C'], ['LIMIT = 7', 'LIMIT'], ['count: int = 0', 'count']],
  '.go': ['// ', ['func main() {', 'main'], ['func (s *Server) Start() error {', 'Start'], ['type Server struct {', 'Server'], ['var ErrNope = errors.New("x")', 'ErrNope'], ['const Max = 3', 'Max']],
  '.rs': ['/// ', ['pub fn run() {', 'run'], ['pub(crate) async fn go() {', 'go'], ['struct Point {', 'Point'], ['impl<T> Display for Wrapper<T> {', 'Display'], ['pub const MAX: u32 = 1;', 'MAX'], ['mod inner;', 'inner']],
  '.zig': ['// ', ['pub fn main() !void {', 'main'], ['export fn add(a: i32) i32 {', 'add'], ['const std = @import("std");', 'std'], ['var count: u32 = 0;', 'count']],
  '.rb': ['# ', ['def save!', 'save!'], ['def self.find(id)', 'find'], ['class User < Base', 'User'], ['module Util', 'Util']],
  '.sh': ['# ', ['main() {', 'main'], ['function helper {', 'helper'], ['function other() {', 'other'], ['PATH_X=/tmp', 'PATH_X']],
  '.c': ['// ', ['static int parse(const char *s) {', 'parse'], ['unsigned long hash(void)', 'hash'], ['#define MAX 3', 'MAX'], ['typedef struct node {', 'node'], ['void Foo::bar() {', 'Foo::bar']],
};
test('every shipped language row attaches a link to each of its declaration forms', () => {
  for (const [ext, [prefix, ...forms]] of Object.entries(SHIPPED)) {
    const lang = langFor(ext, null);
    for (const [line, symbol] of forms) assert.deepEqual(extractCodeLinks(`${prefix}${ID}\n${line}\n`, lang).map((l) => l.symbol), [symbol], `${ext}: ${line}`);
  }
  for (const line of ['if (x) {', 'return foo(1);', 'else if (y) {', '  int indented(void) {']) {
    assert.deepEqual(extractCodeLinks(`// ${ID}\n${line}\n`, langFor('.c', null)).map((l) => l.symbol), [null], line);
  }
  assert.deepEqual(extractCodeLinks(`/**\n * per ${ID}\n */\nexport function f() {}\n`, langFor('.ts', null)).map((l) => l.symbol), ['f'], 'block comment line');
  assert.deepEqual(extractCodeLinks(`# ${ID}\n@dataclass\nclass C:\n`, langFor('.py', null)).map((l) => l.symbol), [null], 'a decorator line is not skipped');
  for (const alias of ['.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']) assert.equal(langFor(alias, null), langFor('.js', null), alias);
  for (const alias of ['.h', '.cpp', '.hpp', '.cc', '.hh']) assert.equal(langFor(alias, null), langFor('.c', null), alias);
  assert.equal(langFor('.bash', null).decl.source, langFor('.sh', null).decl.source);
});

// Guard language independence outside the shipped rows; executions cannot exclude unused language special cases.
test('source scan: codelinks names no language outside the shipped rows', () => {
  const src = readFileSync(join(ROOT, 'bin', 'lib', 'codelinks.ts'), 'utf8');
  const start = src.search(/const\s+hashComment\s*=/);
  const rows = /\bexport\s+const\s+LANGS\s*(?::[^=\r\n]+)?\s*=\s*\{[\s\S]*?\}\s*;/.exec(src);
  assert.ok(rows, 'shipped language rows');
  const end = rows.index + rows[0].length;
  assert.ok(start > 0 && end > start);
  const outside = src.slice(0, start) + src.slice(end);
  assert.doesNotMatch(outside, /\b(lua|python|zig|rust|typescript|javascript|java|ruby|perl|swift|kotlin|cpp|c\+\+)\b/i);
  assert.doesNotMatch(outside, /['"]\.(lua|py|zig|rs|ts|js|java|rb|go|c|h|cpp)['"]/);
});

test('LINK_RE is built from ID_RE with global matching', () => {
  assert.ok(LINK_RE.source.startsWith(`(${ID_RE.source})`), LINK_RE.source);
  assert.equal(LINK_RE.flags, 'g');
});

test('codeFiles is empty without a code block and refuses a bound vault outside the repo', () => {
  const repo = mkdtempSync(join(tmpdir(), 'rv-codefiles-'));
  mkdirSync(join(repo, 'src'));
  mkdirSync(join(repo, 'research'));
  writeFileSync(join(repo, 'src', 'a.lua'), '');
  assert.deepEqual(codeFiles(parseProjectConfig(JSON.stringify({ vault: 'research' }), SCHEMA), repo), []);
  assert.deepEqual(codeFiles(null, repo), []);
  assert.deepEqual(codeFiles(cfg({ globs: ['src/*.lua'] }), repo), [join(repo, 'src', 'a.lua')]);
  const outside = mkdtempSync(join(tmpdir(), 'rv-outside-'));
  execFileSync('ln', ['-s', outside, join(repo, 'linked')], { env: testEnv() });
  assert.throws(() => codeFiles(cfg({ globs: ['src/*.lua'] }, 'linked'), repo), /code links need a project-specific vault inside the repo; .* resolves outside /);
});

// Guard the plugin entry points and libraries against project-specific names in dormant branches.
test('source scan: bin/, hooks/ and mcp/ carry no project name or version format', () => {
  const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
  const sources = ["bin", "hooks", "mcp"].flatMap(folder => walk(join(ROOT, folder)));
  for (const f of sources.filter((f) => ['.mjs', '.ts', ''].includes(extname(f)) && !f.endsWith('.d.ts'))) {
    const text = readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /\bwow\b|QuestRouter|\.toc\b|## Interface:/i, f);
  }
});

test('docs/REFERENCE.md quotes the shipped Lua row verbatim', () => {
  const doc = readFileSync(join(ROOT, 'docs', 'REFERENCE.md'), 'utf8');
  assert.ok(doc.includes(`comment: /${LUA.comment.source}/,`), 'comment row');
  assert.ok(doc.includes(`decl: /${LUA.decl.source}/,`), 'decl row');
});

// S-13: a pin's key is a name from the code; one that names an Object.prototype member is a key code.versions lacks.
test('S-13: a pin key named after an Object.prototype member is reported as missing from code.versions', () => {
  const entries = [{ id: ID, status: 'active', volatility: 'fast', last_verified: '2026-01-01' }];
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'plainname']) {
    const [row] = checkCodeLinks([{ id: ID, key, version: '1.0', symbol: 'f', line: 2 }], entries, SCHEMA, { dep: '1.0' }, '2026-01-02');
    assert.deepEqual([row.status, row.reason], ['stale', `no key ${key} in code.versions`], key);
  }
});
