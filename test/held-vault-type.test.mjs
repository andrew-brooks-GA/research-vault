import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { guardType } from './guard-type-helper.mjs';
import { REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';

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

test('the type check refuses to hold a vault that is a plain string', { timeout: 30000 }, async t => {
  const scratch = realpathSync(tmpVault('rv-held-vault-type-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const file = join(scratch, 'plain-string.mts');
  const writer = join(REPO_ROOT, 'bin/lib/writer-lock.ts').replaceAll('\\', '/');
  writeFileSync(file, `import { tryWriterLock } from ${JSON.stringify(writer)};
tryWriterLock('plain string', 'test-operation', new Date());
`);
  const project = join(REPO_ROOT, 'tooling');
  const compiler = spawn(process.execPath, [
    join(project, 'node_modules/typescript/bin/tsc'),
    '--ignoreConfig', '--noEmit', '--skipLibCheck', '--strict', '--target', 'esnext', '--module', 'nodenext',
    '--allowImportingTsExtensions', '--allowJs', '--types', 'node', '--typeRoots', join(project, 'node_modules/@types'), file,
  ], { env: testEnv(), timeout: 20000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (compiler.exitCode === null && compiler.signalCode === null) compiler.kill('SIGKILL'); });
  let output = '';
  compiler.stdout.setEncoding('utf8').on('data', data => { output += data; });
  compiler.stderr.setEncoding('utf8').on('data', data => { output += data; });
  const status = await new Promise((resolve, reject) => {
    compiler.once('error', reject);
    compiler.once('close', resolve);
  });
  assert.equal(status, 1, output);
  assert.match(output, /plain-string\.mts\(2,15\): error TS2345: Argument of type 'string' is not assignable to parameter of type 'VaultRoot'/);
});
