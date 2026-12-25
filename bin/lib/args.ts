import { parseArgs as parseTokens } from 'node:util';

const LONG_OPTION_PREFIX_LENGTH = 2;

type OptionNames = [strings: string, booleans: string];
type Option = { type: 'string' | 'boolean' };
type ParsedArgs = {
  _: (string | undefined)[];
  needle?: (string | undefined)[];
  help?: true;
  [name: string]: (string | undefined)[] | string | true | undefined;
};

// R-23: one options table per command, the union of the flags any of its subcommands or modes reads: strings, then
// booleans. Every command also takes --vault (string) and --help (boolean). A flag a mode does not read is accepted
// and ignored there. `--topics` is a list for capture and init and takes no value for lint and manifest.
const TABLES: Record<string, OptionNames> = {
  advise: ['', 'json'],
  capture: ['answer-summary authority-basis authority-tier batch body-file by-id captured-via confidence content content-file content-hash contributing-ids cwd date-run domain excerpt fill language model-id operation-id outcome passages provider question related series source-type sources state subject-name subject-version summary synthesis-basis task title topics type url volatility',
    'ack-data-egress ack-no-writers remove-writer-lock continue discard force json replace scaffold store-body tested'],
  check: ['cwd now', 'check json report'],
  compile: ['', 'stdout'],
  embed: ['cwd', 'ack-data-egress'],
  export: ['chunk format min-authority now out overlap scope', 'ack-data-egress fresh-only include-bodies'],
  gate: ['cwd dispatch expect extra packet reply run', 'changed check json'],
  host: ['at cwd draft effort extra model out role', 'dry-run without-hooks'],
  init: ['code-links domain globs topics volatility', 'force project refresh-docs set-default'],
  lint: ['', 'check fix json topics'],
  manifest: ['', 'rebuild topics'],
  obsidian: ['out', ''],
  refresh: ['id', 'dry-run json'],
  related: ['depth direction format rel', ''],
  research: ['question slots store-text live-check give-up', 'unless-verdict'],
  search: ['cwd domain limit now semantic series sort text topic type body', 'ack-data-egress include-superseded json'],
  teach: ['answered answers body-file by kind lesson needle out reason result title topic',
    'confirm dry-run fix hints labs network prose skip-ungated store'],
  trust: ['', 'revoke show yes'],
  verify: ['answer-summary answered-by by-id id method notes quotes result run superseded-by', 'json stale succession'],
};
const words = (optionList: string): string[] => optionList.split(' ').filter(Boolean);

export function commandFlagNames(): [string, string[]][] {
  return Object.entries(TABLES).map(([command, [strings, booleans]]) => [command, [...words(strings), ...words(booleans)]]);
}

const options = ([strings, booleans]: OptionNames): Record<string, Option> => Object.fromEntries([
  ...words(`${strings} vault`).map((flag: string): [string, Option] => [flag, { type: 'string' }]),
  ...words(`${booleans} help`).map((flag: string): [string, Option] => [flag, { type: 'boolean' }]),
]);
// Before the command, a value-taking flag consumes the next word. Research's new flags
// must not consume an existing command name that follows an unrecognized option.
const VALUED = new Set(Object.entries(TABLES).flatMap(([command, [strings]]) => command === 'research' ? [] : words(strings)).concat('vault'));
export const csvList = (input: unknown): string[] => String(input ?? '').split(',').map((token: string) => token.trim()).filter(Boolean);

export function textFlag(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || typeof value === 'string') return value;
  throw new Error(`textFlag: expected text for --${name}`);
}

// The index of the command in argv, or -1.
export function commandAt(argv: readonly string[]): number {
  const entries = argv.entries();
  for (const [i, tok] of entries) {
    if (tok === '--') return i + 1 < argv.length ? i + 1 : -1;
    if (!tok.startsWith('--')) return i;
    if (!tok.includes('=') && VALUED.has(tok.slice(LONG_OPTION_PREFIX_LENGTH))) entries.next();
  }
  return -1;
}

// Whether parsed args ask for the command's help: --help, or -h as a positional (not as an option's value).
export const wantsHelp = (args: { _: readonly (string | undefined)[]; help?: unknown }): boolean => 'help' in args || args._.slice(1).includes('-h');

// Parses argv against its command's table: `_` holds the command and the positionals. Throws on an unknown option,
// a value-taking option with no value (at the end, or followed by a word that starts with --) and a value given to
// an option that takes none, unless the args ask for help (wantsHelp), which wins. A word that starts with a single
// '-' is a value after a value-taking option and a positional anywhere else, as before: node's parser would read it
// as short options (an inner '-' as `--`, ending the options), so it goes in as `\0<index>`, which argv cannot hold,
// and is put back.
export function parseArgs(argv: readonly string[], at: number = commandAt(argv)): ParsedArgs {
  const cmd = argv[at];
  const flags = cmd === undefined || !Object.hasOwn(TABLES, cmd) ? undefined : TABLES[cmd];
  if (flags === undefined) throw new Error(`no options table for ${cmd}`);
  const table = options(flags);
  const rest = argv.toSpliced(at, 1);
  const back = (parsedValue: string): string | undefined => {
    if (!/^\0\d+$/.test(parsedValue)) return parsedValue;
    const key = parsedValue.slice(1);
    const position = Number(key);
    return String(position) === key ? rest[position] : undefined;
  };
  const out: ParsedArgs = { _: [cmd] };
  let err: string | undefined;
  const args = rest.map((word: string, i: number) => (/^-[^-]/.test(word) ? `\0${i}` : word));
  for (const token of parseTokens({ args, options: table, strict: false, allowPositionals: true, tokens: true }).tokens) {
    if (token.kind === 'positional') out._.push(back(token.value));
    else if (token.kind !== 'option') continue; // the option terminator
    else if (!Object.hasOwn(table, token.name)) err ??= `unknown option --${token.name}`;
    else if (table[token.name]?.type === 'boolean') {
      if (token.value !== undefined) err ??= `option --${token.name} takes no value`;
      else out[token.name] = true;
    } else if (token.value === undefined || (!token.inlineValue && token.value.startsWith('--'))) {
      err ??= `option --${token.name} needs a value`;
      if (token.value === '--help') out.help = true; // the word it took is an option of its own
    // A flag given more than once whose values all count: an array, in order.
    } else out[token.name] = token.name === 'needle' ? [...(out.needle ?? []), back(token.value)] : back(token.value);
  }
  if (err && !wantsHelp(out)) {
    if (cmd === 'research' && (out._[1] === 'step' || out._[1] === 'report' || out._[1] === 'recover' || out._[1] === 'withheld')) throw new Error('refused: bad-arguments', { cause: 'research-step' });
    throw new Error(err);
  }
  return out;
}
