import nodePath from 'node:path';
import nodeFs from 'node:fs';
import { errorCode } from './unknowns.ts';
import { HEX_RADIX, UNICODE_ESCAPE_DIGITS } from './units.ts';

type PathOperations = Pick<typeof nodePath, 'resolve' | 'join' | 'dirname' | 'basename' | 'sep' | 'relative' | 'isAbsolute'>;
type Realpath = (path: string) => string;
type FileSystem = {
  realpathSync: Realpath & { native?: Realpath };
  readonly lstatSync?: (path: string) => unknown;
  statSync?: (path: string) => { isDirectory(): boolean };
};

// Resolve the longest existing prefix of `target`, keeping the missing tail
// lexical. An existing entry whose resolution fails leaves containment unknown.
function realResolve(target: string, paths: PathOperations, fs: FileSystem): { path: string; prefix: string } | null {
  const resolved = paths.resolve(target);
  const tail: string[] = [];
  const inspectEntry = typeof fs.lstatSync === 'function';
  let cur = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(cur) : fs.realpathSync(cur);
      return { path: tail.length ? paths.join(real, ...tail) : real, prefix: real };
    } catch (err) {
      let code = errorCode(err);
      if (inspectEntry) {
        try {
          fs.lstatSync(cur);
          return null;
        } catch (entryErr) {
          code = errorCode(entryErr);
        }
      }
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG') return null;
      const parent = paths.dirname(cur);
      if (parent === cur) return inspectEntry ? null : { path: resolved, prefix: resolved };
      tail.unshift(paths.basename(cur));
      cur = parent;
    }
  }
}

// The real location of a path: its longest existing part resolved, the rest as written. Null when
// an existing part cannot be resolved.
export function realLocation(target: string, paths: PathOperations = nodePath, fs: FileSystem = nodeFs): string | null {
  return realResolve(target, paths, fs)?.path ?? null;
}

// Return null for unknown containment. With no filesystem, use lexical paths.
export function compareContainment(parent: string | null | undefined, child: string | null | undefined, paths: PathOperations = nodePath, fs: FileSystem | null = paths === nodePath ? nodeFs : null): boolean | null {
  if (!parent || !child) return null;
  const par = fs ? realResolve(parent, paths, fs)?.path : paths.resolve(parent);
  const chi = fs ? realResolve(child, paths, fs)?.path : paths.resolve(child);
  if (par === undefined || chi === undefined) return null;
  if (fs) {
    const prefix = par.endsWith(paths.sep) ? par : par + paths.sep;
    return chi === par || chi.startsWith(prefix);
  }
  const rel = paths.relative(par, chi);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + paths.sep) && !paths.isAbsolute(rel));
}

// Use when an operation requires known containment.
export function isInside(parent: string | null | undefined, child: string | null | undefined, paths: PathOperations = nodePath, fs: FileSystem | null = paths === nodePath ? nodeFs : null): boolean {
  return compareContainment(parent, child, paths, fs) === true;
}

// An allowlisted folder must resolve to its own place under the workspace.
export function isInsideWorkspaceFolder(workspace: string, folder: string, target: string = folder): boolean {
  const realWorkspace = realResolve(workspace, nodePath, nodeFs)?.path;
  const realFolder = realResolve(folder, nodePath, nodeFs)?.path;
  const name = nodePath.basename(folder);
  if (!realWorkspace || !realFolder || !name || nodePath.dirname(realFolder) !== realWorkspace) return false;
  if (realFolder !== nodePath.join(realWorkspace, name)) {
    if (nodePath.basename(realFolder).toLowerCase() !== name.toLowerCase()) return false;
    // A case-insensitive lookup can return the stored spelling of a real directory.
    // On a case-sensitive volume, a link to a differently spelled sibling is refused.
    try { if (!nodeFs.lstatSync(folder).isDirectory()) return false; } catch { return false; }
  }
  return target === folder || isInside(realFolder, target);
}

export const VAULT_PATH_OUTSIDE: 'VAULT_PATH_OUTSIDE' = 'VAULT_PATH_OUTSIDE';

const PATH_CONTROLS_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
const ESCAPED_PATH_MARKER = ' [path escaped]';

export function escapePathControls(path: string): string {
  // Escape supplementary matches as two JSON-compatible UTF-16 escapes.
  return path.replace(PATH_CONTROLS_RE, (ch: string) =>
    ch.split('').map((unit: string) => `\\u${unit.charCodeAt(0).toString(HEX_RADIX).padStart(UNICODE_ESCAPE_DIGITS, '0')}`).join(''));
}

export function quotedPath(path: string): string {
  const quoted = escapePathControls(JSON.stringify(path));
  return quoted === `"${path}"` ? quoted : quoted + ESCAPED_PATH_MARKER;
}

// Quote paths containing hidden characters or a literal \u followed by four hex digits,
// or starting with a double quote and ending with the marker, so every output can be decoded.
export function displayPath(path: string): string {
  const needsQuotes = path.search(PATH_CONTROLS_RE) !== -1 || /\\u[0-9a-fA-F]{4}/.test(path)
    || (path.startsWith('"') && path.endsWith(ESCAPED_PATH_MARKER));
  return needsQuotes ? quotedPath(path) : path;
}

function missingOr(workspacePath: string, type: 'isDirectory' | 'isFile'): boolean {
  try {
    const entry = nodeFs.lstatSync(workspacePath, { throwIfNoEntry: false });
    return !entry || entry[type]();
  } catch { return false; }
}

export function assertInsideWorkspaceFolder(workspace: string, folder: string, target: string = folder, { regular = false }: { regular?: boolean } = {}): void {
  const name = nodePath.basename(folder) + '/';
  const refuse = (place: string): never => {
    throw Object.assign(new Error(`${escapePathControls(place)}: path is outside its workspace folder or cannot be resolved`), { code: VAULT_PATH_OUTSIDE });
  };
  if (!isInsideWorkspaceFolder(workspace, folder) || !missingOr(folder, 'isDirectory')) refuse(name);
  if (target === folder) return;
  if (!isInsideWorkspaceFolder(workspace, folder, target) || !isInside(folder, nodePath.dirname(target))
      || (regular && !missingOr(target, 'isFile'))) {
    const rel = isInside(folder, target, nodePath, null) ? nodePath.relative(folder, target) : '';
    refuse(name + rel.split(nodePath.sep).join('/'));
  }
}

export function assertInsideVault(vaultPath: string, path: string): void {
  const rel = nodePath.relative(vaultPath, path);
  // Rename and removal also modify the directory holding the name.
  if (!isInside(vaultPath, path) || (rel && !isInside(vaultPath, nodePath.dirname(path)))) {
    throw Object.assign(new Error(`${rel || '.'}: path is outside the vault or cannot be resolved`), { code: VAULT_PATH_OUTSIDE });
  }
}

// Compare canonical locations, including missing paths with a known directory prefix.
// Return null when resolution could not establish a location.
export function compareVaultLocations(firstPath: unknown, secondPath: unknown, paths: PathOperations = nodePath, fs: FileSystem | null = paths === nodePath ? nodeFs : null): boolean | null {
  if (typeof firstPath !== 'string' || !firstPath || typeof secondPath !== 'string' || !secondPath || !fs) return false;
  const first = realResolve(firstPath, paths, fs);
  const second = realResolve(secondPath, paths, fs);
  if (!first || !second) return null;
  if (first.path !== second.path) return false;
  try {
    for (const prefix of new Set([first.prefix, second.prefix])) {
      if (fs.statSync === undefined) return null;
      if (!fs.statSync(prefix).isDirectory()) return prefix === first.path ? false : null;
    }
    return true;
  } catch { return null; }
}

// Use when an operation requires known separation.
export function mayBeInside(parent: string | null | undefined, child: string | null | undefined, paths: PathOperations = nodePath, fs: FileSystem | null = paths === nodePath ? nodeFs : null): boolean {
  return compareContainment(parent, child, paths, fs) !== false
    || (fs != null && compareContainment(parent, child, paths, null) === true);
}
