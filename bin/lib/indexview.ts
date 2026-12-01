import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { TYPE_FOLDER as FOLDER } from './fsutil.ts';
import { buildManifest } from './manifest.ts';
import { assertInsideVault } from './containment.ts';
import { markdownListText, markdownText, textValue } from './escape.ts';
import { screenText } from './screen.ts';

type IndexRow = { id: unknown; type?: unknown; title?: unknown; status?: unknown; last_verified?: unknown };
type IndexManifest = { entries: readonly IndexRow[] };

const INDEX_TEXT_MAX = 4096;

function row(entry: IndexRow): string {
  const id = markdownListText(screenText(textValue(entry.id), INDEX_TEXT_MAX));
  const title = entry.title ? markdownText(screenText(textValue(entry.title), INDEX_TEXT_MAX)) : '(untitled)';
  const status = markdownText(screenText(textValue(entry.status), INDEX_TEXT_MAX));
  const verified = markdownText(screenText(textValue(entry.last_verified || 'never'), INDEX_TEXT_MAX));
  return `- ${id} — ${title} [${status}] (verified ${verified})`;
}
export function rootIndex(manifest: IndexManifest): string {
  const byType = Object.groupBy(manifest.entries, (entry: IndexRow) => textValue(entry.type));
  const out = ['# Vault Index', '', '_Generated, derived view — do not edit. Source of truth: entry files + .vault-manifest.json._', ''];
  for (const [type, folder] of Object.entries(FOLDER)) { const rows = byType[type] || []; out.push(`## ${folder} (${rows.length})`, '', ...rows.map(row), ''); }
  return out.join('\n').trimEnd() + '\n';
}
export function folderIndex(manifest: IndexManifest, type: PropertyKey): string {
  const rows = manifest.entries.filter((entry: IndexRow) => entry.type === type);
  const folder: unknown = Reflect.get(FOLDER, type);
  return [`# ${folder}`, '', ...rows.map(row), ''].join('\n').trimEnd() + '\n';
}
export { FOLDER };

export function compileVault(vaultPath: string, now?: unknown): { entries: number } {
  const manifest = buildManifest(vaultPath, now);
  const out = join(vaultPath, '_index');
  assertInsideVault(vaultPath, out);
  mkdirSync(out, { recursive: true });
  const write = (name: string, text: string): void => {
    const path = join(out, name);
    assertInsideVault(vaultPath, path);
    writeFileSync(path, text, 'utf8');
  };
  write('INDEX.md', rootIndex(manifest));
  for (const [type, folder] of Object.entries(FOLDER)) write(`${folder}.md`, folderIndex(manifest, type));
  return { entries: manifest.entries.length };
}
