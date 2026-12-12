// A reader that closes the pipe early (`teach lint . | head -1`) must not crash the CLI with an unhandled EPIPE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureVault, testEnv } from './helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'research-vault.mjs');

test('the CLI ends quietly when its standard output is closed before it writes', async () => {
  const child = spawn(process.execPath, [BIN, 'teach', 'lint', join(ROOT, 'test', 'fixtures', 'teach-task')], { cwd: ROOT, env: testEnv({ RESEARCH_VAULT_PATH: fixtureVault() }), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.destroy();
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.ok(!/EPIPE|Unhandled 'error' event/.test(err), `stderr holds a crash: ${err.slice(0, 300)}`);
  assert.notEqual(code, null);
});
