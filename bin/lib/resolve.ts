import path from 'node:path';
import { homedir } from 'node:os';
import nodeFs, { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { configPath, isBindingAcknowledged } from './trust.ts';
import { TYPE_FOLDER, walkEntries } from './fsutil.ts';
import { loadSchema } from './schema.ts';
import { loadProjectConfig, PROJECT_CONFIG_FILENAME } from './projectconfig.ts';
import { compareContainment, compareVaultLocations, isInside, mayBeInside, realLocation } from './containment.ts';
import { isRecord, parseJson } from './unknowns.ts';
import { HEX_RADIX, UNICODE_ESCAPE_DIGITS } from './units.ts';

type ConfigLocation = Parameters<typeof configPath>[0];
type FileSystem = Parameters<typeof compareContainment>[3];
type ProjectVaultOptions = {
  env?: ConfigLocation['env'] | undefined;
  platform?: ConfigLocation['platform'] | undefined;
  home?: string | undefined;
  fs?: FileSystem;
  readConfig?: (() => unknown) | undefined;
};
type ProjectVaultVerdict = { path: string; reason?: undefined; alreadyChosen?: undefined }
  | { path?: undefined; reason: string; alreadyChosen?: boolean };
type ProjectBinding = { vault?: string | undefined; path?: string | null | undefined; [key: string]: unknown };
type ResolveOptions = {
  flag?: unknown;
  env?: ConfigLocation['env'] | null | undefined;
  platform?: ConfigLocation['platform'] | null | undefined;
  home?: string | null | undefined;
  cwd?: string | null | undefined;
  workspaceDir?: string | null | undefined;
  fs?: FileSystem;
  readConfig?: (() => unknown) | null | undefined;
  readProjectConfig?: (() => ProjectBinding | null | undefined) | null | undefined;
};
// A project binding's path has passed the binding's checks.
// For --vault, the environment, user config and OS default, the resolver checks only
// for a non-empty string, so the brand records that the path came from the resolver.
export type VaultRoot = string & { readonly vaultRootBrand: never };
export type VaultResolution = { path: VaultRoot; source: 'flag' | 'project' | 'env' | 'config' | 'default' };

const PLUGIN_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OUTSIDE_PROJECT_VAULT: 'ERR_OUTSIDE_PROJECT_VAULT' = 'ERR_OUTSIDE_PROJECT_VAULT';
export const SHELL_SPECIAL_VAULT: 'ERR_SHELL_SPECIAL_VAULT' = 'ERR_SHELL_SPECIAL_VAULT';
// Characters that end or act inside a double-quoted shell word, and controls. A Windows path keeps its backslashes.
const SHELL_SPECIAL_RE = /[$`"\\\p{Cc}\u2028\u2029]/u;
const SHELL_SPECIAL_WINDOWS_RE = /[$`"\p{Cc}\u2028\u2029]/u;

// A binding's path for a message: one line, hidden characters escaped.
function bindingLocation(binding: string): string {
  return binding.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, (ch: string) => {
    const codePoint = ch.codePointAt(0);
    if (codePoint === undefined) throw new Error('resolveVault: expected a character in the binding path');
    const hex = codePoint.toString(HEX_RADIX);
    return hex.length > UNICODE_ESCAPE_DIGITS ? `\\u{${hex}}` : `\\u${hex.padStart(UNICODE_ESCAPE_DIGITS, '0')}`;
  });
}

function pathFor(platform: ConfigLocation['platform']) { return platform === 'win32' ? path.win32 : path.posix; }

function isVaultPath(value: unknown): value is VaultRoot { return typeof value === 'string' && value !== ''; }

export function realVaultPath(vault: VaultRoot): VaultRoot {
  const real = nodeFs.realpathSync.native(vault);
  if (!isVaultPath(real)) throw new Error('expected a real vault path');
  return real;
}

export function defaultVaultPath({ platform, home, env }: ConfigLocation): string {
  const platformPath = pathFor(platform);
  if (platform === 'win32') return platformPath.join(env.LOCALAPPDATA || platformPath.join(home, 'AppData', 'Local'), 'research-vault');
  if (platform === 'darwin') return platformPath.join(home, 'Library', 'Application Support', 'research-vault');
  return platformPath.join(env.XDG_DATA_HOME || platformPath.join(home, '.local', 'share'), 'research-vault');
}

export function fitStorePath({ platform, home, env }: ConfigLocation): string {
  const paths = pathFor(platform);
  const vault = defaultVaultPath({ platform, home, env });
  const stateHome = env.XDG_STATE_HOME;
  const state = stateHome && paths.isAbsolute(stateHome) ? paths.join(stateHome, 'research-vault')
    : platform === 'darwin' || platform === 'win32' ? paths.join(paths.dirname(vault), 'research-vault-state')
    : paths.join(home, '.local', 'state', 'research-vault');
  const store = paths.resolve(state, 'fit');
  if (isInside(vault, state, paths, null) || isInside(vault, store, paths)) {
    throw new Error('the fit store must be outside the default vault folder');
  }
  return store;
}

export { configPath } from './trust.ts';

function configuredVaultPath(ctx: ConfigLocation): string | null {
  const settingsFile = configPath(ctx);
  if (!existsSync(settingsFile)) return null;
  try {
    const config = parseJson(readFileSync(settingsFile, 'utf8'));
    if (!isRecord(config)) return null;
    const { vaultPath } = config;
    return isVaultPath(vaultPath) ? vaultPath : null;
  } catch { return null; }
}

export function checkProjectVault(vault: string, binding: string, {
  env = process.env, platform = process.platform, home = homedir(), fs = nodeFs,
  readConfig = () => configuredVaultPath({ env, platform, home }),
}: ProjectVaultOptions = {}): ProjectVaultVerdict {
  const choices = [() => env.RESEARCH_VAULT_PATH, readConfig, () => defaultVaultPath({ env, platform, home })];
  const platformPath = pathFor(platform);
  const outside = 'a vault outside its repository that is not one of your own';
  if (platformPath.isAbsolute(vault) && /^[\\/]{2}/.test(vault)) {
    // Comparing these spellings must not open a network share or a device.
    const bound = platformPath.normalize(vault);
    const comparable = (value: string) => platform === 'win32' ? value.toLowerCase() : value;
    for (const readChoice of choices) {
      const value = readChoice();
      if (typeof value !== 'string' || !value) continue;
      const choice = platformPath.normalize(value);
      if (comparable(choice) === comparable(bound)) return { path: choice };
    }
    return { reason: outside };
  }

  const base = path.dirname(binding);
  const vaultPath = path.resolve(base, vault);
  const inside = compareContainment(base, vaultPath, path, fs);
  if (inside === true) return { path: vaultPath };

  let unresolved = inside === null || mayBeInside(base, vaultPath, path, null);
  let alreadyChosen = false;
  for (const readChoice of choices) {
    const value = readChoice();
    if (typeof value !== 'string' || !value) continue;
    const choice = path.resolve(value);
    const same = compareVaultLocations(choice, vaultPath, path, fs);
    if (same === true) return { path: vaultPath };
    if (same === null) unresolved = true;
    if (path.relative(choice, vaultPath) === '') alreadyChosen = true;
  }
  return { reason: unresolved ? 'a vault that could not be resolved' : outside, alreadyChosen };
}

export function resolveVault(opts: ResolveOptions = {}): VaultResolution {
  const ctx = {
    flag: opts.flag ?? null,
    env: opts.env ?? process.env,
    platform: opts.platform ?? process.platform,
    home: opts.home ?? homedir(),
    cwd: opts.cwd ?? process.cwd(),
  };
  const readConfig = opts.readConfig ?? (() => configuredVaultPath(ctx));
  const readProjectConfig = opts.readProjectConfig ?? (() => {
    const hit = loadProjectConfig(ctx.cwd, { schema: loadSchema(PLUGIN_ROOT), workspaceDir: opts.workspaceDir });
    return hit ? { ...hit.config, path: hit.path } : null;
  });
  const flag = ctx.flag;
  if (isVaultPath(flag)) return { path: flag, source: 'flag' };
  const project = readProjectConfig();
  // A relative vault (what `init --project --vault research` writes) is relative to the
  // config file's directory, never to wherever the process happens to run.
  if (project?.vault) {
    const binding = path.resolve(project.path || path.join(ctx.cwd, PROJECT_CONFIG_FILENAME));
    const verdict = checkProjectVault(project.vault, binding, { ...ctx, readConfig, fs: opts.fs ?? nodeFs });
    // Skills and scripts put the vault path into shell lines. The vault value of a binding is the
    // repository's choice, so one that holds a character special to a shell is refused here. The
    // folders above the binding are where the user put the repository, and are not checked.
    const shellSafe = <Path extends string>(vaultPath: Path): Path => {
      const special = ctx.platform === 'win32' ? SHELL_SPECIAL_WINDOWS_RE : SHELL_SPECIAL_RE;
      // A link in the repository can give a plain value a real path with such a character, and a
      // skill may use the real path. So the real location counts too: its part below the binding's
      // folder when the vault is inside it, and all of it when it is outside. A location that cannot
      // be established is refused.
      let checked = '';
      // A network or device spelling is compared as text only, and is never opened.
      if (!/^[\\/]{2}/.test(project.vault ?? '')) {
        const files = opts.fs ?? nodeFs;
        const base = realLocation(path.dirname(binding), path, files);
        const realVault = realLocation(vaultPath, path, files);
        if (base === null || realVault === null) checked = '$';
        else if (realVault === base) checked = '';
        else checked = realVault.startsWith(base.endsWith(path.sep) ? base : base + path.sep) ? realVault.slice(base.length) : realVault;
      }
      if (special.test(project.vault ?? '') || special.test(checked)) {
        throw Object.assign(new Error(`The binding at ${bindingLocation(binding)} names a vault whose value or real location holds a character that is special to a shell ($, a backtick, a double quote, a backslash or a control character), or whose real location cannot be established. Rename the folder, or pass --vault to the command.`), { code: SHELL_SPECIAL_VAULT });
      }
      return vaultPath;
    };
    if (verdict.path) {
      if (!isVaultPath(verdict.path)) throw new Error('resolveVault: expected a path');
      return { path: shellSafe(verdict.path), source: 'project' };
    }

    if (isBindingAcknowledged(binding, ctx)) {
      const vaultPath = path.resolve(path.dirname(binding), project.vault);
      if (!isVaultPath(vaultPath)) throw new Error('resolveVault: expected a path');
      return { path: shellSafe(vaultPath), source: 'project' };
    }

    const location = bindingLocation(binding);
    const remedy = verdict.alreadyChosen ? 'Pass --vault to the command.'
      : 'Set RESEARCH_VAULT_PATH to that folder or pass --vault to the command.';
    throw Object.assign(new Error(`The binding at ${location} names ${verdict.reason}. Run research-vault trust in that project to approve the binding. ${remedy}`), { code: OUTSIDE_PROJECT_VAULT });
  }
  const envPath = ctx.env.RESEARCH_VAULT_PATH;
  if (isVaultPath(envPath)) return { path: envPath, source: 'env' };
  const cfg = readConfig();
  if (isVaultPath(cfg)) return { path: cfg, source: 'config' };
  const vaultPath = defaultVaultPath(ctx);
  if (!isVaultPath(vaultPath)) throw new Error('resolveVault: expected a path');
  return { path: vaultPath, source: 'default' };
}

// A write that resolved through the user config or the OS default did not come from the
// project the caller is standing in. Say where it went, so a capture run from the wrong
// directory does not land silently in another vault.
export function reportFallback({ path: vaultPath, source }: { path: string; source: VaultResolution['source'] }, stream: { write: (text: string) => void } = process.stderr): void {
  if (source !== 'config' && source !== 'default') return;
  const from = source === 'config' ? 'the user config' : 'the OS default';
  stream.write(`research-vault: no .research-vault.json found from the working directory; writing to ${vaultPath} (from ${from})\n`);
}

const VAULT_MARKERS = ['AGENTS.md', 'taxonomy.json', 'README.md', 'CLAUDE.md', 'GEMINI.md', 'meta'];
export function hasVaultContent(dir: string): boolean {
  return VAULT_MARKERS.some((marker: string) => existsSync(path.join(dir, marker))) || walkEntries(dir).length > 0;
}

export function isVault(folder: string): boolean {
  const stat = (name: string) => statSync(path.join(folder, name), { throwIfNoEntry: false });
  try {
    const hasLayout = stat('meta/freshness-policy.md')?.isFile()
      || (stat(TYPE_FOLDER.source)?.isDirectory() && stat(TYPE_FOLDER.note)?.isDirectory());
    if (!hasLayout) return false;
    if (stat('.vault-manifest.json')?.isFile()) return true;
    if (!stat('taxonomy.json')?.isFile()) return false;
    const taxonomy = parseJson(readFileSync(path.join(folder, 'taxonomy.json'), 'utf8'));
    return isRecord(taxonomy) && Object.hasOwn(taxonomy, 'artifact_type') && Object.hasOwn(taxonomy, 'verification_method');
  } catch { return false; }
}
