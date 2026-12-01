import { join, dirname } from 'node:path';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { resolveVault } from '../lib/resolve.ts';
import { buildExport } from '../lib/exportjsonl.ts';
import { buildManifest } from '../lib/manifest.ts';
import { TYPE_FOLDER, writeAtomic } from '../lib/fsutil.ts';
import { EMBEDDING_REQUEST_FAILED, INDEX, embeddingGate, embedTexts, invalidVectorError } from '../lib/embed.ts';
import { EMBEDDING_CHUNK_DEFAULT_CHARS, EMBEDDING_OVERLAP_DEFAULT_CHARS } from '../lib/projectconfig.ts';
import { assertInsideVault } from '../lib/containment.ts';
import { textFlag } from '../lib/args.ts';
import { errorCode } from '../lib/unknowns.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL } from '../lib/exit-codes.ts';
import { isoDay } from '../lib/time.ts';

type ManifestEntry = ReturnType<typeof buildManifest>['entries'][number];
type ExportRecord = ReturnType<typeof buildExport>[number];

const BATCH = 64;

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const gate = embeddingGate('embed', { cwd: textFlag(args, 'cwd'), 'ack-data-egress': args['ack-data-egress'] });
  if (!gate) return EXIT_FAIL;
  const { cfg, display } = gate;
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const superseded = new Set(buildManifest(vaultPath, now).entries.filter((e: ManifestEntry) => e.status === 'superseded').map((e: ManifestEntry) => e.id));
  const windows = buildExport(vaultPath, { scope: Object.keys(TYPE_FOLDER), includeBodies: true, ackDataEgress: true, chunk: cfg.chunk ?? EMBEDDING_CHUNK_DEFAULT_CHARS, overlap: cfg.overlap ?? EMBEDDING_OVERLAP_DEFAULT_CHARS, now: isoDay(now) }).filter((r: ExportRecord) => !superseded.has(r.meta.id));
  const entries = new Set(windows.map((w: ExportRecord) => w.meta.id)).size;
  const fetch = typeof args.fetch === 'function' ? args.fetch : undefined;
  const lines: string[] = [];
  let dimensions = 0;
  if (windows.length) process.stderr.write(`embed: sending ${windows.length} windows of ${entries} entries to ${display}\n`);
  try {
    for (let i = 0; i < windows.length; i += BATCH) {
      const batch = windows.slice(i, i + BATCH);
      const vectors = await embedTexts(cfg, batch.map((w: ExportRecord) => w.output), { fetch });
      const [first] = vectors;
      if (first === undefined) throw new Error('embed: expected a vector for the non-empty batch');
      if (i === 0) dimensions = first.length;
      else if (first.length !== dimensions) throw invalidVectorError();
      batch.forEach((w: ExportRecord, j: number) => lines.push(JSON.stringify({ id: w.meta.id, chunk: w.meta.chunk, text: w.output, vector: vectors[j] })));
    }
  } catch (e) {
    if (errorCode(e) !== EMBEDDING_REQUEST_FAILED || !(e instanceof Error)) throw e;
    process.stderr.write(`embed refused: ${e.message}\n`);
    return EXIT_FAIL;
  }
  const header = { url: cfg.url, model: cfg.model ?? null, dimensions, chunk: cfg.chunk ?? EMBEDDING_CHUNK_DEFAULT_CHARS, overlap: cfg.overlap ?? EMBEDDING_OVERLAP_DEFAULT_CHARS, built: now.toISOString() };
  const path = join(vaultPath, INDEX);
  const dir = dirname(path);
  const text = [JSON.stringify(header), ...lines].join('\n') + '\n';
  assertInsideVault(vaultPath, dir);
  mkdirSync(dir, { recursive: true });
  assertInsideVault(vaultPath, path);
  const target = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync.native(path) : path;
  writeAtomic(target, text, { vaultPath });
  process.stdout.write(`embedded ${lines.length} windows of ${entries} entries into ${INDEX}\n`);
  return EXIT_OK;
}
