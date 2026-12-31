import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { EXIT_ERROR, EXIT_FAIL, EXIT_OK } from '../bin/lib/exit-codes.ts';
import { isRecord, parseJson } from '../bin/lib/unknowns.ts';

const CHILD_TIMEOUT_MS = 15_000;
const PACK_TIMEOUT_MS = 60_000;
const PLUGIN_PATH_PREFIX = '${CLAUDE_PLUGIN_ROOT}/';
const CLI_ENTRY = 'bin/research-vault.mjs';
const CODEX_HOOK = 'hooks/codex.mjs';
const JSON_RPC_VERSION = '2.0';
const INITIALIZE_ID = 1;
const MCP_PROTOCOL_VERSION = '2025-06-18';

function isolatedEnvironment(folder: string) {
  const cwd = join(folder, 'work');
  const home = join(folder, 'home');
  const config = join(folder, 'config');
  const cache = join(folder, 'cache');
  const temp = join(folder, 'tmp');
  for (const path of [cwd, home, config, cache, temp]) mkdirSync(path, { recursive: true });
  return {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: config,
      XDG_CACHE_HOME: cache,
      LOCALAPPDATA: cache,
      TMPDIR: temp,
      TMP: temp,
      TEMP: temp,
      npm_config_cache: join(cache, 'npm'),
    },
  };
}

type ChildOptions = ReturnType<typeof isolatedEnvironment> & {
  timeoutMs: number;
  input?: string;
  acceptResponse?: (line: string) => boolean;
};

function runChild(command: string, args: string[], { cwd, env, timeoutMs, input, acceptResponse }: ChildOptions): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, env });
    let timedOut = false;
    let answered = false;
    let spawnError: Error | undefined;
    let stderr = '';
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.once('error', (error) => { spawnError = error; });
    // Early exit is diagnosed through the exit status, even if a write met a closed pipe.
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    if (acceptResponse) {
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        if (!answered && acceptResponse(line)) {
          answered = true;
          child.stdin.end();
        }
      });
      child.stdin.write(input ?? '');
    } else {
      child.stdout.resume();
      child.stdin.end(input);
    }

    child.once('close', (status, signal) => {
      clearTimeout(deadline);
      if (timedOut) fail(new Error(`timed out after ${timeoutMs} ms`));
      else if (spawnError) fail(spawnError);
      else if (status !== EXIT_OK) {
        const reason = signal ? `signal ${signal}` : `exit status ${status}`;
        fail(new Error(stderr.trim() ? `${reason}: ${stderr.trim()}` : reason));
      } else if (acceptResponse && !answered) fail(new Error('exit status 0 without a valid initialize result'));
      else done();
    });
  });
}

async function pack(repository: string, folder: string): Promise<string> {
  const environment = isolatedEnvironment(join(folder, 'packing'));
  const options = { ...environment, timeoutMs: PACK_TIMEOUT_MS };
  await runChild('npm', ['pack', '--ignore-scripts', '--pack-destination', folder], { ...options, cwd: repository });
  const archives = readdirSync(folder).filter((file) => file.endsWith('.tgz'));
  const [archive] = archives;
  if (!archive || archives.length !== 1) throw new Error('npm pack did not produce exactly one tarball');
  await runChild('tar', ['-xf', join(folder, archive), '-C', folder], options);
  return join(folder, 'package');
}

function registration(path: string): unknown {
  return parseJson(readFileSync(path, 'utf8'));
}

function nodeEntry(command: unknown): { entry: string; args: string[] } {
  if (isRecord(command) && command.command === 'node' && Array.isArray(command.args)) {
    const args: unknown[] = command.args;
    const [entry, ...rest] = args;
    if (typeof entry === 'string' && entry.startsWith(PLUGIN_PATH_PREFIX) && rest.every((arg) => typeof arg === 'string')) {
      return { entry: entry.slice(PLUGIN_PATH_PREFIX.length), args: rest };
    }
  }
  throw new Error('expected a Node entry under the plugin root');
}

function hooksFrom(packageFolder: string): Map<string, Record<string, unknown>> {
  const manifest = registration(join(packageFolder, 'hooks/hooks.json'));
  if (!isRecord(manifest) || !isRecord(manifest.hooks)) throw new Error('expected a hooks object');
  const entries = new Map<string, Record<string, unknown>>();
  for (const [hookEventName, groups] of Object.entries(manifest.hooks)) {
    if (!Array.isArray(groups)) throw new Error(`expected hook groups for ${hookEventName}`);
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) throw new Error(`expected hooks for ${hookEventName}`);
      for (const command of group.hooks) {
        const { entry } = nodeEntry(command);
        if (entries.has(entry)) continue;
        // Choose the first matching tool. The file path is outside the vault, and
        // there is no bound vault to consult in the working directory.
        const toolName = typeof group.matcher === 'string' ? group.matcher.split('|')[0] : undefined;
        const toolInput = toolName === 'Edit' || toolName === 'Write' ? { file_path: 'smoke.md' } : {};
        entries.set(entry, {
          hook_event_name: hookEventName,
          ...(toolName ? { tool_name: toolName, tool_input: toolInput } : {}),
        });
      }
    }
  }
  return entries;
}

type Check = (name: string, run: () => Promise<void>) => Promise<void>;
type RunEntry = (entry: string, args?: string[], options?: Pick<ChildOptions, 'input' | 'acceptResponse'>) => Promise<void>;

async function checkCli(check: Check, run: RunEntry, vault: string): Promise<void> {
  await check('CLI --help', () => run(CLI_ENTRY, ['--help']));
  await check('CLI init', () => run(CLI_ENTRY, ['init', '--vault', vault]));
  await check('CLI lint', () => run(CLI_ENTRY, ['lint', '--vault', vault, '--check']));
}

async function checkHooks(check: Check, run: RunEntry, packageFolder: string, cwd: string): Promise<void> {
  let entries: ReturnType<typeof hooksFrom>;
  try {
    entries = hooksFrom(packageFolder);
  } catch (error) {
    await check('hooks/hooks.json', () => Promise.reject(error));
    entries = new Map();
  }
  // Stop exercises the adapter and its handler without needing a transcript or binding.
  entries.set(CODEX_HOOK, { hook_event_name: 'Stop' });
  for (const [entry, event] of entries) {
    await check(entry, () => run(entry, [], { input: JSON.stringify({ ...event, cwd }) }));
  }
}

function isInitializeResult(line: string): boolean {
  let response: unknown;
  try { response = parseJson(line); } catch { return false; }
  if (!isRecord(response) || response.jsonrpc !== JSON_RPC_VERSION || response.id !== INITIALIZE_ID
    || 'error' in response || !isRecord(response.result)) return false;
  const { protocolVersion, capabilities, serverInfo } = response.result;
  return protocolVersion === MCP_PROTOCOL_VERSION && isRecord(capabilities)
    && isRecord(serverInfo) && typeof serverInfo.name === 'string' && serverInfo.name.length > 0
    && typeof serverInfo.version === 'string' && serverInfo.version.length > 0;
}

function serversFrom(packageFolder: string): [string, unknown][] {
  const manifest = registration(join(packageFolder, '.claude-plugin/plugin.json'));
  if (!isRecord(manifest) || !isRecord(manifest.mcpServers)) throw new Error('expected an mcpServers object');
  const servers = Object.entries(manifest.mcpServers);
  if (servers.length === 0) throw new Error('expected an MCP server');
  return servers;
}

async function checkMcp(check: Check, run: RunEntry, packageFolder: string): Promise<void> {
  let servers: ReturnType<typeof serversFrom>;
  try {
    servers = serversFrom(packageFolder);
  } catch (error) {
    await check('.claude-plugin/plugin.json', () => Promise.reject(error));
    return;
  }
  const request = {
    jsonrpc: JSON_RPC_VERSION, id: INITIALIZE_ID, method: 'initialize',
    params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'smoke-packed', version: '1.0.0' } },
  };
  for (const [name, command] of servers) {
    await check(`MCP initialize ${name}`, async () => {
      const { entry, args } = nodeEntry(command);
      await run(entry, args, { input: JSON.stringify(request) + '\n', acceptResponse: isInitializeResult });
    });
  }
}

function report(name: string, error?: unknown): void {
  if (error === undefined) console.log(`${name}: PASS`);
  else {
    const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
    console.error(`${name}: FAIL (${message})`);
  }
}

export async function runChecks(packageFolder: string, temporaryFolder: string, timeoutMs = CHILD_TIMEOUT_MS): Promise<boolean> {
  const environment = isolatedEnvironment(join(temporaryFolder, 'checks'));
  const run: RunEntry = (entry, args = [], options = {}) =>
    runChild(process.execPath, [resolve(packageFolder, entry), ...args], { ...environment, ...options, timeoutMs });
  let passed = true;
  const check: Check = async (name, action) => {
    try {
      await action();
      report(name);
    } catch (error) {
      passed = false;
      report(name, error);
    }
  };
  await checkCli(check, run, join(temporaryFolder, 'vault'));
  await checkHooks(check, run, packageFolder, environment.cwd);
  await checkMcp(check, run, packageFolder);
  return passed;
}

export async function main(args: string[]): Promise<number> {
  if (args.length) {
    const [flag, version, ...extra] = args;
    if (flag !== '--expect-node' || !version || extra.length) {
      console.error('usage: node scripts/smoke-packed.mjs [--expect-node <version>]');
      return EXIT_ERROR;
    }
    const expected = version.startsWith('v') ? version : `v${version}`;
    if (process.version !== expected) {
      console.error(`smoke-packed requires Node ${expected}, running ${process.version}`);
      return EXIT_ERROR;
    }
  }

  const folder = mkdtempSync(join(tmpdir(), 'rv-smoke-packed-'));
  try {
    let packageFolder: string;
    try {
      packageFolder = await pack(process.cwd(), folder);
      report('pack and unpack');
    } catch (error) {
      report('pack and unpack', error);
      return EXIT_FAIL;
    }
    return await runChecks(packageFolder, folder) ? EXIT_OK : EXIT_FAIL;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
