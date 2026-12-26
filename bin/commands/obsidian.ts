import { join, resolve, dirname, relative, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, mkdirSync, readFileSync, existsSync, lstatSync } from 'node:fs';
import { buildManifest } from '../lib/manifest.ts';
import { entryNote, codeNote, moc, graphSettings } from '../lib/obsidianview.ts';
import { loadProjectConfig } from '../lib/projectconfig.ts';
import { codeFiles, extractCodeLinks, langFor } from '../lib/codelinks.ts';
import { isFitScratchPath } from '../lib/fit-store.ts';
import { resolveVault } from '../lib/resolve.ts';
import { assertInsideVault, escapePathControls, isInside, mayBeInside, VAULT_PATH_OUTSIDE } from '../lib/containment.ts';
import { ENTRY_FOLDERS } from '../lib/fsutil.ts';
import { loadSchema } from '../lib/schema.ts';
import { textFlag } from '../lib/args.ts';
import { errorCode } from '../lib/unknowns.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';

type CodeNote = NonNullable<Parameters<typeof moc>[1]>[number] & {
  file: string;
  links: Parameters<typeof codeNote>[1];
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function outputAtOwnPlace(vaultPath: string, out: string) {
  if (!isInside(vaultPath, out, undefined, null)) return false;
  let path = resolve(vaultPath);
  for (const segment of relative(path, resolve(out)).split(sep)) {
    path = join(path, segment);
    try {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) return false;
    } catch { return false; }
  }
  return true;
}

function assertInsideOutput(vaultPath: string, out: string, path: string) {
  try { assertInsideVault(out, path); }
  catch (err) {
    if (errorCode(err) !== VAULT_PATH_OUTSIDE) throw err;
    throw Object.assign(new Error(`${escapePathControls(relative(vaultPath, path))}: path is outside the output directory or cannot be resolved`), { code: VAULT_PATH_OUTSIDE });
  }
}

// The linked code files of the repo this vault lives in (spec 15 D7: the binding above the vault
// names it); none when the vault is unbound or the binding points at another vault.
function codeNotes(vaultPath: string, schema: ReturnType<typeof loadSchema>): CodeNote[] {
  const hit = loadProjectConfig(vaultPath, { schema });
  if (!hit?.config.code) return [];
  const root = dirname(hit.path);
  const { vault } = hit.config;
  if (vault === undefined) throw new Error('codeNotes: expected a vault for the code configuration');
  if (resolve(root, vault) !== resolve(vaultPath)) return [];
  return codeFiles(hit.config, root, isFitScratchPath).flatMap((abs: string) => {
    const links = extractCodeLinks(readFileSync(abs, 'utf8'), langFor(extname(abs), hit.config));
    return links.length ? [{ file: relative(root, abs).split(sep).join('/'), links }] : [];
  });
}

export function obsidianView(vaultPath: string, outDir: string = '_obsidian', { now = new Date() }: { now?: Date | undefined } = {}): { entries: number; code: number; out: string } {
  const out = join(vaultPath, outDir);
  if (!isInside(vaultPath, out)) throw new Error(`obsidian refused: --out must be inside the vault (got ${escapePathControls(outDir)})`);
  if (resolve(out) === resolve(vaultPath)) throw new Error('obsidian refused: --out must not be the vault root');
  for (const folder of ENTRY_FOLDERS) if (mayBeInside(join(vaultPath, folder), out)) throw new Error(`obsidian refused: --out must not be inside canonical folder ${folder}`);
  if (!outputAtOwnPlace(vaultPath, out)) throw Object.assign(new Error(`obsidian refused: --out must be a directory and must not be or pass through a link (got ${escapePathControls(outDir)})`), { code: VAULT_PATH_OUTSIDE });
  for (const folder of ENTRY_FOLDERS) if (mayBeInside(out, join(vaultPath, folder))) throw new Error(`obsidian refused: canonical folder ${folder} must not be inside --out`);
  const manifest = buildManifest(vaultPath, now);
  const schema = loadSchema(PLUGIN_ROOT, { vaultPath });
  assertInsideOutput(vaultPath, out, out);
  mkdirSync(out, { recursive: true });
  for (const entry of manifest.entries) {
    const entryNotePath = join(out, `${entry.id}.md`);
    assertInsideOutput(vaultPath, out, entryNotePath);
    writeFileSync(entryNotePath, entryNote(manifest, entry, { schema, now }), 'utf8');
  }
  const code = codeNotes(vaultPath, schema);
  for (const linkedFile of code) {
    const codeNotePath = join(out, 'code', `${linkedFile.file}.md`);
    assertInsideOutput(vaultPath, out, dirname(codeNotePath));
    mkdirSync(dirname(codeNotePath), { recursive: true });
    assertInsideOutput(vaultPath, out, codeNotePath);
    writeFileSync(codeNotePath, codeNote(linkedFile.file, linkedFile.links), 'utf8');
  }
  assertInsideOutput(vaultPath, out, join(out, 'MOC.md'));
  writeFileSync(join(out, 'MOC.md'), moc(manifest, code), 'utf8');
  const graph = join(out, '.obsidian', 'graph.json');
  assertInsideOutput(vaultPath, out, graph);
  if (!existsSync(graph)) {
    assertInsideOutput(vaultPath, out, dirname(graph));
    mkdirSync(dirname(graph), { recursive: true });
    assertInsideOutput(vaultPath, out, graph);
    writeFileSync(graph, JSON.stringify(graphSettings(), null, JSON_INDENT) + '\n', 'utf8');
  }
  return { entries: manifest.entries.length, code: code.length, out: outDir };
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const view = obsidianView(vaultPath, textFlag(args, 'out') || '_obsidian', { now });
  process.stdout.write(`wrote Obsidian view for ${view.entries} entries${view.code ? ` and ${view.code} code file(s)` : ''} → ${view.out}/\n`);
  return EXIT_OK;
}
