import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { put, testEnv, tmpVault } from './helpers.mjs';

const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
const searchArgs = ['search', '--text', 'trace', '--json'];
const timePattern = '[0-9]+\\.[0-9]';

function scratch(t) {
  const path = realpathSync(tmpVault('rv-trace-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  assert.ok(path.startsWith(realpathSync(tmpdir()) + sep));
  return path;
}

function searchVault(t, title = 'Trace fixture') {
  const vault = scratch(t);
  put(vault, 'note', '2026-01-01-trace-note', { title, sources: [], confidence: 'medium' });
  put(vault, 'question', '2026-01-01-trace-question');
  return vault;
}

function run(cwd, args, vars, input) {
  const result = spawnSync(process.execPath, args, {
    cwd, input, env: testEnv({ RESEARCH_VAULT_PATH: cwd, ...vars }), encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(result.error);
  return result;
}

function hook(name, cwd, vars, event = {}) {
  const file = fileURLToPath(new URL(`../hooks/${name}.mjs`, import.meta.url));
  return run(cwd, [file], vars, JSON.stringify({ cwd, ...event }));
}

function snapshot(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))
    .map(entry => {
      const path = join(dir, entry.name);
      return [entry.name, entry.isDirectory() ? snapshot(path) : readFileSync(path)];
    });
}

test('RESEARCH_VAULT_TRACE=1 prints the phases on standard error', t => {
  const result = run(searchVault(t), [cli, ...searchArgs], { RESEARCH_VAULT_TRACE: '1' });
  assert.equal(result.status, 0, result.stderr);
  for (const [phase, count] of [['load', '1 call'], ['command', '1 call'], ['entry-read', '2 calls']]) {
    assert.match(result.stderr, new RegExp(`^trace search: ${phase} ${timePattern} ms \\(${count}\\)$`, 'm'));
  }
  assert.match(result.stderr, new RegExp(`^trace search: total ${timePattern} ms$`, 'm'));
});

test('a traced command gives the standard output and exit status of an untraced one', t => {
  const vault = searchVault(t);
  const baseline = run(vault, [cli, ...searchArgs]);
  const log = join(vault, 'command.jsonl');
  const result = run(vault, [cli, ...searchArgs], { RESEARCH_VAULT_TRACE: '1', RESEARCH_VAULT_TRACE_LOG: log });
  assert.equal(result.status, baseline.status);
  assert.equal(result.stdout, baseline.stdout);
  assert.equal(existsSync(log), false);
});

test('the read line counts reads that returned text and their bytes, and the entry-read line counts attempts too', t => {
  const vault = scratch(t);
  const sources = join(vault, 'sources');
  mkdirSync(sources);
  writeFileSync(join(sources, '2026-01-01-parent.md'), '---\ntype: source\ntitle: Café\n---\n\nParent.\n');
  writeFileSync(join(sources, '2026-01-01-excerpt.md'), '---\ntype: source\ntitle: Excerpt\nexcerpt_of: 2026-01-01-parent\n---\n\nExcerpt.\n');
  mkdirSync(join(sources, '2026-01-01-folder.md'));
  const before = snapshot(vault);
  const result = run(vault, [cli, 'lint', '--check'], { RESEARCH_VAULT_TRACE: '1' });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(snapshot(vault), before);
  // The two 43- and 76-byte files are read twice each. Lint retries the directory twice.
  assert.match(result.stderr, /^trace lint: read 4 entries, 238 bytes$/m);
  assert.match(result.stderr, new RegExp(`^trace lint: entry-read ${timePattern} ms \\(7 calls\\)$`, 'm'));
});

test('a trace value other than 1 prints nothing', t => {
  const vault = searchVault(t);
  for (const value of ['true', '0']) {
    const result = run(vault, [cli, ...searchArgs], { RESEARCH_VAULT_TRACE: value });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '', value);
  }
});

test('a hook that ends with process.exit still writes its log line', t => {
  const vault = searchVault(t);
  const log = join(vault, 'trace.jsonl');
  const result = hook('session-start', vault, { RESEARCH_VAULT_TRACE_LOG: log });
  assert.equal(result.status, 0, result.stderr);
  const row = JSON.parse(readFileSync(log, 'utf8'));
  assert.deepEqual(Object.keys(row).sort(), ['bytes', 'entries', 'hook', 'ms', 'ts']);
  assert.equal(row.hook, 'session-start');
  assert.equal(row.entries, 2);
  assert.ok(row.bytes > 0);
  assert.ok(row.ms >= 0);
  assert.equal(new Date(row.ts).toISOString(), row.ts);
});

test("a relative log path writes no file and leaves the hook's answer as it was", t => {
  const vault = searchVault(t);
  const baseline = hook('session-start', vault);
  const before = snapshot(vault);
  const result = hook('session-start', vault, { RESEARCH_VAULT_TRACE_LOG: 'trace.jsonl' });
  assert.deepEqual(snapshot(vault), before);
  assert.equal(result.status, baseline.status);
  assert.equal(result.stdout, baseline.stdout);
  assert.equal(result.stderr, 'trace: hook log not written (not an absolute path)\n');
});

test("a log that cannot be written changes neither the hook's output nor its status, and its path is not printed", t => {
  const vault = searchVault(t);
  const marker = 'private-log-parent';
  const parent = join(vault, marker);
  writeFileSync(parent, 'a regular file');
  const baseline = hook('session-start', vault);
  const before = snapshot(vault);
  const result = hook('session-start', vault, { RESEARCH_VAULT_TRACE_LOG: join(parent, 'trace.jsonl') });
  assert.deepEqual(snapshot(vault), before);
  assert.equal(result.status, baseline.status);
  assert.equal(result.stdout, baseline.stdout);
  assert.equal(result.stderr, 'trace: hook log not written (ENOTDIR)\n');
  assert.ok(!result.stderr.includes(marker) && !result.stdout.includes(marker));
});

test('a closed standard error does not change how a traced command ends', { skip: process.platform === 'win32' }, t => {
  const vault = searchVault(t);
  const preload = String.raw`import { closeSync, writeSync } from 'node:fs';
    process.once('exit', () => closeSync(2));
    process.once('uncaughtExceptionMonitor', () => writeSync(1, 'uncaught exit error\\n'));`;
  const args = ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, cli, ...searchArgs];
  const baseline = run(vault, args);
  assert.equal(baseline.status, 0, baseline.stderr);
  const result = run(vault, args, { RESEARCH_VAULT_TRACE: '1' });
  assert.equal(result.status, baseline.status);
  assert.equal(result.stdout, baseline.stdout);
});

test('a trace holds no query and no title', t => {
  const query = 'querymarker';
  const title = 'Titlemarker';
  const vault = searchVault(t, `${title} ${query}`);
  const log = join(vault, 'trace.jsonl');
  const result = hook('pre-web', vault, { RESEARCH_VAULT_TRACE: '1', RESEARCH_VAULT_TRACE_LOG: log }, {
    tool_name: 'WebSearch', tool_input: { query },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^trace pre-web: read 2 entries, [1-9][0-9]* bytes$/m);
  const line = readFileSync(log, 'utf8');
  assert.equal(JSON.parse(line).hook, 'pre-web');
  assert.ok(result.stdout.includes(title));
  assert.doesNotMatch(result.stderr + line, /querymarker|Titlemarker|2026-01-01-trace-note/);
  assert.ok(!(result.stderr + line).includes(vault));
});

test('tracePhase ends a phase whose promise is rejected and passes the error on', async () => {
  const { startTrace, tracePhase } = await import('../bin/lib/trace.ts');
  let elapsed = 10;
  let finish;
  const lines = [];
  startTrace('rejected', 'command', {
    env: { RESEARCH_VAULT_TRACE: '1' }, now: () => elapsed, writeLine: line => lines.push(line),
    atExit: listener => { finish = listener; },
  });
  const error = new Error('rejected work');
  const promise = Promise.reject(error);
  assert.equal(tracePhase('command', () => promise), promise);
  elapsed = 13;
  await assert.rejects(promise, actual => actual === error);
  elapsed = 20;
  finish();
  assert.ok(lines.some(line => line.trimEnd() === 'trace rejected: command 3.0 ms (1 call)'), lines.join(''));
});
