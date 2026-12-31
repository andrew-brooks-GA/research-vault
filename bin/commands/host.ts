import { manageCodex, PACKAGE_ROOT } from '../lib/host-install.ts';
import { resolveVault } from '../lib/resolve.ts';
import { join } from 'node:path';
import { REVIEW_TIMEOUT_MAX_MINUTES, UNUSABLE_CLAIMS_REPLY, runCodexReview } from '../lib/codex-review.ts';
import { teachGate } from '../lib/teach-gate.ts';
import { csvList, textFlag } from '../lib/args.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';
import { MS_PER_MINUTE } from '../lib/time.ts';
import { errorCode, isIntegerInRange } from '../lib/unknowns.ts';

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
    if (!draft || !out) throw new Error('host review codex requires --draft and a new --out report path');
    const role = textFlag(args, 'role');
    const model = textFlag(args, 'model');
    const effort = textFlag(args, 'effort');
    const timeout = reviewTimeout(textFlag(args, 'timeout'));
    try {
      const report = runCodexReview(teachGate, { draft, out, vault: args.vault, final: args.final === true, extra: csvList(args.extra), timeout, ...(role ? { role } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      console.log(report.response);
      console.error(`Codex review report: ${out}; ledger unchanged`);
      if (report.role === 'claims-reviewer') {
        console.error(`Codex verdict ${report.verdict} for the ${report.units.length} units asked. gate record decides about the draft.`);
      }
      return ['PASS', 'READS'].includes(report.verdict) ? EXIT_OK : EXIT_FAIL;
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
    console.error('usage: research-vault host paths | install|status|uninstall codex [--at directory] [--dry-run] [--without-hooks] [--model name] [--effort high] | review codex --draft file --out report [--role claims-reviewer|lesson-reader] [--extra ids] [--final] [--timeout <minutes>]');
    return EXIT_ERROR;
  }
  const project = textFlag(args, 'at') ?? textFlag(args, 'cwd') ?? process.cwd();
  const model = textFlag(args, 'model');
  const effort = textFlag(args, 'effort');
  const result = manageCodex(project, action, { dryRun: args['dry-run'] === true || undefined, withoutHooks: args['without-hooks'] === true || undefined, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
  console.log(JSON.stringify(result, null, JSON_INDENT));
  if (action === 'install' && !args['dry-run']) console.error('Codex: restart/discover project skills and agents; review and trust hooks before use. Existing Claude configuration was not changed.');
  return 'changed' in result && result.changed.length ? EXIT_FAIL : EXIT_OK;
}
