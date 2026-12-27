import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { assertInsideVault, displayPath } from '../lib/containment.ts';
import { loadSchema } from '../lib/schema.ts';
import { buildManifest, writeManifest } from '../lib/manifest.ts';
import { writeEntry } from '../lib/fsutil.ts';
import { hasVaultContent, resolveVault, reportFallback } from '../lib/resolve.ts';
import { loadProjectConfig } from '../lib/projectconfig.ts';
import { fetchSource, networkAllowed } from '../lib/fetchsource.ts';
import { HTTP_ERROR_MIN } from '../lib/http-status.ts';
import { blockedSourceMessage, loadBlocklist, sourceBlockCheck, SOURCE_BLOCKED } from '../lib/blocklist.ts';
import { parseFrontmatter } from '../lib/frontmatter.ts';
import { captureEntry, isPublicationCollision, prepareEntry } from '../lib/capture-entry.ts';
import { commandLockWait, removeWriterLock } from '../lib/writer-lock.ts';
import { captureOperation } from '../lib/capture-operation.ts';
import { extractText } from '../lib/extract.ts';
import { captureExcerpt } from '../lib/excerpt-capture.ts';
import { fillSource } from '../lib/fill.ts';
import { screenText } from '../lib/screen.ts';
import { textFlag } from '../lib/args.ts';
import { errorCode, isRecord, parseJson } from '../lib/unknowns.ts';
import type { parseArgs } from '../lib/args.ts';
import type { VaultRoot } from '../lib/resolve.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import { isoDay } from '../lib/time.ts';
import { JSON_INDENT } from '../lib/units.ts';

type CaptureOptions = Parameters<typeof prepareEntry>[1];
type Prepared = Extract<ReturnType<typeof prepareEntry>, { dedup: null }>;
type BatchOptions = {
  ackDataEgress?: unknown;
  continue?: unknown;
  now?: unknown;
  pluginRoot?: string | undefined;
  clock?: Date | undefined;
};
type IngestOptions = BatchOptions & {
  storeBody?: unknown;
  allowNetwork?: unknown;
  fetch?: ((url: string, opts: { checkUrl: ReturnType<typeof sourceBlockCheck> }) =>
    PromiseLike<{ status?: unknown; body: Buffer; url?: string | undefined }>) | undefined;
};
type BatchError = { index: number; error: unknown };
type BatchResult = {
  errors: BatchError[];
  created: Pick<Prepared, 'id' | 'path'>[];
  skipped: { index: number; id: string; reason: string }[];
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Keep ordinary diagnostics and URLs longer than the default screen limit in full.
const DISPLAY_LINE_MAX = 4096;
const EXCERPT_ALONE = ['batch', 'fill', 'operation-id', 'type', 'url', 'content', 'content-file'];

const errorMessage = (error: unknown) => isRecord(error) ? error.message : undefined;

const csv = (field: unknown) => Array.isArray(field) ? field.join(',') : field;

function specToOpts(spec: Readonly<Record<string, unknown>>, cliOpts: BatchOptions): CaptureOptions {
  const { contentFile } = spec;
  let cfBuf = null;
  if (contentFile) {
    if (typeof contentFile !== 'string') throw new Error('contentFile must be a path');
    cfBuf = readFileSync(contentFile);
  }
  return {
    ...spec,
    domain: csv(spec.domain), topics: csv(spec.topics), related: csv(spec.related),
    sources: csv(spec.sources), contributingIds: csv(spec.contributingIds),
    content: cfBuf ? cfBuf.toString('utf8') : spec.content, contentBytes: cfBuf ?? spec.contentBytes,
    ackDataEgress: !!cliOpts.ackDataEgress, now: cliOpts.now, pluginRoot: cliOpts.pluginRoot,
    force: false, // a plan cannot force past the blocklist (spec 32)
  };
}


// Bulk ingest (spec 31): a URL list (one per line, `#` comments) fetched through the refresh fetcher,
// or a directory of Markdown files, each turned into a source spec for the same validate-then-write
// loop as a JSON plan. A failed item leaves a hole in `specs` so indexes stay those of the input.
const NETWORK_OFF = 'network access is off: set RESEARCH_VAULT_ALLOW_NETWORK=1 to ingest a URL list';
const titleOf = (html: string, fallback: string) => (/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] || '').replace(/\s+/g, ' ').trim() || fallback;

function mdSpec(dir: string, name: string, storeBody: unknown) {
  const bytes = readFileSync(join(dir, name));
  const text = bytes.toString('utf8');
  let fm: Record<string, unknown> = {};
  if (text.startsWith('---')) { try { fm = parseFrontmatter(text).data; } catch { /* no frontmatter: the first link and heading */ } }
  const url = fm.source_url || fm.url || /\]\((https?:\/\/[^)\s]+)\)/.exec(text)?.[1];
  if (!url) throw new Error(`no source URL: ${name}`);
  const title = fm.title || /^# (.+)$/m.exec(text)?.[1]?.trim() || basename(name, '.md');
  return { type: 'source', title, url, contentBytes: bytes, content: text, storeBody, sourceAuthor: fm.author || fm.source_author };
}

export async function ingest(vaultPath: VaultRoot, path: string, cliOpts: IngestOptions = {}): Promise<BatchResult> {
  const specs: unknown[] = [], errors: BatchError[] = [];
  if (statSync(path).isDirectory()) {
    readdirSync(path).filter((filename: string) => filename.endsWith('.md')).sort().forEach((name: string, index: number) => {
      try { specs[index] = mdSpec(path, name, cliOpts.storeBody); } catch (sourceError) { errors.push({ index, error: errorMessage(sourceError) }); }
    });
  } else {
    const fetch = cliOpts.fetch || (cliOpts.allowNetwork ? fetchSource : null);
    if (!fetch) return { errors: [{ index: -1, error: NETWORK_OFF }], created: [], skipped: [] };
    const urls = readFileSync(path, 'utf8').split('\n').map((rawLine: string) => rawLine.trim()).filter((line: string) => line && !line.startsWith('#'));
    let checkUrl;
    try { checkUrl = sourceBlockCheck(loadBlocklist(vaultPath)); }
    catch (blocklistError) { return { errors: urls.map((_: string, index: number) => ({ index, error: errorMessage(blocklistError) })), created: [], skipped: [] }; }
    for (const [index, url] of urls.entries()) {
      try {
        const { status, body, url: read } = await fetch(url, { checkUrl });
        if (Number(status) >= HTTP_ERROR_MIN) throw new Error(`http ${status}`);
        // The body stored is the page's text, by the extractor `capture --fill` uses (spec 52); the hash is the bytes'.
        const content = cliOpts.storeBody ? extractText(body, new URL(read || url).pathname) ?? '' : '';
        specs[index] = { type: 'source', title: titleOf(body.toString('utf8'), url), url, contentBytes: body, content, storeBody: cliOpts.storeBody };
      } catch (caught) {
        if (isRecord(caught) && errorCode(caught) === SOURCE_BLOCKED) {
          const block = caught.block;
          if (!isRecord(block) || typeof block.pattern !== 'string' ||
              (block.scope !== 'url' && block.scope !== 'domain') || typeof block.reason !== 'string')
            throw new Error('ingest: expected a block on a blocked-source rejection');
          const { pattern, scope, reason } = block;
          errors.push({ index, error: `${blockedSourceMessage({ pattern, scope, reason }, screenText)}; --force captures anyway` });
        } else {
          errors.push({ index, error: `fetch failed: ${errorMessage(caught)}` });
        }
      }
    }
  }
  return runSpecs(vaultPath, specs, cliOpts, ingestRetry, errors);
}

export function runBatch(vaultPath: VaultRoot, planPath: string, cliOpts: BatchOptions = {}): BatchResult {
  let plan: unknown;
  try { plan = parseJson(readFileSync(planPath, 'utf8')); }
  catch (error) { return { errors: [{ index: -1, error: `cannot read plan: ${errorMessage(error)}` }], created: [], skipped: [] }; }
  if (!Array.isArray(plan) || plan.length === 0)
    return { errors: [{ index: -1, error: 'plan must be a non-empty JSON array' }], created: [], skipped: [] };
  return runSpecs(vaultPath, plan, cliOpts, planRetry);
}

type Dedup = NonNullable<ReturnType<typeof prepareEntry>['dedup']>;

const planRetry = 'Edit the JSON item: set subjectName, an unused subjectVersion and a title giving an unused id';
const ingestRetry = `Use single capture with --type source --url <url> --content-file <file holding the page's text> --store-body --ack-data-egress --subject-name <name> --subject-version <unused version> --title <title giving an unused id>`;

function batchConflict({ kind, id, reason }: Dedup, retry: string): string {
  if (kind === 'conflict') return reason;
  return kind === 'unhashed' ? `${kind} of ${id} (existing source has no content hash. ${retry})` : `${reason} (existing: ${id})`;
}

// Validate every spec, then write; `cliOpts.continue` writes the specs that validated when others failed.
function runSpecs(vaultPath: VaultRoot, plan: readonly unknown[], cliOpts: BatchOptions, retry: string, errors: BatchError[] = []): BatchResult {
  const context = cliOpts.clock === undefined ? {} : { now: cliOpts.clock };
  const skipped: BatchResult['skipped'] = [], pending: (Prepared & { index: number; spec: Record<string, unknown> })[] = [];
  let manifestEntries: ReturnType<typeof buildManifest>['entries'] | undefined;
  const loadEntries = () => manifestEntries ??= buildManifest(vaultPath, context.now).entries;
  const planning = { ...context, pending, get manifestEntries() { return loadEntries(); } };
  plan.forEach((spec: unknown, index: number) => {
    try {
      if (!isRecord(spec)) throw new Error('item must be a JSON object');
      const prep = prepareEntry(vaultPath, specToOpts(spec, cliOpts), planning);
      if (prep.dedup) {
        if (prep.dedup.kind !== 'duplicate') errors.push({ index, error: batchConflict(prep.dedup, retry) });
        else skipped.push({ index, id: prep.dedup.id, reason: prep.dedup.reason });
        return;
      }
      pending.push({ ...prep, index, spec });
    } catch (prepareError) {
      // prepareEntry names every unresolved reference; the batch keeps one error line per reference.
      const refs = (isRecord(prepareError) && prepareError.unresolved) || [null];
      if (!Array.isArray(refs) && typeof refs !== 'string') throw new Error('runSpecs: expected unresolved references');
      for (const ref of refs) errors.push({ index, error: ref ? `unresolved reference: ${ref}` : errorMessage(prepareError) });
    }
  });
  if (!pending.length || (errors.length && !cliOpts.continue)) return { errors, created: [], skipped };
  // Keep the pre-write manifest check even if no item needed it to validate references.
  loadEntries();

  const created = [];
  let failing = null;
  try {
    for (const prep of pending) {
      failing = prep;
      const folder = join(vaultPath, prep.folder);
      assertInsideVault(vaultPath, folder);
      mkdirSync(folder, { recursive: true });
      try {
        writeEntry(prep.path, prep.data, prep.body, prep.order, vaultPath, { exclusive: true });
      } catch (writeError) {
        if (!isPublicationCollision(writeError, prep)) throw writeError;
        try {
          const raced = prepareEntry(vaultPath, { ...specToOpts(prep.spec, cliOpts), now: prep.data.created }, context);
          if (!raced.dedup) throw writeError;
          if (raced.dedup.kind !== 'duplicate') throw new Error(batchConflict(raced.dedup, retry));
          skipped.push({ index: prep.index, id: raced.dedup.id, reason: raced.dedup.reason });
        } catch (error) {
          errors.push({ index: prep.index, error: errorMessage(error) });
          if (!cliOpts.continue) break;
        }
        continue;
      }
      created.push({ id: prep.id, path: prep.path });
    }
  } catch (publishError) {
    errors.push({ index: -1, error: `write failed at ${failing ? failing.path : '?'}: ${errorMessage(publishError)}` });
  } finally {
    if (created.length) writeManifest(vaultPath, buildManifest(vaultPath, context.now));
  }
  return { errors, created, skipped };
}

function captureDefaults(cwd: string): Record<string, unknown> {
  try {
    const hit = loadProjectConfig(cwd, { schema: loadSchema(PLUGIN_ROOT) });
    return hit ? (hit.config.defaults || {}) : {};
  } catch (error) {
    const errorRecord: Record<string, unknown> = isRecord(error) ? error : {};
    const text = `${errorRecord.message}`.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/)
      .map((line: string) => screenText(line, DISPLAY_LINE_MAX)).filter(Boolean).join('\n  ');
    process.stderr.write(`research-vault: capture defaults ignored: ${text}\n`);
    return {};
  }
}

// Before every other form of the command, so that none of them runs when flags of two are given.
function runExcerpt(args: ReturnType<typeof parseArgs>): number {
  const excerpt = textFlag(args, 'excerpt'), passages = textFlag(args, 'passages'), title = textFlag(args, 'title');
  if (!excerpt || !passages || !title || EXCERPT_ALONE.some((flag: string) => Object.hasOwn(args, flag))) {
    process.stderr.write('usage: research-vault capture --excerpt <source id> --passages <file.json> --title <title> [--summary <text>]\n');
    return EXIT_ERROR;
  }
  const resolved = resolveVault({ flag: args.vault ?? null, cwd: textFlag(args, 'cwd') ?? process.cwd() });
  reportFallback(resolved);
  const cut = captureExcerpt(resolved.path, excerpt, parseJson(readFileSync(passages, 'utf8')), { title, summary: textFlag(args, 'summary'), pluginRoot: PLUGIN_ROOT });
  if ('refused' in cut) {
    process.stderr.write(cut.refused.map((reason: string) => `capture: ${reason}\n`).join('') + 'capture: nothing written\n');
    return EXIT_FAIL;
  }
  process.stdout.write(`created ${displayPath(cut.path)}\nlines ${cut.lines.join(', ')} of ${cut.parent}: ${cut.cutBytes} of ${cut.storedBytes} bytes\n`);
  return EXIT_OK;
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  if (args['remove-writer-lock'] || args['ack-no-writers']) {
    const vault = textFlag(args, 'vault');
    if (!vault || !args['remove-writer-lock'] || args._.length !== 1 ||
      Object.keys(args).some(key => !['_', 'vault', 'remove-writer-lock', 'ack-no-writers'].includes(key))) {
      process.stderr.write('usage: research-vault capture --remove-writer-lock --vault <path> [--ack-no-writers]\n');
      return EXIT_ERROR;
    }
    const selected = resolveVault({ flag: vault });
    const problem = hasVaultContent(selected.path)
      ? removeWriterLock(selected.path, !!args['ack-no-writers'])
      : 'target is not an existing vault';
    if (problem) process.stderr.write(problem + '\n');
    return problem ? EXIT_FAIL : EXIT_OK;
  }
  if ('excerpt' in args || 'passages' in args) return runExcerpt(args);
  if (Object.hasOwn(args, 'operation-id')) {
    const operationId = textFlag(args, 'operation-id');
    const batch = textFlag(args, 'batch');
    const invalid = !/^[A-Za-z0-9_-]{1,128}$/.test(operationId || '') ||
      !batch || !batch.endsWith('.json') || args.continue || args['store-body'] ||
      (existsSync(batch) && statSync(batch).isDirectory());
    if (invalid) {
      process.stdout.write(JSON.stringify({ created: [], skipped: [], errors: [{ code: 'INPUT_INVALID', index: -1, retryable: false, error: 'operation-id requires a JSON-array --batch plan; ingest, --store-body and --continue are not supported' }], recoveryStateCreated: false }) + '\n');
      return EXIT_ERROR;
    }
    const selected = resolveVault({ flag: args.vault ?? null, cwd: textFlag(args, 'cwd') ?? process.cwd() });
    // The operation uses its own clock for the lock, entries and manifest.
    const result = await captureOperation(selected.path, batch, operationId, {
      ackDataEgress: !!args['ack-data-egress'], lockWait: { waitMs: commandLockWait() },
    });
    process.stdout.write(JSON.stringify(result, null, JSON_INDENT) + '\n');
    return result.errors.length || result.operation?.phase !== 'complete' ? EXIT_FAIL : EXIT_OK;
  }
  const cwd = textFlag(args, 'cwd') ?? process.cwd();
  const resolved = resolveVault({ flag: args.vault ?? null, cwd });
  const vaultPath = resolved.path;
  reportFallback(resolved);
  const batch = textFlag(args, 'batch');
  const fill = batch ? undefined : textFlag(args, 'fill');
  if (fill) {
    // The fill uses its own clock for the verification and manifest.
    const fillOutcome: { id: unknown; result: string; reason?: unknown; fetchedFrom?: string } = await fillSource(vaultPath, fill, {
      ackDataEgress: !!args['ack-data-egress'], replace: !!args.replace, discard: !!args.discard, contentFile: textFlag(args, 'content-file'),
      byId: textFlag(args, 'by-id'), allowNetwork: networkAllowed(), fetch: typeof args.fetch === 'function' ? args.fetch : undefined,
    });
    // The text line's reason and fetched URL pass screenText (S-11). --json is data. A refusal can name several entries.
    const reasonMax = fillOutcome.result === 'refused' ? DISPLAY_LINE_MAX : undefined;
    process.stdout.write(args.json ? JSON.stringify(fillOutcome) + '\n' : `${fillOutcome.result}  ${fillOutcome.id}${fillOutcome.reason ? `  (${screenText(fillOutcome.reason, reasonMax)})` : ''}${fillOutcome.fetchedFrom ? `  (read from ${screenText(fillOutcome.fetchedFrom, DISPLAY_LINE_MAX)})` : ''}\n`);
    return ['filled', 'kept', 'discarded'].includes(fillOutcome.result) ? EXIT_OK : EXIT_FAIL;
  }
  const clock = new Date();
  const now = isoDay(clock);
  if (batch) {
    const batchOptions = { ackDataEgress: !!args['ack-data-egress'], storeBody: !!args['store-body'], continue: !!args.continue, allowNetwork: networkAllowed(), fetch: typeof args.fetch === 'function' ? args.fetch : undefined, now, clock };
    const batchOutcome = (existsSync(batch) && statSync(batch).isDirectory()) || !batch.endsWith('.json') ? await ingest(vaultPath, batch, batchOptions) : runBatch(vaultPath, batch, batchOptions);
    process.stdout.write(JSON.stringify(batchOutcome, null, JSON_INDENT) + '\n');
    return batchOutcome.errors.length ? EXIT_FAIL : EXIT_OK;
  }
  const defaults = captureDefaults(cwd);
  const contentFile = textFlag(args, 'content-file');
  const cfBuf = contentFile ? readFileSync(contentFile) : null;
  const defaultTopics = defaults.topics;
  const bodyFile = textFlag(args, 'body-file');
  const captureOutcome = captureEntry(vaultPath, {
    type: textFlag(args, 'type'), title: textFlag(args, 'title'), url: textFlag(args, 'url'), sourceType: textFlag(args, 'source-type'),
    subjectName: textFlag(args, 'subject-name'), subjectVersion: textFlag(args, 'subject-version'), series: textFlag(args, 'series'),
    domain: textFlag(args, 'domain') ?? defaults.domain,
    topics: textFlag(args, 'topics') ?? (Array.isArray(defaultTopics) && defaultTopics.length ? defaultTopics.join(',') : undefined),
    related: textFlag(args, 'related'), byId: textFlag(args, 'by-id'), volatility: textFlag(args, 'volatility') ?? defaults.volatility,
    content: cfBuf ? cfBuf.toString('utf8') : textFlag(args, 'content'), contentBytes: cfBuf, contentHash: textFlag(args, 'content-hash'),
    capturedVia: textFlag(args, 'captured-via'), storeBody: !!args['store-body'], ackDataEgress: !!args['ack-data-egress'],
    sources: textFlag(args, 'sources'), confidence: textFlag(args, 'confidence'), summary: textFlag(args, 'summary'),
    contributingIds: textFlag(args, 'contributing-ids'), question: textFlag(args, 'question'),
    synthesisBasis: textFlag(args, 'synthesis-basis'),
    authorityTier: textFlag(args, 'authority-tier'), authorityBasis: textFlag(args, 'authority-basis'),
    language: textFlag(args, 'language'), tested: args.tested,
    provider: textFlag(args, 'provider'), modelId: textFlag(args, 'model-id'), dateRun: textFlag(args, 'date-run'),
    task: textFlag(args, 'task'), outcome: textFlag(args, 'outcome'), state: textFlag(args, 'state'), answerSummary: textFlag(args, 'answer-summary'),
    scaffold: !!args.scaffold, force: !!args.force,
    body: bodyFile ? readFileSync(bodyFile, 'utf8') : undefined,
    now,
  }, { now: clock });
  if (captureOutcome.dedup) {
    const { kind, id, reason } = captureOutcome.dedup;
    const advice = kind === 'unhashed' || kind === 'conflict' ? '' : '; run verify instead.';
    process.stdout.write(args.json ? JSON.stringify({ result: kind, id, reason }) + '\n' : `${kind} of ${screenText(id)} (${screenText(reason, DISPLAY_LINE_MAX)})${advice}\n`);
    return EXIT_FAIL;
  }
  process.stdout.write(`created ${displayPath(captureOutcome.path)}\n`);
  return EXIT_OK;
}
