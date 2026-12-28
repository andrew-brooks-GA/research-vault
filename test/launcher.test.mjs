import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build, context } from '../scripts/deps.ts';
import { put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';
import { javascriptFiles } from './launcher-paths.mjs';

const floorModule = 'bin/lib/node-floor.mjs';
const cliLauncher = 'bin/research-vault.mjs';
const codexLauncher = 'hooks/codex.mjs';
const fitPromptLauncher = 'hooks/fit-prompt.mjs';
const fitReplyLauncher = 'hooks/fit-reply.mjs';
const preWebLauncher = 'hooks/pre-web.mjs';
const postToolUseLauncher = 'hooks/post-tool-use.mjs';
const stopGateLauncher = 'hooks/stop-gate.mjs';
const sessionStartLauncher = 'hooks/session-start.mjs';
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';

function fixture(t, { folder = 'plugin', cache = true } = {}) {
  const temp = tmpVault('rv-launcher-');
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const plugin = join(temp, folder);
  const hooks = join(plugin, 'hooks');
  const cwd = join(temp, 'cwd');
  mkdirSync(cwd);
  mkdirSync(hooks, { recursive: true });
  mkdirSync(join(plugin, 'bin/lib'), { recursive: true });
  copyFileSync(join(REPO_ROOT, 'package.json'), join(plugin, 'package.json'));
  copyFileSync(join(REPO_ROOT, floorModule), join(plugin, floorModule));
  const markers = { loaded: join(hooks, 'loaded'), ran: join(hooks, 'ran') };
  const launcher = join(hooks, 'pre-web.mjs');
  // Keep the fixture specifiers out of the repository dependency graph.
  const shared = JSON.stringify('../' + floorModule);
  const source = JSON.stringify('./' + 'pre-web.ts');
  writeFileSync(launcher, `import { launch } from ${shared};
launch(import.meta.url, ${cache});
import(${source}).then(({ main }) => { main(); });
`);
  writeFileSync(join(hooks, 'pre-web.ts'), `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./loaded', import.meta.url), 'loaded');
export function main(): void {
  writeFileSync(new URL('./ran', import.meta.url), 'ran');
  process.stdout.write('fixture ran\\n');
}
`);
  const home = join(temp, 'home');
  const xdg = join(temp, 'xdg-cache');
  const local = join(temp, 'local-app-data');
  const root = windows ? local : mac ? join(home, 'Library', 'Caches') : xdg;
  const run = (overrides = {}, args = []) => {
    const result = spawnSync(process.execPath, [...args, launcher], {
      cwd, encoding: 'utf8', timeout: 20000,
      env: testEnv({
        HOME: home, USERPROFILE: home, XDG_CACHE_HOME: xdg, LOCALAPPDATA: local,
        NODE_DISABLE_COMPILE_CACHE: undefined, ...overrides,
      }),
    });
    assert.ifError(result.error);
    return result;
  };
  return { run, temp, markers, cwd, home, root, cacheDir: join(root, 'research-vault', 'compile-cache') };
}

function assertRan(result, markers) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'fixture ran\n');
  assert.equal(result.stderr, '');
  assert.equal(readFileSync(markers.loaded, 'utf8'), 'loaded');
  assert.equal(readFileSync(markers.ran, 'utf8'), 'ran');
}

// Node 26.15.1 disables the compile cache under V8 coverage, and spawnSync forwards coverage when env omits it.
function runWithoutV8Coverage(run, overrides = {}) {
  const coverage = process.env.NODE_V8_COVERAGE;
  delete process.env.NODE_V8_COVERAGE;
  try {
    return run({ ...overrides, NODE_V8_COVERAGE: undefined });
  } finally {
    if (coverage !== undefined) process.env.NODE_V8_COVERAGE = coverage;
  }
}

function assertCachePersisted(dir) {
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true });
  assert.ok(entries.some((entry) => entry.isFile()), `no compile-cache file in ${dir}`);
}

test('a launcher in node_modules refuses before loading TypeScript or creating a cache', (t) => {
  const { run, markers, root } = fixture(t, { folder: join('node_modules', 'research-vault') });
  const result = run();
  assert.equal(existsSync(markers.loaded), false, 'TypeScript module was loaded');
  assert.equal(existsSync(markers.ran), false, 'TypeScript main ran');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'research-vault: install as a plugin or git clone, not through npm (node_modules).\n');
  assert.equal(existsSync(root), false);
});

test('a segment containing node_modules as a substring allows TypeScript to run', (t) => {
  const { run, markers } = fixture(t, { folder: join('my_node_modules', 'node_modules_old') });
  assertRan(run(), markers);
});

test('cache opt-in creates a private compile cache and runs TypeScript', (t) => {
  const { run, markers, root, cacheDir } = fixture(t);
  assertRan(runWithoutV8Coverage(run), markers);
  assertCachePersisted(cacheDir);
  if (windows) t.diagnostic('Windows does not expose POSIX directory modes.');
  else {
    assert.equal(statSync(join(root, 'research-vault')).mode & 0o777, 0o700);
    assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
  }
});

test('a compile cache the caller chose is used, and the plugin makes no folder of its own', (t) => {
  const { run, temp, markers, root } = fixture(t);
  const cache = join(temp, 'caller-cache');
  mkdirSync(cache);
  assertRan(runWithoutV8Coverage(run, { NODE_COMPILE_CACHE: cache }), markers);
  assertCachePersisted(cache);
  assert.equal(existsSync(root), false);
});

test('cache opt-out runs TypeScript without creating a cache folder', (t) => {
  const { run, markers, root } = fixture(t, { cache: false });
  assertRan(run(), markers);
  assert.equal(existsSync(join(root, 'research-vault')), false);
});

test('NODE_DISABLE_COMPILE_CACHE=1 prevents cache folder creation', (t) => {
  const { run, markers, root } = fixture(t);
  assertRan(run({ NODE_DISABLE_COMPILE_CACHE: '1' }), markers);
  assert.equal(existsSync(join(root, 'research-vault')), false);
});

test('an empty NODE_DISABLE_COMPILE_CACHE also prevents cache folder creation', (t) => {
  const { run, markers, root } = fixture(t);
  assertRan(run({ NODE_DISABLE_COMPILE_CACHE: '' }), markers);
  assert.equal(existsSync(join(root, 'research-vault')), false);
});

test('relative XDG_CACHE_HOME uses the home cache and leaves the working directory empty', {
  skip: process.platform !== 'linux' && 'Linux XDG cache fallback',
}, (t) => {
  const { run, markers, cwd, home } = fixture(t);
  assertRan(runWithoutV8Coverage(run, { XDG_CACHE_HOME: 'relative-cache' }), markers);
  assert.deepEqual(readdirSync(cwd), []);
  assertCachePersisted(join(home, '.cache', 'research-vault', 'compile-cache'));
});

test('a relative cache root and home leave the working directory empty', (t) => {
  const { run, markers, cwd } = fixture(t);
  assertRan(run({
    XDG_CACHE_HOME: 'relative-cache', LOCALAPPDATA: 'relative-cache', HOME: 'relative-home', USERPROFILE: 'relative-home',
  }), markers);
  assert.deepEqual(readdirSync(cwd), []);
});

test('a missing compile-cache API leaves the cache folder absent', (t) => {
  const { run, temp, markers, root } = fixture(t);
  const preload = join(temp, 'no-cache-api.mjs');
  writeFileSync(preload, "import module from 'node:module'; module.enableCompileCache = undefined;\n");
  assertRan(run({}, ['--import', pathToFileURL(preload).href]), markers);
  assert.equal(existsSync(root), false);
});

test('an exception from the compile-cache API leaves TypeScript output and status intact', (t) => {
  const { run, temp, markers } = fixture(t);
  const preload = join(temp, 'throwing-cache-api.mjs');
  const called = join(temp, 'cache-api-called');
  writeFileSync(preload, `import { writeFileSync } from 'node:fs';
import module from 'node:module';
module.enableCompileCache = () => {
  writeFileSync(process.env.RV_TEST_CACHE_API_CALLED, 'called');
  throw new Error('cache unavailable');
};
`);
  assertRan(run({ RV_TEST_CACHE_API_CALLED: called }, ['--import', pathToFileURL(preload).href]), markers);
  assert.equal(readFileSync(called, 'utf8'), 'called');
});

test('a regular file at the cache path is preserved while TypeScript runs', (t) => {
  const { run, markers, root, cacheDir } = fixture(t);
  mkdirSync(join(root, 'research-vault'), { recursive: true });
  const bytes = Buffer.from([0, 13, 10, 255]);
  writeFileSync(cacheDir, bytes);
  assertRan(run(), markers);
  assert.deepEqual(readFileSync(cacheDir), bytes);
});

test('an unwritable cache root leaves TypeScript output and status intact', {
  skip: windows ? 'requires POSIX directory permissions' : process.getuid?.() === 0 && 'root can write a mode 0500 directory',
}, (t) => {
  const { run, markers, root } = fixture(t);
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o500);
  try {
    assertRan(run(), markers);
    assert.deepEqual(readdirSync(root), []);
  } finally {
    chmodSync(root, 0o700);
  }
});

const TEST_ENV_PROCESS_TIMEOUT_MS = 20_000;
function childCacheEnv(cache, override) {
  const args = ['--input-type=module', '--eval', `
import { testEnv } from ${JSON.stringify(new URL('./helpers.mjs', import.meta.url).href)};
const overrides = process.argv.length === 1 ? {} : {
  NODE_DISABLE_COMPILE_CACHE: JSON.parse(process.argv[1]) ?? undefined,
};
const { NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE } = testEnv(overrides);
console.log(JSON.stringify({ NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE }));
`];
  if (override !== undefined) args.push('--', JSON.stringify(override));
  const result = spawnSync(process.execPath, args, {
    env: testEnv({ NODE_COMPILE_CACHE: cache, NODE_DISABLE_COMPILE_CACHE: undefined }),
    encoding: 'utf8', timeout: TEST_ENV_PROCESS_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function withCallerCache(t) {
  const cache = tmpVault('rv-caller-cache-');
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  return cache;
}

test('testEnv passes on the compile cache of its test process', (t) => {
  const cache = withCallerCache(t);
  assert.deepEqual(childCacheEnv(cache), { NODE_COMPILE_CACHE: cache });
});

test('testEnv disables the compile cache when its test process has none', () => {
  assert.deepEqual(childCacheEnv(undefined), { NODE_DISABLE_COMPILE_CACHE: '1' });
});

test('an override of NODE_DISABLE_COMPILE_CACHE leaves the shared compile cache out', (t) => {
  const cache = withCallerCache(t);
  assert.deepEqual(childCacheEnv(cache, '1'), { NODE_DISABLE_COMPILE_CACHE: '1' });
  assert.deepEqual(childCacheEnv(cache, null), {});
});

function launcherProcess(t, name, args, setup) {
  const temp = tmpVault(`rv-${name}-launcher-`);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const home = join(temp, 'home');
  const xdg = join(temp, 'xdg-cache');
  const local = join(temp, 'local-app-data');
  const macCache = join(home, 'Library', 'Caches');
  const osTemp = join(temp, 'tmp');
  const cacheRoots = [home, xdg, local, macCache, join(home, '.cache'), join(home, 'AppData', 'Local'), osTemp];
  for (const dir of cacheRoots) mkdirSync(dir, { recursive: true });
  const cacheRoot = windows ? local : mac ? macCache : xdg;
  const { event, env } = setup(temp);
  return {
    temp, cacheRoot,
    cacheListings: () => cacheRoots.map(dir => readdirSync(dir).sort()),
    run(launcher, overrides = {}, { shim = false } = {}) {
      const result = spawnSync(shim ? launcher : process.execPath, shim ? args : [launcher, ...args], {
        cwd: temp, encoding: 'utf8', input: JSON.stringify(event), timeout: 20000,
        env: testEnv({
          HOME: home, USERPROFILE: home, XDG_CACHE_HOME: xdg, LOCALAPPDATA: local,
          TEMP: osTemp, TMP: osTemp, TMPDIR: osTemp, ...env, ...overrides,
        }),
      });
      assert.ifError(result.error);
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
}

function runWithCachePersistence(run, launcher) {
  return runWithoutV8Coverage(
    overrides => run(join(REPO_ROOT, launcher), overrides),
    { NODE_DISABLE_COMPILE_CACHE: undefined },
  );
}

function codexProcess(t) {
  return launcherProcess(t, 'codex', ['PostToolUse'], temp => ({ event: { cwd: temp } }));
}

const codexPostToolUse = {
  status: 0,
  stdout: '{"systemMessage":"research-vault: no edited paths supplied; run lint/check explicitly."}\n',
  stderr: '',
};

test('the Codex launcher persists a private compile cache when cache writes are enabled', (t) => {
  const { run, cacheRoot } = codexProcess(t);
  assert.deepEqual(runWithCachePersistence(run, codexLauncher), codexPostToolUse);
  const cacheDir = join(cacheRoot, 'research-vault', 'compile-cache');
  assert.ok(existsSync(cacheDir), 'compile-cache directory was not created');
  assertCachePersisted(cacheDir);
  if (!windows) assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
});

test('the Codex launcher leaves cache and home listings unchanged under testEnv', (t) => {
  const { run, cacheListings } = codexProcess(t);
  const before = cacheListings();
  assert.deepEqual(run(join(REPO_ROOT, codexLauncher)), codexPostToolUse);
  assert.deepEqual(cacheListings(), before);
});

function copyLauncherUnderNodeModules(temp, launcher) {
  const plugin = join(temp, 'node_modules', 'research-vault');
  const file = join(plugin, launcher);
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(join(plugin, 'bin', 'lib'), { recursive: true });
  for (const relative of [launcher, floorModule, 'package.json']) {
    copyFileSync(join(REPO_ROOT, relative), join(plugin, relative));
  }
  writeFileSync(join(plugin, javascriptFiles.get(launcher)), `import { writeFileSync } from 'node:fs';
writeFileSync(new URL('./loaded', import.meta.url), 'loaded');
export function main() {}
`);
  return { file, marker: join(dirname(file), 'loaded') };
}

test('the Codex launcher under node_modules refuses before it loads TypeScript or creates a cache', (t) => {
  const { temp, run, cacheListings } = codexProcess(t);
  const { file, marker } = copyLauncherUnderNodeModules(temp, codexLauncher);
  const before = cacheListings();
  assert.deepEqual(run(file, { NODE_DISABLE_COMPILE_CACHE: undefined }), {
    status: 1,
    stdout: '',
    stderr: 'research-vault: install as a plugin or git clone, not through npm (node_modules).\n',
  });
  assert.equal(existsSync(marker), false, 'TypeScript module was loaded');
  assert.deepEqual(cacheListings(), before);
});

function preWebProcess(t) {
  return launcherProcess(t, 'pre-web', [], temp => {
    const vault = join(temp, 'vault');
    put(vault, 'note', '2026-01-01-launcher', { title: 'Launcher cache fixture', volatility: 'volatile' });
    return {
      event: { cwd: temp, tool_name: 'WebSearch', tool_input: { query: 'Launcher cache fixture' } },
      env: { RESEARCH_VAULT_PATH: vault },
    };
  });
}

const preWebContext = {
  status: 0,
  stdout: '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"Vault entries matching this query:\\n- 2026-01-01-launcher [note, STALE] Launcher cache fixture"}}\n',
  stderr: '',
};

test('the pre-web launcher persists a private compile cache when cache writes are enabled', (t) => {
  const { run, cacheRoot } = preWebProcess(t);
  assert.deepEqual(runWithCachePersistence(run, preWebLauncher), preWebContext);
  const cacheDir = join(cacheRoot, 'research-vault', 'compile-cache');
  assert.ok(existsSync(cacheDir), 'compile-cache directory was not created');
  assertCachePersisted(cacheDir);
  if (!windows) assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
});

test('the pre-web launcher leaves cache and home listings unchanged under testEnv', (t) => {
  const { run, cacheListings } = preWebProcess(t);
  const before = cacheListings();
  assert.deepEqual(run(join(REPO_ROOT, preWebLauncher)), preWebContext);
  assert.deepEqual(cacheListings(), before);
});

test('the pre-web launcher under node_modules refuses before it loads TypeScript or creates a cache', (t) => {
  const { temp, run, cacheListings } = preWebProcess(t);
  const { file, marker } = copyLauncherUnderNodeModules(temp, preWebLauncher);
  const before = cacheListings();
  assert.deepEqual(run(file, { NODE_DISABLE_COMPILE_CACHE: undefined }), {
    status: 1,
    stdout: '',
    stderr: 'research-vault: install as a plugin or git clone, not through npm (node_modules).\n',
  });
  assert.equal(existsSync(marker), false, 'TypeScript module was loaded');
  assert.deepEqual(cacheListings(), before);
});

function postToolUseProcess(t) {
  return launcherProcess(t, 'post-tool-use', [], temp => {
    const vault = join(temp, 'vault');
    const id = put(vault, 'note', '2026-01-01-launcher');
    const entry = join(vault, 'notes', `${id}.md`);
    writeFileSync(entry, readFileSync(entry, 'utf8').replace(/\n/g, '\r\n'));
    const file = join(vault, 'README.md');
    writeFileSync(file, '# Vault\n');
    return {
      event: { cwd: temp, tool_name: 'Edit', tool_input: { file_path: file } },
      env: { RESEARCH_VAULT_PATH: vault },
    };
  });
}

const postToolUseContext = {
  status: 0,
  stdout: '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"research-vault: lint --fix changed 1 file(s) in the vault; text read from the vault before this edit can be out of date"}}\n',
  stderr: '',
};

test('the PostToolUse launcher persists a private compile cache when cache writes are enabled', (t) => {
  const { run, cacheRoot } = postToolUseProcess(t);
  assert.deepEqual(runWithCachePersistence(run, postToolUseLauncher), postToolUseContext);
  const cacheDir = join(cacheRoot, 'research-vault', 'compile-cache');
  assert.ok(existsSync(cacheDir), 'compile-cache directory was not created');
  assertCachePersisted(cacheDir);
  if (!windows) assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
});

test('the PostToolUse launcher leaves cache and home listings unchanged under testEnv', (t) => {
  const { run, cacheListings } = postToolUseProcess(t);
  const before = cacheListings();
  assert.deepEqual(run(join(REPO_ROOT, postToolUseLauncher)), postToolUseContext);
  assert.deepEqual(cacheListings(), before);
});

test('the PostToolUse launcher under node_modules refuses before it loads TypeScript or creates a cache', (t) => {
  const { temp, run, cacheListings } = postToolUseProcess(t);
  const { file, marker } = copyLauncherUnderNodeModules(temp, postToolUseLauncher);
  const before = cacheListings();
  assert.deepEqual(run(file, { NODE_DISABLE_COMPILE_CACHE: undefined }), {
    status: 1,
    stdout: '',
    stderr: 'research-vault: install as a plugin or git clone, not through npm (node_modules).\n',
  });
  assert.equal(existsSync(marker), false, 'TypeScript module was loaded');
  assert.deepEqual(cacheListings(), before);
});

function stopGateProcess(t) {
  return launcherProcess(t, 'stop-gate', [], temp => {
    const vault = join(temp, 'vault');
    put(vault, 'note', '2026-01-01-launcher');
    writeFileSync(join(temp, '.research-vault.json'), JSON.stringify({ vault: 'vault', gates: { globs: ['draft.md'] } }));
    writeFileSync(join(temp, 'draft.md'), 'See https://example.com/launcher.\n');
    return {
      event: { cwd: temp, stop_hook_active: false },
      env: { RESEARCH_VAULT_PATH: vault },
    };
  });
}

const stopGateDecision = {
  status: 0,
  stdout: '{"decision":"block","reason":"Gated drafts changed without a claims verdict for their current content:\\n- draft.md: run the research-claims-gate skill; research-vault gate next \'draft.md\' names the next step"}\n',
  stderr: '',
};

test('the stop-gate launcher persists a private compile cache when cache writes are enabled', (t) => {
  const { run, cacheRoot } = stopGateProcess(t);
  assert.deepEqual(runWithCachePersistence(run, stopGateLauncher), stopGateDecision);
  const cacheDir = join(cacheRoot, 'research-vault', 'compile-cache');
  assert.ok(existsSync(cacheDir), 'compile-cache directory was not created');
  assertCachePersisted(cacheDir);
  if (!windows) assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
});

test('the stop-gate launcher leaves cache and home listings unchanged under testEnv', (t) => {
  const { run, cacheListings } = stopGateProcess(t);
  const before = cacheListings();
  assert.deepEqual(run(join(REPO_ROOT, stopGateLauncher)), stopGateDecision);
  assert.deepEqual(cacheListings(), before);
});

test('the stop-gate launcher under node_modules refuses before it loads TypeScript or creates a cache', (t) => {
  const { temp, run, cacheListings } = stopGateProcess(t);
  const { file, marker } = copyLauncherUnderNodeModules(temp, stopGateLauncher);
  const before = cacheListings();
  assert.deepEqual(run(file, { NODE_DISABLE_COMPILE_CACHE: undefined }), {
    status: 1,
    stdout: '',
    stderr: 'research-vault: install as a plugin or git clone, not through npm (node_modules).\n',
  });
  assert.equal(existsSync(marker), false, 'TypeScript module was loaded');
  assert.deepEqual(cacheListings(), before);
});

function sessionStartProcess(t) {
  const fixture = launcherProcess(t, 'session-start', [], temp => {
    const vault = join(temp, 'vault');
    put(vault, 'note', '2026-01-01-launcher', { volatility: 'volatile' });
    return { event: { cwd: temp }, env: { RESEARCH_VAULT_PATH: vault } };
  });
  return {
    ...fixture,
    output: {
      status: 0,
      stdout: `research-vault: 1 entries; 1 stale; ${join(fixture.temp, 'vault')} (env)\n`,
      stderr: '',
    },
  };
}

test('the SessionStart launcher persists a private compile cache when cache writes are enabled', (t) => {
  const { run, cacheRoot, output } = sessionStartProcess(t);
  assert.deepEqual(runWithCachePersistence(run, sessionStartLauncher), output);
  const cacheDir = join(cacheRoot, 'research-vault', 'compile-cache');
  assert.ok(existsSync(cacheDir), 'compile-cache directory was not created');
  assertCachePersisted(cacheDir);
  if (!windows) assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
});

test('the SessionStart launcher leaves cache and home listings unchanged under testEnv', (t) => {
  const { run, cacheListings, output } = sessionStartProcess(t);
  const before = cacheListings();
  assert.deepEqual(run(join(REPO_ROOT, sessionStartLauncher)), output);
  assert.deepEqual(cacheListings(), before);
});

test('the SessionStart launcher under node_modules refuses before it loads TypeScript or creates a cache', (t) => {
  const { temp, run, cacheListings } = sessionStartProcess(t);
  const { file, marker } = copyLauncherUnderNodeModules(temp, sessionStartLauncher);
  const before = cacheListings();
  assert.deepEqual(run(file, { NODE_DISABLE_COMPILE_CACHE: undefined }), {
    status: 1,
    stdout: '',
    stderr: 'research-vault: install as a plugin or git clone, not through npm (node_modules).\n',
  });
  assert.equal(existsSync(marker), false, 'TypeScript module was loaded');
  assert.deepEqual(cacheListings(), before);
});

test('the SessionStart launcher refuses Node 24.11.1 without stdout or a cache', (t) => {
  const { temp, run, cacheListings } = sessionStartProcess(t);
  const preload = join(temp, 'old-node.mjs');
  writeFileSync(preload, "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '24.11.1' } });\n");
  const before = cacheListings();
  assert.deepEqual(run(join(REPO_ROOT, sessionStartLauncher), {
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    NODE_DISABLE_COMPILE_CACHE: undefined,
  }), {
    status: 1,
    stdout: '',
    stderr: 'research-vault: Node.js 24.12.0 or newer is required (this is 24.11.1)\n',
  });
  assert.deepEqual(cacheListings(), before);
});

function cliProcess(t) {
  return launcherProcess(t, 'cli', ['--help'], temp => {
    const vault = join(temp, 'vault');
    put(vault, 'note', '2026-01-01-launcher');
    return { env: { RESEARCH_VAULT_PATH: vault } };
  });
}

function assertCLIHelp({ status, stdout, stderr }) {
  assert.equal(status, 0, stderr);
  assert.equal(stdout.split('\n', 1)[0], 'research-vault <command> [options]');
  assert.equal(stderr, '');
}

test('the CLI launcher persists a private compile cache when cache writes are enabled', (t) => {
  const { run, cacheRoot } = cliProcess(t);
  assertCLIHelp(runWithCachePersistence(run, cliLauncher));
  const cacheDir = join(cacheRoot, 'research-vault', 'compile-cache');
  assert.ok(existsSync(cacheDir), 'compile-cache directory was not created');
  assertCachePersisted(cacheDir);
  if (!windows) assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
});

test("the CLI launcher creates a private compile-cache directory with the caller's coverage setting", (t) => {
  const { run, cacheRoot } = cliProcess(t);
  assertCLIHelp(run(join(REPO_ROOT, cliLauncher), { NODE_DISABLE_COMPILE_CACHE: undefined }));
  const cacheDir = join(cacheRoot, 'research-vault', 'compile-cache');
  assert.ok(existsSync(cacheDir), 'compile-cache directory was not created');
  if (!windows) assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
});

test('the CLI launcher leaves cache and home listings unchanged under testEnv', (t) => {
  const { run, cacheListings } = cliProcess(t);
  const before = cacheListings();
  assertCLIHelp(run(join(REPO_ROOT, cliLauncher)));
  assert.deepEqual(cacheListings(), before);
});

test('the CLI launcher under node_modules refuses before it loads TypeScript or creates a cache', (t) => {
  const { temp, run, cacheListings } = cliProcess(t);
  const { file, marker } = copyLauncherUnderNodeModules(temp, cliLauncher);
  const before = cacheListings();
  assert.deepEqual(run(file, { NODE_DISABLE_COMPILE_CACHE: undefined }), {
    status: 1,
    stdout: '',
    stderr: 'research-vault: install as a plugin or git clone, not through npm (node_modules).\n',
  });
  assert.equal(existsSync(marker), false, 'TypeScript module was loaded');
  assert.deepEqual(cacheListings(), before);
});

test('the CLI launcher refuses Node 24.11.1 without stdout or a cache', (t) => {
  const { temp, run, cacheListings } = cliProcess(t);
  const preload = join(temp, 'old-node.mjs');
  writeFileSync(preload, "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '24.11.1' } });\n");
  const before = cacheListings();
  assert.deepEqual(run(join(REPO_ROOT, cliLauncher), {
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    NODE_DISABLE_COMPILE_CACHE: undefined,
  }), {
    status: 1,
    stdout: '',
    stderr: 'research-vault: Node.js 24.12.0 or newer is required (this is 24.11.1)\n',
  });
  assert.deepEqual(cacheListings(), before);
});

test('the shell shim starts the CLI and prints help', { skip: windows && 'requires a POSIX shell' }, (t) => {
  const { run } = cliProcess(t);
  assertCLIHelp(run(join(REPO_ROOT, 'bin/research-vault'), {}, { shim: true }));
});

// Guard launchers against added logic and loading TypeScript before the floor check and cache setup.
for (const file of [cliLauncher, codexLauncher, fitPromptLauncher, fitReplyLauncher, preWebLauncher, postToolUseLauncher, stopGateLauncher, sessionStartLauncher]) {
  test(`source scan: ${file} checks the floor and enables the cache before importing and calling main`, () => {
    const require = createRequire(new URL('../tooling/package.json', import.meta.url));
    const { parse } = require('acorn');
    const source = JSON.stringify('./' + basename(javascriptFiles.get(file)));
    const cli = file === cliLauncher;
    const shape = text => JSON.parse(JSON.stringify(
      parse(text, { ecmaVersion: cli ? 2022 : 2020, sourceType: 'module', allowHashBang: true }),
      (key, value) => ['start', 'end', 'raw'].includes(key) ? undefined : value,
    ));
    const expected = `import { launch } from ${JSON.stringify(cli ? './lib/node-floor.mjs' : '../' + floorModule)};
launch(import.meta.url, true);
` + (cli ? `const { main } = await import(${source});
await main();
` : `import(${source}).then(({ main }) => { main(); });
`);
    assert.deepEqual(shape(readFileSync(join(REPO_ROOT, file), 'utf8')), shape(expected));
  });
}

// Guard the floor check against newer syntax and dependencies or API calls that can fail on Node 14.
test('source scan: the floor check uses ES2020 and imports only whole Node builtins', () => {
  const require = createRequire(new URL('../tooling/package.json', import.meta.url));
  const { parse } = require('acorn');
  const ast = parse(readFileSync(join(REPO_ROOT, floorModule), 'utf8'), { ecmaVersion: 2020, sourceType: 'module' });
  function check(node) {
    assert.notEqual(node.type, 'ImportExpression', 'dynamic import');
    if (node.type === 'MemberExpression' && node.object.name === 'Object') {
      assert.notEqual(node.computed ? node.property.value : node.property.name, 'hasOwn', 'Object.hasOwn needs Node 16');
    }
    if (node.source) {
      assert.equal(node.type, 'ImportDeclaration', 're-export');
      assert.ok(isBuiltin(node.source.value), node.source.value);
      assert.ok(node.specifiers.length > 0 && node.specifiers.every(({ type }) =>
        type === 'ImportDefaultSpecifier' || type === 'ImportNamespaceSpecifier'), node.source.value);
    }
    for (const child of Object.values(node).flat()) {
      if (child && typeof child.type === 'string') check(child);
    }
  }
  check(ast);
});

function launcherViolations(files, edges) {
  const launchers = new Map();
  const violations = [];
  for (const file of files) {
    if (!/^(?:bin|hooks|mcp|scripts)\/.*\.mjs$/.test(file)) continue;
    const source = file.replace(/\.mjs$/, '.ts');
    // Without a sibling the file is not yet converted.
    // at the end of phase 7 this becomes: every .mjs file here is on the list
    if (!files.has(source)) continue;
    if (javascriptFiles.get(file) === source) launchers.set(file, source);
    else violations.push(`Unexpected JavaScript and TypeScript pair: ${file} and ${source}`);
  }
  for (const { kind, from, to } of edges) {
    if (kind !== 'import' && kind !== 'tests') continue;
    if (launchers.has(to)) violations.push(`Import of launcher: ${from} -> ${to}`);
    if (launchers.has(from) && to !== floorModule && to !== launchers.get(from) && !isBuiltin(to)) {
      violations.push(`Import from launcher: ${from} -> ${to}`);
    }
  }
  return violations.sort();
}

test('the repository graph keeps launchers and TypeScript sources apart', () => {
  const { nodes, edges } = build(context());
  assert.deepEqual(launcherViolations(nodes, edges), []);
});

test('an unlisted JavaScript file may remain while it has no TypeScript sibling', () => {
  assert.deepEqual(launcherViolations(new Set(["hooks/example.mjs"]), []), []);
});

test('a JavaScript and TypeScript pair is rejected outside the launcher list', () => {
  const files = new Set(['bin/lib/node-floor.mjs', "bin/lib/node-floor.ts"]);
  assert.deepEqual(launcherViolations(files, []), ["Unexpected JavaScript and TypeScript pair: bin/lib/node-floor.mjs and bin/lib/node-floor.ts"]);
});

test('the launcher rule rejects an unlisted MCP pair', () => {
  const files = new Set(["mcp/example.mjs", "mcp/example.ts"]);
  assert.deepEqual(launcherViolations(files, []), ["Unexpected JavaScript and TypeScript pair: mcp/example.mjs and mcp/example.ts"]);
});

test('a launcher may import the floor module, a Node builtin and its own TypeScript source', () => {
  const files = new Set(['hooks/pre-web.mjs', "hooks/pre-web.ts", 'bin/lib/node-floor.mjs']);
  const edges = [
    { kind: 'import', from: 'hooks/pre-web.mjs', to: 'bin/lib/node-floor.mjs' },
    { kind: 'import', from: 'hooks/pre-web.mjs', to: 'node:fs' },
    { kind: 'import', from: 'hooks/pre-web.mjs', to: "hooks/pre-web.ts" },
  ];
  assert.deepEqual(launcherViolations(files, edges), []);
});

test('a launcher importing any other plugin source is rejected', () => {
  const files = new Set(['hooks/pre-web.mjs', "hooks/pre-web.ts", 'bin/lib/args.ts']);
  const edges = [{ kind: 'import', from: 'hooks/pre-web.mjs', to: 'bin/lib/args.ts' }];
  assert.deepEqual(launcherViolations(files, edges), ['Import from launcher: hooks/pre-web.mjs -> bin/lib/args.ts']);
});

test('plugin code importing a launcher is rejected', () => {
  const files = new Set(['hooks/pre-web.mjs', "hooks/pre-web.ts", 'bin/lib/args.ts']);
  const edges = [{ kind: 'import', from: 'bin/lib/args.ts', to: 'hooks/pre-web.mjs' }];
  assert.deepEqual(launcherViolations(files, edges), ['Import of launcher: bin/lib/args.ts -> hooks/pre-web.mjs']);
});

test('a test importing a launcher is rejected', () => {
  const files = new Set(['hooks/pre-web.mjs', "hooks/pre-web.ts", 'test/smoke.test.mjs']);
  const edges = [{ kind: 'tests', from: 'test/smoke.test.mjs', to: 'hooks/pre-web.mjs' }];
  assert.deepEqual(launcherViolations(files, edges), ['Import of launcher: test/smoke.test.mjs -> hooks/pre-web.mjs']);
});
