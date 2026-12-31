import { manageCodex, PACKAGE_ROOT } from '../lib/host-install.ts';
import { resolveVault } from '../lib/resolve.ts';
import { join } from 'node:path';
import { CODEX_REVIEW_ROLE, REVIEW_TIMEOUT_MAX_MINUTES, UNUSABLE_CLAIMS_REPLY, runCodexReview } from '../lib/codex-review.ts';
import { PASS } from '../lib/gate-contract.ts';
import { teachGate } from '../lib/teach-gate.ts';
import { csvList, textFlag } from '../lib/args.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';
import { MS_PER_MINUTE } from '../lib/time.ts';
import { errorCode, isIntegerInRange } from '../lib/unknowns.ts';

const HOST_USAGE = 'usage: research-vault host paths | install|status|uninstall codex [--at directory] [--dry-run] [--without-hooks] [--model name] [--effort high] | review codex --draft file (--out report [--role claims-reviewer] | --part <n> --replies <folder>) [--extra ids] [--final] [--timeout <minutes>]';

function usage(): number {
  console.error(HOST_USAGE);
  return EXIT_ERROR;
}

export function reviewTimeout(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const minutes = Number(value);
  if (!/^\d+$/.test(value) || !isIntegerInRange(minutes, 1, REVIEW_TIMEOUT_MAX_MINUTES)) {
    throw new Error(`--timeout takes a whole number of minutes from 1 to ${REVIEW_TIMEOUT_MAX_MINUTES}`);
  }
  return minutes * MS_PER_MINUTE;
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const [, action, host] = args._;
  if (action === 'review' && host === 'codex') {
    const draft = textFlag(args, 'draft');
    const out = textFlag(args, 'out');
    const partValue = textFlag(args, 'part');
    const replies = textFlag(args, 'replies');
    const role = textFlag(args, 'role');
    const part = Number(partValue);
    const inParts = partValue !== undefined || replies !== undefined;
    if (inParts && (!draft || !partValue || !/^\d+$/.test(partValue) || !isIntegerInRange(part, 1, Number.MAX_SAFE_INTEGER) ||
      !replies || out !== undefined || role === 'lesson-reader')) return usage();
    if (role && role !== CODEX_REVIEW_ROLE) throw new Error(`role must be ${CODEX_REVIEW_ROLE}`);
    const destination = inParts && replies ? { part, replies } : out ? { out } : null;
    if (!draft || !destination) throw new Error('host review codex requires --draft and a new --out report path');
    const model = textFlag(args, 'model');
    const effort = textFlag(args, 'effort');
    const timeout = reviewTimeout(textFlag(args, 'timeout'));
    try {
      const report = runCodexReview(teachGate, { draft, ...destination, vault: args.vault, final: args.final === true, extra: csvList(args.extra), timeout, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      console.log(report.response);
      console.error(report.part ? `Codex review reply: ${report.part.path}; ledger unchanged` : `Codex review report: ${out}; ledger unchanged`);
      const partScope = report.part ? ` in part ${report.part.number} of ${report.part.count}` : '';
      console.error(`Codex verdict ${report.verdict} for the ${report.units.length} unit${report.units.length === 1 ? '' : 's'} asked${partScope}. gate record decides about the draft.`);
      return report.verdict === PASS ? EXIT_OK : EXIT_FAIL;
    } catch (error) {
      if (!(error instanceof Error) || errorCode(error) !== UNUSABLE_CLAIMS_REPLY) throw error;
      console.error(`error: ${error.message}`);
      return EXIT_ERROR;
    }
  }
  if (action === 'paths') {
    console.log(JSON.stringify({ package: PACKAGE_ROOT, cli: join(PACKAGE_ROOT, 'bin/research-vault.mjs'), assets: join(PACKAGE_ROOT, 'skills/research-teach/assets'), vault: resolveVault({ flag: args.vault, cwd: textFlag(args, 'cwd') }).path }, null, JSON_INDENT));
    return EXIT_OK;
  }
  if (host !== 'codex' || (action !== 'install' && action !== 'status' && action !== 'uninstall')) {
    return usage();
  }
  const project = textFlag(args, 'at') ?? textFlag(args, 'cwd') ?? process.cwd();
  const model = textFlag(args, 'model');
  const effort = textFlag(args, 'effort');
  const result = manageCodex(project, action, { dryRun: args['dry-run'] === true || undefined, withoutHooks: args['without-hooks'] === true || undefined, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
  console.log(JSON.stringify(result, null, JSON_INDENT));
  if (action === 'install' && !args['dry-run']) console.error('Codex: restart/discover project skills and agents; review and trust hooks before use. Existing Claude configuration was not changed.');
  return 'changed' in result && result.changed.length ? EXIT_FAIL : EXIT_OK;
}
