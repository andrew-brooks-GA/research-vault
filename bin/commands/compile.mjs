import { buildManifest } from '../lib/manifest.ts';
import { compileVault, rootIndex } from '../lib/indexview.ts';
import { resolveVault } from '../lib/resolve.ts';

export { compileVault };

export async function run(args) {
  const now = new Date();
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  if (args.stdout) { process.stdout.write(rootIndex(buildManifest(vaultPath, now))); return 0; }
  const r = compileVault(vaultPath, now);
  process.stdout.write(`compiled index for ${r.entries} entries → _index/\n`);
  return 0;
}
