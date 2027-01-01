import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { displayPath } from '../lib/containment.ts';
import { buildManifest } from '../lib/manifest.ts';
import { rebuildManifest } from '../lib/manifest-stamp.ts';
import { assertVaultFolder, hasVaultContent, resolveVault, reportFallback } from '../lib/resolve.ts';
import { fetchSource, networkAllowed } from '../lib/fetchsource.ts';
import { HTTP_ERROR_MIN } from '../lib/http-status.ts';
import { blockedSourceMessage, loadBlocklist, sourceBlockCheck, SOURCE_BLOCKED } from '../lib/blocklist.ts';
import { parseFrontmatter } from '../lib/frontmatter.ts';
import { secretSafe, secretWarning } from '../lib/secrets.ts';
import { captureDefaults, captureEntry, dedupState, ID_TAKEN, isPublicationCollision, manifestRepair, prepareEntry, writePreparedEntry } from '../lib/capture-entry.ts';
import type { SavedCapture } from '../lib/capture-entry.ts';
import { commandLockWait, removeWriterLock, reportWriteRefusal, writeToVault } from '../lib/writer-lock.ts';
import type { HeldVault, LockRefusal } from '../lib/writer-lock.ts';
import { captureOperation } from '../lib/capture-operation.ts';
import { extractText } from '../lib/extract.ts';
import { captureExcerpt } from '../lib/excerpt-capture.ts';
import { suggestExcerpts } from '../lib/excerpt-suggest.ts';
import { FILL_LARGE_MAX_BYTES, FILL_MAX_BYTES, fillFromPage } from '../lib/fill.ts';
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
type BatchError = { index: number; state: 'failed' | 'conflict' | 'created-needs-repair'; error: unknown };
type Created = Pick<Prepared, 'id' | 'path'> & { index: number; state: SavedCapture['state'] };
type Reused = { index: number; id: string; reason: string; state: 'reused' };
type BatchResult = {
  errors: BatchError[];
  created: Created[];
  skipped: Reused[];
  notWritten: { index: number; state: 'failed'; reason: string }[];
};

type BatchReply = BatchResult & { lockRefusal?: LockRefusal };
const emptyBatch = (errors: BatchError[] = []): BatchResult => ({ errors, created: [], skipped: [], notWritten: [] });
const batchFailed = (index: number, error: unknown, state: BatchError['state'] = 'failed'): BatchError => ({ index, state, error });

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

export async function ingest(vaultPath: VaultRoot, path: string, cliOpts: IngestOptions = {}): Promise<BatchReply> {
  assertVaultFolder(vaultPath);
  const specs: unknown[] = [], errors: BatchError[] = [];
  if (statSync(path).isDirectory()) {
    readdirSync(path).filter((filename: string) => filename.endsWith('.md')).sort().forEach((name: string, index: number) => {
      try { specs[index] = mdSpec(path, name, cliOpts.storeBody); } catch (sourceError) { errors.push(batchFailed(index, errorMessage(sourceError))); }
    });
  } else {
    const fetch = cliOpts.fetch || (cliOpts.allowNetwork ? fetchSource : null);
    if (!fetch) return emptyBatch([batchFailed(-1, NETWORK_OFF)]);
    const urls = readFileSync(path, 'utf8').split('\n').map((rawLine: string) => rawLine.trim()).filter((line: string) => line && !line.startsWith('#'));
    let checkUrl;
    try { checkUrl = sourceBlockCheck(loadBlocklist(vaultPath)); }
    catch (blocklistError) { return emptyBatch(urls.map((_, index) => batchFailed(index, errorMessage(blocklistError)))); }
    for (const [index, url] of urls.entries()) {
      try {
        const { status, body, url: read } = await fetch(url, { checkUrl });
        if (Number(status) >= HTTP_ERROR_MIN) throw new Error(`http ${status}`);
        // The body stored is the page's text, by the extractor `capture --fill` uses (spec 52); the hash is the bytes'.
        const content = cliOpts.storeBody ? extractText(body, new URL(read || url).pathname) ?? '' : '';
        specs[index] = { type: 'source', title: titleOf(body.toString('utf8'), url), url, contentBytes: body, content, storeBody: content.trim() !== '' };
      } catch (caught) {
        if (isRecord(caught) && errorCode(caught) === SOURCE_BLOCKED) {
          const block = caught.block;
          if (!isRecord(block) || typeof block.pattern !== 'string' ||
              (block.scope !== 'url' && block.scope !== 'domain') || typeof block.reason !== 'string')
            throw new Error('ingest: expected a block on a blocked-source rejection');
          const { pattern, scope, reason } = block;
          errors.push(batchFailed(index, `${blockedSourceMessage({ pattern, scope, reason }, screenText)}; --force captures anyway`));
        } else {
          errors.push(batchFailed(index, `fetch failed: ${errorMessage(caught)}`));
        }
      }
    }
  }
  return lockedBatch(vaultPath, cliOpts.clock, held => runSpecs(held, specs, cliOpts, ingestRetry, errors));
}

export function runBatch(vaultPath: HeldVault, planPath: string, cliOpts: BatchOptions = {}): BatchResult {
  let plan: unknown;
  try { plan = parseJson(readFileSync(planPath, 'utf8')); }
  catch (error) { return emptyBatch([batchFailed(-1, `cannot read plan: ${errorMessage(error)}`)]); }
  if (!Array.isArray(plan) || plan.length === 0)
    return emptyBatch([batchFailed(-1, 'plan must be a non-empty JSON array')]);
  return runSpecs(vaultPath, plan, cliOpts, planRetry);
}

type Dedup = NonNullable<ReturnType<typeof prepareEntry>['dedup']>;

const planRetry = 'Edit the JSON item: set subjectName, an unused subjectVersion and a title giving an unused id';
const ingestRetry = `Use single capture with --type source --url <url> --content-file <file holding the page's text> --store-body --ack-data-egress --subject-name <name> --subject-version <unused version> --title <title giving an unused id>`;

function batchConflict({ kind, id, reason }: Dedup, retry: string): string {
  if (kind === 'conflict') return reason;
  return kind === 'unhashed' ? `${kind} of ${id} (existing source has no content hash. ${retry})` : `${reason} (existing: ${id})`;
}

type Pending = Prepared & { index: number; options: CaptureOptions };
type Repeat = Reused & { original: number };
const rejected = (error: unknown) => errorCode(error) === ID_TAKEN ? 'conflict' : 'failed';

function writeBatch(vault: HeldVault, pending: Pending[], result: BatchResult, cliOpts: BatchOptions, retry: string): void {
  for (const prep of pending) {
    const { id, path, index } = prep;
    try {
      writePreparedEntry(vault, prep);
      result.created.push({ index, state: 'created', id, path });
    } catch (error) {
      if (!isPublicationCollision(error, prep)) {
        result.errors.push(batchFailed(index, `write failed at ${path}: ${errorMessage(error)}`));
        break;
      }
      try {
        const raced = prepareEntry(vault, { ...prep.options, now: prep.data.created }, cliOpts.clock ? { now: cliOpts.clock } : {});
        if (!raced.dedup) throw error;
        const state = dedupState(raced.dedup.kind);
        if (state === 'reused') result.skipped.push({ index, state, id: raced.dedup.id, reason: raced.dedup.reason });
        else result.errors.push(batchFailed(index, batchConflict(raced.dedup, retry), state));
      } catch (retryError) {
        result.errors.push(batchFailed(index, errorMessage(retryError), rejected(retryError)));
      }
      if (!cliOpts.continue && result.errors.some(row => row.index === index)) break;
    }
  }
}

function finishBatch(result: BatchResult, pending: Pending[], repeats: Repeat[], refused: boolean): BatchResult {
  const completed = new Set(result.created.map(row => row.index));
  const reached = new Set([...completed, ...result.skipped.map(row => row.index), ...result.errors.map(row => row.index)]);
  const reason = refused ? 'another item of the plan was refused' : 'the batch stopped before this item';
  for (const { index } of pending) {
    if (!reached.has(index)) result.notWritten.push({ index, state: 'failed', reason });
  }
  for (const { original, ...reused } of repeats) {
    if (completed.has(original)) result.skipped.push(reused);
    else result.notWritten.push({ index: reused.index, state: 'failed', reason: `item ${original}, which this item repeats, was not written` });
  }
  result.skipped.sort((left, right) => left.index - right.index);
  result.notWritten.sort((left, right) => left.index - right.index);
  return result;
}

// Validate every spec before writing. A planned repeat only becomes reused once its original is on disk.
function runSpecs(vault: HeldVault, plan: readonly unknown[], cliOpts: BatchOptions, retry: string, errors: BatchError[] = []): BatchResult {
  const pending: Pending[] = [], repeats: Repeat[] = [];
  const result = emptyBatch(errors);
  let manifestEntries: ReturnType<typeof buildManifest>['entries'] | undefined;
  const loadEntries = () => manifestEntries ??= buildManifest(vault, cliOpts.clock).entries;
  const planning = { ...(cliOpts.clock === undefined ? {} : { now: cliOpts.clock }), pending, get manifestEntries() { return loadEntries(); } };
  plan.forEach((spec: unknown, index: number) => {
    try {
      if (!isRecord(spec)) throw new Error('item must be a JSON object');
      const options = specToOpts(spec, cliOpts);
      const prep = prepareEntry(vault, options, planning);
      if (!prep.dedup) {
        pending.push({ ...prep, index, options });
        return;
      }
      const state = dedupState(prep.dedup.kind);
      if (state === 'conflict') errors.push(batchFailed(index, batchConflict(prep.dedup, retry), state));
      else {
        const reused = { index, state, id: prep.dedup.id, reason: prep.dedup.reason };
        const original = pending.find(item => item === prep.repeated);
        if (original) repeats.push({ ...reused, original: original.index });
        else result.skipped.push(reused);
      }
    } catch (prepareError) {
      // prepareEntry names every unresolved reference; the batch keeps one error line per reference.
      const refs = (isRecord(prepareError) && prepareError.unresolved) || [null];
      if (!Array.isArray(refs) && typeof refs !== 'string') throw new Error('runSpecs: expected unresolved references');
      for (const ref of refs) errors.push(batchFailed(index, ref ? `unresolved reference: ${ref}` : errorMessage(prepareError), rejected(prepareError)));
    }
  });
  const refused = errors.length > 0 && !cliOpts.continue;
  // A duplicate-only success still requires a strict vault scan under the lock.
  if (!pending.length && !errors.length) loadEntries();
  if (pending.length && !refused) {
    try {
      // Keep the pre-write manifest check even if no item needed it to validate references.
      loadEntries();
      writeBatch(vault, pending, result, cliOpts, retry);
    } catch (error) {
      errors.push(batchFailed(-1, errorMessage(error)));
    }
    if (result.created.length) {
      try { rebuildManifest(vault, cliOpts.clock); }
      catch (error) {
        const { state, error: message } = manifestRepair(error);
        for (const row of result.created) row.state = state;
        errors.push(batchFailed(-1, message, state));
      }
    }
  }
  return finishBatch(result, pending, repeats, refused);
}

async function lockedBatch(vault: VaultRoot, clock: Date | undefined, work: (held: HeldVault) => BatchResult): Promise<BatchReply> {
  const outcome = await writeToVault(vault, 'capture-batch', work, clock === undefined ? {} : { now: clock });
  if (!outcome.refused) return outcome.result;
  return { ...emptyBatch([batchFailed(-1, outcome.refused.line)]), lockRefusal: outcome.refused };
}

type Args = ReturnType<typeof parseArgs>;

function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, JSON_INDENT) + '\n');
}

function reportCaptureRefusal(args: Args, refused: LockRefusal): number {
  if (args.json) printJson({ state: 'failed', error: refused.line });
  return reportWriteRefusal('capture', refused);
}

function printSaved(args: Args, saved: { id: string; path: string } & SavedCapture, details?: { parent: string; lines: string[]; cutBytes: number; storedBytes: number }): number {
  const { state, id, path, error } = saved;
  if (args.json) printJson({ state, id, path, ...details });
  else {
    process.stdout.write(`${state} ${displayPath(path)}\n`);
    if (details) process.stdout.write(`lines ${details.lines.join(', ')} of ${details.parent}: ${details.cutBytes} of ${details.storedBytes} bytes\n`);
  }
  if (error) process.stderr.write(`error: ${displayDiagnostic(error)}\n`);
  let secret;
  try { secret = secretWarning(readFileSync(path, 'utf8')); }
  catch { /* The saved entry can be moved before its advisory is read. */ }
  if (secret) process.stderr.write(`capture: ${screenText(secretSafe(id))}: ${secret}\n`);
  return state === 'created' ? EXIT_OK : EXIT_FAIL;
}

function displayDiagnostic(message: string): string {
  return message.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/)
    .map(line => screenText(line, DISPLAY_LINE_MAX)).filter(Boolean).join('\n  ');
}

async function captureJsonErrors(args: Args, work: () => Promise<number>): Promise<number> {
  try { return await work(); }
  catch (error) {
    if (!args.json) throw error;
    const message = String(errorMessage(error) ?? error);
    printJson({ state: rejected(error), error: message });
    process.stderr.write(`error: ${displayDiagnostic(message)}\n`);
    return EXIT_ERROR;
  }
}

function runExcerptSuggestions(args: Args): number {
  const excerpt = textFlag(args, 'excerpt');
  if (!excerpt || args._.length !== 1 || [...EXCERPT_ALONE, 'passages', 'title', 'summary'].some(flag => Object.hasOwn(args, flag))) {
    process.stderr.write('usage: research-vault capture --excerpt <source id> --suggest\n');
    return EXIT_ERROR;
  }
  const resolved = resolveVault({ flag: args.vault ?? null, cwd: textFlag(args, 'cwd') ?? process.cwd() });
  reportFallback(resolved);
  const { passages, report } = suggestExcerpts(resolved.path, excerpt);
  if (passages !== null) printJson(passages);
  process.stderr.write(report.map(line => `capture: ${line}\n`).join(''));
  return passages?.length ? EXIT_OK : EXIT_FAIL;
}

// Before every other form of the command, so that none of them runs when flags of two are given.
async function runExcerpt(args: Args): Promise<number> {
  const excerpt = textFlag(args, 'excerpt'), passages = textFlag(args, 'passages'), title = textFlag(args, 'title');
  if (!excerpt || !passages || !title || EXCERPT_ALONE.some((flag: string) => Object.hasOwn(args, flag))) {
    process.stderr.write('usage: research-vault capture --excerpt <source id> --passages <file.json> --title <title> [--summary <text>]\n');
    return EXIT_ERROR;
  }
  return captureJsonErrors(args, async () => {
    const resolved = resolveVault({ flag: args.vault ?? null, cwd: textFlag(args, 'cwd') ?? process.cwd() });
    reportFallback(resolved);
    const input = parseJson(readFileSync(passages, 'utf8'));
    const now = new Date();
    const outcome = await writeToVault(resolved.path, 'capture-excerpt',
      held => captureExcerpt(held, excerpt, input, { title, summary: textFlag(args, 'summary'), pluginRoot: PLUGIN_ROOT, now }), { now });
    if (outcome.refused) return reportCaptureRefusal(args, outcome.refused);
    const cut = outcome.result;
    if ('refused' in cut) {
      if (args.json) printJson(cut);
      process.stderr.write(cut.refused.map(reason => `capture: ${reason}\n`).join('') + 'capture: nothing written\n');
      return EXIT_FAIL;
    }
    const { parent, lines, cutBytes, storedBytes } = cut;
    return printSaved(args, cut, { parent, lines, cutBytes, storedBytes });
  });
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  if (args.suggest !== undefined) return runExcerptSuggestions(args);
  const readFrom = textFlag(args, 'read-from');
  const large = Boolean(args.large);
  if (('read-from' in args || large) &&
      (!textFlag(args, 'fill') || 'batch' in args || 'excerpt' in args || 'passages' in args || 'operation-id' in args ||
       'remove-writer-lock' in args || 'ack-no-writers' in args || args.discard || ('read-from' in args && (!readFrom || 'content-file' in args)))) {
    process.stderr.write('usage: research-vault capture --fill <id> --ack-data-egress [--replace] [--large] [--read-from <address> | --content-file <file>]\n');
    return EXIT_ERROR;
  }

  if (args['remove-writer-lock'] || args['ack-no-writers']) {
    const vault = textFlag(args, 'vault');
    if (!vault || !args['remove-writer-lock'] || args._.length !== 1 ||
      Object.keys(args).some(key => !['_', 'vault', 'remove-writer-lock', 'ack-no-writers'].includes(key))) {
      process.stderr.write('usage: research-vault capture --remove-writer-lock --vault <path> [--ack-no-writers]\n');
      return EXIT_ERROR;
    }
    const selected = resolveVault({ flag: vault });
    const problem = removeWriterLock(selected.path, !!args['ack-no-writers'], !hasVaultContent(selected.path));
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
  const batch = textFlag(args, 'batch');
  const fill = batch ? undefined : textFlag(args, 'fill');
  if (!batch && !fill) return captureJsonErrors(args, () => runSingle(args));
  const resolved = resolveVault({ flag: args.vault ?? null, cwd: textFlag(args, 'cwd') ?? process.cwd() });
  const vaultPath = resolved.path;
  reportFallback(resolved);
  if (fill) {
    const outcome = await fillFromPage(vaultPath, fill, {
      ackDataEgress: !!args['ack-data-egress'], replace: !!args.replace, discard: !!args.discard, contentFile: textFlag(args, 'content-file'),
      byId: textFlag(args, 'by-id'), large, readFrom, allowNetwork: networkAllowed(), fetch: typeof args.fetch === 'function' ? args.fetch : undefined,
    });
    if (outcome.refused) return reportWriteRefusal('capture', outcome.refused);
    const fillOutcome = outcome.result;
    // The text line's reason and addresses pass screenText (S-11). --json is data. A refusal can name several entries.
    const limit = large ? FILL_LARGE_MAX_BYTES : FILL_MAX_BYTES;
    const reason = fillOutcome.result === 'too-large'
      ? `${fillOutcome.textBytes} bytes of extracted text exceeds the ${limit} byte limit${!large && fillOutcome.textBytes <= FILL_LARGE_MAX_BYTES ? '; use --large' : ''}`
      : fillOutcome.result === 'unreachable' && fillOutcome.reached ? `${fillOutcome.reason}, at ${fillOutcome.reached}`
      : 'reason' in fillOutcome && fillOutcome.reason;
    const fetchedFrom = 'fetchedFrom' in fillOutcome && fillOutcome.fetchedFrom;
    const reasonMax = fillOutcome.result === 'refused' ? DISPLAY_LINE_MAX : undefined;
    process.stdout.write(args.json ? JSON.stringify(fillOutcome) + '\n' : `${fillOutcome.result}  ${fillOutcome.id}${reason ? `  (${screenText(reason, reasonMax)})` : ''}${fetchedFrom ? `  (read from ${screenText(fetchedFrom, DISPLAY_LINE_MAX)})` : ''}\n`);
    return ['filled', 'kept', 'discarded'].includes(fillOutcome.result) ? EXIT_OK : EXIT_FAIL;
  }
  if (!batch) throw new Error('capture: expected a batch path');
  const clock = new Date();
  const batchOptions = {
    ackDataEgress: !!args['ack-data-egress'], storeBody: !!args['store-body'], continue: !!args.continue,
    allowNetwork: networkAllowed(), fetch: typeof args.fetch === 'function' ? args.fetch : undefined, now: isoDay(clock), clock,
  };
  const { lockRefusal, ...report } = (existsSync(batch) && statSync(batch).isDirectory()) || !batch.endsWith('.json')
    ? await ingest(vaultPath, batch, batchOptions)
    : await lockedBatch(vaultPath, clock, held => runBatch(held, batch, batchOptions));
  printJson(report);
  if (lockRefusal) return reportWriteRefusal('capture', lockRefusal);
  return report.errors.length ? EXIT_FAIL : EXIT_OK;
}

async function runSingle(args: Args): Promise<number> {
  const cwd = textFlag(args, 'cwd') ?? process.cwd();
  const resolved = resolveVault({ flag: args.vault ?? null, cwd });
  reportFallback(resolved);
  const defaults = captureDefaults(cwd, error => {
    const errorRecord: Record<string, unknown> = isRecord(error) ? error : {};
    const text = displayDiagnostic(`${errorRecord.message}`);
    process.stderr.write(`research-vault: capture defaults ignored: ${text}\n`);
  });
  const contentFile = textFlag(args, 'content-file');
  const cfBuf = contentFile ? readFileSync(contentFile) : null;
  const defaultTopics = defaults.topics;
  const bodyFile = textFlag(args, 'body-file');
  const clock = new Date();
  const options = {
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
    now: isoDay(clock),
  };
  const outcome = await writeToVault(resolved.path, 'capture', held => captureEntry(held, options, { now: clock }), { now: clock });
  if (outcome.refused) return reportCaptureRefusal(args, outcome.refused);
  const captureOutcome = outcome.result;
  if (captureOutcome.dedup) {
    const { kind, id, reason } = captureOutcome.dedup;
    const advice = kind === 'unhashed' || kind === 'conflict' ? '' : '; run verify instead.';
    process.stdout.write(args.json ? JSON.stringify({ state: captureOutcome.state, result: kind, id, reason }) + '\n' : `${kind} of ${screenText(id)} (${screenText(reason, DISPLAY_LINE_MAX)})${advice}\n`);
    return EXIT_FAIL;
  }
  return printSaved(args, captureOutcome);
}
