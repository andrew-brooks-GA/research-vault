// Plan 2026-11-18 browser terminal D2: a shell for `teach serve --terminal`, in a pseudo-terminal. Node has no pty of
// its own, so a python3 helper (`pty.fork`) holds it: standard input goes to the terminal, the terminal's output to
// standard output, and lines of `<rows> <cols>` on fd 3 set the window size.
import { spawn, spawnSync } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import { parse, resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { HTTP } from './http-status.ts';
import { KIB, MIB } from './units.ts';

const KEPT_MAX_KIB = 256;
const UNSENT_MAX_MIB = 4;
const LF_BYTE = 10;

const PYTHON_CWD = parse(fileURLToPath(import.meta.url)).root;
const TERMINAL_SIZE_FD = 3;

// Writes to the terminal wait in a queue until select says it is writable, so a shell that reads nothing cannot stop
// its output from being read. At the end of standard input it closes the terminal, which hangs the shell up, then
// waits for it; at the end of fd 3 it stops reading fd 3. Every 0.5 s at most it checks whether the shell has ended,
// since a background job can hold the terminal open after the shell exits; then it passes on the output left in the
// terminal and exits. The shell does not get fd 3, so such a job cannot hold the size pipe open either, which would keep
// Node's 'close' from firing.
export const HELPER: string = `
import os, pty, sys, select, fcntl, termios, struct
pid, fd = pty.fork()
if pid == 0:
    os.close(3)
    try: os.chdir(sys.argv[1])
    except OSError: os._exit(1)
    launcher_end = sys.argv.index('--', 2)
    if launcher_end > 2:
        os.environ['PYTHONEXECUTABLE'] = sys.argv[2].split('=', 1)[1]
    shell = sys.argv[launcher_end + 1:]
    os.execvp(shell[0], shell)
os.set_blocking(fd, False)
INPUT_QUEUE_MAX = 1024 * 1024
# Check for EOF even when stdin is paused. Linux sockets also report a write-side close as POLLRDHUP.
input_poll = select.poll()
input_poll.register(0, select.POLLHUP | getattr(select, 'POLLRDHUP', 0))
ins, queue, size, reaped = [fd, 3], b'', b'', False
while not reaped:
    read_input = len(queue) < INPUT_QUEUE_MAX
    if not read_input and input_poll.poll(0): break
    r, w, _ = select.select(ins + [0] if read_input else ins, [fd] if queue else [], [], 0.5)
    if fd in r:
        try: data = os.read(fd, 65536)
        except BlockingIOError: data = None
        except OSError: break
        if data == b'': break
        if data: os.write(1, data)
    if fd in w:
        try: queue = queue[os.write(fd, queue[:65536]):]
        except BlockingIOError: pass
        except OSError: break
    if 0 in r:
        data = os.read(0, min(65536, INPUT_QUEUE_MAX - len(queue)))
        if not data: break
        queue += data
    if 3 in r:
        chunk = os.read(3, 64)
        if not chunk: ins.remove(3)
        size += chunk
        while b'\\n' in size:
            line, size = size.split(b'\\n', 1)
            rows, cols = map(int, line.split())
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    reaped = os.waitpid(pid, os.WNOHANG)[0] == pid
if reaped:
    try:
        while True:
            data = os.read(fd, 65536)
            if not data: break
            os.write(1, data)
    except OSError: pass
os.close(fd)
if not reaped: os.waitpid(pid, 0)
`;

export const KEPT_MAX: number = KEPT_MAX_KIB * KIB;
export const UNSENT_MAX: number = UNSENT_MAX_MIB * MIB;
export const PENDING_INPUT_MAX: number = MIB;

// CPython reads these during path initialization even in isolated mode.
function takeLauncherEnv(env: NodeJS.ProcessEnv): string[] {
  const executable = env.PYTHONEXECUTABLE;
  delete env.PYTHONEXECUTABLE;
  delete env.__PYVENV_LAUNCHER__;
  return executable === undefined ? [] : [`PYTHONEXECUTABLE=${executable}`];
}

// Both Python processes start at the file-system root in isolated mode. Only the forked shell enters the workspace.
// D2's start check: `<python> -I -c "import pty"` exits 0.
export const ptyAvailable = (python: string): boolean => {
  const pythonEnv = { ...process.env };
  takeLauncherEnv(pythonEnv);
  try {
    const result = spawnSync(python, ['-I', '-c', 'import pty'], { cwd: PYTHON_CWD, env: pythonEnv, stdio: 'ignore' });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
};

type ShellStart = () => { command: readonly string[]; env: NodeJS.ProcessEnv } | string;
type ShellOptions = { shell: readonly string[] | ShellStart; python?: string | undefined; env?: NodeJS.ProcessEnv | undefined };

type ShellTerminal = {
  stream(res: ServerResponse): void;
  input(text: string): boolean | 'full';
  resize(rows: number, cols: number): void;
  stopShell(): void;
  killShell(): void;
};

// One target's shell. `stream(res)` starts it when none runs, replays the output this shell has made (the last
// 256 KiB) and sends what comes; when the shell exits every stream ends, and the next `stream` starts a new one, whose
// replay holds none of the old shell's output. `input` returns false when no shell runs; a
// size given then is used at the next start. `stopShell` sends SIGHUP to the helper's process group, `killShell`
// SIGKILL; either closes the terminal, which hangs the shell up. The environment is `env` without names that start with
// CLAUDE, with TERM=xterm-256color. A start function supplies the command and environment or one refusal line.
export function shellTerminal(cwd: string, { shell, python = 'python3', env = process.env }: ShellOptions): ShellTerminal {
  let child: ReturnType<typeof spawn> | null = null;
  let shellInput: Writable | null = null;
  let shellSizePipe: Writable | null = null;
  let kept = Buffer.alloc(0);
  let size: string | null = null;
  const streams = new Set<ServerResponse>();
  const endStreams = () => {
    for (const res of streams) res.end();
    streams.clear();
  };
  const startShell = () => {
    kept = Buffer.alloc(0); // the kept output is this shell's
    const start = typeof shell === 'function' ? shell() : { command: shell, env };
    if (typeof start === 'string') {
      for (const res of streams) res.write(`${start}\r\n`);
      endStreams();
      return;
    }
    const workspace = resolve(cwd);
    const pythonEnv = { ...Object.fromEntries(Object.entries(start.env).filter(([envName]: [string, string | undefined]) => !envName.startsWith('CLAUDE'))), TERM: 'xterm-256color' };
    const launcherArgs = takeLauncherEnv(pythonEnv);
    let shellProcess: ReturnType<typeof spawn>;
    try {
      shellProcess = spawn(python, ['-I', '-c', HELPER, workspace, ...launcherArgs, '--', ...start.command], { cwd: PYTHON_CWD, env: pythonEnv, stdio: ['pipe', 'pipe', 'ignore', 'pipe'], detached: true });
    } catch {
      endStreams();
      return;
    }
    const { stdin, stdout } = shellProcess;
    const sizePipe = shellProcess.stdio[TERMINAL_SIZE_FD];
    if (!stdin || !stdout || !sizePipe || !('write' in sizePipe)) throw new Error('shellTerminal: expected stdin, stdout and a writable size pipe');
    child = shellProcess;
    shellInput = stdin;
    shellSizePipe = sizePipe;
    shellProcess.on('error', () => {}); // a spawn failure: 'close' follows
    stdin.on('error', () => {});
    sizePipe.on('error', () => {});
    stdout.on('data', (chunk: Buffer) => {
      kept = Buffer.concat([kept, chunk]);
      if (kept.length > KEPT_MAX) { const tail = kept.subarray(-KEPT_MAX); kept = tail.subarray(tail.indexOf(LF_BYTE) + 1); } // after a newline
      for (const res of streams) {
        res.write(chunk);
        if (res.writableLength > UNSENT_MAX) { streams.delete(res); res.destroy(); } // cut, not ended: the page opens it again and gets the replay
      }
    });
    // 'close', not 'exit': the last output has been read.
    shellProcess.on('close', () => {
      if (child === shellProcess) {
        child = null;
        shellInput = null;
        shellSizePipe = null;
      }
      endStreams();
    });
    sizePipe.write(size ?? '24 80\n'); // a shell no page has sized yet starts at 24 by 80, not 0 by 0
  };
  const group = (sig: 'SIGHUP' | 'SIGKILL') => { if (child?.pid) try { process.kill(-child.pid, sig); } catch { /* gone */ } };
  return {
    stream(res: ServerResponse) {
      res.writeHead(HTTP.ok, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.flushHeaders();
      streams.add(res);
      res.on('close', () => streams.delete(res));
      if (!child) startShell();
      if (kept.length) res.write(kept);
    },
    // Pending input is bounded by the helper and Node limits, the pipe, and one decoded request body.
    input(text: string) {
      if (!shellInput) return false;
      if (shellInput.writableLength >= PENDING_INPUT_MAX) return 'full';
      shellInput.write(Buffer.from(text));
      return true;
    },
    resize(rows: number, cols: number) { size = `${rows} ${cols}\n`; shellSizePipe?.write(size); },
    stopShell: () => group('SIGHUP'),
    killShell: () => group('SIGKILL'),
  };
}
