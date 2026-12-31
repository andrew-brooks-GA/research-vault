import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, rmSync, writeFileSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { outsideVaultRepo, tmpVault, put, testEnv, vaultSnapshot } from './helpers.mjs';
import { runInit } from '../bin/commands/init.ts';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'session-start.mjs');
const NOW = new Date(); // the CLI reads the real clock, so the fixture dates hang off it too
const day = (n) => new Date(NOW.getTime() - n * 86400000);
const ver = (date) => [{ date, by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }];

// A bound repo with a fresh source and a stale source.
function repo() {
  const root = realpathSync(tmpVault('rv-sessionstart-'));
  const vault = join(root, 'research');
  mkdirSync(vault, { recursive: true });
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  put(vault, 'source', '2026-07-10-fresh', { source_type: 'article', source_url: 'https://e.com/fresh', volatility: 'fast', verifications: ver(day(1).toISOString().slice(0, 10)) });
  put(vault, 'source', '2020-01-01-old', { source_type: 'article', source_url: 'https://e.com/old', volatility: 'fast', verifications: ver('2020-01-01') });
  return { root, vault };
}

test('SessionStart keeps the vault summary and prints no line for an old workspace', t => {
  const { root, vault } = repo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'learn', 'teach');
  cpSync(new URL('./fixtures/teach', import.meta.url), ws, { recursive: true });
  mkdirSync(join(ws, 'lessons'));
  cpSync(new URL('../skills/research-teach/short-examples/reading.html', import.meta.url), join(ws, 'lessons', '0001-old.html'));
  const result = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: root }), cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, `research-vault: 2 entries; 1 stale; ${vault} (project)\n`);
});

test('CLI outside a bound repo prints the summary line only', () => {
  const { vault } = repo();
  // cwd has no .research-vault.json but holds a teaching workspace.
  const elsewhere = tmpVault('rv-sessionstart-cwd-');
  mkdirSync(join(elsewhere, 'ws'), { recursive: true });
  writeFileSync(join(elsewhere, 'ws', 'MISSION.md'), '# m\n');
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: elsewhere }), cwd: elsewhere, env: testEnv({ RESEARCH_VAULT_PATH: vault }), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `research-vault: 2 entries; 1 stale; ${vault} (env)\n`);
});

const refusedBinding = 'research-vault: the .research-vault.json of this project was refused, so no vault is in use. Run research-vault doctor to see why';
for (const [host, hookArgs] of [
  ['Claude Code', [HOOK]],
  ['Codex', [join(dirname(HOOK), 'codex.mjs'), 'SessionStart']],
]) {
  for (const refusal of ['outside vault', 'invalid JSON', 'linked binding']) {
    test(`${host} SessionStart reports a refused ${refusal}`, t => {
      const { cwd, binding } = outsideVaultRepo(t);
      const root = dirname(cwd);
      const linked = join(root, 'target.json');
      if (refusal === 'invalid JSON') writeFileSync(binding, '{"vault":');
      if (refusal === 'linked binding') {
        writeFileSync(linked, '{"vault":"research"}');
        rmSync(binding);
        try { symlinkSync(linked, binding, 'file'); }
        catch (err) {
          if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
          return t.skip(`file symlink unavailable (${err.code})`);
        }
      }
      const before = vaultSnapshot(root);
      const result = spawnSync(process.execPath, hookArgs, {
        cwd, env: testEnv(), encoding: 'utf8', input: JSON.stringify({ cwd }), timeout: 20000,
      });
      assert.ifError(result.error);
      assert.deepEqual(vaultSnapshot(root), before);
      if (refusal === 'linked binding') assert.equal(readlinkSync(binding), linked);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      if (host === 'Codex') {
        assert.deepEqual(JSON.parse(result.stdout), {
          hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: refusedBinding },
        });
      } else {
        assert.equal(result.stdout, refusedBinding + '\n');
      }
    });
  }
}

// Issue 72 item 13: in a research-vault checkout whose claims reviewer is not the one of the running plugin, the hook says so.
test('CLI names a checkout whose claims reviewer differs from the plugin running the session (issue 72 item 13)', () => {
  const run = (cwd, vault) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd }), cwd, env: testEnv({ RESEARCH_VAULT_PATH: vault }), encoding: 'utf8', timeout: 20000 });
  const own = readFileSync(join(dirname(HOOK), '..', 'agents', 'claims-reviewer.md'));
  const checkout = (dir, name, body) => {
    mkdirSync(join(dir, 'agents'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }) + '\n');
    writeFileSync(join(dir, 'agents', 'claims-reviewer.md'), body);
    spawnSync('git', ['-C', dir, 'init', '-q'], { env: testEnv() });
  };
  for (const [name, body, notice] of [['research-vault', 'another reviewer\n', true], ['research-vault', own, false], ['something-else', 'another reviewer\n', false]]) {
    const { root, vault } = repo();
    checkout(root, name, body);
    const r = run(root, vault);
    assert.equal(r.status, 0);
    assert.equal(/claims reviewer/.test(r.stdout), notice, `${name}: ${r.stdout}`);
    if (notice) assert.ok(r.stdout.includes(`--plugin-dir ${realpathSync(root)}`), r.stdout);
  }
  // A checkout inside the bound repo, as a worktree is: its own reviewer decides, and the advice names it.
  const { root, vault } = repo();
  checkout(root, 'research-vault', own);
  const inner = join(root, 'wt');
  checkout(inner, 'research-vault', 'another reviewer\n');
  const r = run(inner, vault);
  assert.ok(r.stdout.includes(`--plugin-dir ${realpathSync(inner)}`), r.stdout);
  checkout(inner, 'research-vault', own);
  writeFileSync(join(root, 'agents', 'claims-reviewer.md'), 'another reviewer\n');
  assert.ok(!/claims reviewer/.test(run(inner, vault).stdout));
});

function sessionFixture(t) {
  const root = realpathSync(tmpVault('rv-summary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo'); mkdirSync(cwd);
  const home = join(root, 'home'); mkdirSync(home);
  const env = testEnv({ HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), APPDATA: join(home, 'config'), LOCALAPPDATA: join(home, 'data') });
  const run = (dir = cwd, hook = HOOK) => spawnSync(process.execPath, [hook], { cwd: dir, env: testEnv(env), input: JSON.stringify({ cwd: dir }), encoding: 'utf8', timeout: 20000 });
  return { root, cwd, home, env, run };
}

for (const source of ['config', 'default']) {
  test(`session summary names the ${source} vault`, t => {
    const f = sessionFixture(t);
    const folder = process.platform === 'darwin' ? join(f.home, 'Library', 'Application Support', 'research-vault') : join(f.home, source === 'config' ? 'config' : 'data', 'research-vault');
    const vault = source === 'config' ? join(f.root, 'vault') : folder;
    runInit({ vaultPath: vault });
    if (source === 'config') {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'config.json'), JSON.stringify({ vaultPath: vault }));
    }
    const r = f.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `research-vault: 0 entries; 0 stale; ${vault} (${source})\n`);
  });
}

test('session summary escapes newline escape and format characters in a vault path', t => {
  const f = sessionFixture(t);
  const vault = join(f.root, 'vault-\n-\u001b-\u202e');
  try { mkdirSync(vault); } catch (e) {
    if (['EPERM', 'EINVAL', 'EILSEQ'].includes(e.code)) return t.skip(`filesystem refused control characters: ${e.code}`);
    throw e;
  }
  runInit({ vaultPath: vault });
  f.env.RESEARCH_VAULT_PATH = vault;
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  const prefix = join(f.root, 'vault-').replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  assert.equal(r.stdout, `research-vault: 0 entries; 0 stale; "${prefix}\\n-\\u001b-\\u202e" [path escaped] (env)\n`);
  assert.doesNotMatch(r.stdout.slice(0, -1), /[\p{Cc}\p{Cf}]/u);
});

function bindEmptyVault(cwd, name) {
  const vault = join(cwd, name);
  mkdirSync(vault);
  writeFileSync(join(vault, 'README.md'), '# Fixture vault\n');
  writeFileSync(join(cwd, '.research-vault.json'), JSON.stringify({ vault: name }) + '\n');
}

test('session summary quotes a bound vault path containing a combining grapheme joiner', (t) => {
  const f = sessionFixture(t);
  bindEmptyVault(f.cwd, 'vault-\u034f');
  const r = f.run();
  assert.equal(r.status, 0, r.error ?? r.stderr);
  const prefix = join(f.cwd, 'vault-').replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  assert.equal(r.stdout.split('\n')[0], `research-vault: 0 entries; 0 stale; "${prefix}\\u034f" [path escaped] (project)`);
});

function reviewerCheckout(t, root, name) {
  const cwd = join(root, name);
  try { mkdirSync(cwd); } catch (e) {
    if (!['EPERM', 'EINVAL', 'EILSEQ'].includes(e.code)) throw e;
    t.skip(`filesystem refused checkout name: ${e.code}`);
    return;
  }
  bindEmptyVault(cwd, 'vault');
  mkdirSync(join(cwd, 'agents'));
  writeFileSync(join(cwd, 'agents', 'claims-reviewer.md'), 'another reviewer\n');
  writeFileSync(join(cwd, 'package.json'), '{"name":"research-vault"}\n');
  const git = spawnSync('git', ['init', '-q'], { cwd, env: testEnv(), stdio: 'ignore', timeout: 20000 });
  assert.equal(git.status, 0, git.error);
  return cwd;
}

test('CLI quotes both reviewer paths containing line feeds on one line', (t) => {
  const f = sessionFixture(t);
  const cwd = reviewerCheckout(t, f.root, 'checkout-\nname');
  if (!cwd) return;
  const plugin = join(f.root, 'plugin-\nname');
  const source = join(dirname(HOOK), '..');
  for (const path of ['schema', 'bin/lib', 'hooks/session-start.mjs', 'hooks/session-start.ts', 'agents/claims-reviewer.md',
    'package.json']) {
    cpSync(join(source, path), join(plugin, path), { recursive: true });
  }
  const r = f.run(cwd, join(plugin, 'hooks', 'session-start.mjs'));
  assert.equal(r.status, 0, r.error ?? r.stderr);
  const root = f.root.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  assert.equal(r.stdout.slice(r.stdout.indexOf('\n') + 1),
    `research-vault: this checkout's claims reviewer differs from the plugin running this session ("${root}/plugin-\\nname" [path escaped]); verdicts recorded with that plugin will not count for this checkout's gate staged. Load this checkout as the plugin (Claude Code: --plugin-dir "${root}/checkout-\\nname" [path escaped]).\n`);
});

test('CLI distinguishes reviewer checkout paths containing a line feed and its literal escape', (t) => {
  const f = sessionFixture(t);
  const withBreak = reviewerCheckout(t, f.root, 'checkout-\nname');
  if (!withBreak) return;
  const withEscape = reviewerCheckout(t, f.root, 'checkout-\\u000aname');
  if (!withEscape) return;
  const notice = (cwd) => {
    const r = f.run(cwd);
    assert.equal(r.status, 0, r.error ?? r.stderr);
    const lines = r.stdout.split('\n');
    assert.equal(lines.pop(), '', r.stdout);
    assert.equal(lines.length, 2, r.stdout);
    return lines[1];
  };
  const plugin = join(dirname(HOOK), '..');
  const checkout = join(f.root, 'checkout-').replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const breakNotice = notice(withBreak);
  const escapeNotice = notice(withEscape);
  assert.equal(breakNotice,
    `research-vault: this checkout's claims reviewer differs from the plugin running this session (${plugin}); verdicts recorded with that plugin will not count for this checkout's gate staged. Load this checkout as the plugin (Claude Code: --plugin-dir "${checkout}\\nname" [path escaped]).`);
  assert.equal(escapeNotice,
    `research-vault: this checkout's claims reviewer differs from the plugin running this session (${plugin}); verdicts recorded with that plugin will not count for this checkout's gate staged. Load this checkout as the plugin (Claude Code: --plugin-dir "${checkout}\\\\u000aname" [path escaped]).`);
  assert.notEqual(breakNotice, escapeNotice);
});

function timedSession(t, { date = '2026-04-01T00:00:00Z' } = {}) {
  const { cwd: folder, env } = sessionFixture(t);
  const cwd = realpathSync(folder);
  const vault = join(cwd, 'vault');
  cpSync(new URL('./fixtures/vault', import.meta.url), vault, { recursive: true });
  writeFileSync(join(cwd, '.research-vault.json'), '{"vault":"vault"}\n');
  const source = join(vault, 'sources', '2026-01-01-a.md');
  writeFileSync(source, readFileSync(source, 'utf8').replace('volatility: slow', 'volatility: fast'));
  const count = join(cwd, 'clock-reads');
  writeFileSync(join(cwd, 'clock.mjs'), `
import { writeFileSync } from 'node:fs';
const NativeDate = Date;
let reads = 0;
globalThis.Date = new Proxy(NativeDate, {
  construct(_target, args) {
    if (args.length) return new NativeDate(...args);
    reads++;
    return new NativeDate(${JSON.stringify(date)});
  },
});
process.on('exit', () => writeFileSync(process.env.RV_SESSIONSTART_CLOCK_COUNT, String(reads)));
`);
  return {
    cwd, vault, count,
    run(input) {
      const { status, stdout, stderr, error } = spawnSync(process.execPath, ['--import', './clock.mjs', HOOK], {
        input, cwd, env: testEnv({ ...env, RV_SESSIONSTART_CLOCK_COUNT: count }), encoding: 'utf8', timeout: 20000,
      });
      assert.ifError(error);
      return { status, stdout, stderr };
    },
  };
}

test('SessionStart reads the clock once in a bound repository', t => {
  const f = timedSession(t);
  const { status, stderr } = f.run(JSON.stringify({ cwd: f.cwd }));
  assert.equal(status, 0, stderr);
  assert.equal(readFileSync(f.count, 'utf8'), '1');
});

test('SessionStart keeps the vault stale cutoff at UTC midnight on the cutoff day', t => {
  const f = timedSession(t, { date: '2026-04-01T12:00:00Z' });
  assert.deepEqual(f.run(JSON.stringify({ cwd: f.cwd })), {
    status: 0,
    stdout: `research-vault: 2 entries; 0 stale; ${f.vault} (project)\n`,
    stderr: '',
  });
});

test('SessionStart stays silent for a null event', t => {
  const f = timedSession(t);
  assert.deepEqual(f.run('null'), { status: 0, stdout: '', stderr: '' });
});

test('SessionStart stays silent for a numeric cwd', t => {
  const f = timedSession(t);
  assert.deepEqual(f.run('{"cwd":23}'), { status: 0, stdout: '', stderr: '' });
});

test('SessionStart prints only the vault summary when package.json is a list', t => {
  const f = timedSession(t);
  mkdirSync(join(f.cwd, 'agents'));
  writeFileSync(join(f.cwd, 'agents', 'claims-reviewer.md'), 'A different claims reviewer.\n');
  writeFileSync(join(f.cwd, 'package.json'), '["research-vault"]\n');
  assert.deepEqual(f.run(JSON.stringify({ cwd: f.cwd })), {
    status: 0, stdout: `research-vault: 2 entries; 0 stale; ${f.vault} (project)\n`, stderr: '',
  });
});
