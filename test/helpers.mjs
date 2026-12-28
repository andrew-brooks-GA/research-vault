// Shared temp-vault builder for graph tests: hand-writes lint-shaped entries by id.
import assert from 'node:assert/strict';
import fs, { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeEntry, TYPE_FOLDER } from '../bin/lib/fsutil.ts';
import { lintAndCompare, lintAndRebuild } from '../bin/lib/lintrules.ts';
import { loadSchema, fieldOrder } from '../bin/lib/schema.ts';
import { commandOptionTables, commandRegistry } from '../bin/command-registry.ts';
import { LEDGER_FILENAME, reviewerHash } from '../bin/lib/gate-ledger.ts';
import { parseArgs as parseCommandArgs } from '../bin/lib/args.ts';

const optionTables = commandOptionTables(commandRegistry);
export const parseArgs = (argv) => parseCommandArgs(argv, optionTables);

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const schema = loadSchema(REPO_ROOT);

export const testHome = mkdtempSync(join(tmpdir(), 'rv-test-env-'));
process.once('exit', () => {
  try { rmSync(testHome, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
});

const gitConfig = join(testHome, 'gitconfig');
writeFileSync(gitConfig, '');
const isolatedEnv = { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1' };
for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
  const dir = join(testHome, key);
  mkdirSync(dir);
  isolatedEnv[key] = dir;
}

const windows = process.platform === 'win32';
const envKey = (key) => windows ? key.toUpperCase() : key;
const inheritedEnv = ['PATH', 'PATHEXT', 'SystemRoot', 'windir', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL', 'USER', 'LOGNAME'].map(envKey);

export function testEnv(overrides = {}) {
  const inherited = new Set(inheritedEnv);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (inherited.delete(envKey(key))) env[key] = value;
  }
  Object.assign(env, isolatedEnv);
  const cache = process.env.NODE_COMPILE_CACHE;
  const overridesCacheDisable = Object.keys(overrides).some((key) => envKey(key) === 'NODE_DISABLE_COMPILE_CACHE');
  if (cache && !overridesCacheDisable) env.NODE_COMPILE_CACHE = cache;
  else env.NODE_DISABLE_COMPILE_CACHE = '1';
  for (const [key, value] of Object.entries(overrides)) {
    const target = windows ? Object.keys(env).find((k) => envKey(k) === envKey(key)) ?? key : key;
    if (value === undefined) delete env[target];
    else env[target] = value;
  }
  return env;
}

// POSIX cksum starts at zero and folds in the byte count, least significant byte first.
const crcTable = Array.from({ length: 256 }, (_, byte) => {
  let crc = byte << 24;
  for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
  return crc;
});

export function posixCksum(path) {
  const bytes = Buffer.from(path);
  let crc = 0;
  for (const byte of bytes) crc = (crc << 8) ^ crcTable[(crc >>> 24) ^ byte];
  for (let length = bytes.length; length > 0; length >>>= 8) {
    crc = (crc << 8) ^ crcTable[(crc >>> 24) ^ (length & 0xff)];
  }
  return ~crc >>> 0;
}

// Give a CPU-bound test a deadline even while the code under test is synchronous.
export async function inTestWorker(t, work, workerData) {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    (${work.toString()})(workerData).then(result => parentPort.postMessage(result));
  `, { eval: true, workerData });
  try {
    const [result] = await once(worker, 'message', { signal: t.signal });
    return result;
  } finally {
    await worker.terminate();
  }
}

export function tmpVault(prefix = 'rv-graph-') { return mkdtempSync(join(tmpdir(), prefix)); }

export function editStored(vault, edit) {
  const manifestPath = join(vault, '.vault-manifest.json');
  const stampPath = join(vault, '_index', 'manifest-stamp.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  edit(manifest);
  const text = JSON.stringify(manifest, null, 2);
  const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
  stamp.manifest = 'sha256:' + createHash('sha256').update(text).digest('hex');
  writeFileSync(manifestPath, text);
  writeFileSync(stampPath, JSON.stringify(stamp));
}

export function holdFacts(t, facts) {
  const stat = fs.statSync;
  fs.statSync = (path, ...options) => {
    if (typeof path === 'string' && path.endsWith('.md') && options[0]?.bigint === true) {
      const held = typeof facts === 'function' ? facts(path) : facts;
      if (held) return { ...held };
    }
    return stat(path, ...options);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.statSync = stat;
    syncBuiltinESMExports();
  });
}

export function lintAndReport(vault, { check = false, ...options } = {}) {
  return check ? lintAndCompare(vault, options) : lintAndRebuild(vault, options);
}

export function vaultSnapshot(vault) {
  return Object.fromEntries(readdirSync(vault, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isDirectory() ? null : readFileSync(path)];
  }));
}

// Node arguments that log and refuse a process's outbound calls through net.Socket.prototype.connect (which http,
// https, tls and fetch go through), dns.lookup, dns.promises.lookup and global fetch: a module loaded first writes
// `loaded` to the log file, then each such call writes its name there and throws. It patches nothing else, so it does
// not see dns.Resolver (or dns.resolve*) or dgram (UDP). A test passes the log path in RV_TEST_NET_LOG and expects
// the log to hold `loaded` alone.
const NO_NETWORK = `import net from 'node:net'; import dns from 'node:dns'; import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const log = process.env.RV_TEST_NET_LOG;
appendFileSync(log, 'loaded\\n');
const record = (what) => { appendFileSync(log, what + '\\n'); throw new Error('network blocked by the test: ' + what); };
net.Socket.prototype.connect = function () { record('connect'); };
dns.lookup = () => record('dns.lookup');
dns.promises.lookup = async () => record('dns.promises.lookup');
globalThis.fetch = async () => record('fetch');
syncBuiltinESMExports();`;
export const noNetworkArgs = ['--import', `data:text/javascript,${encodeURIComponent(NO_NETWORK)}`];

export async function watchFs(t, methods, ask, promiseMethods = []) {
  const access = [];
  const watches = [...methods.map(method => [fs, method]), ...promiseMethods.map(method => [fs.promises, method])];
  const mocks = watches.map(([api, method]) => {
    const original = api[method];
    return t.mock.method(api, method, (...args) => {
      access.push([api === fs ? method : 'promises.' + method, ...args]);
      return original(...args);
    });
  });
  syncBuiltinESMExports();
  try { await ask(); }
  finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
  return access;
}

export async function watchFileOpens(t, ask) {
  const methods = ['open', 'readFile', 'writeFile', 'appendFile', 'truncate', 'copyFile', 'cp'];
  const access = await watchFs(t, [...methods, ...methods.map(method => method + 'Sync'),
    'openAsBlob', 'createReadStream', 'createWriteStream'], ask, methods);
  return access.flatMap(([method, first, second]) => {
    const pair = /(?:copyFile|cp)(?:Sync)?$/.test(method);
    return (pair ? [first, second] : [first]).flatMap(path => {
      if (path instanceof URL) path = fileURLToPath(path);
      if (Buffer.isBuffer(path)) path = path.toString();
      // File descriptors have already gone through an open. They do not open another path.
      return typeof path === 'string' ? [[method, path, pair ? undefined : second]] : [];
    });
  });
}

export function put(dir, type, id, extra = {}, body = `# ${id}\n`) {
  const folder = TYPE_FOLDER[type];
  const date = id.slice(0, 10);
  const data = {
    title: id, type, created: date, domain: ['software-engineering'],
    stage: schema.taxonomy.stage_by_folder[folder].default, topics: [], status: 'active',
    related: [], volatility: 'slow',
    verifications: [{ date, by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }],
    ...extra,
  };
  for (const k of Object.keys(data)) if (data[k] === undefined) delete data[k]; // `x: undefined` drops a default
  mkdirSync(join(dir, folder), { recursive: true });
  writeEntry(join(dir, folder, `${id}.md`), data, body, fieldOrder(schema, type));
  return id;
}

export function outsideVaultRepo(t) {
  const temp = tmpVault('rv-outside-vault-');
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cwd = join(temp, 'repo');
  const vault = join(temp, 'vault');
  mkdirSync(cwd);
  const binding = join(cwd, '.research-vault.json');
  writeFileSync(binding, JSON.stringify({ vault, gates: { globs: ['draft.md'] } }));
  const title = 'Outside vault fixture';
  const id = put(vault, 'note', '2026-01-01-outside-fixture', { title, sources: [], confidence: 'medium' });
  const entry = join(vault, 'notes', `${id}.md`);
  // Keep the frontmatter readable before the fix and give the body CRLF line endings.
  const bytes = Buffer.from(readFileSync(entry, 'utf8')
    .replace(/^title: .+$/m, '$& # fixture comment')
    .replace(/(^# .*)\n$/m, '$1\r\n\r\nFixture body.\r\n'));
  writeFileSync(entry, bytes);
  const draft = join(cwd, 'draft.md');
  writeFileSync(draft, `See ${id}.\n`);
  return { cwd, vault, binding, id, title, entry, bytes, draft };
}

export function assertVaultUntouched({ vault, entry, bytes }) {
  assert.deepEqual(readFileSync(entry), bytes);
  assert.equal(existsSync(join(vault, '.vault-manifest.json')), false);
  assert.equal(existsSync(join(vault, '_index')), false);
}

const ver = (date) => [{ date, by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }];
const LONG = 'The fixture function reads an integer and prints a value. '.repeat(5);

// Claims-gate fixture vault: the ids the gate fixtures
// cite, a snippet for `gate evidence --extra`, and one stale note. Returns the temp path.
export function fixtureVault(dir = tmpVault('rv-gate-vault-')) {
  put(dir, 'source', '2026-01-01-fx-doc', { source_type: 'article', source_url: 'https://example.org/fx' },
    `# 2026-01-01-fx-doc\n\n${LONG}\n`);
  put(dir, 'source', '2026-01-01-fx-doc-nobody', { source_type: 'article', source_url: 'https://example.org/nobody' });
  put(dir, 'snippet', '2026-01-01-fx-snippet', { language: 'js', tested: true, source_id: '2026-01-01-fx-doc' },
    '# 2026-01-01-fx-snippet\n\n```js\nexport function fx(n) { return n * 6; }\n```\n');
  put(dir, 'experiment', '2026-01-01-fx-experiment',
    { provider: 'local', model_id: 'none', date_run: '2026-01-01', task: 'run fx with input 7', outcome: 'success' },
    `# 2026-01-01-fx-experiment\n\nRan it with 7; it printed 42.\n`);
  put(dir, 'note', '2026-01-01-old', { sources: [], confidence: 'medium', volatility: 'fast', verifications: ver('2020-01-01') },
    `# 2026-01-01-old\n\n${LONG}\n`);
  put(dir, 'source', '2026-01-01-fx-gone', { source_type: 'article', source_url: 'https://example.org/gone', status: 'superseded', superseded_by: '2026-01-01-fx-doc' });
  return dir;
}

// Spec 15 fixture repo: the fixture vault at research/ (relative, inside the repo), a doc under
// references.globs, two .lua files with a bare id and a pinned id, and a versions file. With
// `code`, the binding carries the code block; without it, the same files and no block.
export const LUA_A = 'local _, ns = ...\n\n-- per 2026-01-01-fx-doc\nlocal function f()\n  return 1\nend\n';
export const LUA_B = '-- per 2026-01-01-fx-missing@dep=1.2.3\nfunction ns.g()\n  return 2\nend\n';
export function codeRepo({ code = true } = {}) {
  const root = tmpVault('rv-code-');
  const vault = join(root, 'research');
  fixtureVault(vault);
  const cfg = { vault: 'research', references: { globs: ['docs/*.md'] } };
  if (code) cfg.code = { globs: ['src/**/*.lua'], languages: {}, versions: { dep: { file: 'deps.txt', pattern: '^dep (\\S+)' } } };
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify(cfg) + '\n');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'src', 'a.lua'), LUA_A);
  writeFileSync(join(root, 'src', 'b.lua'), LUA_B);
  writeFileSync(join(root, 'docs', 'd.md'), 'See 2026-01-01-fx-doc.\n');
  writeFileSync(join(root, 'deps.txt'), '# deps\ndep 1.2.3\n');
  return { root, vault, cfg };
}

export function captureCommandOutput(t) {
  const output = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr']) {
    const write = process[stream].write.bind(process[stream]);
    t.mock.method(process[stream], 'write', (chunk, ...args) => {
      if (typeof chunk !== 'string') return write(chunk, ...args);
      output[stream] += chunk;
      return true;
    });
  }
  return output;
}

// Seed an approval for tests of a ledger reader. Recorder tests use the public command.
export function claimsFixture(gate, root, file, verdict, { note, now = new Date(), reviewer = reviewerHash(), run, fields } = {}) {
  const { sha256, units } = gate.draftState(root, file);
  const row = { format: 2, ts: now.toISOString(), event: 'claims', file: gate.ledgerKey(root, file), sha256, verdict, units,
    ...(verdict !== 'FAIL-as-sent' && { covers: Object.keys(units) }),
    ...(reviewer && { reviewer }), ...(note !== undefined && { note }), ...(run && { run }), ...fields };
  appendFileSync(join(root, LEDGER_FILENAME), JSON.stringify(row) + '\n');
  return row;
}

export function gateReplyText({ reviewHash, units }, answers = {}, reject = false) {
  return JSON.stringify({
    round: 'r-' + reviewHash.slice(0, 12),
    units: units.filter(unit => unit.handle).flatMap(unit => {
      if (Object.hasOwn(answers, unit.unit)) {
        const answer = answers[unit.unit];
        return answer === null ? [] : [{ unit: unit.handle, ...answer }];
      }
      const claims = (unit.verify ?? []).map(({ id, key, version }) => ({
        claim: 'Verification fixture', pin: `${id}@${key}=${version}`, verdict: 'supported', evidence: [{ id, quote: '' }],
      }));
      if (reject) claims.push({ claim: 'A fixture claim', verdict: 'unsupported', evidence: [], fix: 'Supply evidence.' });
      return [{ unit: unit.handle, result: reject && unit.basis === 'none' ? 'needs-evidence' : claims.length ? 'reviewed' : 'no-claims', claims }];
    }),
    outside: [],
  });
}

export function submitGateReply(call, file, { expect, changed = true, reject = false, extra = [], acknowledge = true } = {}) {
  const list = call('evidence', file, ...(changed ? ['--changed'] : []), '--json', ...extra);
  if (list.code !== 0) return list;
  const evidence = JSON.parse(list.out);
  const scratch = tmpVault('rv-gate-reply-');
  const reply = join(scratch, 'reply.json');
  try {
    writeFileSync(reply, gateReplyText(evidence, {}, reject));
    return call('record', file, '--reply', reply, '--expect', expect ?? evidence.reviewHash,
      ...(acknowledge ? ['--ack-scripts'] : []), ...extra);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function reopenClaimsFixture(gate, root, file, unit) {
  const { units } = gate.draftState(root, file);
  assert.ok(units[unit], `fixture draft has unit ${unit}`);
  return claimsFixture(gate, root, file, 'FAIL-as-sent', {
    fields: {
      format: 2, asked: [unit],
      judged: { [unit]: { state: 'failing', hash: units[unit], entries: [], uncovered: [], pins: [] } },
      findings: [{ id: 'F-01234567', unit, verdict: 'unsupported', claim: 'Fixture finding.', fix: 'Narrow.' }],
    },
  });
}
