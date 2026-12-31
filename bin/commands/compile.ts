import { buildManifest } from '../lib/manifest.ts';
import { compileVault, rootIndex } from '../lib/indexview.ts';
import { assertVaultFolder, resolveVault } from '../lib/resolve.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK } from '../lib/exit-codes.ts';

export { compileVault };

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  assertVaultFolder(vaultPath);
  if (args.stdout) { process.stdout.write(rootIndex(buildManifest(vaultPath, now))); return EXIT_OK; }
  const compilation = compileVault(vaultPath, now);
  process.stdout.write(`compiled index for ${compilation.entries} entries → _index/\n`);
  return EXIT_OK;
}
