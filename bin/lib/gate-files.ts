import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import { codeFiles, codePathsRoot, extractCodeLinks, findWorkingCodeFile, langFor, readVersions, requireContainedCodeVault } from './codelinks.ts';
import { isInside } from './containment.ts';
import { isMarkdownDraft } from './evidence-files.ts';
import { expandFiles, insideFileFilter, SKIP_DIRS } from './files.ts';
import { linkedWorktreeTop, runGit } from './git.ts';
import type { GitOptions } from './git.ts';
import type { GateDecision } from './gate-decision.ts';
import type { SupersededBasis } from './gate-contract.ts';
import type { CodeContext, ManifestCache, VaultViews } from './gate-evidence.ts';
import { ledgerReader, relativeFile } from './gate-ledger.ts';
import type { ConfigReadOptions, ReadLedger } from './gate-ledger.ts';
import { findProjectConfig, loadProjectConfig } from './projectconfig.ts';
import { resolveVault } from './resolve.ts';
import { loadSchema } from './schema.ts';
import { screenName } from './screen.ts';
import type { ChargeReplay } from './gate-work.ts';
import { isRecord } from './unknowns.ts';

// `vaultPath` is where the excerpts a verdict rests on are looked up; without it such a verdict does not count.
export type GateOptions = ConfigReadOptions & { content?: Buffer | null | undefined; vaultPath?: string | undefined; code?: CodeContext | null; ledger?: ReadLedger; now?: Date; chargeReplay?: ChargeReplay; vaultViews?: VaultViews };
type ProjectConfig = NonNullable<ReturnType<typeof loadProjectConfig>>['config'];
type GateConfig = {
  vault?: ProjectConfig['vault'];
  gates?: { globs?: readonly string[] | null | undefined; exclude?: readonly string[] | null | undefined } | null | undefined;
  code?: Pick<NonNullable<ProjectConfig['code']>, 'globs'> & Partial<Pick<NonNullable<ProjectConfig['code']>, 'languages' | 'versions'>> | null;
};
export type GateStatus = {
  file: string; sha256: string; reviewHash: string; verdict: unknown; ts: unknown; units: string[]; reviewerChanged?: true; ended?: string[];
  pending: string[]; damaged?: number; replayLimited?: boolean; sharedReplayLimited?: true;
  superseded?: SupersededBasis[]; evidenceFiles?: readonly string[];
  content?: unknown; unfresh?: GateDecision['freshness']; unverified?: GateDecision['verification'];
};
type StagedGate = Omit<GateStatus, 'sha256' | 'reviewHash' | 'ts' | 'units' | 'pending'> & { missing?: number; differs?: string[] };

// A path matches as expandFiles finds it on disk: relative to the root
// it is expanded at (a pattern's leading ./ dropped, an absolute pattern against the absolute path), with no folder
// above it in SKIP_DIRS (expandFiles prunes those folders; a file of such a name it prunes for some patterns only, and
// it matches here). A pattern with a .. segment matches the absolute path as resolved against the root, so one that
// leaves the root gates nothing under it. On Node 26, path.matchesGlob and fs.globSync agree on * and **, which pass no dot name.
function match(root: string, file: string, globs: readonly string[]): boolean {
  const slash = (nativePath: string) => nativePath.split(sep).join('/');
  const rel = slash(relative(root, file));
  if (/^\.\.(\/|$)/.test(rel) || rel.split('/').slice(0, -1).some((folder: string) => SKIP_DIRS.has(folder))) return false;
  return globs.some((glob: string) => (glob.split('/').includes('..') ? matchesGlob(slash(file), slash(resolve(root, glob)))
    : isAbsolute(glob) ? matchesGlob(file, glob) : matchesGlob(rel, glob.replace(/^(\.\/)+/, ''))));
}

// gates.exclude takes a file out of gates.globs only: a workspace page and a code file with a link stay gated.
const isExcluded = (repoRoot: string, file: string, cfg: GateConfig | null | undefined) => match(repoRoot, file, cfg?.gates?.exclude ?? []);

const isGatedProse = (repoRoot: string, file: string, cfg: GateConfig | null | undefined) =>
  match(repoRoot, file, cfg?.gates?.globs ?? []) && !isExcluded(repoRoot, file, cfg);

export type GateFileSetup = {
  workspace: {
    find: (repoRoot: string, vaultPath: string) => string[];
    globs: readonly string[];
  };
};

export function createGateFiles({ pluginRoot, files, pageDeps, evidenceFilePaths, ledgerKey, gateStatus, missingEvidence }: {
  pluginRoot: string;
  files: GateFileSetup;
  pageDeps: (text: string, page: string) => string[];
  evidenceFilePaths: (text: string, page: string) => string[];
  ledgerKey: (repoRoot: string, filePath: string) => string;
  gateStatus: (repoRoot: string, filePath: string, opts: GateOptions) => GateStatus;
  missingEvidence: (repoRoot: string, filePath: string, vaultPath: string, units: readonly string[], cache: ManifestCache, content: Buffer | undefined, now: Date, views?: VaultViews) => number;
}) {
  const { workspace } = files;

  // The binding of this repo root and the language of a code.globs file under it, else null. A
  // binding found above the root belongs to another repo and is not read.
  function codeLang(repoRoot: string, filePath: string, opts?: ConfigReadOptions | null) {
    const hit = loadProjectConfig(resolve(repoRoot), { ...opts, schema: loadSchema(pluginRoot) });
    const cfg = hit && dirname(hit.path) === resolve(repoRoot) ? hit.config : null;
    if (!cfg?.code) return null;
    const abs = resolve(repoRoot, filePath);
    const preferredRoot = codePathsRoot(repoRoot, linkedWorktreeTop(dirname(abs)));
    // ponytail: expands code.globs per call; switch to path.matchesGlob if large repos make this slow.
    const match = findWorkingCodeFile(repoRoot, preferredRoot, abs,
      root => new Set(codeFiles(cfg, repoRoot, root)));
    return match && { cfg, codeRoot: match.root, lang: langFor(extname(match.file), cfg) };
  }

  function workingCodeContext(repoRoot: string, filePath: string, opts?: ConfigReadOptions | null): CodeContext | null {
    const language = codeLang(repoRoot, filePath, opts);
    return language && { lang: language.lang, versions: readVersions(language.cfg, language.codeRoot) };
  }

  function findWorkspaces(repoRoot: string, vaultPath: string): string[] {
    return workspace.find(repoRoot, vaultPath);
  }

  function matchesCodePath(root: string, file: string, config: GateConfig | null | undefined): boolean {
    return match(root, file, config?.code?.globs ?? []);
  }

  function affectedVersionKeys(root: string, config: GateConfig | null | undefined, affected: ReadonlySet<string>): Set<string> {
    return new Set(Object.entries(config?.code?.versions ?? {})
      .filter(([, { file }]) => affected.has(resolve(root, file))).map(([key]) => key));
  }

  function hasAffectedPin(file: string, config: GateConfig | null | undefined, keys: ReadonlySet<string>, content: Buffer | null): boolean {
    if (content === null) return false;
    const language = langFor(extname(file), config);
    return extractCodeLinks(content.toString('utf8'), language)
      .some(({ symbol, key }) => symbol !== null && key !== null && keys.has(key));
  }

  // Staged files that are gated, chosen by gateRule from their paths and index content (a clean one on disk only when it
  // is a regular file after any link is followed, as expandFiles finds it), each with the verdict for its
  // staged content by gateStatus's rule. A file git reports clean is judged by its working copy, the bytes gate record
  // hashed; one whose working copy differs or is gone, by the index blob as a checkout would write it (cat-file
  // --filters), so a changed file under a line-ending, ident or filter rule is judged in that checkout form. A gated
  // page not staged is judged when its content, read the same way, references a staged image or script (pageDeps, present or not). A page whose images or scripts differ between the index and
  // the working tree, an untracked one included, has no verdict and names them in `differs`; otherwise those files are
  // read from disk. A tracked code file with an attached pin is also judged when the pin's versions file is staged,
  // deleted or renamed. Declared versions come from the index, with a working-tree fallback for paths
  // absent from both the index and HEAD. Throws when git cannot be inspected or a required file cannot be read.
  // Each file is judged by its nearest binding (globs, vault and ledger), as `gate status` finds it, and by the one passed
  // in, found from cwd, when it has none above it. A nearest binding that cannot be read, or whose vault is refused, throws.
  // `flag` is --vault, which names the vault for every binding. Paths are printed relative to bindingRoot.
  // The index is the one git finds from cwd, so a worktree that inherits the binding above it is
  // judged by its own index, with the binding's globs and versions paths resolved at its own top; the ledger key stays
  // relative to the bound root, as `gate record` writes it.
  function stagedGates(bindingRoot: string, vaultPath: string, cfg?: GateConfig | null, cwd: string = bindingRoot, now: Date = new Date(), flag?: unknown, { ledger = ledgerReader() }: GateOptions = {}): StagedGate[] {
    function git(args: readonly string[], encoding?: BufferEncoding): string;
    function git(args: readonly string[], encoding: 'buffer'): Buffer;
    function git(args: readonly string[], encoding?: NonNullable<GitOptions['encoding']>): string | Buffer {
      // Node stops a child after 1 MiB of output by default; a list of names or a page can be longer.
      try { return runGit(['--literal-pathspecs', ...args], { cwd, timeout: 0, maxBuffer: Infinity, stderr: 'pipe', encoding }); } catch (err) {
        const cmd = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
        const message = isRecord(err) ? err.stderr || err.message : undefined;
        throw new Error(`git ${cmd.join(' ')} failed in ${cwd}: ${String(message).trim().split('\n').at(-1)}`);
      }
    }
    const top = git(['rev-parse', '--show-toplevel']).trim();
    const paths = (out: string) => out.split('\0').filter(Boolean).map((gitPath: string) => resolve(top, gitPath));
    // A submodule (gitlink) holds no file to judge; T is a type change (a link replaced by a file, or the reverse).
    const staged = new Set(paths(git(['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '--ignore-submodules=all', '-z'])));
    const affected = new Set(paths(git(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=ACDMRT', '--ignore-submodules=all', '-z'])));
    // Tracked files whose working copy differs from the index or is gone.
    const dirty = new Set(paths(git(['diff', '--name-only', '--ignore-submodules=all', '-z'])));
    const blobs = new Map<string, Buffer>();
    const blob = (filePath: string) => {
      const cached = blobs.get(filePath);
      if (cached !== undefined) return cached;
      const bytes = git(['cat-file', '--filters', `:0:${relativeFile(top, filePath)}`], 'buffer');
      blobs.set(filePath, bytes);
      return bytes;
    };
    // The bytes a file is judged by; null for a clean file that cannot be read.
    const read = (filePath: string, regular = false) => {
      if (dirty.has(filePath) || !existsSync(filePath)) return blob(filePath);
      try {
        // Tracked links may resolve to a directory or special file in the working tree.
        return regular && !statSync(filePath).isFile() ? null : readFileSync(filePath);
      } catch { return null; }
    };
    const indexEntries = staged.size || affected.size
      ? git(['ls-files', '--stage', '--full-name', '-z', '--', top]).split('\0').filter(Boolean).map(entry => {
        const separator = entry.indexOf('\t');
        return { path: resolve(top, entry.slice(separator + 1)), stageZero: entry.slice(0, separator).endsWith(' 0') };
      })
      : [];
    const indexPaths = new Set(indexEntries.filter(entry => entry.stageZero).map(entry => entry.path));
    let head: string | undefined;
    const versionTexts = new Map<string, string>();
    function readStagedVersionsFile(filePath: string): string {
      if (!isInside(top, filePath, undefined, null) || !isInside(top, filePath)) throw new Error('versions file is outside the Git repository');
      const cached = versionTexts.get(filePath);
      if (cached !== undefined) return cached;
      const gitPath = relativeFile(top, filePath);
      if (indexPaths.has(filePath)) {
        const text = git(['cat-file', 'blob', `:0:${gitPath}`]);
        versionTexts.set(filePath, text);
        return text;
      }
      // rev-parse emits no revision for an unborn HEAD.
      head ??= git(['rev-parse', '--revs-only', 'HEAD']).trim();
      if (head && paths(git(['ls-tree', '--full-tree', '--name-only', '-z', head, '--', gitPath])).includes(filePath)) {
        throw new Error('versions file was deleted from the index');
      }
      const text = readFileSync(filePath, 'utf8');
      versionTexts.set(filePath, text);
      return text;
    }
    const deps = new Map<string, { page: string[]; evidence: string[] }>();
    const depsOf = (pagePath: string) => {
      const cached = deps.get(pagePath);
      if (cached !== undefined) return cached;
      const text = read(pagePath)?.toString('utf8') ?? '';
      const files = { page: pageDeps(text, pagePath), evidence: isMarkdownDraft(pagePath) && !gatedCode(pagePath) ? evidenceFilePaths(text, pagePath) : [] };
      deps.set(pagePath, files);
      return files;
    };
    // Git reports physical paths. Use the physical binding root for ledger keys and output paths too.
    const repoRoot = realpathSync(bindingRoot);
    const bind = (root: string, findVault: () => string, config: GateConfig | null | undefined) => {
      const cache: ManifestCache = {};
      // Gate staged passes the top of the index it judges.
      const globRoot = codePathsRoot(root, top);
      const keys = affectedVersionKeys(globRoot, config, affected);
      let versions: CodeContext['versions'] | undefined;
      let vault: string | undefined;
      let rule: ReturnType<typeof gateRule> | undefined;
      const getVault = () => vault ??= findVault();
      return {
        root, globRoot, config, keys, cache, getVault,
        gates: (file: string, content: () => Buffer) => (rule ??= gateRule(globRoot, getVault(), config))(file, content),
        codeContext: (file: string): CodeContext | null => {
          if (!matchesCodePath(globRoot, file, config)) return null;
          if (config?.vault !== undefined) requireContainedCodeVault(root, config.vault);
          return { lang: langFor(extname(file), config), versions: versions ??= readVersions(config, globRoot, readStagedVersionsFile) };
        },
      };
    };
    const fallback = bind(repoRoot, () => vaultPath, cfg);
    const bindings = new Map([[repoRoot, fallback]]);
    const bindingErrors = new Map<string, Error>();
    const bindingOf = (filePath: string) => {
      // Only the path is wanted here: the binding is read below, where an error can name it.
      const found = findProjectConfig(dirname(filePath), { readFileSync: () => '' });
      if (!found) return fallback;
      const root = dirname(found.path);
      const known = bindings.get(root);
      if (known) return known;
      const priorError = bindingErrors.get(root);
      if (priorError) throw priorError;
      let config;
      try { config = loadProjectConfig(root, { schema: loadSchema(pluginRoot) })?.config; } catch (err) {
        const error = new Error(`${screenName(found.path)}: ${err instanceof Error ? err.message : err}`);
        bindingErrors.set(root, error);
        throw error;
      }
      const binding = bind(root, () => resolveVault({ flag, cwd: root }).path, config);
      bindings.set(root, binding);
      return binding;
    };
    const gatedCode = (pagePath: string) => {
      try {
        const { globRoot, config } = bindingOf(pagePath);
        return matchesCodePath(globRoot, pagePath, config);
      } catch { return false; }
    };
    const gates = (filePath: string, content: () => Buffer) => bindingOf(filePath).gates(filePath, content);
    const own = [...staged].filter((stagedFile: string) => (dirty.has(stagedFile) || !existsSync(stagedFile) || statSync(stagedFile).isFile()) && gates(stagedFile, () => blob(stagedFile)));
    // Read tracked drafts from the index when their working copy differs. Only an HTML page can depend on a
    // script or image, and only a Markdown draft can name repository evidence. Deleted evidence still selects its draft.
    const tracked = indexEntries.map(entry => entry.path);
    const isGated = (pagePath: string) => gates(pagePath, () => read(pagePath) ?? Buffer.alloc(0));
    const mayBeGated = (pagePath: string) => { try { return isGated(pagePath); } catch { return true; } };
    const hasStagedDependency = (pagePath: string) => {
      const { page, evidence } = depsOf(pagePath);
      return page.some(file => staged.has(file)) || evidence.some(file => affected.has(file));
    };
    const others = tracked.filter(pagePath => (extname(pagePath) === '.html' || isMarkdownDraft(pagePath))
      && !staged.has(pagePath) && (dirty.has(pagePath) || existsSync(pagePath) && statSync(pagePath).isFile())
      && mayBeGated(pagePath) && hasStagedDependency(pagePath) && isGated(pagePath));
    const affectedCode = (file: string) => {
      let binding;
      // A tracked file alone does not make its binding relevant to the staged changes.
      try { binding = bindingOf(file); } catch { return false; }
      const { globRoot, config, keys } = binding;
      return keys.size > 0 && matchesCodePath(globRoot, file, config) && hasAffectedPin(file, config, keys, read(file, true));
    };
    const pages = new Set([...own, ...others]);
    if (affected.size) {
      // Check the binding before looking for pinned code: an unreadable binding cannot tell us which paths declare
      // versions, and a deleted path or the old name of a rename may be absent from both staged and tracked.
      for (const file of affected) bindingOf(file).getVault();
      for (const file of tracked) {
        if (!pages.has(file) && affectedCode(file)) pages.add(file);
      }
    }
    const all = [...new Set([...pages].flatMap(page => depsOf(page).page))];
    const inside = all.filter(dependency => !/^\.\.(\/|$)/.test(relativeFile(top, dependency)));
    // A script or image outside the index differs when it exists. An untracked evidence file is allowed.
    const differ = new Set(all.filter(dependency => !inside.includes(dependency) && existsSync(dependency)));
    if (inside.length) {
      for (const dirtyDependency of paths(git(['diff', '--name-only', '-z', '--', ...inside]))) differ.add(dirtyDependency);
      for (const untrackedDependency of paths(git(['ls-files', '--others', '--full-name', '-z', '--', ...inside]))) differ.add(untrackedDependency);
    }
    const vaultViews: VaultViews = new Map();
    return [...pages].map((pagePath: string) => {
      const content = read(pagePath) ?? undefined;
      const { root, cache, getVault, codeContext } = bindingOf(pagePath);
      const vault = getVault();
      const code = codeContext(pagePath);
      const { verdict, units, pending: _pending, sha256: _sha256, reviewHash: _reviewHash, ts: _ts, evidenceFiles, ...status } =
        gateStatus(root, pagePath, { content, vaultPath: vault, code, ledger, now, vaultViews });
      const missing = verdict || code || status.replayLimited ? 0 : missingEvidence(root, pagePath, vault, units, cache, content, now, vaultViews);
      const { page, evidence } = depsOf(pagePath);
      const evidenceDiffers = evidence.filter(file => dirty.has(file) || (affected.has(file) && !indexPaths.has(file) && existsSync(file)));
      const differs = [...new Set([...page.filter(file => differ.has(file)), ...evidenceDiffers])].map(file => ledgerKey(repoRoot, file));
      return { ...status, file: relativeFile(repoRoot, pagePath), verdict: differs.length ? null : verdict,
        ...(!evidenceDiffers.length && evidenceFiles && { evidenceFiles }), ...(missing && { missing }), ...(differs.length && { differs }) };
    });
  }

  // What the gate reviews as a draft: workspace pages and gates.globs, without linked code.
  function gatedDraftRule(repoRoot: string, vaultPath: string, cfg: GateConfig | null | undefined) {
    const workspaces = findWorkspaces(repoRoot, vaultPath);
    return (file: string) => workspaces.some((ws: string) => match(ws, file, workspace.globs)) || isGatedProse(repoRoot, file, cfg);
  }

  // gatedFiles's rule for one file (absolute, under repoRoot) whose content `read()` returns, read only for a code.globs
  // match: what gate staged applies to the index.
  function gateRule(repoRoot: string, vaultPath: string, cfg: GateConfig | null | undefined) {
    const isDraft = gatedDraftRule(repoRoot, vaultPath, cfg);
    return (file: string, read: () => Buffer) => (
      isDraft(file)
      || (matchesCodePath(repoRoot, file, cfg) && extractCodeLinks(read().toString('utf8'), langFor(extname(file), cfg)).some((link: ReturnType<typeof extractCodeLinks>[number]) => link.symbol))
    );
  }

  function gatedSelections(repoRoot: string, vaultPath: string, cfg?: GateConfig | null) {
    const inside = insideFileFilter(repoRoot);
    const workspaceFiles = findWorkspaces(repoRoot, vaultPath).flatMap((ws: string) => expandFiles(workspace.globs, ws)).filter(inside);
    const selections = new Map<string, boolean>(workspaceFiles.map(file => [file, false]));
    const globs = cfg?.gates?.globs ?? [];
    if (globs.length) {
      for (const file of expandFiles(globs, resolve(repoRoot))) {
        if (!selections.has(file) && inside(file) && !isExcluded(repoRoot, file, cfg)) selections.set(file, true);
      }
    }
    for (const codeFile of codeFiles(cfg, repoRoot).filter(inside)) {
      if (extractCodeLinks(readFileSync(codeFile, 'utf8'), langFor(extname(codeFile), cfg)).some(link => link.symbol)) selections.set(codeFile, false);
    }
    return Array.from(selections, ([file, globOnly]) => ({ file, globOnly }));
  }

  function gatedFiles(repoRoot: string, vaultPath: string, cfg?: GateConfig | null): string[] {
    return gatedSelections(repoRoot, vaultPath, cfg).map(({ file }) => file);
  }

  return { codeLang, findWorkspaces, gatedDraftRule, gatedFiles, gatedSelections, stagedGates, workingCodeContext };
}
