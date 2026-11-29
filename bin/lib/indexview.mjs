import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { TYPE_FOLDER as FOLDER } from './fsutil.ts';
import { buildManifest } from './manifest.ts';
import { assertInsideVault } from './containment.ts';
import { markdownText } from './escape.ts';

function row(e) {
  const title = e.title ? markdownText(`${e.title}`) : '(untitled)';
  return `- ${e.id} — ${title} [${e.status}] (verified ${e.last_verified || 'never'})`;
}
export function rootIndex(manifest) {
  const byType = Object.groupBy(manifest.entries, e => {
    if (typeof e.type === 'string') return e.type;
    // Keep property-key coercion for other values. Symbol keys have no output section.
    return String(e.type);
  });
  const out = ['# Vault Index', '', '_Generated, derived view — do not edit. Source of truth: entry files + .vault-manifest.json._', ''];
  for (const [type, folder] of Object.entries(FOLDER)) { const rows = byType[type] || []; out.push(`## ${folder} (${rows.length})`, '', ...rows.map(row), ''); }
  return out.join('\n').trimEnd() + '\n';
}
export function folderIndex(manifest, type) {
  const rows = manifest.entries.filter(e => e.type === type);
  const folder = Reflect.get(FOLDER, type);
  return [`# ${folder}`, '', ...rows.map(row), ''].join('\n').trimEnd() + '\n';
}
export { FOLDER };

export function compileVault(vaultPath) {
  const m = buildManifest(vaultPath);
  const out = join(vaultPath, '_index');
  assertInsideVault(vaultPath, out);
  mkdirSync(out, { recursive: true });
  const write = (name, text) => {
    const path = join(out, name);
    assertInsideVault(vaultPath, path);
    writeFileSync(path, text, 'utf8');
  };
  write('INDEX.md', rootIndex(m));
  for (const [type, folder] of Object.entries(FOLDER)) write(`${folder}.md`, folderIndex(m, type));
  return { entries: m.entries.length };
}
