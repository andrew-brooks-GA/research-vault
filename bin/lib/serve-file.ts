// Static files of a workspace: what teach serve sends and teach export copies.
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { isInside, isInsideWorkspaceFolder } from './containment.ts';
import { HTTP } from './http-status.ts';

type ServeResult = { status: typeof HTTP.badRequest | typeof HTTP.notFound; body?: never; type?: never } |
  { status: typeof HTTP.ok; body?: never; type?: never } |
  { status: typeof HTTP.ok; body: Buffer; type: string };
type ImageOptions = { bytes?: boolean | undefined; dirs: readonly string[] };
type FoundFile = { status: typeof HTTP.badRequest | typeof HTTP.notFound } | { status: typeof HTTP.ok; target: string };
type ImageResult = { path: string; ok: false; body: null } | { path: string; ok: true; body: Buffer | undefined };

export const ASSET_DIR = 'assets';
export const RETIRED_DIRS: readonly string[] = ['lessons', 'drafts', 'reference', 'brand', 'labs'];
const RETIRED_ASSETS = new Set(['quiz.js', 'lesson.css', 'reading.html', 'asciinema-player.min.js', 'asciinema-player.css']);

// Takes a decoded, workspace-relative path, with or without its leading slash.
export function retiredPath(path: string): boolean {
  const parts = path.toLowerCase().split('/').filter(Boolean);
  const name = parts.at(-1) ?? '';
  const folder = parts[0] ?? '';
  return parts.length > 1 && RETIRED_DIRS.includes(folder) || name.endsWith('.cast') ||
    folder === ASSET_DIR && RETIRED_ASSETS.has(name);
}
export const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
};

// The regular file a URL path names under one of `dirs`, or a status: 400 undecodable, 404 anything not allowlisted.
function workspaceFile(workspaceDir: string, decoded: string, dirs: readonly string[]): FoundFile {
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').some((seg: string) => seg.startsWith('.'))) return { status: HTTP.notFound };
  const target = join(workspaceDir, decoded);
  const glossary = target === join(workspaceDir, 'GLOSSARY.md');
  // Check the URL's own folder before following its links.
  const allowed = glossary || dirs.some((dir: string) => {
    const folder = join(workspaceDir, dir);
    return relative(folder, target) !== '' && isInside(folder, target, undefined, null) && isInsideWorkspaceFolder(workspaceDir, folder, target);
  });
  if (!allowed) return { status: HTTP.notFound };
  try {
    if (glossary && (!lstatSync(target).isFile() || !isInside(workspaceDir, target))) return { status: HTTP.notFound };
    return statSync(target).isFile() ? { status: HTTP.ok, target } : { status: HTTP.notFound };
  } catch { return { status: HTTP.notFound }; }
}

// The file of assets/, or GLOSSARY.md, to serve for a URL path, or a status.
export function serveFile(workspaceDir: string, urlPath: string, { bytes = true }: { bytes?: boolean } = {}): ServeResult {
  let decoded: string;
  try { decoded = decodeURIComponent(urlPath); } catch { return { status: HTTP.badRequest }; }
  if (retiredPath(decoded)) return { status: HTTP.notFound };
  const found = workspaceFile(workspaceDir, decoded, [ASSET_DIR]);
  if (found.status !== HTTP.ok) return found;
  if (!bytes) return { status: HTTP.ok };
  try {
    return { status: HTTP.ok, body: readFileSync(found.target), type: CONTENT_TYPES[extname(found.target).toLowerCase()] ?? 'application/octet-stream' };
  } catch {
    return { status: HTTP.notFound };
  }
}

// The file an <img> or <script> src names on a page in fromDir, under one of the folders `dirs` of the workspace: its
// workspace-relative path, ok, and the bytes (body null when there is no such file; with bytes false the file is only
// stat-ed and body is undefined).
export function imageTarget(ws: string, fromDir: string, src: string, { bytes = true, dirs }: ImageOptions): ImageResult {
  const path = src.replace(/[?#].*/s, '');
  if (path.includes('\\')) return { path, ok: false, body: null };
  const raw = relative(ws, src.startsWith('/') ? join(ws, path) : resolve(fromDir, path)).split(sep).join('/');
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return { path: '', ok: false, body: null }; }
  const found: FoundFile = !decoded.startsWith('..') && dirs.includes(decoded.replace(/\/.*/s, '')) ? workspaceFile(ws, `/${decoded}`, dirs) : { status: HTTP.notFound };
  if (found.status !== HTTP.ok) return { path: decoded, ok: false, body: null };
  try { return { path: decoded, ok: true, body: bytes ? readFileSync(found.target) : undefined }; } catch { return { path: decoded, ok: false, body: null }; }
}
