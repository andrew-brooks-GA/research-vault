import { basename, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixVault, lintAndCompare, lintAndRebuild, WARN_SOURCE_UNVERIFIED, UNVERIFIED_SOURCE_MESSAGE } from '../lib/lintrules.ts';
import { shellQuote } from '../lib/host-install.ts';
import { isPrintableCommand } from '../lib/gate-next.ts';
import { resolveVault, reportFallback } from '../lib/resolve.ts';
import { screenText } from '../lib/screen.ts';
import type { parseArgs } from '../lib/args.ts';
import type { ScreenedLine } from '../lib/screen.ts';
import { EXIT_OK, EXIT_FAIL } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';
import { reportWriteRefusal, writeToVault } from '../lib/writer-lock.ts';

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Use a larger limit than the screen default so ordinary paths and messages print in full.
const FINDING_TEXT_MAX = 4096;
const UNVERIFIED_WARNING_LIMIT = 5;

function findingLine(code: ScreenedLine, file: ScreenedLine, msg: ScreenedLine): string {
  return `${code}  ${file}: ${msg}\n`;
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const resolved = resolveVault({ flag: args.vault ?? null });
  const vaultPath = resolved.path;
  let manifestFailure: { error: unknown } | undefined;
  const options = { now, onManifestFailure(error: unknown) { manifestFailure = { error }; } };
  let findings;
  if (!args.check || args.fix) {
    if (args.fix) reportFallback(resolved);
    const write = await writeToVault(vaultPath, 'lint', held => {
      if (args.fix) {
        const { fixed, reading } = fixVault(held, PLUGIN_ROOT, {
          topics: args.topics === true, now, onKept: line => { process.stderr.write(line + '\n'); },
        });
        if (!args.json) process.stdout.write(`fixed ${fixed} file(s)\n`);
        return args.check ? lintAndCompare(held, { ...options, reading }) : lintAndRebuild(held, { ...options, reading });
      }
      return lintAndRebuild(held, options);
    }, { now });
    if (write.refused) return reportWriteRefusal('lint', write.refused);
    findings = write.result;
  }
  const { violations, warnings } = findings ?? lintAndCompare(vaultPath, options);
  if (manifestFailure && violations.length === 0 && warnings.length === 0) throw manifestFailure.error;
  if (args.json) {
    process.stdout.write(JSON.stringify({ violations, warnings }, null, JSON_INDENT) + '\n');
  } else {
    if (violations.length === 0 && !manifestFailure) process.stdout.write('lint: clean\n');
    else for (const violation of violations) process.stdout.write(findingLine(screenText(violation.code), screenText(violation.file, FINDING_TEXT_MAX), screenText(violation.msg, FINDING_TEXT_MAX)));
    const unverified = warnings.filter(warning => warning.code === WARN_SOURCE_UNVERIFIED);
    const grouped = unverified.length > UNVERIFIED_WARNING_LIMIT;
    for (const warning of warnings) {
      if (grouped && warning.code === WARN_SOURCE_UNVERIFIED) continue;
      process.stdout.write(`warning ${findingLine(screenText(warning.code), screenText(warning.file, FINDING_TEXT_MAX), screenText(warning.msg, FINDING_TEXT_MAX))}`);
    }
    if (grouped) {
      const ids = unverified.slice(0, UNVERIFIED_WARNING_LIMIT).map(({ file }) => basename(file, '.md')).join(', ');
      const label = screenText(`${unverified.length} sources (${ids})`, FINDING_TEXT_MAX);
      const command = `research-vault lint --check --json --vault ${shellQuote(vaultPath)}`;
      const message = screenText(`${UNVERIFIED_SOURCE_MESSAGE}. To see all, run ${isPrintableCommand(command) ? command : 'lint --check --json on this vault'}`, FINDING_TEXT_MAX);
      process.stdout.write(`warning ${findingLine(screenText(WARN_SOURCE_UNVERIFIED), label, message)}`);
    }
  }
  if (manifestFailure) throw manifestFailure.error;
  return violations.length ? EXIT_FAIL : EXIT_OK;
}
