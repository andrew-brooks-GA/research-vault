import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';
import {
  PROJECT_CONFIG_FILENAME,
  findProjectConfig,
  parseProjectConfig,
  loadProjectConfig,
  scaffoldProjectConfig,
  validateTaxonomyExtensions,
  readTaxonomyExtensions,
} from '../bin/lib/projectconfig.ts';

const SCHEMA = {
  taxonomy: {
    domain: ['software-engineering', 'learning', 'meta'],
    volatility: { stable: {}, slow: {}, fast: {}, volatile: {} },
  },
};

// Build an injectable fs where .research-vault.json exists in exactly the given dirs.
// Keys go through the same join() the code uses, so the harness is separator-agnostic.
function fakeFs(configDirs, contents = {}) {
  const files = new Map();
  for (const d of configDirs) files.set(join(d, PROJECT_CONFIG_FILENAME), contents[d] ?? '{}');
  return {
    existsSync: (p) => files.has(p),
    readFileSync: (p) => files.get(p),
  };
}

test('findProjectConfig walks up and returns the nearest config', () => {
  const fs = fakeFs(['/a'], { '/a': '{"vault":"/v"}' });
  const hit = findProjectConfig('/a/b/c', fs);
  assert.equal(hit.path, join('/a', PROJECT_CONFIG_FILENAME));
  assert.equal(hit.raw, '{"vault":"/v"}');
});

test('findProjectConfig prefers the closest config when several exist', () => {
  const fs = fakeFs(['/a', '/a/b'], { '/a': '{"vault":"/far"}', '/a/b': '{"vault":"/near"}' });
  const hit = findProjectConfig('/a/b/c', fs);
  assert.equal(hit.raw, '{"vault":"/near"}');
});

test('findProjectConfig returns null when no config up to root', () => {
  const fs = fakeFs([]);
  assert.equal(findProjectConfig('/a/b/c', fs), null);
});

function bindingFixture(t) {
  const root = realpathSync(tmpVault('rv-binding-read-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  return { root, repo, binding: join(repo, PROJECT_CONFIG_FILENAME) };
}

function bindingLink(t, target, binding) {
  try { symlinkSync(target, binding, 'file'); } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.skip(`Windows file links are unavailable (${error.code})`);
    return false;
  }
  return true;
}

const NOT_REGULAR = 'invalid .research-vault.json: must be a regular file';
const BINDING_LIMIT = 1024 * 1024;

for (const location of ['outside', 'inside']) test(`findProjectConfig refuses a binding linked to a regular file ${location} the repository`, (t) => {
  const { root, repo, binding } = bindingFixture(t);
  const marker = 'binding-target-marker';
  const target = join(location === 'outside' ? root : repo, 'target.json');
  const bytes = Buffer.from(JSON.stringify({ vault: marker }));
  writeFileSync(target, bytes);
  if (!bindingLink(t, target, binding)) return;

  assert.throws(() => findProjectConfig(repo), (error) => {
    assert.equal(error.message, NOT_REGULAR);
    for (const key of Reflect.ownKeys(error)) assert.ok(!String(error[key]).includes(marker));
    return true;
  });
  assert.equal(readlinkSync(binding), target);
  assert.deepEqual(readFileSync(target), bytes);
});

test('findProjectConfig skips a dangling binding link and returns the parent binding', (t) => {
  const { root, repo, binding } = bindingFixture(t);
  const parent = join(root, PROJECT_CONFIG_FILENAME);
  const raw = '{"vault":"parent"}';
  writeFileSync(parent, raw);
  const missing = join(root, 'missing.json');
  if (!bindingLink(t, missing, binding)) return;

  assert.deepEqual(findProjectConfig(repo), { path: parent, raw });
  assert.equal(readlinkSync(binding), missing);
  assert.deepEqual(readdirSync(root).sort(), [PROJECT_CONFIG_FILENAME, 'repo']);
});

test('findProjectConfig refuses an existing binding link before returning a parent binding', (t) => {
  const { root, repo, binding } = bindingFixture(t);
  const parent = join(root, PROJECT_CONFIG_FILENAME);
  const bytes = Buffer.from('{"vault":"parent"}');
  writeFileSync(parent, bytes);
  if (!bindingLink(t, parent, binding)) return;

  assert.throws(() => findProjectConfig(repo), { message: NOT_REGULAR });
  assert.equal(readlinkSync(binding), parent);
  assert.deepEqual(readFileSync(parent), bytes);
});

test('findProjectConfig refuses a FIFO without waiting for a writer', { timeout: 15_000 }, (t) => {
  const { repo, binding } = bindingFixture(t);
  const fifo = spawnSync('mkfifo', [binding], { env: testEnv(), encoding: 'utf8', timeout: 5_000 });
  if (fifo.error?.code === 'ENOENT') { t.skip('mkfifo is unavailable'); return; }
  assert.equal(fifo.status, 0, fifo.stderr);

  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const { findProjectConfig } = await import(process.argv[1]);
    assert.throws(() => findProjectConfig(process.argv[2]), { message: ${JSON.stringify(NOT_REGULAR)} });
  `, new URL('../bin/lib/projectconfig.ts', import.meta.url).href, repo], {
    env: testEnv(), encoding: 'utf8', timeout: 5_000,
  });
  assert.equal(probe.status, 0, probe.stderr || probe.error?.message);
  assert.deepEqual(readdirSync(repo), [PROJECT_CONFIG_FILENAME]);
  assert.ok(lstatSync(binding).isFIFO());
});

test('findProjectConfig refuses a directory at the binding name', (t) => {
  const { repo, binding } = bindingFixture(t);
  mkdirSync(binding);
  const sentinel = join(binding, 'keep');
  const bytes = Buffer.from('keep');
  writeFileSync(sentinel, bytes);

  assert.throws(() => findProjectConfig(repo), { message: NOT_REGULAR });
  assert.deepEqual(readdirSync(binding), ['keep']);
  assert.deepEqual(readFileSync(sentinel), bytes);
});

test('findProjectConfig refuses a binding one byte over 1 MiB', (t) => {
  const { repo, binding } = bindingFixture(t);
  const bytes = Buffer.from('{}' + ' '.repeat(BINDING_LIMIT - 1));
  writeFileSync(binding, bytes);

  assert.throws(() => findProjectConfig(repo), { message: 'invalid .research-vault.json: larger than 1 MiB' });
  assert.deepEqual(readdirSync(repo), [PROJECT_CONFIG_FILENAME]);
  assert.deepEqual(readFileSync(binding), bytes);
});

test('findProjectConfig refuses a binding that grows after fstat and reads at most 1 MiB plus one byte', (t) => {
  const { repo, binding } = bindingFixture(t);
  const bytes = Buffer.from('{}' + ' '.repeat(BINDING_LIMIT));
  writeFileSync(binding, bytes);

  // Report the pre-growth size, then read the larger file in short chunks.
  const fstatSync = fs.fstatSync;
  const readSync = fs.readSync;
  let bytesRead = 0;
  const stat = t.mock.method(fs, 'fstatSync', (fd) => {
    const info = fstatSync(fd);
    info.size = 2;
    return info;
  });
  const read = t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    const count = readSync(fd, buffer, offset, Math.min(length, 64 * 1024), position);
    bytesRead += count;
    return count;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => findProjectConfig(repo), { message: 'invalid .research-vault.json: larger than 1 MiB' });
    assert.equal(bytesRead, BINDING_LIMIT + 1);
  } finally {
    stat.mock.restore();
    read.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(repo), [PROJECT_CONFIG_FILENAME]);
  assert.deepEqual(readFileSync(binding), bytes);
});

test('findProjectConfig returns every byte of a binding of exactly 1 MiB', (t) => {
  const { repo, binding } = bindingFixture(t);
  const raw = '{}' + ' '.repeat(BINDING_LIMIT - 2);
  writeFileSync(binding, raw);

  assert.deepEqual(findProjectConfig(repo), { path: binding, raw });
});

test('parseProjectConfig accepts a valid config and normalizes', () => {
  const cfg = parseProjectConfig(
    '{"vault":"/v","defaults":{"domain":"learning","topics":["cpp","cmake"],"volatility":"fast"},"references":{"globs":["plan/**/*.md"]},"capture":{"enabled":true}}',
    SCHEMA,
  );
  assert.equal(cfg.vault, '/v');
  assert.equal(cfg.defaults.domain, 'learning');
  assert.deepEqual(cfg.defaults.topics, ['cpp', 'cmake']);
  assert.equal(cfg.defaults.volatility, 'fast');
  assert.deepEqual(cfg.references.globs, ['plan/**/*.md']);
  assert.equal(cfg.capture.enabled, true);
});

test('parseProjectConfig preserves the returned object for a binding with every section', () => {
  const cfg = parseProjectConfig(JSON.stringify({
    vault: 'research',
    defaults: { domain: 'learning', volatility: 'fast', topics: ['cpp'] },
    references: { globs: ['plan/**/*.md'] },
    gates: { globs: ['drafts/*.md'] },
    capture: { enabled: false },
    usage: { text: true },
    taxonomy_extensions: { domain: ['local-domain'], topic_aliases: { k8s: 'kubernetes' } },
    embedding: { url: 'http://localhost/embed' },
    code: {
      globs: ['src/*.py'],
      languages: { '.py': { comment: '^#(.*)$', decl: '^def (\\w+)' } },
      versions: { dep: { file: 'deps.txt', pattern: '^dep (\\S+)' } },
    },
    lab: { docs: ['docs/lab.md'], uses: ['lab/lib.sh'], bypass: ['kind create cluster'] },
  }), SCHEMA);
  assert.deepEqual(cfg, {
    vault: 'research',
    defaults: { domain: 'learning', volatility: 'fast', topics: ['cpp'] },
    references: { globs: ['plan/**/*.md'] },
    gates: { globs: ['drafts/*.md'] },
    capture: { enabled: false },
    usage: { text: true },
    taxonomyExtensions: { domain: ['local-domain'], topic_aliases: { k8s: 'kubernetes' } },
    embedding: { url: 'http://localhost/embed', model: undefined, chunk: 800, overlap: 100 },
    code: {
      globs: ['src/*.py'],
      languages: { '.py': { comment: /^#(.*)$/, decl: /^def (\w+)/ } },
      versions: { dep: { file: 'deps.txt', pattern: /^dep (\S+)/m } },
    },
    lab: { docs: ['docs/lab.md'], uses: ['lab/lib.sh'], bypass: ['kind create cluster'] },
  });
});

test('parseProjectConfig treats null optional sections as absent', () => {
  assert.deepEqual(parseProjectConfig('{"defaults":null,"references":null,"gates":null,"capture":null,"usage":null}', SCHEMA), {
    vault: undefined, defaults: {}, references: {}, gates: {}, capture: {}, usage: {}, taxonomyExtensions: {},
  });
});

for (const [name, raw, message] of [
  ['a null binding', 'null', 'invalid .research-vault.json: must be a JSON object'],
  ['an array binding', '[]', 'invalid .research-vault.json: must be a JSON object'],
  ['a number binding', '7', 'invalid .research-vault.json: must be a JSON object'],
  ['a string binding', '"x"', 'invalid .research-vault.json: must be a JSON object'],
  ['number defaults', '{"defaults":7}', 'invalid .research-vault.json: defaults must be an object'],
  ['array references', '{"references":[]}', 'invalid .research-vault.json: references must be an object'],
  ['string gates', '{"gates":"x"}', 'invalid .research-vault.json: gates must be an object'],
  ['boolean capture', '{"capture":false}', 'invalid .research-vault.json: capture must be an object'],
  ['number usage', '{"usage":7}', 'invalid .research-vault.json: usage must be an object'],
  ['a number in references.globs', '{"references":{"globs":[7]}}', 'invalid .research-vault.json: references.globs must be an array of strings'],
  ['an object in gates.globs', '{"gates":{"globs":[{}]}}', 'invalid .research-vault.json: gates.globs must be an array of strings'],
  ['a number in gates.exclude', '{"gates":{"exclude":[7]}}', 'invalid .research-vault.json: gates.exclude must be an array of strings'],
  ['a string for gates.exclude', '{"gates":{"exclude":"docs/**"}}', 'invalid .research-vault.json: gates.exclude must be an array of strings'],
  ['an object in defaults.topics', '{"defaults":{"topics":[{"toString":null}]}}', 'invalid .research-vault.json: defaults.topics must be an array of strings'],
  ['an object instead of defaults.domain', '{"defaults":{"domain":{"toString":null}}}', 'invalid .research-vault.json: defaults.domain must be a string'],
  ['an object instead of defaults.volatility', '{"defaults":{"volatility":{"toString":null}}}', 'invalid .research-vault.json: defaults.volatility must be a string'],
]) {
  test(`parseProjectConfig refuses ${name}`, () => {
    assert.throws(() => parseProjectConfig(raw, SCHEMA), { name: 'Error', message });
  });
}

const cli = join(REPO_ROOT, 'bin', 'research-vault.mjs');

function assertBindingError(t, raw, stderr) {
  const cwd = tmpVault('rv-invalid-binding-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binding = join(cwd, PROJECT_CONFIG_FILENAME);
  writeFileSync(binding, raw);
  const result = spawnSync(process.execPath, [cli, 'check'], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 5000,
  });
  assert.deepEqual(readdirSync(cwd), [PROJECT_CONFIG_FILENAME]);
  assert.equal(readFileSync(binding, 'utf8'), raw);
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, stderr);
}

test('check prints the null binding refusal and leaves the directory intact', { timeout: 10000 }, (t) => {
  assertBindingError(t, 'null', 'error: invalid .research-vault.json: must be a JSON object\n');
});

for (const [name, marker] of [['a number', 7], ['an empty string', ''], ['a blank string', ' ']]) {
  test(`check refuses ${name} as gates.ready_marker and leaves the binding intact`, { timeout: 10000 }, (t) => {
    assertBindingError(t, JSON.stringify({ gates: { ready_marker: marker } }),
      'error: invalid .research-vault.json: gates.ready_marker must be a non-empty string\n');
  });
}

for (const [name, lineEnd] of [
  ['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r'], ['VT', '\v'], ['FF', '\f'],
  ['U+0085', '\u0085'], ['U+2028', '\u2028'], ['U+2029', '\u2029'],
]) {
  test(`check indents the binding error continuation after ${name}`, { timeout: 10000 }, (t) => {
    assertBindingError(t, `x${lineEnd}Y`,
      'error: invalid .research-vault.json: Unexpected token \'x\', "x\n  Y" is not valid JSON\n');
  });
}

test('check strips ESC and the right-to-left override from the binding error', { timeout: 10000 }, (t) => {
  assertBindingError(t, 'x\x1b[31m\u202eY',
    'error: invalid .research-vault.json: Unexpected token \'x\', "x[31mY" is not valid JSON\n');
});

test('check keeps a tab inside the binding error line as a space', { timeout: 10000 }, (t) => {
  assertBindingError(t, 'x\tY',
    'error: invalid .research-vault.json: Unexpected token \'x\', "x Y" is not valid JSON\n');
});

test('check normalizes the spaces on each binding error line', { timeout: 10000 }, (t) => {
  assertBindingError(t, 'x \n  Y  Z',
    'error: invalid .research-vault.json: Unexpected token \'x\', "x\n  Y Z" is not valid JSON\n');
});

test('check omits a blank line inside the binding error', { timeout: 10000 }, (t) => {
  assertBindingError(t, 'x\n\nY',
    'error: invalid .research-vault.json: Unexpected token \'x\', "x\n  Y" is not valid JSON\n');
});

test('check omits a binding error line that becomes empty after screening', { timeout: 10000 }, (t) => {
  assertBindingError(t, 'x\n \u200b\nY',
    'error: invalid .research-vault.json: Unexpected token \'x\', "x\n  Y" is not valid JSON\n');
});

test('gate status puts the first non-empty error line after the error prefix', { timeout: 10000 }, (t) => {
  const cwd = tmpVault('rv-error-first-line-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, 'vault');
  const outside = join(cwd, 'outside');
  mkdirSync(vault);
  mkdirSync(outside);
  const draft = join(outside, 'draft.md');
  writeFileSync(draft, 'outside draft\n');
  const name = '\u2028drafts\u2028outside';
  const link = join(vault, name);
  symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  const target = readlinkSync(link);
  const result = spawnSync(process.execPath, [cli, 'gate', 'status', join(link, 'draft.md'), '--vault', vault], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 5000,
  });
  assert.deepEqual(readdirSync(vault), [name]);
  assert.equal(readlinkSync(link), target);
  assert.deepEqual(readdirSync(outside), ['draft.md']);
  assert.equal(readFileSync(draft, 'utf8'), 'outside draft\n');
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  assert.equal(result.stderr.split('\n', 1)[0], 'error: drafts');
});

test('check keeps all 301 code points on a binding error continuation', { timeout: 10000 }, (t) => {
  const raw = JSON.stringify({ defaults: { volatility: `invalid\n${'😀'.repeat(300)}Z\nend` } });
  assertBindingError(t, raw,
    `error: invalid .research-vault.json: unknown defaults.volatility: invalid\n  ${'😀'.repeat(300)}Z\n  end (allowed: stable, slow, fast, volatile)\n`);
});

for (const [points, expectedLine] of [
  [4096, '😀'.repeat(4096)],
  [4097, '😀'.repeat(4095) + '…'],
]) {
  test(`check ${points === 4096 ? 'keeps' : 'cuts'} a binding error continuation of ${points} code points`, { timeout: 10000 }, (t) => {
    const raw = JSON.stringify({ defaults: { volatility: `invalid\n${'😀'.repeat(points)}\nend` } });
    assertBindingError(t, raw,
      `error: invalid .research-vault.json: unknown defaults.volatility: invalid\n  ${expectedLine}\n  end (allowed: stable, slow, fast, volatile)\n`);
  });
}

test('verify emits one final line feed when its error message ends in LF', { timeout: 10000 }, (t) => {
  const cwd = tmpVault('rv-error-line-end-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const quotes = join(cwd, 'quotes.json');
  writeFileSync(quotes, '[]');
  const result = spawnSync(process.execPath, [cli, 'verify', '--vault', cwd, '--quotes', quotes, '--id', 'missing\n'], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 5000,
  });
  assert.deepEqual(readdirSync(cwd), ['quotes.json']);
  assert.equal(readFileSync(quotes, 'utf8'), '[]');
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, 'error: not a source entry of this vault: missing\n');
});

test('parseProjectConfig rejects an unknown default domain', () => {
  assert.throws(
    () => parseProjectConfig('{"defaults":{"domain":"not-a-domain"}}', SCHEMA),
    { name: 'Error', message: 'invalid .research-vault.json: unknown defaults.domain: not-a-domain (allowed: software-engineering, learning, meta)' },
  );
});

test('parseProjectConfig rejects an unknown default volatility', () => {
  assert.throws(
    () => parseProjectConfig('{"defaults":{"volatility":"glacial"}}', SCHEMA),
    { name: 'Error', message: 'invalid .research-vault.json: unknown defaults.volatility: glacial (allowed: stable, slow, fast, volatile)' },
  );
});

test('parseProjectConfig rejects malformed JSON with a clear message', () => {
  assert.throws(() => parseProjectConfig('{not json', SCHEMA), /\.research-vault\.json/);
});

test('parseProjectConfig rejects non-string vault and non-array globs', () => {
  assert.throws(() => parseProjectConfig('{"vault":123}', SCHEMA), /vault/);
  assert.throws(() => parseProjectConfig('{"references":{"globs":"plan/**"}}', SCHEMA), /globs/);
});

test('loadProjectConfig finds, parses, and validates in one call', () => {
  const fs = fakeFs(['/repo'], { '/repo': '{"vault":"/v","defaults":{"domain":"learning"}}' });
  const { path, config } = loadProjectConfig('/repo/plan', { schema: SCHEMA, ...fs });
  assert.equal(path, join('/repo', PROJECT_CONFIG_FILENAME));
  assert.equal(config.vault, '/v');
  assert.equal(config.defaults.domain, 'learning');
});

test('loadProjectConfig returns null when no config is found', () => {
  assert.equal(loadProjectConfig('/repo/plan', { schema: SCHEMA, ...fakeFs([]) }), null);
});

function loadWithVersionFile(file) {
  const root = resolve('/repo');
  const raw = JSON.stringify({ vault: 'v', code: { versions: { dep: { file, pattern: '^dep (\\S+)' } } } });
  return loadProjectConfig(root, { schema: SCHEMA, ...fakeFs([root], { [root]: raw }) });
}

const refusedVersionFiles = [
  ['a parent path', '../outside.txt'],
  ['an absolute path', resolve('outside.txt')],
  ['an empty path', ''],
  ['a path with a middle .. segment', 'a/../../b'],
  ['a drive-relative parent path', 'C:..\\outside.txt'],
  ['a drive-relative file path', 'C:name.txt'],
  ['a drive-qualified absolute path', 'c:/name.txt'],
];
const otherAbsolute = process.platform === 'win32' ? '/outside.txt' : 'C:\\outside.txt';
if (isAbsolute(otherAbsolute)) refusedVersionFiles.push(['an alternate absolute path', otherAbsolute]);

for (const [name, file] of refusedVersionFiles) {
  test(`loadProjectConfig refuses ${name} in code.versions`, () => {
    assert.throws(() => loadWithVersionFile(file), {
      message: `invalid ${PROJECT_CONFIG_FILENAME}: code.versions.dep.file must be a relative path inside the repository with no .. segment`,
    });
  });
}

test('loadProjectConfig accepts a relative path in code.versions', () => {
  assert.equal(loadWithVersionFile('config/deps.txt').config.code.versions.dep.file, 'config/deps.txt');
});

test('a __proto__ row in code.languages or code.versions is refused; constructor and toString rows are kept as own keys', () => {
  const lang = '{ "comment": "^#(.*)$", "decl": "^def (\\\\w+)" }';
  const ver = '{ "file": "deps.txt", "pattern": "^dep (\\\\S+)" }';
  const parse = (code) => parseProjectConfig(`{ "vault": "v", "code": ${code} }`, SCHEMA);
  assert.throws(() => parse(`{ "versions": { "__proto__": ${ver} } }`),
    { message: `invalid ${PROJECT_CONFIG_FILENAME}: code.versions cannot have the key "__proto__"` });
  assert.throws(() => parse(`{ "languages": { "__proto__": ${lang} } }`),
    { message: `invalid ${PROJECT_CONFIG_FILENAME}: code.languages cannot have the key "__proto__"` });
  const { code } = parse(`{ "languages": { "constructor": ${lang}, "toString": ${lang} }, "versions": { "constructor": ${ver}, "toString": ${ver} } }`);
  for (const t of [code.languages, code.versions]) {
    assert.deepEqual(Object.keys(t), ['constructor', 'toString']);
    assert.equal(Object.getPrototypeOf(t), Object.prototype);
  }
  assert.equal(code.versions.toString.file, 'deps.txt');
  assert.ok(code.languages.constructor.decl instanceof RegExp);
});

// --- taxonomy_extensions ---

test('parseProjectConfig accepts additive taxonomy_extensions', () => {
  const cfg = parseProjectConfig(
    '{"vault":"/v","taxonomy_extensions":{"verification_method":["experiment","lab-run"],"verification_result":["partial"]}}',
    SCHEMA,
  );
  assert.deepEqual(cfg.taxonomyExtensions.verification_method, ['experiment', 'lab-run']);
  assert.deepEqual(cfg.taxonomyExtensions.verification_result, ['partial']);
});

test('parseProjectConfig defaults taxonomyExtensions to an empty object', () => {
  const cfg = parseProjectConfig('{"vault":"/v"}', SCHEMA);
  assert.deepEqual(cfg.taxonomyExtensions, {});
});

test('validateTaxonomyExtensions rejects a non-extensible field', () => {
  assert.throws(() => validateTaxonomyExtensions({ volatility: ['glacial'] }), /not extensible/);
  assert.throws(() => validateTaxonomyExtensions({ topics: ['x'] }), /not extensible/);
});

test('validateTaxonomyExtensions rejects non-array and non-string values', () => {
  assert.throws(() => validateTaxonomyExtensions({ verification_method: 'experiment' }), /must be an array/);
  assert.throws(() => validateTaxonomyExtensions({ verification_method: [''] }), /non-empty strings/);
  assert.throws(() => validateTaxonomyExtensions({ verification_method: [1] }), /non-empty strings/);
  assert.throws(() => validateTaxonomyExtensions(['verification_method']), /must be an object/);
});

test('validateTaxonomyExtensions returns {} for undefined', () => {
  assert.deepEqual(validateTaxonomyExtensions(undefined), {});
});

test('readTaxonomyExtensions returns the merged-ready map for the nearest config', () => {
  const dir = resolve('/repo');
  const fs = fakeFs([dir], { [dir]: '{"vault":"/v","taxonomy_extensions":{"verification_method":["experiment"]}}' });
  const ext = readTaxonomyExtensions(resolve('/repo/research'), fs);
  assert.deepEqual(ext.verification_method, ['experiment']);
});

test('readTaxonomyExtensions returns {} when there is no config', () => {
  assert.deepEqual(readTaxonomyExtensions(resolve('/repo'), fakeFs([])), {});
});

test('readTaxonomyExtensions refuses a null binding', () => {
  const dir = resolve('/repo');
  const fs = fakeFs([dir], { [dir]: 'null' });
  assert.throws(() => readTaxonomyExtensions(dir, fs), {
    name: 'Error', message: 'invalid .research-vault.json: must be a JSON object',
  });
});

test('parseProjectConfig keeps gates.globs', () => {
  const cfg = parseProjectConfig('{"vault":"/v","gates":{"globs":["docs/drafts/*.md"]}}', SCHEMA);
  assert.deepEqual(cfg.gates.globs, ['docs/drafts/*.md']);
  assert.throws(() => parseProjectConfig('{"gates":{"globs":"x"}}', SCHEMA), /gates\.globs must be an array of strings/);
});

test('validateTaxonomyExtensions accepts a topic_aliases map and rejects a malformed one (spec 24 D1)', () => {
  assert.deepEqual(validateTaxonomyExtensions({ topic_aliases: { k8s: 'kubernetes' } }), { topic_aliases: { k8s: 'kubernetes' } });
  for (const bad of [['k8s'], { k8s: 1 }, { k8s: '' }, { '': 'kubernetes' }, null])
    assert.throws(() => validateTaxonomyExtensions({ topic_aliases: bad }), /topic_aliases must be an object of non-empty strings/);
});

test('parseProjectConfig accepts usage.text as a boolean and rejects anything else (spec 29 D1)', async () => {
  const { loadSchema } = await import('../bin/lib/schema.ts');
  const schema = loadSchema(REPO_ROOT);
  assert.deepEqual(parseProjectConfig('{"vault":"v","usage":{"text":true}}', schema).usage, { text: true });
  assert.deepEqual(parseProjectConfig('{"vault":"v"}', schema).usage, {});
  assert.throws(() => parseProjectConfig('{"vault":"v","usage":{"text":"yes"}}', schema), /usage\.text must be a boolean/);
});

test('parseProjectConfig validates the embedding block: an http(s) url, an optional model, integer chunk and overlap (spec 34 D1)', async () => {
  const { loadSchema } = await import('../bin/lib/schema.ts');
  const schema = loadSchema(REPO_ROOT);
  const ok = parseProjectConfig('{"vault":"v","embedding":{"url":"http://127.0.0.1:11434/v1/embeddings","model":"nomic-embed-text"}}', schema).embedding;
  assert.deepEqual(ok, { url: 'http://127.0.0.1:11434/v1/embeddings', model: 'nomic-embed-text', chunk: 800, overlap: 100 });
  assert.equal(parseProjectConfig('{"vault":"v"}', schema).embedding, undefined);
  for (const block of ['{"url":"ftp://x"}', '{"url":42}', '{"url":"http://h/e","chunk":0}', '{"url":"http://h/e","chunk":800,"overlap":800}', '{"url":"http://h/e","model":1}'])
    assert.throws(() => parseProjectConfig(`{"vault":"v","embedding":${block}}`, schema), /embedding\./, block);
});

// Issue 60: the optional `lab` block { docs, uses, bypass }; each a non-empty array of non-empty strings,
// `docs` relative to the binding file with no `..` segment.
const LAB = { docs: ['docs/lab.md'], uses: ['lab/lib.sh'], bypass: ['kind create cluster'] };
const parseLab = (lab) => parseProjectConfig(JSON.stringify({ vault: 'v', lab }), SCHEMA);

test('a binding with a valid lab block parses it, and one without has no lab key', () => {
  assert.deepEqual(parseLab(LAB).lab, LAB);
  assert.ok(!('lab' in parseProjectConfig('{"vault":"v"}', SCHEMA)));
});

const malformedLab = [
  ['lab is not an object', [], /lab must be an object/],
  ...['docs', 'uses', 'bypass'].flatMap((f) => [
    [`lab.${f} is missing`, { ...LAB, [f]: undefined }, new RegExp(`lab\\.${f} must be a non-empty array of non-empty strings`)],
    [`lab.${f} is not an array`, { ...LAB, [f]: 'x' }, new RegExp(`lab\\.${f} must be a non-empty array`)],
    [`lab.${f} is empty`, { ...LAB, [f]: [] }, new RegExp(`lab\\.${f} must be a non-empty array`)],
    [`lab.${f} holds an empty string`, { ...LAB, [f]: ['x', ''] }, new RegExp(`lab\\.${f} must be a non-empty array`)],
    [`lab.${f} holds a non-string`, { ...LAB, [f]: [1] }, new RegExp(`lab\\.${f} must be a non-empty array`)],
  ]),
  ['lab.docs holds an absolute path', { ...LAB, docs: ['/etc/lab.md'] }, /lab\.docs entries must be relative paths with no \.\. segment/],
  ['lab.docs holds a .. segment', { ...LAB, docs: ['docs/../../lab.md'] }, /lab\.docs entries must be relative paths with no \.\. segment/],
];
for (const [name, lab, re] of malformedLab) {
  test(`parseProjectConfig rejects a malformed lab block: ${name}`, () => {
    assert.throws(() => parseLab(lab), (e) => e.message.startsWith('invalid .research-vault.json: ') && re.test(e.message), name);
  });
}

for (const [name, raw, message] of [
  ['refuses an array as the code languages table', '{"vault":"v","code":{"languages":[]}}',
    'invalid .research-vault.json: code.languages must be an object'],
  ['reports a missing comment pattern for a language array row', '{"vault":"v","code":{"languages":{".js":[]}}}',
    'invalid .research-vault.json: code.languages[".js"].comment must be a string'],
  ['reports a missing declaration pattern after a valid comment pattern', '{"vault":"v","code":{"languages":{".js":{"comment":"(x)"}}}}',
    'invalid .research-vault.json: code.languages[".js"].decl must be a string'],
  ['reports a missing version pattern after a valid version file', '{"vault":"v","code":{"versions":{"dep":{"file":"deps.txt"}}}}',
    'invalid .research-vault.json: code.versions.dep.pattern must be a string'],
  ['refuses an array as the embedding block', '{"embedding":[]}',
    'invalid .research-vault.json: embedding must be an object'],
  ['reports the embedding field for a malformed URL', '{"embedding":{"url":"/embed"}}',
    'invalid .research-vault.json: embedding.url must be an http or https URL'],
  ['refuses a null embedding chunk in place of the default', '{"embedding":{"url":"https://localhost/embed","chunk":null}}',
    'invalid .research-vault.json: embedding.chunk must be an integer'],
  ['refuses a fractional embedding overlap', '{"embedding":{"url":"https://localhost/embed","overlap":0.5}}',
    'invalid .research-vault.json: embedding.overlap must be an integer'],
]) {
  test(`parseProjectConfig ${name}`, () => {
    let config;
    assert.throws(() => { config = parseProjectConfig(raw, SCHEMA); }, { name: 'Error', message });
    assert.equal(config, undefined);
  });
}

test('parseProjectConfig keeps different configured embedding sizes', () => {
  const { embedding } = parseProjectConfig('{"embedding":{"url":"https://localhost/embed","chunk":512,"overlap":64}}', SCHEMA);
  assert.deepEqual([embedding.chunk, embedding.overlap], [512, 64]);
});

test('scaffoldProjectConfig preserves a binding created after the existence check', (t) => {
  const dir = tmpVault('rv-binding-race-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binding = join(dir, '.research-vault.json');
  assert.throws(() => scaffoldProjectConfig(dir, { schema: SCHEMA }, {
    writeFileSync(path, content, options) {
      writeFileSync(binding, 'concurrent binding\n', { flag: 'wx' });
      writeFileSync(path, content, options);
    },
  }), { message: `.research-vault.json already exists at ${binding}` });
  assert.deepEqual(readdirSync(dir), ['.research-vault.json']);
  assert.equal(readFileSync(binding, 'utf8'), 'concurrent binding\n');
});

test('scaffoldProjectConfig propagates ENOENT when the binding directory is missing', (t) => {
  const dir = tmpVault('rv-missing-binding-dir-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => scaffoldProjectConfig(join(dir, 'missing'), { schema: SCHEMA }), { code: 'ENOENT' });
  assert.deepEqual(readdirSync(dir), []);
});
