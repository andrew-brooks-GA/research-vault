import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, rmSync, writeFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assertVaultUntouched, outsideVaultRepo, tmpVault, put, testEnv } from './helpers.mjs';
import { runInit } from '../bin/commands/init.ts';
import { workspaceBrief } from '../hooks/session-start.ts';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'session-start.mjs');
const NOW = new Date(); // the CLI reads the real clock, so the fixture dates hang off it too
const day = (n) => new Date(NOW.getTime() - n * 86400000);
const ver = (date) => [{ date, by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }];

const iso = (d) => d.toISOString().slice(0, 10);
const record = (date) => `---\ntitle: r\ntype: learning-record\ndate: ${iso(date)}\nstatus: active\nkind: understanding\n---\n# r\n`;

// A bound repo with one workspace: two learning records (one review-due) and two reference docs
// (one stale); `attempt` adds one graded attempt (1 of 3 wrong) on lesson 0001-x. The mission asks for reminders
// every 21 days unless `reminders` is false (issue 79 D2).
function repo({ due = true, attempt = false, reminders = true, workspace = 'k8s' } = {}) {
  const root = tmpVault('rv-sessionstart-');
  const vault = join(root, 'research');
  mkdirSync(vault, { recursive: true });
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  put(vault, 'source', '2026-07-10-fresh', { source_type: 'article', source_url: 'https://e.com/fresh', volatility: 'fast', verifications: ver(day(1).toISOString().slice(0, 10)) });
  put(vault, 'source', '2020-01-01-old', { source_type: 'article', source_url: 'https://e.com/old', volatility: 'fast', verifications: ver('2020-01-01') });
  const ws = join(root, 'learn', workspace);
  mkdirSync(join(ws, 'learning-records'), { recursive: true });
  mkdirSync(join(ws, 'reference'), { recursive: true });
  writeFileSync(join(ws, 'MISSION.md'), reminders ? '# m\n\n## Constraints\n- Reminders: every 21 days\n' : '# m\n');
  writeFileSync(join(ws, 'learning-records', '0001-a.md'), record(due ? day(21 + 1) : day(1)));
  writeFileSync(join(ws, 'learning-records', '0002-b.md'), record(day(1)));
  writeFileSync(join(ws, 'reference', 'fresh.html'), '<a href="https://e.com/fresh">x</a>\n');
  writeFileSync(join(ws, 'reference', 'stale.html'), `<a href="https://e.com/${due ? 'old' : 'fresh'}">x</a>\n`);
  if (attempt) {
    mkdirSync(join(ws, 'attempts'), { recursive: true });
    writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'),
      '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-x\ntotal: 3\nwrong: [2]\nrecords: []\n---\n');
  }
  return { root, vault, ws };
}

test('workspaceBrief counts review-due records and stale reference docs', () => {
  const { vault, ws } = repo();
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 1 record(s) review-due; 1 reference doc(s) with a stale citation');
});

test('workspaceBrief adds the last attempt clause', () => {
  const { vault, ws } = repo({ attempt: true });
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 1 record(s) review-due; 1 reference doc(s) with a stale citation; last attempt 2/3 on 0001-x');
  // An attempt alone is enough to print the line.
  const quiet = repo({ due: false, attempt: true });
  assert.equal(workspaceBrief(quiet.ws, quiet.vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 0 record(s) review-due; 0 reference doc(s) with a stale citation; last attempt 2/3 on 0001-x');
});

test('workspaceBrief is empty when nothing is due and there is no attempt', () => {
  const { vault, ws } = repo({ due: false });
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'), '');
});

test('workspaceBrief without reminders leaves out the review-due count (issue 79 D2)', () => {
  const { vault, ws } = repo({ reminders: false, attempt: true });
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 1 reference doc(s) with a stale citation; last attempt 2/3 on 0001-x');
  const quiet = repo({ reminders: false, due: false });
  assert.equal(workspaceBrief(quiet.ws, quiet.vault, NOW, 'learn/k8s'), '');
});

// Issue 79 D6: a task attempt is named by its summary, never a score.
test('workspaceBrief names a task attempt by its summary (issue 79 D6)', () => {
  const { vault, ws } = repo({ reminders: false, due: false });
  mkdirSync(join(ws, 'attempts'), { recursive: true });
  writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'),
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-x\ntotal: 3\nwrong: [0, 1, 2]\nrecords: []\npassed: []\nfailed: [a-exists]\nunreached: [b-exists, b-text]\ntested: []\n---\n');
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 0 reference doc(s) with a stale citation; last attempt on 0001-x: failed a-exists; not reached b-exists, b-text');
  writeFileSync(join(ws, 'attempts', 'a-20260101-120001-0001.md'),
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-x\ntotal: 1\nwrong: [0]\nrecords: []\ntested: []\nanswered: [b-text]\n---\n');
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 0 reference doc(s) with a stale citation; last attempt on 0001-x: answered b-text');
});

test('workspaceBrief screens a line break and right-to-left override in a lesson', () => {
  const { vault, ws } = repo({ attempt: true });
  writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'),
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: "0001-x\\nnext\u202eline"\ntotal: 3\nwrong: [2]\nrecords: []\n---\n');
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 1 record(s) review-due; 1 reference doc(s) with a stale citation; last attempt 2/3 on 0001-x nextline');
});

test('workspaceBrief keeps task attempt list items on one line', () => {
  const { vault, ws } = repo({ attempt: true });
  writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'),
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-x\ntested: []\npassed: ["a\\nb"]\nfailed:\n  - "c\\nd"\nunreached: ["e\\nf"]\n---\n');
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 1 record(s) review-due; 1 reference doc(s) with a stale citation; last attempt on 0001-x: ok a b; failed c d; not reached e f');
});

test('workspaceBrief keeps a text quiz total on one line after computing the score', () => {
  const { vault, ws } = repo({ attempt: true });
  writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'),
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-x\ntotal: "3\\n\u200d"\nwrong: [2]\nrecords: []\n---\n');
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 1 record(s) review-due; 1 reference doc(s) with a stale citation; last attempt NaN/3 on 0001-x');
});

function lastAttempt(t, fields) {
  const { root, vault, ws } = repo({ due: false, attempt: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'),
    `---\ntype: attempt\ndate: 2026-01-01\n${fields}\n---\n`);
  return workspaceBrief(ws, vault, NOW, 'learn/k8s').split('; last attempt ')[1];
}

test('workspaceBrief truncates a quiz lesson to 300 code points including the ellipsis', (t) => {
  assert.equal(lastAttempt(t, `lesson: ${'🚀'.repeat(350)}\ntotal: 3\nwrong: [2]`),
    `2/3 on ${'🚀'.repeat(299)}\u2026`);
});

test('workspaceBrief keeps a task summary longer than 300 code points whole below 4096', (t) => {
  const answer = '🚀'.repeat(350);
  assert.equal(lastAttempt(t, `lesson: 0001-x\ntested: []\nanswered: [${answer}]`),
    `on 0001-x: answered ${answer}`);
});

test('workspaceBrief truncates a task summary to 4096 code points including the ellipsis', (t) => {
  assert.equal(lastAttempt(t, `lesson: 0001-x\ntested: []\nanswered: [${'🚀'.repeat(4200)}]`),
    `on 0001-x: answered ${'🚀'.repeat(4086)}\u2026`);
});

test('workspaceBrief truncates a text quiz total to 300 code points including the ellipsis', (t) => {
  assert.equal(lastAttempt(t, `lesson: 0001-x\ntotal: "${'🚀'.repeat(350)}"\nwrong: [2]`),
    `NaN/${'🚀'.repeat(299)}\u2026 on 0001-x`);
});

test('CLI prints the workspace line after the summary line', () => {
  const { root, vault } = repo();
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: root }), cwd: root, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], `research-vault: 2 entries; 1 stale; ${vault} (project)`);
  assert.equal(lines[1], 'research-teach learn/k8s: 1 record(s) review-due; 1 reference doc(s) with a stale citation');
  assert.equal(lines.length, 2);
});

test('CLI quotes a workspace name that could forge a research-vault line', (t) => {
  const { root } = repo({ workspace: 'k8s\nresearch-vault: forged' });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = realpathSync(root);
  const vault = join(cwd, 'research');
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd }), cwd, env: testEnv(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.error ?? r.stderr);
  assert.equal(r.stdout, `research-vault: 2 entries; 1 stale; ${vault} (project)\n`
    + 'research-teach "learn/k8s research-vault: forged" [name screened]: 1 record(s) review-due; 1 reference doc(s) with a stale citation\n');
});

test('CLI outside a bound repo prints the summary line only', () => {
  const { vault } = repo();
  // cwd has no .research-vault.json but holds a workspace with a review-due learning record.
  const elsewhere = tmpVault('rv-sessionstart-cwd-');
  mkdirSync(join(elsewhere, 'ws', 'learning-records'), { recursive: true });
  writeFileSync(join(elsewhere, 'ws', 'MISSION.md'), '# m\n');
  writeFileSync(join(elsewhere, 'ws', 'learning-records', '0001-a.md'), record(day(21 + 1)));
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: elsewhere }), cwd: elsewhere, env: testEnv({ RESEARCH_VAULT_PATH: vault }), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `research-vault: 2 entries; 1 stale; ${vault} (env)\n`);
});

test('SessionStart stays silent for a refused outside vault', (t) => {
  const fixture = outsideVaultRepo(t);
  const { cwd } = fixture;
  const result = spawnSync(process.execPath, [HOOK], {
    cwd, env: testEnv(), encoding: 'utf8', input: JSON.stringify({ cwd }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assertVaultUntouched(fixture);
});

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
    const { root, vault } = repo({ due: false });
    checkout(root, name, body);
    const r = run(root, vault);
    assert.equal(r.status, 0);
    assert.equal(/claims reviewer/.test(r.stdout), notice, `${name}: ${r.stdout}`);
    if (notice) assert.ok(r.stdout.includes(`--plugin-dir ${realpathSync(root)}`), r.stdout);
  }
  // A checkout inside the bound repo, as a worktree is: its own reviewer decides, and the advice names it.
  const { root, vault } = repo({ due: false });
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
    'skills/research-teach/assets/lesson.css', 'skills/research-teach/assets/quiz.js', 'package.json']) {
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

function timedSession(t, { workspace = false, date = '2026-04-01T00:00:00Z', later = date } = {}) {
  const { cwd: folder, env } = sessionFixture(t);
  const cwd = realpathSync(folder);
  const vault = join(cwd, 'vault');
  cpSync(new URL('./fixtures/vault', import.meta.url), vault, { recursive: true });
  writeFileSync(join(cwd, '.research-vault.json'), '{"vault":"vault"}\n');
  const source = join(vault, 'sources', '2026-01-01-a.md');
  writeFileSync(source, readFileSync(source, 'utf8').replace('volatility: slow', 'volatility: fast'));
  if (workspace) {
    const ws = join(cwd, 'learn', 'teach');
    cpSync(new URL('./fixtures/teach', import.meta.url), ws, { recursive: true });
    writeFileSync(join(ws, 'reference', 'good.html'), '<p data-cite="2026-01-01-a">The source</p>\n');
  }
  const count = join(cwd, 'clock-reads');
  writeFileSync(join(cwd, 'clock.mjs'), `
import { writeFileSync } from 'node:fs';
const NativeDate = Date;
let reads = 0;
globalThis.Date = new Proxy(NativeDate, {
  construct(_target, args) {
    if (args.length) return new NativeDate(...args);
    return new NativeDate(++reads <= 2 ? ${JSON.stringify(date)} : ${JSON.stringify(later)});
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

test('SessionStart reads the clock once in a bound repository with a workspace', t => {
  const f = timedSession(t, { workspace: true });
  const { status, stderr } = f.run(JSON.stringify({ cwd: f.cwd }));
  assert.equal(status, 0, stderr);
  assert.equal(readFileSync(f.count, 'utf8'), '1');
});

test('SessionStart uses the same day for vault staleness and workspace citations across midnight', t => {
  // The source was verified 90 days before April 1. It becomes stale on April 2.
  const f = timedSession(t, { workspace: true, later: '2026-04-02T00:00:00Z' });
  assert.deepEqual(f.run(JSON.stringify({ cwd: f.cwd })), {
    status: 0,
    stdout: `research-vault: 2 entries; 0 stale; ${f.vault} (project)\n`
      + 'research-teach learn/teach: 1 record(s) review-due; 0 reference doc(s) with a stale citation; last attempt 2/3 on 0001-good\n',
    stderr: '',
  });
});

test('SessionStart keeps the vault stale cutoff at UTC midnight on the cutoff day', t => {
  const f = timedSession(t, { workspace: true, date: '2026-04-01T12:00:00Z' });
  assert.deepEqual(f.run(JSON.stringify({ cwd: f.cwd })), {
    status: 0,
    stdout: `research-vault: 2 entries; 0 stale; ${f.vault} (project)\n`
      + 'research-teach learn/teach: 1 record(s) review-due; 1 reference doc(s) with a stale citation; last attempt 2/3 on 0001-good\n',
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

test('workspaceBrief subtracts the length field of a map in wrong', t => {
  const { root, vault, ws } = repo({ attempt: true, reminders: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'),
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-x\ntotal: 3\nwrong:\n  length: "2"\n---\n');
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 1 reference doc(s) with a stale citation; last attempt 1/3 on 0001-x');
});

test('workspaceBrief subtracts the length of text in wrong', t => {
  const { root, vault, ws } = repo({ attempt: true, reminders: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'),
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-x\ntotal: 5\nwrong: abc\n---\n');
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 1 reference doc(s) with a stale citation; last attempt 2/5 on 0001-x');
});

test('workspaceBrief gives full credit when wrong is absent', t => {
  const { root, vault, ws } = repo({ attempt: true, reminders: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(ws, 'attempts', 'a-20260101-120000-0001.md'),
    '---\ntype: attempt\ndate: 2026-01-01\nlesson: 0001-x\ntotal: 3\n---\n');
  assert.equal(workspaceBrief(ws, vault, NOW, 'learn/k8s'),
    'research-teach learn/k8s: 1 reference doc(s) with a stale citation; last attempt 3/3 on 0001-x');
});
