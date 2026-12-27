import { readSync } from 'node:fs';
import { textFlag } from '../lib/args.ts';
import type { parseArgs } from '../lib/args.ts';
import { cancelRun, createRun, ensurePlainRunFolder, RUN_KEY } from '../lib/research-run.ts';
import { LOCK_BUSY } from '../lib/writer-lock.ts';
import { EXIT_ERROR, EXIT_FAIL, EXIT_OK } from '../lib/exit-codes.ts';
import { displayPath } from '../lib/containment.ts';
import { resolveVault } from '../lib/resolve.ts';
import { loadSchema } from '../lib/schema.ts';
import { join } from 'node:path';

const TICKET_BYTES_MAX = 256; // Read one stdin line up to 256 bytes.
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const DIGITS = /^[0-9]+$/;

function yesNo(value: string | undefined, name: string): boolean {
  if (value === 'yes') return true;
  if (value === 'no') return false;
  throw new Error(`--${name} must be yes or no`);
}

function readStepTicket(): string {
  const buffer = Buffer.alloc(TICKET_BYTES_MAX);
  let size = 0;
  while (size < buffer.length && readSync(0, buffer, size, 1, null) && buffer[size] !== LINE_FEED) size++;
  if (buffer[size] === LINE_FEED && size > 0 && buffer[size - 1] === CARRIAGE_RETURN) size--;
  return buffer.toString('utf8', 0, size);
}

async function step(args: ReturnType<typeof parseArgs>, runKey: string | undefined, valid: boolean): Promise<number> {
  try {
    const raw = textFlag(args, 'give-up');
    const giveUp = raw?.split(',').map(value => DIGITS.test(value) ? Number(value) : NaN);
    const flag = textFlag(args, 'vault');
    let warning: string | undefined;
    const lockWarning = (line: string) => { warning ??= line; };
    const { runResearchStep } = await import('../lib/research-step.ts');
    const answer = runKey === undefined || !valid ? { refusal: 'bad-arguments' }
      : await runResearchStep(readStepTicket(), giveUp, { lockWarning, expectedRunKey: runKey, ...(flag !== undefined ? { flag } : {}) });
    if (warning) process.stderr.write(warning + '\n');
    if ('refusal' in answer) {
      process.stdout.write(`refused: ${answer.refusal}\n`);
      return EXIT_ERROR;
    }
    process.stdout.write(JSON.stringify(answer) + '\n');
    return answer.status === 'complete' ? EXIT_OK : EXIT_FAIL;
  } catch {
    process.stderr.write('internal error\n');
    return EXIT_ERROR;
  }
}

function researchValues() {
  const { domain, authority_tier: authorityTier, authority_basis: authorityBasis } =
    loadSchema(join(import.meta.dirname, '..', '..')).taxonomy;
  return { domain, authorityTier, authorityBasis };
}

async function resume(runKey: string | undefined, valid: boolean, flag: string | undefined): Promise<number> {
  if (!valid || runKey === undefined || !RUN_KEY.test(runKey)) {
    process.stdout.write('refused: bad-arguments\n');
    return EXIT_ERROR;
  }
  try {
    const { resumeResearch } = await import('../lib/research-resume.ts');
    const values = researchValues();
    const answer = await resumeResearch(runKey, flag === undefined ? {} : { flag });
    if (answer.refusal !== undefined) {
      process.stdout.write(`refused: ${answer.refusal}\n`);
      return EXIT_ERROR;
    }
    process.stdout.write(JSON.stringify({ ...answer, values }) + '\n');
    return EXIT_OK;
  } catch {
    process.stderr.write('internal error\n');
    return EXIT_ERROR;
  }
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const [, action, runKey, ...extra] = args._;
  const question = textFlag(args, 'question');
  const slots = textFlag(args, 'slots');
  const storeText = textFlag(args, 'store-text');
  const liveCheck = textFlag(args, 'live-check');
  const giveUp = textFlag(args, 'give-up');
  // --unless-verdict belongs to `cancel` alone: with any other action it is a bad argument, as an unknown option is.
  const unlessVerdict = args['unless-verdict'] === true;
  const withoutStartFlags = question === undefined && slots === undefined && storeText === undefined && liveCheck === undefined
    && (action === 'cancel' || !unlessVerdict);
  if (action === 'resume') return resume(runKey, !extra.length && withoutStartFlags && giveUp === undefined && args.vault !== '',
    textFlag(args, 'vault'));
  if (action === 'report') {
    if (runKey === undefined || extra.length || !withoutStartFlags || giveUp !== undefined || args.vault === '') {
      process.stdout.write('refused: bad-arguments\n');
      return EXIT_ERROR;
    }
    try {
      const { researchReport } = await import('../lib/research-step.ts');
      const flag = textFlag(args, 'vault');
      const answer = researchReport(runKey, flag === undefined ? {} : { flag });
      if (answer.refusal !== undefined) {
        process.stdout.write(`refused: ${answer.refusal}\n`);
        return EXIT_ERROR;
      }
      process.stdout.write(JSON.stringify(answer) + '\n');
      return EXIT_OK;
    } catch {
      process.stderr.write('internal error\n');
      return EXIT_ERROR;
    }
  }
  if (action === 'step') return step(args, runKey, !extra.length && withoutStartFlags);
  if (action === 'recover') {
    // One line of codes, counts and ids, or one fixed refusal; nothing else on either stream, and no vault is
    // touched for arguments that are not exactly a run key and an optional vault.
    if (runKey === undefined || extra.length || !withoutStartFlags || giveUp !== undefined || args.vault === '') {
      process.stdout.write('refused: bad-arguments\n');
      return EXIT_ERROR;
    }
    try {
      const { recoverPublication } = await import('../lib/research-publication.ts');
      const flag = textFlag(args, 'vault');
      process.stdout.write(JSON.stringify(await recoverPublication(runKey, flag === undefined ? {} : { flag })) + '\n');
      return EXIT_OK;
    } catch {
      process.stderr.write('internal error\n');
      return EXIT_ERROR;
    }
  }
  if (action === 'withheld') {
    // For a person at a terminal: with any other standard output, one fixed line and no text of an entry.
    if (runKey === undefined || extra.length || !withoutStartFlags || giveUp !== undefined || args.vault === '') {
      process.stdout.write('refused: bad-arguments\n');
      return EXIT_ERROR;
    }
    try {
      const { withheldText } = await import('../lib/research-withheld.ts');
      const flag = textFlag(args, 'vault');
      const answer = withheldText(runKey, { isTTY: process.stdout.isTTY, ...(flag === undefined ? {} : { flag }) });
      process.stdout.write('refusal' in answer ? `refused: ${answer.refusal}\n` : answer.text);
      return 'refusal' in answer ? EXIT_ERROR : EXIT_OK;
    } catch {
      process.stderr.write('internal error\n');
      return EXIT_ERROR;
    }
  }
  if (giveUp !== undefined) throw new Error('unknown option --give-up');
  if (unlessVerdict && action !== 'cancel') throw new Error('unknown option --unless-verdict');
  if (action === 'start' && runKey === undefined) {
    if (question === undefined) throw new Error('--question is required');
    if (slots === undefined || !DIGITS.test(slots)) throw new Error('--slots must be an integer from 1 to 8');
    const choices = { question, slots: Number(slots), storeText: yesNo(storeText, 'store-text'), liveCheck: yesNo(liveCheck, 'live-check') };
    const { path: vault } = resolveVault({ flag: args.vault });
    const values = researchValues();
    process.stdout.write(JSON.stringify({ ...createRun(vault, choices), values }) + '\n');
  } else if (action === 'cancel' && runKey !== undefined && !extra.length
    && withoutStartFlags) {
    const { path: vault } = resolveVault({ flag: args.vault });
    // With --unless-verdict no marker is made when a verdict is stored, and the command says so.
    let kept;
    try { kept = await cancelRun(vault, runKey, {}, { unlessVerdict }); }
    catch (error) {
      if (error !== LOCK_BUSY) throw error;
      process.stdout.write('refused: lock-busy\n');
      return EXIT_ERROR;
    }
    if (kept) process.stdout.write(kept + '\n');
  } else if (action === 'folder' && runKey !== undefined && !extra.length && withoutStartFlags) {
    const { path: vault } = resolveVault({ flag: args.vault });
    process.stdout.write(displayPath(ensurePlainRunFolder(vault, runKey)) + '\n');
  } else {
    throw new Error('usage: research-vault research start --question <text> --slots <n> --store-text <yes|no> --live-check <yes|no> [--vault <path>] | research cancel <run key> [--unless-verdict] [--vault <path>] | research recover <run key> [--vault <path>] | research resume <run key> [--vault <path>] | research withheld <run key> [--vault <path>] | research folder <run key> [--vault <path>] | research step <run key> [--give-up <n>[,<n>...]] [--vault <path>] | research report <run key> [--vault <path>]');
  }
  return EXIT_OK;
}
