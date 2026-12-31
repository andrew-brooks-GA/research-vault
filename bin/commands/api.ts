import { readFileSync } from 'node:fs';
import { runVaultOperation, VAULT_INTERFACE_VERSION } from '../lib/vault-interface.ts';
import { EXIT_ERROR, EXIT_FAIL, EXIT_OK } from '../lib/exit-codes.ts';
import { parseJson } from '../lib/unknowns.ts';
import type { ParsedArgs } from '../lib/args.ts';

export async function run(args: ParsedArgs): Promise<number> {
  const [, version, operation, extra] = args._;
  let input: unknown;
  if (version === VAULT_INTERFACE_VERSION && operation !== undefined && extra === undefined) {
    try { input = parseJson(readFileSync(0, 'utf8')); }
    catch { /* The interface reports a missing or malformed JSON object. */ }
  }
  const answer = await runVaultOperation(extra === undefined ? version : undefined, operation, input, { flag: args.vault });
  process.stdout.write(JSON.stringify(answer) + '\n');
  if ('result' in answer) return EXIT_OK;
  return answer.error.code === 'internal' || answer.error.code === 'invalid-input' ? EXIT_ERROR : EXIT_FAIL;
}
