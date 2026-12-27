// teach replay: runs a short page's own commands, in order, in a clean container of the image the page's opening
// names, and compares what each prints with the output the page shows. Nothing is run outside a container.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// One command of a page with what the page says it prints: `output` is null when no <pre class="out"> follows it in
// its step; `silent` and `varies` are the author's marks (data-silent on the command, data-varies on the output).
export type ShortBlock = { step: string; command: string; output: string | null; silent: boolean; varies: boolean };

export type ReplayRoute = { image: string; shell: string };
export type ReplayRow = { index: number; command: string; status: 'ok' | 'differs' | 'varies' | 'unrecorded'; expected: string; actual: string; lineEnds: readonly LineEnd[]; exit: number };
// The white space a line of shownText ended in, which shownText leaves out; the line counts from 1.
type LineEnd = { line: number; space: string };
type ReplayOutput = { text: string; lineEnds: readonly LineEnd[]; exit: number };
type ReplayOutcome = { output: string; problem: string | null; imageId?: string | undefined };
export type ReplayRun = (route: ReplayRoute, script: string, options: { network: boolean; timeoutMs: number; cleanupTimeoutMs?: number }) => ReplayOutcome;

// The one form of opening command replay follows: docker run with --rm and a terminal, an image, a shell. The image
// starts with a letter or a digit, so it can never be read as an option.
const ROUTE = /^docker run(?<flags>(?: --rm| -it| -i| -t)+) (?<image>[a-z0-9][a-zA-Z0-9._/:@-]*) (?<shell>sh|bash)$/;
const TERMINAL_FLAG = /(?:^| )-i?t(?: |$)/;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const REPLAY_TIMEOUT_MS: number = 300_000;
const CLEANUP_TIMEOUT_MS = 30_000;
const SCRIPT_PATH = '/replay.sh';
// What the container may use. A compiler or a package manager stays well under both.
const MEMORY_LIMIT = '4g';
const PIDS_LIMIT = '1024';
const LIMITS = ['--memory', MEMORY_LIMIT, '--pids-limit', PIDS_LIMIT, '--security-opt', 'no-new-privileges'];
const REMOVE = ['rm', '-f', '-v'];
const STATUS_NAME = 'replay_status';
const HEX = 16;
const CODE_POINT_DIGITS = 4;
const IMAGE_ID = /^(?:sha256:)?[0-9a-f]{64}$/;

// Run by a second Node process, whose standard input ends when this one does, however it ends.
function removeAtEnd(timeoutMs: number): string {
  return `process.stdin.resume().on('end', () => require('node:child_process').spawnSync('docker', process.argv.slice(1), { timeout: ${timeoutMs}, killSignal: 'SIGKILL' }))`;
}

// The container the page's first command opens, or null when that command is anything else.
export function replayRoute(command: string): ReplayRoute | null {
  const { flags, image, shell } = ROUTE.exec(command.trim())?.groups ?? {};
  return image && shell && (flags ?? '').includes('--rm') && TERMINAL_FLAG.test(flags ?? '') ? { image, shell } : null;
}

// Whether replayPage would run a page's blocks: the first opens a container it follows and another comes after it.
export const replays = (blocks: readonly ShortBlock[]): boolean => blocks.length > 1 && blocks[0] !== undefined && replayRoute(blocks[0].command) !== null;

// One script for the whole page: each block as the page has it, then a line that marks where its output ends and
// gives its exit status. That status is kept across the marker, so a later block that reads $? sees what the learner would.
export function replayScript(blocks: readonly ShortBlock[], marker: string): string {
  return blocks.map((block: ShortBlock, index: number) => `${block.command.replace(/\n+$/, '')}\n${STATUS_NAME}=$?; printf '\\n%s %s %s\\n' '${marker}' '${index}' "$${STATUS_NAME}"; (exit $${STATUS_NAME})\n`).join('');
}

// Carriage returns first, so that one inside a colour code does not keep the code from being seen.
const printedLines = (text: string): string[] => text.replace(/\r/g, '').replace(ANSI, '').split('\n');

// The lines from the first with text to the last: joined without the white space they end in, and that white space.
function trimmed(printed: readonly string[]): Pick<ReplayOutput, 'text' | 'lineEnds'> {
  const first = printed.findIndex((line: string) => line.trim());
  const lines = printed.slice(Math.max(first, 0), printed.findLastIndex((line: string) => line.trim()) + 1);
  return {
    text: lines.map((line: string) => line.trimEnd()).join('\n'),
    lineEnds: lines.map((line: string, index: number) => ({ line: index + 1, space: line.slice(line.trimEnd().length) })).filter(({ space }: LineEnd) => space),
  };
}

// Text as a page shows it: no colour codes, no carriage returns, no spaces at a line's end, no blank lines around it.
export function shownText(text: string): string {
  return trimmed(printedLines(text)).text;
}

// What a line's white space is, in words: `2 spaces, 1 tab`.
export function spaceText(space: string): string {
  const names: Record<string, string> = { ' ': 'space', '\t': 'tab' };
  return (space.match(/(.)\1*/gsu) ?? []).map((run: string) => {
    const [character = ''] = run;
    const code = (character.codePointAt(0) ?? 0).toString(HEX).toUpperCase().padStart(CODE_POINT_DIGITS, '0');
    return `${run.length} ${names[character] ?? 'character'}${run.length === 1 ? '' : 's'}${names[character] ? '' : ` U+${code}`}`;
  }).join(', ');
}

// What each block printed, the text before its marker line, and its exit status. null when a marker is absent, out of order or printed
// twice (an exit, an exec, a here-document left open), or something is printed after the last one (a trap, a job left
// running): what ran is then not what the blocks' outputs say.
export function replayOutputs(output: string, marker: string, count: number): ReplayOutput[] | null {
  const lines = printedLines(output);
  const mark = new RegExp(`^${marker} (\\d+) (\\d+)$`);
  const outputs: ReplayOutput[] = [];
  let from = 0;
  for (const [at, line] of lines.entries()) {
    const [, index, exit] = mark.exec(line.trimEnd()) ?? [];
    if (index === undefined) continue;
    if (Number(index) !== outputs.length) return null;
    outputs.push({ ...trimmed(lines.slice(from, at)), exit: Number(exit) });
    from = at + 1;
  }
  return outputs.length === count && !trimmed(lines.slice(from)).text ? outputs : null;
}

// One row a block: ok when the page's output is what ran, differs when it is not, varies when the author marked the
// output as different on every run, unrecorded when the page shows no output and does not say the command is silent.
export function replayRows(blocks: readonly ShortBlock[], outputs: readonly ReplayOutput[]): ReplayRow[] {
  return blocks.map((block: ShortBlock, index: number): ReplayRow => {
    const { text: actual, lineEnds, exit } = outputs[index] ?? { text: '', lineEnds: [], exit: 0 };
    const expected = shownText(block.output ?? '');
    const status = block.varies ? 'varies' : block.output === null && !block.silent ? 'unrecorded' : expected === actual ? 'ok' : 'differs';
    return { index, command: block.command, status, expected, actual, lineEnds, exit };
  });
}

// Runs the script in a new container, named so that it can be removed whatever happens. The image must be here
// already (no pull), and the container has no network unless asked. The script is copied in: a mount needs the
// folder shared with Docker. The steps share one time limit, at which the docker client is killed; the removal has its
// own and is always tried. A signal ends this process inside spawnSync, where no handler runs, so a guard process in a
// session of its own then removes the container. Not `create --rm`: that leaves a container whose commands do not end,
// and Docker's own removal can meet the one below.
export const dockerRun: ReplayRun = (route, script, { network, timeoutMs, cleanupTimeoutMs = CLEANUP_TIMEOUT_MS }) => {
  if (!Number.isInteger(cleanupTimeoutMs) || cleanupTimeoutMs < 1) throw new Error('cleanupTimeoutMs must be a whole number of milliseconds, 1 or more');
  const name = `rv-replay-${randomUUID()}`;
  const deadline = Date.now() + timeoutMs;
  const guard = spawn(process.execPath, ['-e', removeAtEnd(cleanupTimeoutMs), ...REMOVE, name], { detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  guard.on('error', () => { /* The run goes on without a guard; the removal below is still tried. */ });
  const docker = (args: readonly string[], limit: number) => spawnSync('docker', args, { encoding: 'utf8', timeout: Math.max(1, limit), killSignal: 'SIGKILL' });
  const step = (args: readonly string[]) => docker(args, deadline - Date.now());
  const failure = (result: ReturnType<typeof docker>, what: string): string => (result.stderr ?? '').trim() || result.error?.message || `${what} failed`;
  const steps = (): ReplayOutcome => {
    const folder = mkdtempSync(join(tmpdir(), 'rv-replay-'));
    try {
      const file = join(folder, 'replay.sh');
      writeFileSync(file, script);
      const created = step(['create', '-t', '--name', name, '--pull', 'never', ...LIMITS, ...(network ? [] : ['--network', 'none']), '--', route.image, route.shell, SCRIPT_PATH]);
      if (created.status !== 0) return { output: '', problem: failure(created, 'docker create') };
      const copied = step(['cp', file, `${name}:${SCRIPT_PATH}`]);
      if (copied.status !== 0) return { output: '', problem: failure(copied, 'docker cp') };
      const image = (step(['inspect', '--format', '{{.Image}}', name]).stdout ?? '').trim();
      const started = step(['start', '-a', name]);
      return { output: started.stdout ?? '', imageId: IMAGE_ID.test(image) ? image : undefined, problem: started.error ? `the run did not end in time (${started.error.message})` : null };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };
  let outcome: ReplayOutcome;
  try {
    outcome = steps();
  } catch (caught) {
    outcome = { output: '', problem: caught instanceof Error ? caught.message : String(caught) };
  }
  const removed = docker([...REMOVE, name], cleanupTimeoutMs);
  guard.kill();
  const gone = removed.status === 0 || /No such container/i.test(removed.stderr ?? '');
  return gone ? outcome : { output: outcome.output, problem: `${outcome.problem ? `${outcome.problem}; ` : ''}the container ${name} could not be removed (${failure(removed, 'docker rm')})` };
};

// Replays a page's blocks. The first block must open the container; it is not run, the rest are run inside it.
export function replayPage(blocks: readonly ShortBlock[], marker: string, options: { network: boolean; timeoutMs: number }, run: ReplayRun = dockerRun): { route: ReplayRoute | null; rows: ReplayRow[]; problem: string | null; imageId?: string | undefined } {
  const [first, ...rest] = blocks;
  const route = first ? replayRoute(first.command) : null;
  if (!route) return { route: null, rows: [], problem: 'the page\'s first command does not open a container (docker run --rm -it <image> sh), so nothing was run' };
  if (rest.length === 0) return { route, rows: [], problem: 'the page has no command after the one that opens the container, so nothing was run' };
  const { output, problem, imageId } = run(route, replayScript(rest, marker), options);
  if (problem) return { route, rows: [], problem };
  const outputs = replayOutputs(output, marker, rest.length);
  if (!outputs) return { route, rows: [], problem: 'the commands did not all run to their end in order (a command that leaves the shell, a here-document left open, or the memory or process limit met?), or something was printed after the last one, so nothing is compared' };
  return { route, rows: replayRows(rest, outputs), problem: null, imageId };
}
