import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noNetworkArgs, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
const endpoint = 'http://127.0.0.1:1/v1/embeddings';

for (const [command, args] of [
  ['compile', ['compile']],
  ['compile --stdout', ['compile', '--stdout']],
  ['obsidian', ['obsidian']],
  ['lint', ['lint']],
  ['manifest --rebuild', ['manifest', '--rebuild']],
  ['capture', ['capture', '--type', 'source', '--title', 'Test source', '--url', 'https://example.test/source']],
  ['capture --batch URL list', ['capture', '--batch', 'urls.txt']],
  ['embed', ['embed', '--ack-data-egress']],
  ['search', ['search', 'foo']],
  ['search --semantic', ['search', '--semantic', 'foo', '--ack-data-egress']],
]) {
  test(`missing vault: ${command} refuses without creating a folder or sending a request`, t => {
    const cwd = tmpVault('rv-missing-vault-');
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const vault = join(cwd, 'missing');
    const log = join(cwd, 'network.log');
    writeFileSync(log, '');
    writeFileSync(join(cwd, '.research-vault.json'), JSON.stringify({ vault: 'missing', embedding: { url: endpoint } }));
    writeFileSync(join(cwd, 'urls.txt'), 'https://127.0.0.1:1/source\n');
    const before = vaultSnapshot(cwd);
    const result = spawnSync(process.execPath, [...noNetworkArgs, cli, ...args, '--vault', vault], {
      cwd, encoding: 'utf8', timeout: 20000,
      env: testEnv({ RESEARCH_VAULT_ALLOW_NETWORK: '1', RESEARCH_VAULT_EMBED_URL: endpoint, RV_TEST_NET_LOG: log }),
    });
    assert.ifError(result.error);
    assert.equal(readFileSync(log, 'utf8'), 'loaded\n');
    before[log] = Buffer.from('loaded\n');
    assert.deepEqual(vaultSnapshot(cwd), before);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, `error: no vault folder at ${vault}; research-vault init creates one\n`);
  });
}
