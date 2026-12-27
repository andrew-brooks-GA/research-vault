import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type GitEncoding = BufferEncoding | 'buffer' | null;
type GitStderr = 'ignore' | 'pipe' | 'inherit';

export type GitOptions = {
  cwd?: string;
  processCwd?: string;
  timeout?: number;
  maxBuffer?: number;
  stderr?: GitStderr;
  encoding?: GitEncoding | undefined;
};

export type GitInvocation = {
  args: string[];
  options: {
    cwd: string | undefined;
    encoding: GitEncoding;
    stdio: ['ignore', 'pipe', GitStderr];
    shell: false;
    timeout: number;
    maxBuffer?: number;
    killSignal: 'SIGKILL';
    env: NodeJS.ProcessEnv & { GIT_NO_LAZY_FETCH: '1' };
  };
};

// Runs Git without a shell, with fixed overrides for discovery, hooks, optional writes and lazy fetch.
// No fixed option disables repository-configured clean, smudge or process filter drivers.
// With a split index, Git still refreshes the shared index file's timestamp on read.
// Implicit bare-repository refusal needs Git 2.38+, boolean core.fsmonitor 2.36+,
// GIT_NO_LAZY_FETCH 2.45+, and hook.<event>.enabled 2.55+.
export const GIT_TIMEOUT_MS = 3000;

export function gitInvocation(args: readonly string[], { cwd, processCwd, timeout = GIT_TIMEOUT_MS, maxBuffer, stderr = 'ignore', encoding = 'utf8' }: GitOptions = {}): GitInvocation {
  return {
    args: [
      '--no-optional-locks',
      '-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit',
      '-c', `core.hooksPath=${fileURLToPath(import.meta.url)}`,
      '-c', 'hook.post-index-change.enabled=false',
      ...(cwd === undefined ? [] : ['-C', cwd]),
      ...args,
    ],
    options: { cwd: processCwd, encoding, stdio: ['ignore', 'pipe', stderr], shell: false, timeout, ...(maxBuffer !== undefined && { maxBuffer }), killSignal: 'SIGKILL', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } },
  };
}

export function runGit(args: readonly string[], options?: GitOptions & { encoding?: BufferEncoding | undefined }): string;
export function runGit(args: readonly string[], options: GitOptions & { encoding: 'buffer' | null }): Buffer;
export function runGit(args: readonly string[], options?: GitOptions): string | Buffer;
export function runGit(args: readonly string[], options?: GitOptions): string | Buffer {
  const invocation = gitInvocation(args, options);
  return execFileSync('git', invocation.args, invocation.options);
}

// A standalone nested repository keeps the binding's folder.
export function linkedWorktreeTop(cwd: string): string | null {
  try {
    const [top, gitDir, commonDir] = runGit(['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], { cwd }).split('\n');
    if (!top || !gitDir || !commonDir || resolve(cwd, gitDir) === resolve(cwd, commonDir)) return null;
    return top;
  } catch { return null; }
}
