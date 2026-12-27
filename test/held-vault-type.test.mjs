import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { guardType } from './guard-type-helper.mjs';
import { REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

// Source-scan guard: the writer lock owns the only written HeldVault predicate.
// The shared guard also checks aliases, renames, assertions and the written brand.
guardType({
  ownerFile: 'bin/lib/writer-lock.ts',
  ownerName: 'writer lock',
  typeName: 'HeldVault',
  watchedTypes: /(?<![\w$])HeldVault(?![\w$])/,
  brand: 'heldVaultBrand',
  privatePredicate: 'holdsLock',
  predicateSignature: /\bfunction\s+holdsLock\s*\([^)]*\)\s*:\s*path\s+is\s+HeldVault\b/,
}, []);

const TYPE_CHECK_TIMEOUT_MS = 30000;
const COMPILER_TIMEOUT_MS = 20000;

function modulePath(path) {
  return JSON.stringify(join(REPO_ROOT, path).replaceAll('\\', '/'));
}

async function typeCheck(t, file) {
  const project = join(REPO_ROOT, 'tooling');
  const compiler = spawn(process.execPath, [
    join(project, 'node_modules/typescript/bin/tsc'),
    '--ignoreConfig', '--noEmit', '--skipLibCheck', '--strict', '--target', 'esnext', '--lib', 'es2024', '--module', 'nodenext',
    '--allowImportingTsExtensions', '--allowJs', '--types', 'node', '--typeRoots', join(project, 'node_modules/@types'), file,
  ], { env: testEnv(), timeout: COMPILER_TIMEOUT_MS, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (compiler.exitCode === null && compiler.signalCode === null) compiler.kill('SIGKILL'); });
  let output = '';
  compiler.stdout.setEncoding('utf8').on('data', data => { output += data; });
  compiler.stderr.setEncoding('utf8').on('data', data => { output += data; });
  const status = await new Promise((resolve, reject) => {
    compiler.once('error', reject);
    compiler.once('close', resolve);
  });
  return { status, output };
}

function scratchFile(t, name, source) {
  const scratch = realpathSync(tmpVault('rv-held-vault-type-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const file = join(scratch, name);
  writeFileSync(file, source);
  return file;
}

test('the type check refuses to hold a vault that is a plain string', { timeout: TYPE_CHECK_TIMEOUT_MS }, async t => {
  const file = scratchFile(t, 'plain-string.mts', `import { tryWriterLock } from ${modulePath('bin/lib/writer-lock.ts')};
tryWriterLock('plain string', 'test-operation', new Date());
`);
  const { status, output } = await typeCheck(t, file);
  assert.equal(status, 1, output);
  assert.match(output, /plain-string\.mts\(2,15\): error TS2345: Argument of type 'string' is not assignable to parameter of type 'VaultRoot'/);
});

test('the type check refuses a manifest write with a vault that is not held', { timeout: TYPE_CHECK_TIMEOUT_MS }, async t => {
  const file = scratchFile(t, 'unheld-vault.mts', `import { writeManifest } from ${modulePath('bin/lib/manifest.ts')};
import type { VaultRoot } from ${modulePath('bin/lib/resolve.ts')};
function write(vault: VaultRoot) {
  writeManifest(vault);
}
`);
  const scratch = dirname(file);
  const before = vaultSnapshot(scratch);
  const { status, output } = await typeCheck(t, file);
  assert.deepEqual(vaultSnapshot(scratch), before);
  assert.equal(status, 1, output);
  assert.match(output, /unheld-vault\.mts\(4,17\): error TS2345: Argument of type 'VaultRoot' is not assignable to parameter of type 'HeldVault'/);
});
