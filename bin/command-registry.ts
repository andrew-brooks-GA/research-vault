import type { OptionNames, ParsedArgs } from './lib/args.ts';

type Command = {
  readonly name: string;
  readonly load: () => Promise<{ run: (args: ParsedArgs) => number | void | Promise<number | void> }>;
  readonly options: OptionNames;
};

// R-23: one options table per command, the union of the flags any of its subcommands or modes reads: strings, then
// booleans. Every command also takes --vault (string) and --help (boolean). A flag a mode does not read is accepted
// and ignored there. `--topics` is a list for capture and init and takes no value for lint and manifest.
// Keep the name and literal loader on the same line for the dispatch extractor in scripts/deps.ts.
export const commandRegistry: readonly Command[] = [
  { name: 'init', load: () => import('./commands/init.ts'), options: ['code-links domain globs meta-overwrite topics volatility', 'force meta-add project refresh-docs set-default'] },
  { name: 'lint', load: () => import('./commands/lint.ts'), options: ['', 'check fix json topics'] },
  { name: 'capture', load: () => import('./commands/capture.ts'), options: ['answer-summary authority-basis authority-tier batch body-file by-id captured-via confidence content content-file content-hash contributing-ids cwd date-run domain excerpt fill language model-id operation-id outcome passages provider question read-from related series source-type sources state subject-name subject-version summary synthesis-basis task title topics type url volatility',
    'ack-data-egress ack-no-writers remove-writer-lock continue discard force json large replace scaffold store-body suggest tested'] },
  { name: 'verify', load: () => import('./commands/verify.ts'), options: ['answer-summary answered-by by-id id method notes quotes result run superseded-by', 'json stale succession'] },
  { name: 'search', load: () => import('./commands/search.ts'), options: ['cwd domain limit now semantic series sort text topic type body', 'ack-data-egress include-superseded json'] },
  { name: 'related', load: () => import('./commands/related.ts'), options: ['depth direction format rel', ''] },
  { name: 'manifest', load: () => import('./commands/manifest.ts'), options: ['', 'rebuild topics'] },
  { name: 'compile', load: () => import('./commands/compile.ts'), options: ['', 'stdout'] },
  { name: 'advise', load: () => import('./commands/advise.ts'), options: ['', 'json'] },
  { name: 'doctor', load: () => import('./commands/doctor.ts'), options: ['cwd', 'json'] },
  { name: 'obsidian', load: () => import('./commands/obsidian.ts'), options: ['out', ''] },
  { name: 'refresh', load: () => import('./commands/refresh.ts'), options: ['id', 'dry-run json'] },
  { name: 'export', load: () => import('./commands/export.ts'), options: ['chunk format min-authority now out overlap scope', 'ack-data-egress fresh-only include-bodies include-private'] },
  { name: 'check', load: () => import('./commands/check.ts'), options: ['cwd now', 'check json report'] },
  { name: 'gate', load: () => import('./commands/gate.ts'), options: ['cwd expect extra host observed out packet parts replies reply requested run', 'ack-scripts bare changed check defer final json manual'] },
  { name: 'teach', load: () => import('./commands/teach.ts'), options: ['body-file by kind lesson out reason title topic', 'confirm fix include-private network skip-ungated store'] },
  { name: 'embed', load: () => import('./commands/embed.ts'), options: ['cwd', 'ack-data-egress include-private'] },
  { name: 'host', load: () => import('./commands/host.ts'), options: ['at cwd draft effort extra model out part replies role timeout', 'dry-run final without-hooks'] },
  { name: 'trust', load: () => import('./commands/trust.ts'), options: ['', 'revoke show yes'] },
  { name: 'research', load: () => import('./commands/research.ts'), options: ['question slots store-text live-check give-up', 'unless-verdict'] },
  { name: 'api', load: () => import('./commands/api.ts'), options: ['', ''] },
];

export function commandUsage(registry: readonly Command[]): string {
  return `research-vault <command> [options]
commands: ${registry.map(({ name }) => name).join('|')}`;
}

export function commandOptionTables(registry: readonly Command[]): ReadonlyMap<string, OptionNames> {
  return new Map(registry.map(({ name, options }) => [name, options]));
}
