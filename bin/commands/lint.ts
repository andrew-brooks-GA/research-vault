import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintAndReport, fixVault } from '../lib/lintrules.ts';
import { resolveVault, reportFallback } from '../lib/resolve.ts';
import { screenText } from '../lib/screen.ts';
import type { parseArgs } from '../lib/args.ts';
import type { ScreenedLine } from '../lib/screen.ts';
import { EXIT_OK, EXIT_FAIL } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Use a larger limit than the screen default so ordinary paths and messages print in full.
const FINDING_TEXT_MAX = 4096;

export { lintAndReport };

function findingLine(code: ScreenedLine, file: ScreenedLine, msg: ScreenedLine): string {
  return `${code}  ${file}: ${msg}\n`;
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const resolved = resolveVault({ flag: args.vault ?? null });
  const vaultPath = resolved.path;
  if (args.fix) {
    reportFallback(resolved);
    // `--topics` takes no value here (a boolean in lint's table, args.ts): present means rewrite aliased topics (spec 24).
    const { fixed } = fixVault(vaultPath, PLUGIN_ROOT, { topics: args.topics === true });
    if (!args.json) process.stdout.write(`fixed ${fixed} file(s)\n`);
  }
  const { violations, warnings } = lintAndReport(vaultPath, { check: !!args.check, now });
  if (args.json) {
    process.stdout.write(JSON.stringify({ violations, warnings }, null, JSON_INDENT) + '\n');
  } else {
    if (violations.length === 0) process.stdout.write('lint: clean\n');
    else for (const violation of violations) process.stdout.write(findingLine(screenText(violation.code), screenText(violation.file, FINDING_TEXT_MAX), screenText(violation.msg, FINDING_TEXT_MAX)));
    for (const warning of warnings) process.stdout.write(`warning ${findingLine(screenText(warning.code), screenText(warning.file, FINDING_TEXT_MAX), screenText(warning.msg, FINDING_TEXT_MAX))}`);
  }
  return violations.length ? EXIT_FAIL : EXIT_OK;
}
