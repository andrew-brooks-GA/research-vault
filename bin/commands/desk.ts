import { textFlag } from '../lib/args.ts';
import type { parseArgs } from '../lib/args.ts';
import { cancelRun, createProbeRun } from '../lib/desk.ts';
import { EXIT_OK } from '../lib/exit-codes.ts';
import { resolveVault } from '../lib/resolve.ts';

const DEFAULT_MINUTES = 30;
const MINUTES = /^[0-9]+$/;

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const [, action, runKey, ...extra] = args._;
  const minutes = textFlag(args, 'minutes');
  if (action === 'probe-run' && runKey === undefined) {
    if (minutes !== undefined && !MINUTES.test(minutes)) throw new Error('--minutes must be an integer from 1 to 120');
    const { path: vault } = resolveVault({ flag: args.vault });
    const result = createProbeRun(vault, minutes === undefined ? DEFAULT_MINUTES : Number(minutes));
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (action === 'cancel' && runKey !== undefined && !extra.length && minutes === undefined) {
    const { path: vault } = resolveVault({ flag: args.vault });
    cancelRun(vault, runKey);
  } else {
    throw new Error('usage: research-vault desk probe-run [--vault <path>] [--minutes <n>] | desk cancel <run key> [--vault <path>]');
  }
  return EXIT_OK;
}
