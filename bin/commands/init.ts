import { cpSync, mkdirSync, existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema } from '../lib/schema.ts';
import { generateAgentsMd } from '../lib/agentsmd.ts';
import { checkProjectVault, resolveVault, realVaultPath, hasVaultContent, isVault } from '../lib/resolve.ts';
import { publishManifest, snapshotManifest } from '../lib/manifest-stamp.ts';
import { ENTRY_FOLDERS, writeAtomic } from '../lib/fsutil.ts';
import { compileVault } from '../lib/indexview.ts';
import { scaffoldProjectConfig, quotedGlob } from '../lib/projectconfig.ts';
import { acknowledgeBinding, configPathIfAvailable } from '../lib/trust.ts';
import { csvList, textFlag } from '../lib/args.ts';
import { assertInsideVault, compareVaultLocations, displayPath, VAULT_PATH_OUTSIDE } from '../lib/containment.ts';
import { errorCode } from '../lib/unknowns.ts';
import { screenName } from '../lib/screen.ts';
import type { parseArgs } from '../lib/args.ts';
import type { VaultRoot } from '../lib/resolve.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';
import { lockRefusal, tryWriterLock } from '../lib/writer-lock.ts';
import type { HeldVault } from '../lib/writer-lock.ts';

type InitOptions = {
  vaultPath: VaultRoot;
  absolutePath?: string | undefined;
  pluginRoot?: string | undefined;
  force?: boolean | undefined;
  now?: unknown;
};
type InitResult = { created: false; reason: string; vaultPath: string; exitCode?: typeof EXIT_ERROR } | { created: true; vaultPath: string };
type TemplateState = 'absent' | 'same' | 'differs' | 'added' | 'replaced';
type MetaChoice = { add?: boolean; replace?: readonly string[] };
type RefreshResult = { refreshed: false; reason: string; vaultPath: string; exitCode?: typeof EXIT_ERROR }
  | { refreshed: true; vaultPath: string; states: { path: string; state: TemplateState }[] };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function writeVaultDocs(vaultPath: string, pluginRoot: string): void {
  const docs = join(vaultPath, 'AGENTS.md');
  const taxonomy = join(vaultPath, 'taxonomy.json');
  const content = generateAgentsMd(loadSchema(pluginRoot));
  assertInsideVault(vaultPath, docs);
  assertInsideVault(vaultPath, taxonomy);
  writeFileSync(docs, content, 'utf8');
  // Copy the canonical taxonomy verbatim — single source of truth, no hand-maintained duplicate.
  cpSync(join(pluginRoot, 'schema', 'taxonomy.json'), taxonomy);
}

export function runInit({ vaultPath: resolvedPath, absolutePath: vaultPath = resolvedPath, pluginRoot = PLUGIN_ROOT, force = false, now }: InitOptions): InitResult {
  const nonEmpty = { created: false, reason: 'target vault is non-empty (use --force to overwrite)', vaultPath } satisfies InitResult;
  if (!force && existsSync(vaultPath) && hasVaultContent(vaultPath)) return nonEmpty;
  assertInsideVault(vaultPath, vaultPath);
  mkdirSync(vaultPath, { recursive: true });
  const root = realVaultPath(resolvedPath);
  const acquired = tryWriterLock(root, 'init', now instanceof Date ? now : new Date());
  if (acquired.stage !== undefined) {
    return { created: false, reason: lockRefusal(root, acquired).line, vaultPath, exitCode: EXIT_ERROR };
  }
  try {
    if (!force && hasVaultContent(acquired.held)) return nonEmpty;
    scaffoldVault(acquired.held, pluginRoot, now);
    return { created: true, vaultPath };
  } finally {
    acquired.release();
  }
}

function scaffoldVault(vaultPath: HeldVault, pluginRoot: string, now: unknown): void {
  cpSync(join(pluginRoot, 'vault-template'), vaultPath, { recursive: true, filter: (_src: string, dest: string) => {
    assertInsideVault(vaultPath, dest);
    return true;
  } });
  // Create the six entry folders (+ attachments) explicitly — there are no INDEX.md
  // placeholders; the manifest is the index.
  for (const folder of [...ENTRY_FOLDERS, join('sources', '_attachments')]) {
    const path = join(vaultPath, folder);
    assertInsideVault(vaultPath, path);
    mkdirSync(path, { recursive: true });
  }
  writeVaultDocs(vaultPath, pluginRoot);
  publishManifest(vaultPath, snapshotManifest(vaultPath, now));
  try { compileVault(vaultPath, now); } catch (error) { if (errorCode(error) === VAULT_PATH_OUTSIDE) throw error; }
}

function metaTemplates(templateRoot: string): string[] {
  return readdirSync(join(templateRoot, 'meta'), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(templateRoot, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

// Regenerate the schema-derived docs for an existing vault and report template
// differences. Only explicit meta flags update template files.
export function refreshDocs({ vaultPath, pluginRoot = PLUGIN_ROOT, meta = {} }: {
  vaultPath: string; pluginRoot?: string | undefined; meta?: MetaChoice;
}): RefreshResult {
  if (!isVault(vaultPath)) {
    return { refreshed: false, reason: `target is not an existing vault: ${screenName(vaultPath)}. Name the vault's folder with --vault`, vaultPath };
  }
  const templateRoot = join(pluginRoot, 'vault-template');
  const templates = metaTemplates(templateRoot);
  const unknown = meta.replace?.find(path => !templates.includes(path));
  if (unknown !== undefined) {
    const reason = `init: --meta-overwrite: ${screenName(unknown)} is no template file. The template has ${templates.join(', ')}`;
    return { refreshed: false, reason, vaultPath, exitCode: EXIT_ERROR };
  }
  // Read and validate every destination before regenerating the docs.
  const plan = templates.map(path => {
    const destination = join(vaultPath, path);
    assertInsideVault(vaultPath, destination);
    const template = readFileSync(join(templateRoot, path), 'utf8');
    let present: Buffer | null;
    try {
      present = lstatSync(destination, { throwIfNoEntry: false }) ? readFileSync(destination) : null;
    } catch (error) {
      throw new Error(`${path} cannot be read (${errorCode(error) ?? 'no code'}); nothing was written`);
    }
    const named = meta.replace?.includes(path);
    const found = present === null ? 'absent' : present.equals(Buffer.from(template)) ? 'same' : 'differs';
    const state: TemplateState = found === 'absent' && (meta.add || named) ? 'added'
      : found === 'differs' && named ? 'replaced' : found;
    return { path, destination, template, state };
  });
  writeVaultDocs(vaultPath, pluginRoot);
  for (const { destination, template, state } of plan) {
    if (state !== 'added' && state !== 'replaced') continue;
    mkdirSync(dirname(destination), { recursive: true });
    writeAtomic(destination, template, { vaultPath, exclusive: state === 'added' });
  }
  return { refreshed: true, vaultPath, states: plan.map(({ path, state }) => ({ path, state })) };
}

export function profileHint(platform: string, vaultPath: string): string {
  if (platform === 'win32') return `Set vault path (PowerShell):\n  [Environment]::SetEnvironmentVariable("RESEARCH_VAULT_PATH","${vaultPath}","User")`;
  return `Add to your shell profile:\n  export RESEARCH_VAULT_PATH="${vaultPath}"`;
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const metaOverwrite = textFlag(args, 'meta-overwrite');
  const meta = { add: args['meta-add'] === true, replace: csvList(metaOverwrite) };
  if (meta.add || metaOverwrite !== undefined) {
    const problem = !args['refresh-docs'] || args.project ? '--meta-add and --meta-overwrite go with --refresh-docs only'
      : metaOverwrite !== undefined && !meta.replace.length ? '--meta-overwrite needs a path such as meta/freshness-policy.md' : null;
    if (problem !== null) { process.stderr.write(`init: ${problem}\n`); return EXIT_ERROR; }
  }
  // `init --project` binds the CURRENT repo to a vault by writing a .research-vault.json
  // here; it does not scaffold a vault. The vault itself is resolved as usual.
  if (args.project) {
    // --code-links <glob,glob> adds the `code` block (spec 15); scaffoldProjectConfig checks it needs a relative vault.
    const codeLinks = csvList(args['code-links']);
    const globs = csvList(args.globs);
    const quoted = quotedGlob([...codeLinks, ...globs]);
    if (quoted) { process.stderr.write(`init: ${quoted}\n`); return EXIT_ERROR; }
    const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
    const topics = csvList(args.topics);
    const domain = textFlag(args, 'domain');
    const volatility = textFlag(args, 'volatility');
    try {
      let writtenBytes: Buffer | undefined;
      const target = scaffoldProjectConfig(process.cwd(), {
        vault: vaultPath, domain, topics, globs, volatility, codeLinks, schema: loadSchema(PLUGIN_ROOT),
      }, { writeFileSync(target: string, content: string, options: { encoding: 'utf8'; flag: 'wx' }) {
        writtenBytes = Buffer.from(content, options.encoding);
        writeFileSync(target, content, options);
      } });
      let acknowledged = false;
      try { acknowledgeBinding(target, { bytes: writtenBytes, now }); acknowledged = true; } catch {
        process.stderr.write('Could not record the acknowledgement; run research-vault trust to record it.\n');
      }
      process.stdout.write(`Bound this repo to ${vaultPath} via ${target}.\n`);
      if (!acknowledged && !checkProjectVault(vaultPath, target).path) {
        process.stderr.write('Warning: this binding names a vault outside the repository. It will be used only when RESEARCH_VAULT_PATH points at it or --vault is passed.\n');
      }
      if (codeLinks.length) {
        process.stdout.write(`Code links on for ${codeLinks.join(', ')}: in ${target}, add a code.versions key ({ file, pattern }) per dependency to pin to, and a code.languages row ({ comment, decl }) for a language the plugin does not ship.\n`);
      }
      return EXIT_OK;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      process.stderr.write(error.message + '\n');
      return EXIT_FAIL;
    }
  }
  if (args['refresh-docs']) {
    const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
    const refreshOutcome = refreshDocs({ vaultPath, meta });
    if (!refreshOutcome.refreshed) { process.stderr.write(refreshOutcome.reason + '\n'); return refreshOutcome.exitCode ?? EXIT_FAIL; }
    process.stdout.write(`Refreshed AGENTS.md + taxonomy.json at ${vaultPath} (entries and .gitignore untouched).\n`);
    for (const { path, state } of refreshOutcome.states) process.stdout.write(`meta: ${path} ${state}\n`);
    if (refreshOutcome.states.some(({ state }) => state === 'absent' || state === 'differs')) {
      process.stdout.write(`Compare with ${displayPath(join(PLUGIN_ROOT, 'vault-template'))}. --meta-add writes the absent files, --meta-overwrite <path>[,<path>] replaces the named ones.\n`);
    }
    return EXIT_OK;
  }
  const { path: resolvedPath, source } = resolveVault({ flag: args.vault ?? null });
  const vaultPath = resolve(resolvedPath);
  const initialization = runInit({ vaultPath: resolvedPath, absolutePath: vaultPath, force: !!args.force, now });
  if (!initialization.created) { process.stderr.write(initialization.reason + '\n'); return initialization.exitCode ?? EXIT_FAIL; }
  const home: string | undefined = process.env.HOME || process.env.USERPROFILE || undefined;
  const cfg = configPathIfAvailable({ platform: process.platform, home, env: process.env });
  // Only set the global discovery pointer when establishing the default vault:
  // when none exists yet, or when explicitly requested. Never silently hijack an
  // existing default (e.g. a throwaway `init --vault /tmp/x` must not steal it).
  if (cfg === null) {
    process.stdout.write(`Initialized vault at ${vaultPath} (resolved via ${source}).\n`);
    process.stdout.write('Default pointer not written: no home folder is set (HOME or USERPROFILE).\n');
  } else if (args['set-default'] || !existsSync(cfg)) {
    mkdirSync(dirname(cfg), { recursive: true });
    writeFileSync(cfg, JSON.stringify({ vaultPath }, null, JSON_INDENT), 'utf8');
    process.stdout.write(`Initialized vault at ${vaultPath} (resolved via ${source}); set as default.\n`);
  } else {
    process.stdout.write(`Initialized vault at ${vaultPath} (resolved via ${source}). Default pointer unchanged (use --set-default to repoint).\n`);
  }
  const envVault = process.env.RESEARCH_VAULT_PATH;
  const later = resolveVault({ home, readProjectConfig: () => null });
  const relativeEnvVault = !!envVault && !isAbsolute(envVault);
  if (envVault && (relativeEnvVault || compareVaultLocations(envVault, vaultPath) !== true)) {
    process.stdout.write(`RESEARCH_VAULT_PATH is set to "${envVault}" and takes precedence over the default pointer; commands will use that folder until the variable is changed or unset.\n`);
  }
  if (relativeEnvVault || !isAbsolute(later.path) || compareVaultLocations(later.path, vaultPath) !== true) {
    process.stdout.write(profileHint(process.platform, vaultPath) + '\n');
  }
  return EXIT_OK;
}
