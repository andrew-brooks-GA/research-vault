import { parseArgs as parseTokens } from 'node:util';

const LONG_OPTION_PREFIX_LENGTH = 2;

export type OptionNames = readonly [strings: string, booleans: string];
type Option = { type: 'string' | 'boolean' };
export type ParsedArgs = {
  _: (string | undefined)[];
  needle?: (string | undefined)[];
  help?: true;
  [name: string]: (string | undefined)[] | string | true | undefined;
};

const words = (optionList: string): string[] => optionList.split(' ').filter(Boolean);

export function commandFlagNames(tables: ReadonlyMap<string, OptionNames>): [string, string[]][] {
  return [...tables].map(([command, [strings, booleans]]) => [command, [...words(strings), ...words(booleans)]]);
}

const options = ([strings, booleans]: OptionNames): Record<string, Option> => Object.fromEntries([
  ...words(`${strings} vault`).map((flag: string): [string, Option] => [flag, { type: 'string' }]),
  ...words(`${booleans} help`).map((flag: string): [string, Option] => [flag, { type: 'boolean' }]),
]);
export const csvList = (input: unknown): string[] => String(input ?? '').split(',').map((token: string) => token.trim()).filter(Boolean);

export function textFlag(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || typeof value === 'string') return value;
  throw new Error(`textFlag: expected text for --${name}`);
}

// The index of the command in argv, or -1.
export function commandAt(argv: readonly string[], tables: ReadonlyMap<string, OptionNames>): number {
  // Research's value-taking flags must not consume an existing command name after an unrecognized option.
  const valued = new Set([...tables].flatMap(([command, [strings]]) => command === 'research' ? [] : words(strings)));
  valued.add('vault');
  const entries = argv.entries();
  for (const [i, tok] of entries) {
    if (tok === '--') return i + 1 < argv.length ? i + 1 : -1;
    if (!tok.startsWith('--')) return i;
    if (!tok.includes('=') && valued.has(tok.slice(LONG_OPTION_PREFIX_LENGTH))) entries.next();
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
export function parseArgs(
  argv: readonly string[], tables: ReadonlyMap<string, OptionNames>, at: number = commandAt(argv, tables),
): ParsedArgs {
  const cmd = argv[at];
  const flags = cmd === undefined ? undefined : tables.get(cmd);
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
    if (cmd === 'research' && (out._[1] === 'step' || out._[1] === 'report' || out._[1] === 'recover' || out._[1] === 'resume' || out._[1] === 'withheld')) throw new Error('refused: bad-arguments', { cause: 'research-step' });
    throw new Error(err);
  }
  return out;
}
