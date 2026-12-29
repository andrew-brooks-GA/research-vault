import { existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { prepareEntry, publishPreparedEntry } from './capture-entry.ts';
import { fetchCause, isTransient } from './fetch-cause.ts';
import type { FetchOutcome } from './fetch-cause.ts';
import { checkFetchPolicy } from './fetch-policy.ts';
import { fetchOutcome, fetchProbe, replayFetch } from './deferred-fetch.ts';
import { fetchSource } from './fetchsource.ts';
import { fillSource, prepareFillText } from './fill.ts';
import { readEntry, TYPE_FOLDER } from './fsutil.ts';
import { cleanHiddenCharacters } from './hidden-characters.ts';
import { HTTP_ERROR_MIN } from './http-status.ts';
import { entryIdOrNull, subjectVersionKey, verKey } from './ids.ts';
import { manifestCheckpoint } from './manifest-upkeep.ts';
import type { ManifestCheckpoint } from './manifest-upkeep.ts';
import { checkQuotes, PAGE_UNREACHABLE, prepareLiveQuotes, STORED_MISS, STORED_MISS_SEPARATOR } from './quotes.ts';
import { boundReader, boundStepHashes, candidatePlanState, isBoundChange, runCandidateStage } from './research-candidate.ts';
import { nextStep, slotStates } from './research-next.ts';
import { CORRECTION_ROUND, proposalFile, roundSlots } from './research-proposal.ts';
import { SECOND_VERDICT_FILE, VERDICT_FILE } from './research-state.ts';
import { completePlan, planState, runPlanStage } from './research-plan-stage.ts';
import { advancePublication, publicationState, publishSelection } from './research-publication.ts';
import type { FetchCause, ItemCode, Refusal, SlotState, StepRefusal, StepStatus } from './research-contract.ts';
import type { PublicationAnswer, PublicationPoint } from './research-publication.ts';
import type { PlanCaptureEvent, PlanEntry, PlanPoint } from './research-plan-stage.ts';
import { fillCode, finished, isFetchCause, pageFile, pagesFor, quotesFile, readFinishedResearch, readPageRow, readResearchSlots, rowsFor,
  sourceStatus } from './research-pages.ts';
import type { FailureCode, FillCode, FinalRow, QuoteCounts, ResearchPage, Source } from './research-pages.ts';
import { checkedEntry, openComparison, REVIEW_FILE, reviewState, runReviewStage } from './research-review.ts';
import type { ReviewAnswer } from './research-review.ts';
import { checkRunTicket, createRunFile, isReviewFirst, loadRun, readRunJson, readSlot, replaceRunJson, runFile, runJsonReader, slotFileName } from './research-run.ts';
import type { TicketOptions } from './research-run.ts';
import { assertInsideWorkspaceFolder } from './containment.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { isoDay, MS_PER_SECOND } from './time.ts';
import { errorCode, isIntegerInRange, isRecord } from './unknowns.ts';
import { CLAIM_LENGTH_MS, createLease, holdsLease, LEASE_POLL_MS, LEASE_WAIT_MS, nextClaim, releaseLease } from './research-claim.ts';
import { boundedLockWait, LOCK_BUSY, withWriterLock as runWithWriterLock } from './writer-lock.ts';
import type { HeldVault } from './writer-lock.ts';

type PublicRow = Omit<Extract<FinalRow, Source>, 'sourceId'> | Omit<Extract<FinalRow, { status: 'same-document' }>, 'sourceId'>
  | Extract<FinalRow, { status: 'failed' }> | ({ i: number; status: 'pending' } & QuoteCounts);

type Evidence = { n: number; claim: string; quote: string } & (
  | { found: false; reason: string }
  | { found: true; foundIn: 'body' | 'page'; lines: number[]; occurrences: number; context: string }
);

type Progress = {
  captureIntent?: string;
  source?: Source;
  fillIntent?: { sourceId: string; rows: number; hash: string };
  fill?: FillCode;
  cause?: FetchCause;
  quoteIntent?: { sourceId: string; rows: number };
  compared?: boolean;
};

const id = (input: unknown): input is string => entryIdOrNull(input) !== null;
const count = (input: unknown): input is number => typeof input === 'number' && Number.isSafeInteger(input) && input >= 0;
const progressFile = (i: number) => `progress-${i}.json`;
const FETCH_COUNT_FILE = 'fetch-count.json';
export const QUOTE_LINES_MAX = 50; // first 50 matching line numbers
export { quotesFile, readFinishedResearch, readResearchSlots } from './research-pages.ts';

function readProgress(run: string, i: number): Progress {
  const row = readRunJson(run, progressFile(i));
  if (row === undefined) return {};
  if (!isRecord(row)) throw new Error('invalid research page progress');
  const { captureIntent, source, fillIntent, fill, cause, quoteIntent, compared } = row;
  const validIntent = (intent: unknown): intent is NonNullable<Progress['quoteIntent']> =>
    isRecord(intent) && id(intent.sourceId) && count(intent.rows);
  const out: Progress = {};
  if (id(captureIntent)) out.captureIntent = captureIntent;
  if (isRecord(source) && sourceStatus(source.status) && id(source.sourceId)) out.source = { status: source.status, sourceId: source.sourceId };
  if (validIntent(fillIntent) && 'hash' in fillIntent && typeof fillIntent.hash === 'string') out.fillIntent = { ...fillIntent, hash: fillIntent.hash };
  if (fillCode(fill)) out.fill = fill;
  if (isFetchCause(cause)) out.cause = cause;
  if (validIntent(quoteIntent)) out.quoteIntent = quoteIntent;
  if (compared === true) out.compared = true;
  return out;
}

function saveProgress(run: string, i: number, progress: Progress): void {
  replaceRunJson(run, progressFile(i), progress);
}

function publishPage(run: string, row: FinalRow, quotes?: Evidence[], between?: () => void): void {
  if (quotes) replaceRunJson(run, quotesFile(row.i), quotes);
  between?.();
  createRunFile(run, pageFile(row.i), row);
}

function chargeFetch(run: string, limit: number): boolean {
  const saved = readRunJson(run, FETCH_COUNT_FILE);
  const used = saved === undefined ? 0 : saved;
  if (!count(used)) throw new Error('invalid research fetch count');
  if (used >= limit) return false;
  // A stop after charging can spend a request without keeping its result.
  replaceRunJson(run, FETCH_COUNT_FILE, used + 1);
  return true;
}

function quoteCounts(quotes: Evidence[]): QuoteCounts {
  return { quotesChecked: quotes.length, quotesFound: quotes.filter(quote => quote.found).length };
}

function stepAnswer(status: StepStatus | 'unfinished', rows: (FinalRow | undefined)[],
  plan: ReturnType<typeof planState>, review: ReviewAnswer) {
  const pages = rows.map((row, i): PublicRow => {
    if (!row) return { i, status: 'pending', quotesChecked: 0, quotesFound: 0 };
    const { status, quotesChecked, quotesFound } = row;
    const base = { i, quotesChecked, quotesFound };
    if (status === 'failed') return { ...base, status, code: row.code };
    const source = { ...base, ...(row.cause === undefined ? {} : { cause: row.cause }) };
    if (status === 'same-document') return { ...source, status, sameAs: row.sameAs };
    return { ...source, status, fill: row.fill };
  });
  const counts = { pages: pages.length, captured: 0, reused: 0, sameDocument: 0, failed: 0, filled: 0,
    quotesChecked: 0, quotesFound: 0 };
  for (const row of pages) {
    if (row.status === 'same-document') counts.sameDocument++;
    if (row.status === 'captured' || row.status === 'reused' || row.status === 'failed') counts[row.status]++;
    if ('fill' in row && row.fill === 'filled') counts.filled++;
    counts.quotesChecked += row.quotesChecked;
    counts.quotesFound += row.quotesFound;
  }
  return { status, pages, counts, plan, review };
}

const REQUEST_LIMIT = 64; // A run can charge 64 fetches.
const CALL_LIMIT_SECONDS = 240; // A call starts no new page after 240 seconds.
const MIN_GIVE_UP_SLOT = 1;
const BY_ID = 'research-orchestrate';
const CLAIM_LOST = new Error('research step claim lost');
// A version-2 run met an entry that is not a plain source where a page's source should be (plan step 4).
const NOT_RUN_SOURCE = new Error('not a source of the run');
const NO_REVIEW: ReviewAnswer = { status: 'none', findings: [] };
type Point = 'waiting-for-claim' | 'after-claim-choice' | 'after-claim-read' | 'before-write-lock' | 'waiting-for-writer-lock'
  | 'after-capture-write' | 'after-fill-write' | 'after-quotes-write' | 'after-page-quotes-file' | 'after-review-row'
  | PublicationPoint | PlanPoint;
export type StepOptions = TicketOptions & {
  expectedRunKey?: string;
  transport?: Pick<Parameters<typeof fetchSource>[1], 'request' | 'lookup'>;
  fetchLimit?: number;
  timeLimitMs?: number;
  lockWarning?: (line: string) => void;
  lockWaitMs?: number;
  lockPollMs?: number;
  leaseWaitMs?: number;
  leasePollMs?: number;
  monotonicNow?: () => number;
  sleep?: (ms: number) => Promise<void>;
  event?: (point: Point) => void;
  captureEvent?: PlanCaptureEvent;
};
type StepFetch = (address: string, opts: { checkUrl: (url: string) => void }) => ReturnType<typeof fetchSource>;
type StopFetch = 'other-address' | 'budget';
const lowered = (value: number | undefined, maximum: number) => isIntegerInRange(value, 0, maximum) ? value : maximum;

function validGiveUp(value: unknown, slots: number): value is number[] {
  if (!Array.isArray(value) || value.length > slots) return false;
  const items: unknown[] = Array.from(value);
  return items.every(item => isIntegerInRange(item, MIN_GIVE_UP_SLOT, slots)) && new Set(items).size === items.length;
}

function failure(i: number, code: FailureCode): FinalRow {
  return { i, status: 'failed', code, quotesChecked: 0, quotesFound: 0 };
}

function captureFailure(error: unknown): FailureCode {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('id taken:')) return 'id-taken';
  if (message.startsWith('blocked source:')) return 'blocked';
  if (message.startsWith('unknown ')) return 'invalid-value';
  if (errorCode(error) === 'ERR_INVALID_URL') return 'invalid-address';
  return 'error'; // Capture ends the page with code `error`.
}

type Checked = Extract<ReturnType<typeof checkRunTicket>, { run: string }>;

function writerSection({ vault, runKey }: Checked, options: StepOptions, monotonicNow: () => number) {
  const wait = {
    ...(options.now ? { now: options.now } : {}), monotonicNow,
    ...boundedLockWait(options),
    waiting: () => options.event?.('waiting-for-writer-lock'),
    ...(options.lockWarning ? { lockWarning: options.lockWarning } : {}),
  };
  // The step's own writer sections record <run key>-sources in owner.json.
  return <Result>(work: (held: HeldVault) => Result | Promise<Result>, beforeOwner?: () => void): Promise<Result> =>
    runWithWriterLock(vault, runKey + '-sources', wait, work, beforeOwner);
}

function stepContext(checked: Checked, options: StepOptions, withWriterLock: ReturnType<typeof writerSection>, assertClaim: () => void,
  beforeDeadline: () => boolean) {
  const { run, vault, record } = checked;
  const clock = options.now ?? new Date();
  const created = new Date(record.created);
  const now = isoDay(created);
  const limit = lowered(options.fetchLimit, REQUEST_LIMIT);

  function locked<Result>(work: (held: HeldVault) => Result | Promise<Result>): Promise<Result> {
    assertClaim();
    options.event?.('before-write-lock');
    return withWriterLock(held => {
      assertClaim();
      return work(held);
    }, assertClaim);
  }

  async function withFetch<Result, Prepared>(url: string,
    call: (held: HeldVault, fetch: StepFetch | undefined, outcome?: FetchOutcome, prepared?: Prepared) => Promise<Result>,
    finish: (held: HeldVault, result: Result, stopped?: StopFetch, outcome?: FetchOutcome) => void,
    prepare: (reply: Awaited<ReturnType<StepFetch>>) => Prepared): Promise<void> {
    const probe = fetchProbe();
    const request = await locked(async held => {
      const result = await call(held, probe.fetch);
      assertClaim();
      const asked = probe.request();
      if (!asked) finish(held, result);
      else {
        const stopped = asked.address !== url ? 'other-address' : chargeFetch(run, limit) ? undefined : 'budget';
        if (!stopped) return asked;
        const withoutFetch = await call(held, undefined);
        assertClaim();
        finish(held, withoutFetch, stopped);
      }
      return undefined;
    });
    if (!request) return;
    const read = () => {
      assertClaim();
      return fetchOutcome(() => fetchSource(request.address, { ...options.transport, checkUrl: address => {
        assertClaim();
        checkFetchPolicy(address);
        request.checkUrl(address);
      } }));
    };
    let outcome = await read();
    if (isTransient(fetchCause(outcome)) && beforeDeadline() && await locked(() => beforeDeadline() && chargeFetch(run, limit))) {
      await (options.sleep ?? sleep)(MS_PER_SECOND);
      outcome = await read();
    }
    const replay = replayFetch(request.address, outcome);
    assertClaim();
    const prepared = 'reply' in outcome && (outcome.reply.status === undefined || outcome.reply.status < HTTP_ERROR_MIN) ? prepare(outcome.reply) : undefined;
    await locked(async held => {
      const result = await call(held, address => {
        assertClaim();
        return replay(address);
      }, outcome, prepared);
      assertClaim();
      finish(held, result, undefined, outcome);
    });
  }

  const entryPath = (sourceId: string) => join(vault, TYPE_FOLDER.source, `${sourceId}.md`);
  const reviewFirst = isReviewFirst(record.schemaVersion);
  // A version-2 run reads a source, at each use, as a regular file of the real sources folder whose type is
  // `source` and that is no excerpt (plan review nine, finding 162). Version 1 reads it as before.
  const entry = (sourceId: string) => {
    if (!reviewFirst) return readEntry(entryPath(sourceId), { vaultPath: vault });
    let source;
    try {
      assertInsideWorkspaceFolder(vault, join(vault, TYPE_FOLDER.source), entryPath(sourceId), { regular: true });
      source = readEntry(entryPath(sourceId), { vaultPath: vault });
    } catch { throw NOT_RUN_SOURCE; }
    if (source.data.type !== 'source' || source.data.excerpt_of) throw NOT_RUN_SOURCE;
    return source;
  };
  const capturedSource: CapturedSourceLookup = sourceId => {
    // A failed probe is a miss. Reading an existing entry still propagates errors.
    try {
      if (!lstatSync(entryPath(sourceId), { throwIfNoEntry: false })) return undefined;
    } catch { return undefined; }
    return entry(sourceId).data;
  };
  return { ...checked, options, created, now, clock, assertClaim, locked, withFetch, capturedSource, entry, reviewFirst };
}

type Context = ReturnType<typeof stepContext>;

type CapturedSourceLookup = (id: string) => { source_url?: unknown; subject?: Parameters<typeof subjectVersionKey>[0] } | undefined;

export function capturedAt(lookup: CapturedSourceLookup, id: string, page: Pick<ResearchPage, 'url' | 'subjectName' | 'subjectVersion'>): boolean {
  const source = lookup(id);
  if (!source) return false;
  const { source_url: sourceUrl, subject } = source;
  const version = subjectVersionKey(subject);
  return sourceUrl === page.url && version === verKey(page.subjectName ? page.subjectVersion : null);
}

function capturePage(held: HeldVault, ctx: Context, page: ResearchPage, url: URL, manifest: ManifestCheckpoint): Source | FailureCode {
  const { run, vault } = ctx;
  const progress = readProgress(run, page.i);
  // A saved source is read, and for a version-2 run checked, where the fill and the quote check next use it.
  if (progress.source) return progress.source;
  const intent = progress.captureIntent;
  let source: Source;
  if (intent && capturedAt(ctx.capturedSource, intent, page)) {
    source = { status: 'captured', sourceId: intent };
  } else {
    const { domain, topics, authorityTier, authorityBasis, summary, subjectName, subjectVersion } = page;
    const opts = { type: 'source', url: page.url, domain, topics, authorityTier, authorityBasis, summary,
      subjectName, subjectVersion, byId: BY_ID };
    let entries: ReturnType<ManifestCheckpoint['rows']> | undefined;
    const readRows = () => (entries ??= manifest.rows(held));
    const capture = (title: string) => {
      const captureOptions = { ...opts, title };
      const context = { now: ctx.created, readRows };
      let prepared;
      try {
        prepared = prepareEntry(vault, captureOptions, context);
        if (prepared.dedup) return { dedup: prepared.dedup };
        // A missing sources folder can hide a name-length error until the folder is created.
        const probe = existsSync(dirname(prepared.path)) ? prepared.path : join(vault, basename(prepared.path));
        lstatSync(probe, { throwIfNoEntry: false });
      } catch (error) { return captureFailure(error); }
      ctx.assertClaim();
      saveProgress(run, page.i, { ...progress, captureIntent: prepared.id });
      // Once publication is attempted, any collision must be classified from a fresh scan.
      entries = undefined;
      try { return publishPreparedEntry(held, prepared, captureOptions, context, manifest); }
      catch (error) {
        if (capturedAt(ctx.capturedSource, prepared.id, page)) throw error;
        return captureFailure(error);
      }
    };
    let result = capture(page.title);
    if (result === 'id-taken') result = capture(`${url.host}: ${page.title}`);
    if (typeof result === 'string') return result;
    if (result.dedup) {
      // This step captures a pointer. Only a plain duplicate is safe to reuse.
      if (result.dedup.kind !== 'duplicate') return 'ambiguous';
      source = { status: 'reused', sourceId: result.dedup.id };
    } else {
      ctx.options.event?.('after-capture-write');
      source = { status: 'captured', sourceId: result.id };
    }
  }
  ctx.assertClaim();
  saveProgress(run, page.i, { ...progress, source });
  return source;
}

async function fillPage(ctx: Context, page: ResearchPage, source: Source, manifest: ManifestCheckpoint): Promise<void> {
  const { run, record, now } = ctx;
  const { i, url } = page;
  const { sourceId } = source;
  await ctx.withFetch<FillCode, ReturnType<typeof prepareFillText>>(url, async (held, fetch, outcome, preparedText) => {
    const progress = readProgress(run, i);
    if (progress.fill) return progress.fill;
    const { data, body } = ctx.entry(sourceId);
    const rows = data.verifications || [];
    const intent = progress.fillIntent;
    if (intent?.sourceId === sourceId && data.content_hash === intent.hash
        && rows[intent.rows]?.method === 'refetched-source' && rows[intent.rows]?.by_id === BY_ID) return 'filled';
    if (data.source_url !== url) return 'other-address';
    if (!record.storeText) return 'not-stored';
    if (!fetch) return 'budget';
    ctx.assertClaim();
    if (outcome && 'reply' in outcome && bodyText(body).length < MIN_BODY_CHARS) saveProgress(run, i, { ...progress,
      fillIntent: { sourceId, rows: rows.length, hash: outcome.reply.hash } });
    const filled = await fillSource(held, sourceId, {
      now, byId: BY_ID, ackDataEgress: true, cleanText: cleanHiddenCharacters, fetch, manifest, ...(preparedText === undefined ? {} : { preparedText }),
    });
    if (filled.result === 'filled') ctx.options.event?.('after-fill-write');
    return filled.result === 'discarded' ? 'refused' : filled.result;
  }, (_held, fill, stopped, outcome) => {
    const progress = readProgress(run, i);
    if (progress.fill) return;
    const rejected = outcome && 'error' in outcome && errorCode(outcome.error) === 'policy-refused';
    const cause = outcome && fetchCause(outcome);
    saveProgress(run, i, { ...progress, ...(cause === undefined ? {} : { cause }),
      fill: stopped ?? (rejected && fill === 'unreachable' ? 'policy-refused' : fill) });
  }, reply => prepareFillText(reply.body, new URL(reply.url).pathname, cleanHiddenCharacters));
}

function quoteReason(reason: string, cause: FetchCause | undefined): string {
  const afterStoredMiss = STORED_MISS + STORED_MISS_SEPARATOR + PAGE_UNREACHABLE;
  if (reason.startsWith(afterStoredMiss)) return afterStoredMiss + (cause ?? 'other');
  if (reason.startsWith(PAGE_UNREACHABLE)) return PAGE_UNREACHABLE + (cause ?? 'other');
  return reason;
}

async function quoteEvidence(ctx: Context, held: HeldVault, page: ResearchPage, sourceId: string, url: string, fetch: StepFetch | undefined,
  preparedPage: ReturnType<typeof prepareLiveQuotes> | undefined, cause: FetchCause | undefined,
  manifest: ManifestCheckpoint): Promise<Evidence[]> {
  if (!page.claims.length) return [];
  const { run, runKey, record, now } = ctx;
  const data = ctx.entry(sourceId).data;
  const rows = (data.verifications || []).length;
  const progress = readProgress(run, page.i);
  ctx.assertClaim();
  saveProgress(run, page.i, { ...progress, quoteIntent: { sourceId, rows } });
  const live = fetch && record.liveCheck && data.source_url === url;
  const items = page.claims.map(({ n, quote }) => ({ n, quote }));
  let checked;
  try {
    checked = await checkQuotes(held, sourceId, items, { now, byId: BY_ID, runKey, manifest, ...(live ? { fetch } : {}), ...(preparedPage === undefined ? {} : { preparedPage }) });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    // The quote check's own refusal of an excerpt is the same fault for a version-2 run.
    if (ctx.reviewFirst && error.message.includes(' is an excerpt; check quotes against ')) throw NOT_RUN_SOURCE;
    if (error.message.startsWith('not a source entry of this vault: ')) {
      if (progress.fill) {
        ctx.assertClaim();
        saveProgress(run, page.i, { ...progress, fill: 'refused' });
      }
      return page.claims.map(claim => ({ ...claim, found: false, reason: 'not a source entry of this vault' }));
    }
    if (live || !error.message.startsWith('network access is off: this source holds no stored text')) throw error;
    return page.claims.map(claim => ({ ...claim, found: false, reason: 'source holds no stored text' }));
  }
  if (checked.some(quote => quote.found && quote.rowAdded)) {
    ctx.options.event?.('after-quotes-write');
    ctx.assertClaim();
    saveProgress(run, page.i, { ...progress, quoteIntent: { sourceId, rows: (ctx.entry(sourceId).data.verifications || []).length } });
  }
  return page.claims.map((claim, i) => {
    const result = checked[i];
    if (!result) throw new Error('missing research quote result');
    if (!result.found) return { ...claim, found: false, reason: quoteReason(result.reason, cause) };
    const { found, foundIn, lines, occurrences, context } = result;
    return { ...claim, found, foundIn, lines: lines.slice(0, QUOTE_LINES_MAX), occurrences, context };
  });
}

async function checkPageQuotes(ctx: Context, page: ResearchPage, source: Source, url: string,
  manifest: ManifestCheckpoint, sameAs?: number): Promise<void> {
  const { run } = ctx;
  const { i } = page;
  const between = () => ctx.options.event?.('after-page-quotes-file');
  await ctx.withFetch<Evidence[] | undefined, ReturnType<typeof prepareLiveQuotes>>(url, async (held, fetch, outcome, preparedPage) => {
    if (readPageRow(run, i) || (sameAs !== undefined && readProgress(run, i).compared)) return;
    return quoteEvidence(ctx, held, page, source.sourceId, url, fetch, preparedPage, outcome && fetchCause(outcome), manifest);
  }, (held, evidence, _stopped, outcome) => {
    if (!evidence) return;
    const counts = quoteCounts(evidence);
    const progress = readProgress(run, i);
    const cause = (!ctx.record.storeText && outcome && fetchCause(outcome)) || progress.cause;
    const fetchFailure = cause === undefined ? {} : { cause };
    if (sameAs !== undefined) {
      if (counts.quotesFound + counts.quotesFound > counts.quotesChecked) {
        manifest.publish(held);
        publishPage(run, { i, status: 'same-document', sameAs, sourceId: source.sourceId, ...counts, ...fetchFailure }, evidence, between);
      } else saveProgress(run, i, { ...progress, ...fetchFailure, compared: true });
      return;
    }
    const { fill } = progress;
    if (!fill) throw new Error('missing research fill result');
    manifest.publish(held);
    publishPage(run, { i, ...source, fill, ...counts, ...fetchFailure }, evidence, between);
  }, reply => prepareLiveQuotes(reply.body, new URL(reply.url).pathname, page.claims));
}

async function processPage(ctx: Context, page: ResearchPage, pages: ResearchPage[], rows: (FinalRow | undefined)[]): Promise<void> {
  const { run } = ctx;
  const { i, maybeSameAs } = page;
  let url: URL;
  try { url = checkFetchPolicy(page.url); }
  catch (error) {
    await ctx.locked(() => publishPage(run, failure(i,
      errorCode(error) === 'invalid-address' ? 'invalid-address' : 'policy-refused')));
    return;
  }
  // Use the clock of the last write as before. Pending recovery starts with the step clock.
  const publicationClock = new Date(ctx.clock);
  const checkpoint = manifestCheckpoint(publicationClock, Object.keys(readProgress(run, i)).length > 0);
  const manifest: ManifestCheckpoint = {
    ...checkpoint,
    wrote(held, clock) {
      if (clock) publicationClock.setTime(clock.getTime());
      checkpoint.wrote(held);
    },
    publish(held) {
      try { checkpoint.publish(held); }
      catch (error) {
        // A parse failure in the deferred scan still leaves the page open with the original error.
        if (error instanceof Error && errorCode(error.cause) === 'ENTRY_PARSE') throw error.cause;
        throw error;
      }
    },
  };
  const publishFailure = (held: HeldVault, code: FailureCode) => {
    try { manifest.publish(held); }
    catch { /* Keep the page's original failure. A later write can rebuild the manifest. */ }
    publishPage(run, failure(i, code));
  };
  const earlier = maybeSameAs === undefined ? undefined : rows[maybeSameAs];
  if (earlier?.status === 'captured' || earlier?.status === 'reused') {
    const original = pages[earlier.i];
    if (!original) throw new Error('missing earlier research page');
    // An earlier page's source that is no longer a plain source is not compared with: the page is captured on its own.
    try { await checkPageQuotes(ctx, page, earlier, original.url, manifest, earlier.i); }
    catch (error) { if (error !== NOT_RUN_SOURCE) throw error; }
  }
  try {
    const source = await ctx.locked(held => {
      if (readPageRow(run, i)) return;
      const result = capturePage(held, ctx, page, url, manifest);
      if (typeof result !== 'string') return result;
      publishFailure(held, result);
      return undefined;
    });
    if (!source) return;
    await fillPage(ctx, page, source, manifest);
    await checkPageQuotes(ctx, page, source, page.url, manifest);
  } catch (error) {
    if (error !== NOT_RUN_SOURCE) throw error;
    // The page's own source is not a plain source: the page fails.
    await ctx.locked(held => { if (!readPageRow(run, i)) publishFailure(held, 'error'); });
  }
}

function repairAnswer(code: ItemCode) {
  return stepAnswer('complete', [], { status: 'needs-repair', proposal: 0, created: 0, reused: 0,
    items: [{ kind: 'plan', index: 0, code }], lint: [] }, NO_REVIEW);
}

// How a step reads a run's files and takes its plan and review state. A version-1 run uses today's readers. A
// version-2 run (spec 58 part one, plan step 4) takes its plan state from the candidate module, has no review until
// the verdict's step, and, once the newest slot has an inputs file, reads its slots and page rows through a reader
// bound to that file's hashes.
function stepFlow(checked: Pick<Checked, 'run' | 'vault' | 'runKey' | 'record'>, clock: () => Date) {
  const { run, vault, runKey, record } = checked;
  if (!isReviewFirst(record.schemaVersion)) {
    const read = runJsonReader(run);
    return { read, planOf: (done: boolean) => planState(run, done),
      reviewOf: (plan: ReturnType<typeof planState>) => reviewState(run, plan.status === 'complete'), changed: undefined, after: undefined };
  }
  const candidateRun = { run, vault, runKey, record, now: isoDay(new Date(record.created)) };
  const changed = () => repairAnswer('input-changed');
  const hashes = boundStepHashes(candidateRun);
  // A file the run's state needs is missing or unreadable: answered here, before a page is read or worked on.
  if (hashes === 'state-io') return { fault: repairAnswer('state-io') };
  const read = hashes ? boundReader(run, hashes).read : runJsonReader(run);
  // After the plan a version-2 run has a review and a publication state of its own (spec 58 D1), and its work is
  // decided by its files: a verdict with no record, or an empty record with no result.
  const after = { run: candidateRun, state: () => publicationState(candidateRun, clock()) };
  return { read, planOf: (done: boolean) => candidatePlanState(candidateRun, done), reviewOf: () => NO_REVIEW, changed, after };
}

// A version-2 run answers `review` and `publication` as spec 58 D1 has them, with an outcome and counts when known.
type StepAnswer = ReturnType<typeof stepAnswer> | (Omit<ReturnType<typeof stepAnswer>, 'review'> & PublicationAnswer);

type StepReading = { answer: StepAnswer; slots?: SlotState[]; handIns: number };

function countHandIns(run: string): number {
  let handIns = 0;
  const { first } = roundSlots(1);
  const { last } = roundSlots(CORRECTION_ROUND);
  for (let slot = first; slot <= last; slot++) {
    if (runFile(run, proposalFile(slot)).entry) handIns++;
  }
  for (const file of [REVIEW_FILE, VERDICT_FILE, SECOND_VERDICT_FILE]) {
    if (runFile(run, file).entry) handIns++;
  }
  return handIns;
}

export async function stepReading(ticket: string, giveUp: unknown = [], options: StepOptions = {}): Promise<StepReading | { refusal: StepRefusal }> {
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const started = monotonicNow();
  const deadline = started + lowered(options.timeLimitMs, CALL_LIMIT_SECONDS * MS_PER_SECOND);
  const claimClock = () => options.now === undefined ? Date.now() : options.now.getTime() + Math.floor(monotonicNow() - started);
  const checked = checkRunTicket(ticket, 'run_step', options);
  if (checked.reason !== undefined) return { refusal: checked.reason };
  const { run, record } = checked;
  if (!validGiveUp(giveUp, record.slots.length)) return { refusal: 'bad-arguments' };
  const givenUp = giveUp;
  const recheck = () => checkRunTicket(ticket, 'run_step', { ...options, flag: checked.vault, now: new Date(claimClock()) }).reason;
  const wallClock = () => options.now ?? new Date();
  const flow = stepFlow(checked, wallClock);
  if ('fault' in flow) return { answer: flow.fault, handIns: countHandIns(run) };
  const { read, planOf, reviewOf, after } = flow;
  const work = async (): Promise<StepReading | { refusal: StepRefusal }> => {
  const readSlots = () => readResearchSlots(run, record, read);
  // A version-2 answer always carries its review and publication state, and whether work is left comes from the same
  // reading of the run's files as that state. A candidate that waits for its reviewer is no work.
  let work = false;
  const answer = (status: StepStatus, slots: ReturnType<typeof readSlots>, rows: (FinalRow | undefined)[],
    plan: ReturnType<typeof planState>): StepReading => {
    const states = slotStates(slots);
    const handIns = countHandIns(run);
    if (!after) return { answer: stepAnswer(status, rows, plan, reviewOf(plan)), slots: states, handIns };
    const state = after.state();
    work = plan.status === 'complete' && state.work;
    // While a correction round runs, the plan that is answered is the correction's.
    return { answer: { ...stepAnswer(status, rows, state.plan ?? plan, NO_REVIEW), ...state.answer }, slots: states, handIns };
  };
  const unfinished = (current: StepAnswer) => after ? work : current.review.status === 'pending';
  const currentAnswer = (status: 'lock-busy' | 'more') => {
    const slots = readSlots();
    const rows = rowsFor(run, pagesFor(slots), read);
    return answer(status, slots, rows, planOf(!slots.some(slot => !slot) && finished(rows)));
  };

  // What there is to do, read from the run's files. A finished run is answered from them with no lease read.
  const decide = () => {
    const slots = readSlots();
    const research = readFinishedResearch(run, slots, read);
    const plan = planOf(research?.finishedRows !== undefined);
    const current = research?.finishedRows && plan.status !== 'pending' ? answer('complete', slots, research.finishedRows, plan) : undefined;
    const retry = !after && openComparison(current?.answer.review);
    return { slots, research, plan, finishedAnswer: current && !unfinished(current.answer) && !retry ? current : undefined };
  };
  const first = decide();
  if (first.finishedAnswer) return first.finishedAnswer;

  // The claim is chosen, and then the work is decided on again: a caller that only decided first could take a free
  // lease for work another caller finished meanwhile. The lease chosen here is checked again under the writer lock.
  const latestExpiry = Date.parse(record.expires) + CLAIM_LENGTH_MS;
  let slot = nextClaim(run, claimClock(), latestExpiry);
  if (!slot) {
    const waitUntil = Math.min(deadline, monotonicNow() + lowered(options.leaseWaitMs, LEASE_WAIT_MS));
    const pollMs = Math.max(1, lowered(options.leasePollMs, LEASE_POLL_MS));
    while (!slot) {
      const remaining = waitUntil - monotonicNow();
      if (remaining <= 0) return currentAnswer('lock-busy');
      options.event?.('waiting-for-claim');
      await (options.sleep ?? sleep)(Math.min(pollMs, remaining));
      const refusal = recheck();
      if (refusal !== undefined) return { refusal };
      if (monotonicNow() >= waitUntil) return currentAnswer('lock-busy');
      slot = nextClaim(run, claimClock(), latestExpiry);
    }
  }
  const candidate = slot;
  options.event?.('after-claim-choice');
  const { slots: initialSlots, research: initial, plan, finishedAnswer } = decide();
  if (finishedAnswer) return finishedAnswer;
  if (!initial && !givenUp.some(slot => !initialSlots[slot - 1])) return answer('waiting', initialSlots, [], planOf(false));
  if (initial && monotonicNow() >= deadline) return answer('more', initialSlots, initial.rows, plan);

  const withWriterLock = writerSection(checked, options, monotonicNow);
  try {
    options.event?.('after-claim-read');
    // Successive claims use different names. An expired owner cannot release a later claim.
    const claim = await withWriterLock(() => {
      const refusal = recheck();
      if (refusal !== undefined) return { refusal };
      const expires = Math.min(claimClock() + CLAIM_LENGTH_MS, latestExpiry);
      if (!createLease(run, candidate, expires)) throw LOCK_BUSY;
      return { slot: candidate, expires };
    }, () => {
      // The exclusive directory is held. A losing taker leaves neither owner metadata nor a lease.
      if (nextClaim(run, claimClock(), latestExpiry)?.file !== candidate.file) throw LOCK_BUSY;
    });
    if ('refusal' in claim) return { refusal: claim.refusal };
    const holdsClaim = () => holdsLease(run, claim.slot, claim.expires, claimClock());
    const assertClaim = () => { if (!holdsClaim()) throw CLAIM_LOST; };
    const ctx = stepContext(checked, options, withWriterLock, assertClaim, () => monotonicNow() < deadline);
    try {
      if (givenUp.length) {
        const refusal = await ctx.locked(() => {
          const closed = recheck();
          if (closed !== undefined) return closed;
          for (const slot of givenUp) {
            assertClaim();
            if (!readSlot(run, slot)) createRunFile(run, slotFileName(slot), { kind: 'given-up' });
          }
          return undefined;
        });
        if (refusal !== undefined) return { refusal };
      }
      const slots = readSlots();
      if (slots.some(slot => !slot)) return answer('waiting', slots, [], planOf(false));
      const pages = pagesFor(slots);
      const rows = rowsFor(run, pages, read);
      for (const page of pages) {
        if (rows[page.i]) continue;
        if (monotonicNow() >= deadline) return answer('more', slots, rows, planOf(false));
        await processPage(ctx, page, pages, rows);
        rows[page.i] = readPageRow(run, page.i);
      }
      let plan = planOf(true);
      if (plan.status === 'pending') {
        if (!finished(rows) || monotonicNow() >= deadline) return answer('more', slots, rows, plan);
        // A version-2 run makes a candidate and writes no entry; version 1 writes its entries here.
        const status = ctx.reviewFirst ? await runCandidateStage(ctx, plan.proposal)
          : await runPlanStage(ctx, plan.proposal, { pages, rows, finishedRows: rows });
        plan = planOf(true);
        if (status !== 'complete' || plan.status === 'pending') return answer(status === 'complete' ? 'more' : status, slots, rows, plan);
      }
      if (after) {
        const { work: left, prepare } = after.state();
        if (plan.status === 'complete' && left) {
          if (monotonicNow() >= deadline) return answer('more', slots, rows, plan);
          if (prepare) await runCandidateStage(ctx, prepare.slot, prepare.verdict);
          else {
            const publisher = { ...after.run, locked: ctx.locked, assertClaim, options, clock: wallClock, created: ctx.created,
              open: () => checkRunTicket(ticket, 'run_step', options).reason === undefined };
            await advancePublication(publisher);
            if (monotonicNow() >= deadline) return answer('more', slots, rows, plan);
            if (await publishSelection(publisher) === 'lock-busy') return answer('lock-busy', slots, rows, plan);
          }
        }
      } else {
        const review = reviewOf(plan);
        if (review.status === 'pending' || openComparison(review)) {
          if (monotonicNow() >= deadline) return answer('more', slots, rows, plan);
          await ctx.locked(() => runReviewStage(ctx, () => options.event?.('after-review-row')));
        }
      }
      const current = answer('complete', slots, rows, plan);
      return unfinished(current.answer) ? { ...current, answer: { ...current.answer, status: 'more' } } : current;
    } finally {
      if (holdsClaim()) {
        try {
          await withWriterLock(() => {
            if (holdsClaim()) releaseLease(run, claim.slot);
          }, assertClaim);
        } catch (error) {
          if (error !== LOCK_BUSY && error !== CLAIM_LOST) throw error;
          // An owner that cannot reacquire the lock in time leaves its lease to expire.
        }
      }
    }
  } catch (error) {
    if (error === LOCK_BUSY || error === CLAIM_LOST) {
      return currentAnswer(error === LOCK_BUSY ? 'lock-busy' : 'more');
    }
    throw error;
  }
  };
  try {
    return await work();
  } catch (error) {
    // A bound run file of a version-2 run changed: the plan is answered as needing repair, and no page row is given,
    // since a page row can be among the files that changed.
    if (flow.changed && isBoundChange(error)) return { answer: flow.changed(), handIns: countHandIns(run) };
    throw error;
  }
}

export async function runResearchStep(ticket: string, giveUp: unknown = [], options: StepOptions = {}) {
  const reading = await stepReading(ticket, giveUp, options);
  return 'refusal' in reading ? reading : reading.answer;
}

const REPORT_TEXT_BYTES_MAX = 200_000;

function reportView(vault: string, { entries, contributing }: NonNullable<ReturnType<typeof completePlan>>) {
  let remaining = REPORT_TEXT_BYTES_MAX;
  function entryView(entry: PlanEntry) {
    const { id } = entry;
    const checked = checkedEntry(vault, entry);
    if (!checked) return { id, code: 'changed' };
    const question = entry.kind === 'question' ? checked.question : undefined;
    if (entry.kind === 'question' && question === undefined) throw new Error('invalid research entry question');
    const size = Buffer.byteLength(checked.body) + Buffer.byteLength(question ?? '');
    if (size > remaining) {
      if (entry.kind !== 'synthesis') return { id, code: 'too-large' };
      let end = 0;
      for (const point of checked.body) {
        const width = Buffer.byteLength(point);
        if (width > remaining) break;
        remaining -= width;
        end += point.length;
      }
      return { id, title: checked.title, text: checked.body.slice(0, end), cut: true };
    }
    remaining -= size;
    return { id, title: checked.title, ...(question === undefined ? {} : { question }), text: checked.body };
  }
  const synthesis = entries.find(row => row.kind === 'synthesis');
  return {
    synthesis: synthesis ? entryView(synthesis) : null,
    notes: entries.filter(row => row.kind === 'note' && contributing.includes(row.id)).map(entryView),
    questions: entries.filter(row => row.kind === 'question').map(entryView),
  };
}

export function researchReport(runKey: string, options: TicketOptions = {}) {
  const loaded = loadRun(runKey, options);
  if (!loaded) return { refusal: 'no-run' } satisfies { refusal: Refusal };
  const current = readReportState({ ...loaded, runKey }, () => options.now ?? new Date());
  if ('fault' in current) return reportFault(runKey, current.fault);
  const report: ReturnType<typeof assembleReport> & { refusal?: never } = assembleReport(runKey, loaded.record.schemaVersion, current,
    loadReportEntries(loaded.vault, current.saved, current.state));
  return report;
}

type ReportRun = Pick<Checked, 'run' | 'vault' | 'runKey' | 'record'>;

function readReportState(checked: ReportRun, clock: () => Date) {
  const { run, record } = checked;
  const flow = stepFlow(checked, clock);
  if ('fault' in flow) return { fault: flow.fault };
  const { read, planOf, reviewOf } = flow;
  let slots, rows: (FinalRow | undefined)[], sourcesFinished, plan, review, state, saved;
  try {
    slots = readResearchSlots(run, record, read);
    rows = slots.every(Boolean) ? rowsFor(run, pagesFor(slots), read) : [];
    sourcesFinished = slots.every(Boolean) && finished(rows);
    plan = planOf(sourcesFinished);
    review = reviewOf(plan);
    state = flow.after?.state();
    // A review-first run's entries and view come from publication.
    saved = flow.changed ? undefined : completePlan(run, plan);
  } catch (error) {
    const code = isBoundChange(error) ? 'input-changed' : 'state-io';
    return { fault: repairAnswer(code) };
  }
  return { slots: slotStates(slots), rows, sourcesFinished, plan, review, state, saved };
}

export function researchProgress(checked: ReportRun, clock: () => Date) {
  const current = readReportState(checked, clock);
  if ('fault' in current) return reportFault(checked.runKey, current.fault);
  const { slots } = current;
  return { slots, ...nextStep(reportAnswer(current)) };
}

function reportFault(runKey: string, fault: ReturnType<typeof repairAnswer>) {
  const answer = { ...fault, status: 'unfinished' } satisfies Parameters<typeof nextStep>[0];
  const report: { runKey: string; refusal?: never; slots?: never } & typeof answer & ReturnType<typeof nextStep> =
    { runKey, ...answer, ...nextStep(answer) };
  return report;
}

type ReportPublication = ReturnType<typeof publicationState> | undefined;

function loadReportEntries(vault: string, saved: ReturnType<typeof completePlan>, state: ReportPublication) {
  // A version-2 run lists and shows the selected entries that are in the vault with their reviewed bytes. A withheld
  // entry is named by kind and index only, and a finding by the fields `publicFinding` names. A version-3 report
  // also counts the statements the findings are about. After two rounds the first review's findings are apart, in `earlier`.
  // They come from the same reading of the run's files as the state above.
  const publication = state?.entries;
  const selected: PlanEntry[] = (publication?.rows ?? []).map(({ kind, id, sha256 }) => ({ kind, id, sha256, created: true }));
  const written = selected.filter(entry => checkedEntry(vault, entry) !== undefined);
  const entries = saved?.entries ?? written;
  // Once the publication is complete a selected entry that is not there as reviewed is shown as changed; before
  // that, one that is not written yet is not shown.
  const shown = state?.answer.publication.status === 'complete' ? selected : written;
  return {
    entries,
    savedView: saved ? reportView(vault, saved) : undefined,
    publishedEntries: publication ? { ...publication, view: reportView(vault, { entries: shown, contributing: shown.map(entry => entry.id) }) } : undefined,
  };
}

type ReportData = {
  slots: SlotState[];
  rows: (FinalRow | undefined)[];
  sourcesFinished: boolean;
  plan: ReturnType<typeof planState>;
  review: ReviewAnswer;
  state: ReportPublication;
};

function reportAnswer({ slots, rows, sourcesFinished, plan, review, state }: ReportData) {
  const published = state?.answer ?? {};
  const waiting = state ? plan.status === 'complete' && state.work : review.status === 'pending';
  const status = sourcesFinished && plan.status !== 'pending' && !waiting ? 'complete' : 'unfinished';
  return { ...stepAnswer(status, rows, state?.plan ?? plan, review), ...published, slots };
}

function assembleReport(runKey: string, schemaVersion: Checked['record']['schemaVersion'], current: ReportData,
  { entries, savedView, publishedEntries }: ReturnType<typeof loadReportEntries>) {
  // A version-1 verdict is one verdict for the whole run, and the report says so.
  const verdictScope = schemaVersion === 1 ? { verdictScope: 'run' } : {};
  const answer = reportAnswer(current);
  return { runKey, ...verdictScope, ...answer, ...nextStep(answer), entries: {
    sources: [...new Set(current.rows.flatMap(row => !row || row.status === 'failed' ? [] : [row.sourceId]))],
    questions: entries.filter(row => row.kind === 'question').map(row => row.id),
    notes: entries.filter(row => row.kind === 'note').map(row => row.id),
    synthesis: entries.find(row => row.kind === 'synthesis')?.id ?? null,
    reused: [...new Set(entries.filter(row => !row.created).map(row => row.id))],
  }, ...(savedView ? { view: savedView } : {}),
  ...(publishedEntries ? { withheld: publishedEntries.withheld, findings: publishedEntries.findings,
    ...(publishedEntries.statements === undefined ? {} : { statements: publishedEntries.statements }),
    ...(publishedEntries.earlier ? { earlier: publishedEntries.earlier } : {}),
    view: publishedEntries.view } : {}) };
}
