#!/usr/bin/env node
// R-18: the Node version check runs first; every other import of the plugin's code is dynamic, after it.
import './lib/node-floor.mjs';
import { readFileSync, existsSync } from 'node:fs';

// Keep the argv cut local to the entry; R-18 keeps args.ts behind a dynamic import.
const FIRST_USER_ARG_INDEX = 2;
// The fallback needs a radix even when the plugin's imports have failed.
const FALLBACK_HEX_RADIX = 16;

function caughtMessage(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'message' in value ? value.message : undefined;
}

export async function main(): Promise<void> {
  // A reader that closes the pipe early (`... | head -1`) is not an error of this program: end quietly.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
    throw error;
  });
  const { parseArgs, commandAt, wantsHelp } = await import('./lib/args.ts');
  const { EXIT_OK, EXIT_FAIL, EXIT_ERROR } = await import('./lib/exit-codes.ts');

  const USAGE = `research-vault <command> [options]
commands: init|lint|capture|verify|search|related|manifest|compile|advise|obsidian|refresh|export|check|gate|teach|embed|host|trust|research`;

  // R-23: flags may come before the command; the command is the first word no flag takes as its value.
  const argv = process.argv.slice(FIRST_USER_ARG_INDEX);
  const at = commandAt(argv);
  const cmd = argv[at];
  if (!cmd || cmd === '-h') { process.stdout.write(USAGE + '\n'); process.exit(EXIT_OK); }

  const commands: Record<string, () => Promise<{ run: (args: ReturnType<typeof parseArgs>) => number | void | Promise<number | void> }>> = {
    research: () => import('./commands/research.ts'),
    trust: () => import('./commands/trust.ts'),
    host: () => import('./commands/host.ts'),
    init: () => import('./commands/init.ts'),
    lint: () => import('./commands/lint.ts'),
    capture: () => import('./commands/capture.ts'),
    verify: () => import('./commands/verify.ts'),
    search: () => import('./commands/search.ts'),
    related: () => import('./commands/related.ts'),
    manifest: () => import('./commands/manifest.ts'),
    compile: () => import('./commands/compile.ts'),
    advise: () => import('./commands/advise.ts'),
    obsidian: () => import('./commands/obsidian.ts'),
    refresh: () => import('./commands/refresh.ts'),
    export: () => import('./commands/export.ts'),
    check: () => import('./commands/check.ts'),
    gate: () => import('./commands/gate.ts'),
    teach: () => import('./commands/teach.ts'),
    embed: () => import('./commands/embed.ts'),
  };
  const load = Object.hasOwn(commands, cmd) && commands[cmd];
  if (!load) { process.stderr.write(`unknown command: ${cmd}\n${USAGE}\n`); process.exit(EXIT_FAIL); }
  // R-23: an unknown option, or an option with no value, exits 2 before the command runs, unless it asks for help.
  let args;
  try { args = parseArgs(argv, at); }
  catch (err) {
    if (err instanceof Error && err.cause === 'research-step') {
      process.stdout.write('refused: bad-arguments\n');
      process.exitCode = EXIT_ERROR;
      return;
    }
    process.stderr.write(`research-vault ${cmd}: ${caughtMessage(err)}\n`);
    process.exit(EXIT_ERROR);
  }
  // Issue 72 item 9: --help or -h after a command prints that command's row of the docs/REFERENCE.md command table,
  // without its evidence comment, and runs nothing.
  if (wantsHelp(args)) {
    const doc = new URL('../docs/REFERENCE.md', import.meta.url);
    const head = `| \`${cmd}\` | `;
    const row = existsSync(doc) && readFileSync(doc, 'utf8').split('\n').find((line: string) => line.startsWith(head));
    const text = row ? row.slice(head.length).replace(/\s*<!--[\s\S]*?-->/g, '').replace(/ \|$/, '').replaceAll('\\|', '|') : `see the ${cmd} section of docs/REFERENCE.md`;
    process.stdout.write(`research-vault ${cmd}: ${text}\n`);
    process.exit(EXIT_OK);
  }
  try {
    const mod = await load();
    if (typeof mod.run !== 'function') throw new Error(`main: expected run in the ${cmd} command`);
    const code = await mod.run(args);
    process.exitCode = code ?? EXIT_OK; // not process.exit(): that truncates piped stdout at 64 KB
  } catch (err) {
    // Use a larger limit than the screen default so ordinary error lines print in full.
    const ERROR_LINE_MAX = 4096;
    const message = `${caughtMessage(err)}`;
    const screen = await import('./lib/screen.ts').catch(() => null);
    // BREAK_RE in screen.ts, with CRLF together and tabs left for screenText.
    const text = screen ? message.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/)
      .map((line: string) => screen.screenText(line, ERROR_LINE_MAX)).filter(Boolean).join('\n  ')
      : message.replace(/[^\x20-\x7e]/gu, (char: string) => {
        const point = char.codePointAt(0);
        if (point === undefined) throw new Error('main: expected a character to escape');
        return `\\u{${point.toString(FALLBACK_HEX_RADIX)}}`;
      });
    process.stderr.write(`error: ${text}\n`);
    process.exitCode = EXIT_ERROR;
  }
}
