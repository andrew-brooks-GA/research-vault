import { join, dirname } from 'node:path';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { resolveVault } from '../lib/resolve.ts';
import { buildExport } from '../lib/exportjsonl.mjs';
import { buildManifest } from '../lib/manifest.ts';
import { TYPE_FOLDER, writeAtomic } from '../lib/fsutil.ts';
import { EMBEDDING_REQUEST_FAILED, INDEX, embeddingGate, embedTexts, invalidVectorError } from '../lib/embed.mjs';
import { assertInsideVault } from '../lib/containment.ts';

const BATCH = 64;

export async function run(args) {
  const gate = embeddingGate('embed', args);
  if (!gate) return 1;
  const { cfg, display } = gate;
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const superseded = new Set(buildManifest(vaultPath).entries.filter(e => e.status === 'superseded').map(e => e.id));
  const windows = buildExport(vaultPath, { scope: Object.keys(TYPE_FOLDER), includeBodies: true, ackDataEgress: true, chunk: cfg.chunk ?? 800, overlap: cfg.overlap ?? 100 }).filter(r => !superseded.has(r.meta.id));
  const entries = new Set(windows.map(w => w.meta.id)).size;
  const fetch = typeof args.fetch === 'function' ? args.fetch : undefined;
  const lines = [];
  let dimensions = 0;
  if (windows.length) process.stderr.write(`embed: sending ${windows.length} windows of ${entries} entries to ${display}\n`);
  try {
    for (let i = 0; i < windows.length; i += BATCH) {
      const batch = windows.slice(i, i + BATCH);
      const vectors = await embedTexts(cfg, batch.map(w => w.output), { fetch });
      const [first] = vectors;
      if (first === undefined) throw new Error('embed: expected a vector for the non-empty batch');
      if (i === 0) dimensions = first.length;
      else if (first.length !== dimensions) throw invalidVectorError();
      batch.forEach((w, j) => lines.push(JSON.stringify({ id: w.meta.id, chunk: w.meta.chunk, text: w.output, vector: vectors[j] })));
    }
  } catch (e) {
    if (e?.code !== EMBEDDING_REQUEST_FAILED) throw e;
    process.stderr.write(`embed refused: ${e.message}\n`);
    return 1;
  }
  const header = { url: cfg.url, model: cfg.model ?? null, dimensions, chunk: cfg.chunk ?? 800, overlap: cfg.overlap ?? 100, built: new Date().toISOString() };
  const path = join(vaultPath, INDEX);
  const dir = dirname(path);
  const text = [JSON.stringify(header), ...lines].join('\n') + '\n';
  assertInsideVault(vaultPath, dir);
  mkdirSync(dir, { recursive: true });
  assertInsideVault(vaultPath, path);
  const target = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync.native(path) : path;
  writeAtomic(target, text, { vaultPath });
  process.stdout.write(`embedded ${lines.length} windows of ${entries} entries into ${INDEX}\n`);
  return 0;
}
