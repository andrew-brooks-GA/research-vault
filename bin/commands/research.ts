import { textFlag } from '../lib/args.ts';
import type { parseArgs } from '../lib/args.ts';
import { cancelRun, createRun } from '../lib/research-run.ts';
import { EXIT_OK } from '../lib/exit-codes.ts';
import { resolveVault } from '../lib/resolve.ts';

const DIGITS = /^[0-9]+$/;

function yesNo(value: string | undefined, name: string): boolean {
  if (value === 'yes') return true;
  if (value === 'no') return false;
  throw new Error(`--${name} must be yes or no`);
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const [, action, runKey, ...extra] = args._;
  const question = textFlag(args, 'question');
  const slots = textFlag(args, 'slots');
  const storeText = textFlag(args, 'store-text');
  const liveCheck = textFlag(args, 'live-check');
  if (action === 'start' && runKey === undefined) {
    if (question === undefined) throw new Error('--question is required');
    if (slots === undefined || !DIGITS.test(slots)) throw new Error('--slots must be an integer from 1 to 8');
    const choices = { question, slots: Number(slots), storeText: yesNo(storeText, 'store-text'), liveCheck: yesNo(liveCheck, 'live-check') };
    const { path: vault } = resolveVault({ flag: args.vault });
    process.stdout.write(JSON.stringify(createRun(vault, choices)) + '\n');
  } else if (action === 'cancel' && runKey !== undefined && !extra.length
    && question === undefined && slots === undefined && storeText === undefined && liveCheck === undefined) {
    const { path: vault } = resolveVault({ flag: args.vault });
    cancelRun(vault, runKey);
  } else {
    throw new Error('usage: research-vault research start --question <text> --slots <n> --store-text <yes|no> --live-check <yes|no> [--vault <path>] | research cancel <run key> [--vault <path>]');
  }
  return EXIT_OK;
}
