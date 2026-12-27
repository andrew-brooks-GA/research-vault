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
  const { startTrace, tracePhase } = await import('./lib/trace.ts');
  const { parseArgs, commandAt, wantsHelp } = await import('./lib/args.ts');
  const { commandRegistry, commandUsage, commandOptionTables } = await import('./command-registry.ts');
  const { EXIT_OK, EXIT_FAIL, EXIT_ERROR } = await import('./lib/exit-codes.ts');

  const usage = commandUsage(commandRegistry);
  const tables = commandOptionTables(commandRegistry);

  // R-23: flags may come before the command; the command is the first word no flag takes as its value.
  const argv = process.argv.slice(FIRST_USER_ARG_INDEX);
  const at = commandAt(argv, tables);
  const cmd = argv[at];
  if (!cmd || cmd === '-h') { process.stdout.write(usage + '\n'); process.exit(EXIT_OK); }

  const command = commandRegistry.find(({ name }) => name === cmd);
  if (!command) { process.stderr.write(`unknown command: ${cmd}\n${usage}\n`); process.exit(EXIT_FAIL); }
  startTrace(command.name, 'command');
  // R-23: an unknown option, or an option with no value, exits 2 before the command runs, unless it asks for help.
  let args;
  try { args = parseArgs(argv, tables, at); }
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
    const mod = await tracePhase('load', command.load);
    if (typeof mod.run !== 'function') throw new Error(`main: expected run in the ${cmd} command`);
    const code = await tracePhase('command', () => mod.run(args));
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
    const { LEDGER_BUSY } = await import('./lib/gate-contract.ts');
    process.exitCode = err instanceof Error && 'code' in err && err.code === LEDGER_BUSY ? EXIT_FAIL : EXIT_ERROR;
  }
}
