import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type GitEncoding = BufferEncoding | 'buffer' | null;
type GitStderr = 'ignore' | 'pipe' | 'inherit';

export type GitOptions = {
  cwd?: string;
  processCwd?: string;
  repositoryFromPath?: boolean;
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

// The repository-local environment from `git rev-parse --local-env-vars` (Git 2.53).
const REPOSITORY_ENV = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
]);
const NUMBERED_GIT_CONFIG = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

export function gitInvocation(args: readonly string[], { cwd, processCwd, repositoryFromPath, timeout = GIT_TIMEOUT_MS, maxBuffer, stderr = 'ignore', encoding = 'utf8' }: GitOptions = {}): GitInvocation {
  const env: GitInvocation['options']['env'] = { ...process.env, GIT_NO_LAZY_FETCH: '1' };
  if (repositoryFromPath) {
    for (const name of Object.keys(env)) {
      const key = process.platform === 'win32' ? name.toUpperCase() : name;
      if (REPOSITORY_ENV.has(key) || NUMBERED_GIT_CONFIG.test(key)) delete env[name];
    }
  }
  return {
    args: [
      '--no-optional-locks',
      '-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit',
      '-c', `core.hooksPath=${fileURLToPath(import.meta.url)}`,
      '-c', 'hook.post-index-change.enabled=false',
      ...(cwd === undefined ? [] : ['-C', cwd]),
      ...args,
    ],
    options: { cwd: processCwd, encoding, stdio: ['ignore', 'pipe', stderr], shell: false, timeout, ...(maxBuffer !== undefined && { maxBuffer }), killSignal: 'SIGKILL', env },
  };
}

type GitObserver = <Result>(work: () => Result) => Result;
let gitObserver: GitObserver | undefined;

export function observeGit(observer: GitObserver | undefined): void {
  gitObserver = observer;
}

export function runGit(args: readonly string[], options?: GitOptions & { encoding?: BufferEncoding | undefined }): string;
export function runGit(args: readonly string[], options: GitOptions & { encoding: 'buffer' | null }): Buffer;
export function runGit(args: readonly string[], options?: GitOptions): string | Buffer;
export function runGit(args: readonly string[], options?: GitOptions): string | Buffer {
  const work = () => {
    const invocation = gitInvocation(args, options);
    return execFileSync('git', invocation.args, invocation.options);
  };
  return gitObserver ? gitObserver(work) : work();
}

// A standalone nested repository keeps the binding's folder.
export function linkedWorktreeTop(cwd: string): string | null {
  try {
    const directory = realpathSync.native(cwd);
    const [top, gitDir, commonDir] = runGit(['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], {
      cwd: directory, repositoryFromPath: true,
    }).split('\n');
    if (!top || !gitDir || !commonDir) return null;
    const realGitDir = realpathSync.native(resolve(directory, gitDir));
    const realCommonDir = realpathSync.native(resolve(directory, commonDir));
    return realGitDir === realCommonDir ? null : top;
  } catch { return null; }
}
