import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { textFlag } from '../lib/args.ts';
import type { ParsedArgs } from '../lib/args.ts';
import { doctor } from '../lib/doctor.ts';
import { EXIT_ERROR, EXIT_FAIL, EXIT_OK } from '../lib/exit-codes.ts';
import { loadSchema } from '../lib/schema.ts';
import { screenText } from '../lib/screen.ts';
import { JSON_INDENT } from '../lib/units.ts';

const PLUGIN_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TEXT_ITEM_LIMIT = 10;
const DISPLAY_MAX = 4096;
type Finding = ReturnType<typeof doctor>[number];
type Item = NonNullable<Finding['items']>[number];

function describeItem(item: Item): string {
  if ('url' in item) return `${item.url} (version ${item.version ?? 'none'}): ${item.ids.join(', ')}`;
  if ('root' in item) {
    const detail = 'problem' in item ? item.problem
      : `${item.rows} rows${item.damagedLines.length ? `; damaged lines: ${item.damagedLines.join(', ')}` : ''}`;
    return `${item.path} (${item.root}): ${detail}`;
  }
  if ('kind' in item) return `${item.path} (${item.kind}, ${item.ageMinutes} minutes old)`;
  return `${item.path}: ${item.problem}`;
}

function textReport(results: Finding[]): string {
  const lines = [];
  for (const { level, check, detail, items = [] } of results) {
    lines.push(`${level} ${check}: ${screenText(detail, DISPLAY_MAX)}`);
    for (const item of items.slice(0, TEXT_ITEM_LIMIT)) lines.push(`  ${screenText(describeItem(item), DISPLAY_MAX)}`);
    if (items.length > TEXT_ITEM_LIMIT) lines.push(`  and ${items.length - TEXT_ITEM_LIMIT} more`);
  }
  return lines.join('\n');
}

export function run(args: ParsedArgs): number {
  if (args._.length > 1) {
    process.stderr.write('usage: doctor [--vault <path>] [--cwd <dir>] [--json]\n');
    return EXIT_ERROR;
  }
  const cwd = resolve(textFlag(args, 'cwd') ?? process.cwd());
  const flag = textFlag(args, 'vault');
  const results = doctor({ cwd, flag, now: new Date(), schema: loadSchema(PLUGIN_ROOT) });
  process.stdout.write((args.json ? JSON.stringify(results, null, JSON_INDENT) : textReport(results)) + '\n');
  return results.some(({ level }) => level === 'problem') ? EXIT_FAIL : EXIT_OK;
}
