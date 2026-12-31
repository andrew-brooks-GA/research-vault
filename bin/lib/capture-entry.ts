// Entry preparation and skeleton loading shared by legacy capture and capture-operation.ts.
import { join, dirname } from 'node:path';
import { addressProblem } from './addresses.ts';
import { secretSafe } from './secrets.ts';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import { loadSchema, fieldOrder } from './schema.ts';
import { entryIdOrNull, makeId, normalizeUrl, normalizeUrlSafe, subjectVersionKey, verKey } from './ids.ts';
import type { EntryId } from './ids.ts';
import { sha256Tagged } from './hash.ts';
import { buildManifest } from './manifest.ts';
import { MANIFEST_NOT_WRITTEN, rebuildManifest } from './manifest-stamp.ts';
import type { ManifestUpkeep } from './manifest-upkeep.ts';
import { TYPE_FOLDER, writeEntry } from './fsutil.ts';
import { serializeFrontmatter } from './frontmatter.ts';
import { fencedBlock, sourceHeading } from './stored-body.ts';
import { assertControlledValues } from './validate.ts';
import { csvList } from './args.ts';
import { loadBlocklist, matchBlock } from './blocklist.ts';
import { screenText } from './screen.ts';
import { assertInsideVault, VAULT_PATH_OUTSIDE } from './containment.ts';
import { errorCode } from './unknowns.ts';
import type { HeldVault } from './writer-lock.ts';
import { isoDay } from './time.ts';
import { loadProjectConfig } from './projectconfig.ts';

type EntryType = keyof typeof TYPE_FOLDER;
type CaptureOptions = Readonly<Record<string, unknown>> & { pluginRoot?: string | undefined };
type ScalarKey = 'title' | 'type' | 'now' | 'url' | 'volatility' | 'byId' | 'sourceType' | 'subjectName' | 'subjectVersion' |
  'series' | 'authorityTier' | 'authorityBasis' | 'capturedVia' | 'sourceAuthor' | 'summary' | 'confidence' |
  'question' | 'synthesisBasis' | 'language' | 'provider' | 'modelId' | 'dateRun' | 'task' | 'outcome' | 'state' | 'answerSummary';

type EntryReferences = {
  sources?: readonly string[] | undefined;
  contributing_ids?: readonly string[] | undefined;
  related?: readonly string[] | undefined;
};

type CaptureData = {
  title: string;
  type: EntryType;
  created: string;
  domain: string[];
  stage: string;
  topics: (string | undefined)[];
  status: 'active';
  private?: true;
  related: string[];
  volatility: string;
  verifications: { date: string; by_type: 'agent'; by_id: string; method: 'captured'; result: 'confirmed'; notes: string }[];
  source_type?: string;
  source_url?: string;
  content_hash?: unknown;
  subject?: { name: string; version: string };
  series?: string;
  authority_tier?: string;
  authority_basis?: string;
  captured_via?: string;
  source_author?: string;
  summary?: string;
  sources?: string[];
  confidence?: string;
  contributing_ids?: string[];
  question?: string;
  synthesis_basis?: string;
  language?: string;
  tested?: boolean;
  provider?: string;
  model_id?: string;
  date_run?: string;
  task?: string;
  outcome?: string;
  state?: string;
  answer_summary?: string;
};

type ManifestEntry = ReturnType<typeof buildManifest>['entries'][number];
type EntryTextInput = { data: CaptureData; body: string; order: readonly string[] };
type PendingEntry = { id: string; folder: string } & EntryTextInput;
type CaptureContext = {
  pending?: readonly PendingEntry[];
  manifestEntries?: readonly ManifestEntry[];
  readRows?: () => readonly ManifestEntry[];
  blocklist?: ReturnType<typeof loadBlocklist>;
  verbatimLists?: boolean;
  ignoreExisting?: boolean;
  now?: Date;
};
type Dedup = { id: string; kind: 'duplicate' | 'ambiguous' | 'unhashed' | 'conflict'; reason: string };
type PreparedEntry =
  | { dedup: Dedup; repeated?: PendingEntry | undefined }
  | { id: EntryId; path: string; folder: string; data: CaptureData; body: string; order: string[]; dedup: null };

type Prepared = Extract<PreparedEntry, { dedup: null }>;

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function captureDefaults(cwd: string, onError?: (error: unknown) => void): Record<string, unknown> {
  try { return loadProjectConfig(cwd, { schema: loadSchema(PLUGIN_ROOT) })?.config.defaults ?? {}; }
  catch (error) {
    if (!onError) throw error;
    onError(error);
    return {};
  }
}

function loadSkeleton(pluginRoot: string, type: EntryType): string {
  try { return readFileSync(join(pluginRoot, 'vault-template', 'meta', 'entry-skeletons', `${type}.md`), 'utf8').trimEnd(); }
  catch { return ''; }
}

export function entryReferences(data: EntryReferences): string[] {
  return [...(data.sources || []), ...(data.contributing_ids || []), ...(data.related || [])];
}

function entryPath(vaultPath: string, folder: string, id: EntryId): string {
  return join(vaultPath, folder, `${id}.md`);
}

export function entryText({ data, body, order }: EntryTextInput): string {
  return serializeFrontmatter(data, body, order);
}

function entryNameExists(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; }
  catch (error) {
    if (errorCode(error) === 'ENOTDIR' || errorCode(error) === 'ENAMETOOLONG') return false;
    throw error;
  }
}

function storedEntryBytes(vaultPath: string, { id, folder, path }: Prepared): Buffer {
  try {
    assertInsideVault(vaultPath, path);
    if (!statSync(path).isFile()) throw new Error('expected a regular file');
    return readFileSync(path);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`entry id ${id} is taken in ${folder}/ by something that cannot be compared: ${reason}`, { cause: error });
  }
}

function compareTakenEntry(vaultPath: string, prep: Prepared, taken: string | undefined, pendingMatch?: PendingEntry): PreparedEntry {
  const { id, folder } = prep;
  const stored = pendingMatch ? Buffer.from(entryText(pendingMatch)) : storedEntryBytes(vaultPath, prep);
  if (stored.equals(Buffer.from(entryText(prep)))) {
    return { dedup: { id, kind: 'duplicate', reason: `entry id ${id} already exists${taken ? ` in ${taken}/` : ''} (supersede via verify, do not overwrite)` }, repeated: pendingMatch };
  }
  const holder = pendingMatch ? 'is already taken by an earlier item of this plan' : `already exists in ${folder}/`;
  return { dedup: { id, kind: 'conflict', reason: `entry id ${id} ${holder} with other content; give this entry a more specific title` } };
}

function hasTypeFolder(type: unknown): type is keyof typeof TYPE_FOLDER {
  return typeof type === 'string' && Object.hasOwn(TYPE_FOLDER, type);
}

export const ID_TAKEN = 'ID_TAKEN';
export const INVALID_ADDRESS = 'INVALID_ADDRESS';

export function invalidCaptureAddress(address: string): string | null {
  const problem = addressProblem(address);
  return problem === null ? null : `invalid address ${screenText(secretSafe(address))}: ${problem}`;
}

export function takenEntryFolder(vaultPath: string, id: EntryId, hasEntryName = entryNameExists): string | undefined {
  return Object.values(TYPE_FOLDER).find(folder => hasEntryName(entryPath(vaultPath, folder, id)));
}

export function prepareEntry(vaultPath: string, options: CaptureOptions, ctx: CaptureContext = {}): PreparedEntry {
  // JSON plans share the CLI's scalar semantics, including numeric versions and identities.
  const raw = { ...options };
  const scalars: Partial<Record<ScalarKey, string>> = {};
  const scalarKeys: readonly ScalarKey[] = ['title', 'type', 'now', 'url', 'volatility', 'byId', 'sourceType', 'subjectName', 'subjectVersion',
    'series', 'authorityTier', 'authorityBasis', 'capturedVia', 'sourceAuthor', 'summary', 'confidence',
    'question', 'synthesisBasis', 'language', 'provider', 'modelId', 'dateRun', 'task', 'outcome', 'state', 'answerSummary'];
  for (const key of scalarKeys) {
    const value = raw[key];
    if (value != null) scalars[key] = String(value);
  }
  const opts: CaptureOptions & Partial<Record<ScalarKey, string | null | undefined>> = Object.assign(raw, scalars);
  const pluginRoot = opts.pluginRoot || PLUGIN_ROOT;
  const schema = loadSchema(pluginRoot, { vaultPath });
  const clock = ctx.now === undefined ? new Date() : ctx.now;
  const now = opts.now || isoDay(clock);
  const type = opts.type;
  if (!hasTypeFolder(type)) throw new Error(`invalid type: ${type}`);
  const folder = TYPE_FOLDER[type];
  if (opts.storeBody && !opts.ackDataEgress)
    throw new Error('--store-body requires --ack-data-egress (storing source text is a data-egress / copyright surface)');
  if (!opts.title) throw new Error('title required');
  if (type === 'source') {
    if (!opts.url) throw new Error('source requires url');
    const problem = invalidCaptureAddress(opts.url);
    if (problem !== null) throw Object.assign(new Error(problem), { code: INVALID_ADDRESS });
    if (opts.storeBody && !String(opts.content ?? '').trim())
      throw new Error('--store-body needs text: pass --content-file <file> that is not empty, or capture without it and then run capture --fill <id> --ack-data-egress');
  }
  // The source blocklist (spec 32): refused before the dedup check; --force records the override. The
  // refusal shows the row's fields through screenText (S-11): one line each, no hidden characters.
  const hit = opts.type === 'source' ? matchBlock(ctx.blocklist ?? loadBlocklist(vaultPath), opts.url) : null;
  if (hit && !opts.force) throw new Error(`blocked source: ${screenText(hit.pattern)} (${screenText(hit.scope)}): ${screenText(hit.reason)}; --force captures anyway`);
  if (opts.type === 'note' && !(opts.sources && String(opts.sources).length)) throw new Error('note requires sources');
  if (opts.type === 'synthesis' && !(opts.contributingIds && String(opts.contributingIds).length)) throw new Error('synthesis requires contributingIds');
  const { content, contentBytes } = opts;
  // Falsy content uses the fallback hash, and explicit bytes take precedence over content.
  if (contentBytes == null && content && typeof content !== 'string') throw new Error('content must be a string');
  if (contentBytes != null && typeof contentBytes !== 'string' && !(contentBytes instanceof Uint8Array))
    throw new Error('contentBytes must be a string or bytes');

  const pending = ctx.pending || [];
  let manifestEntries: readonly ManifestEntry[] | undefined;
  const entries = (): readonly ManifestEntry[] =>
    (manifestEntries ??= ctx.manifestEntries ?? ctx.readRows?.() ?? buildManifest(vaultPath, clock).entries);
  const hashInput = contentBytes ?? (typeof content === 'string' && content || null);
  const newHash = hashInput != null
    ? sha256Tagged(typeof hashInput === 'string' || Buffer.isBuffer(hashInput) ? hashInput : Buffer.from(hashInput))
    : (opts.contentHash || null);
  if (!ctx.ignoreExisting && opts.type === 'source' && opts.url) {
    const normUrl = normalizeUrl(opts.url);
    // Issue 72 item 7: the version this capture stores; with no subject name it stores none (line 80).
    const version = verKey(opts.subjectName ? opts.subjectVersion : null);
    const existing = entries();
    const candidates = [...existing, ...pending.map((pendingEntry: PendingEntry) => ({ pendingEntry, id: pendingEntry.id, source_url: normalizeUrlSafe(pendingEntry.data.source_url), subject: pendingEntry.data.subject, content_hash: pendingEntry.data.content_hash }))];
    const matches = candidates.filter(candidate => {
      const subject = candidate.subject;
      return candidate.source_url === normUrl && subjectVersionKey(subject) === version;
    });
    const candidate = (newHash && matches.find(match =>
      match.content_hash === newHash && (!('status' in match) || match.status !== 'superseded'))) || matches[0];
    if (candidate) {
      if (opts.storeBody && opts.content && !candidate.content_hash) {
        return { dedup: { id: candidate.id, kind: 'unhashed',
          reason: 'existing source has no content hash. Retry with --subject-name, a new --subject-version and a title giving an unused id' } };
      }
      if (newHash && candidate.content_hash && newHash !== candidate.content_hash) {
        // §4.2 tripwire: same url+version but content changed → ambiguous (edit / new version / supersede)
        return { dedup: { id: candidate.id, kind: 'ambiguous', reason: 'content changed at same url+version — verify (edit / new version / supersede)' } };
      }
      return { dedup: { id: candidate.id, kind: 'duplicate', reason: `existing entry with same url${version ? ' + version' : ''}` },
        repeated: 'pendingEntry' in candidate ? candidate.pendingEntry : undefined };
    }
  }

  const madeId = makeId(now, opts.title);
  const id = entryIdOrNull(madeId);
  if (id === null) throw new Error(`invalid entry id: ${screenText(madeId)}: now must be a day (expected a nonempty id with no leading dot and no slash, backslash or control character)`);
  const path = entryPath(vaultPath, folder, id);
  // Ids are vault-wide: a title that slugs to an id already used in another folder collides too.
  const hasEntryName = type === 'source' ? existsSync : entryNameExists;
  const taken = ctx.ignoreExisting ? undefined : takenEntryFolder(vaultPath, id, hasEntryName);
  const pendingMatch = !ctx.ignoreExisting && !taken ? pending.find((stagedEntry: PendingEntry) => stagedEntry.id === id) : undefined;
  const where = taken || pendingMatch?.folder;
  if (!ctx.ignoreExisting && where) {
    // Issue 72 item 7: a source gets here only at a URL and version that no entry holds, and an entry in another folder
    // is of another type, so the id belongs to another entry: an error, not a duplicate to skip.
    if (opts.type === 'source' || where !== folder) {
      throw Object.assign(new Error(`id taken: entry id ${id} already exists in ${where}/ and is another entry; give this entry a more specific title`), { code: ID_TAKEN });
    }
  }
  const stage = schema.taxonomy.stage_by_folder[folder];
  if (!stage) throw new Error('prepareEntry: expected a stage for the entry folder');
  const list = (value: unknown): string[] => ctx.verbatimLists && Array.isArray(value) && value.every((item: unknown): item is string => typeof item === 'string')
    ? value : csvList(value);
  const data: CaptureData = {
    title: opts.title, type, created: now,
    domain: opts.domain ? list(opts.domain) : ['software-engineering'],
    stage: stage.default,
    topics: list(opts.topics).map((topic: string) => Object.hasOwn(schema.taxonomy.topic_aliases, topic) ? schema.taxonomy.topic_aliases[topic] : topic),
    status: 'active', related: csvList(opts.related),
    volatility: opts.volatility || 'slow',
    verifications: [{ date: now, by_type: 'agent', by_id: opts.byId || '', method: 'captured', result: 'confirmed', notes: hit ? `captured with --force past the blocklist: ${hit.pattern} (${hit.scope}): ${hit.reason}` : '' }],
  };
  if (opts.type === 'source') {
    data.source_type = opts.sourceType || 'article';
    data.source_url = opts.url || '';
    if (newHash) data.content_hash = newHash;
    if (opts.subjectName) data.subject = { name: opts.subjectName, version: opts.subjectVersion || '' };
    if (opts.series) data.series = opts.series;
    if (opts.authorityTier) data.authority_tier = opts.authorityTier;
    if (opts.authorityBasis) data.authority_basis = opts.authorityBasis;
    if (opts.capturedVia) data.captured_via = opts.capturedVia;
    if (opts.sourceAuthor) data.source_author = opts.sourceAuthor;
    if (opts.summary) data.summary = opts.summary;
  } else if (opts.type === 'note') {
    data.sources = csvList(opts.sources);
    data.confidence = opts.confidence || 'medium';
    if (opts.summary) data.summary = opts.summary;
  } else if (opts.type === 'synthesis') {
    data.contributing_ids = csvList(opts.contributingIds);
    if (opts.question) data.question = opts.question;
    if (opts.synthesisBasis) data.synthesis_basis = opts.synthesisBasis;
    if (opts.summary) data.summary = opts.summary;
    if (opts.confidence) data.confidence = opts.confidence; // no default: an unstated synthesis confidence stays visible
  } else if (opts.type === 'snippet') {
    data.language = opts.language || 'text';
    data.tested = opts.tested === true || opts.tested === 'true';
  } else if (opts.type === 'experiment') {
    data.provider = opts.provider || 'unknown';
    data.model_id = opts.modelId || 'unknown';
    data.date_run = opts.dateRun || now;
    data.task = opts.task || opts.title;
    data.outcome = opts.outcome || 'inconclusive';
  } else if (opts.type === 'question') {
    data.question = opts.question || opts.title;
    data.state = opts.state || 'open';
    if (opts.answerSummary) data.answer_summary = opts.answerSummary;
  }
  assertControlledValues(data, schema);
  const order = fieldOrder(schema, opts.type);
  let body: string;
  if (opts.body) {
    if (opts.type === 'source') throw new Error('source bodies are gated: use --store-body with --ack-data-egress');
    body = `# ${opts.title}\n\n${String(opts.body).trim()}\n`;
  } else {
    const skel = opts.scaffold ? loadSkeleton(pluginRoot, type) : '';
    body = type === 'source' ? sourceHeading(opts.title) : `# ${opts.title}\n`;
    if (skel) body += `\n${skel}\n`;
    if (opts.storeBody && opts.content) body += type === 'source' ? `${fencedBlock(String(opts.content))}\n` : `\n${opts.content}\n`;
  }
  const prep: Prepared = { id, path, folder, data, body, order, dedup: null };
  if (where) return compareTakenEntry(vaultPath, prep, taken, pendingMatch);
  // Each edge must name a vault entry or an earlier item of the batch; with ignoreExisting the caller checks its own.
  if (!ctx.ignoreExisting) {
    const unresolved = entryReferences(data)
      .filter((ref: string) => !entries().some((manifestEntry: ManifestEntry) => manifestEntry.id === ref) && !pending.some((pendingTarget: PendingEntry) => pendingTarget.id === ref));
    if (unresolved.length) throw Object.assign(new Error(`unresolved reference: ${unresolved[0]}`), { unresolved });
  }
  return prep;
}

export type CaptureState = 'created' | 'created-needs-repair' | 'reused' | 'conflict' | 'failed';
export type SavedCapture = { state: 'created'; error?: undefined } | { state: 'created-needs-repair'; error: string };
export const dedupState = (kind: Dedup['kind']): 'reused' | 'conflict' => kind === 'duplicate' ? 'reused' : 'conflict';

type Published = Pick<Prepared, 'id' | 'path' | 'dedup'>;
type Compared = { dedup: Dedup };
type CaptureResult = (Published & SavedCapture) | (Compared & { state: 'reused' | 'conflict' });

export function manifestRepair(error: unknown): Extract<SavedCapture, { state: 'created-needs-repair' }> {
  if (!(error instanceof Error) || errorCode(error) !== MANIFEST_NOT_WRITTEN) throw error;
  return { state: 'created-needs-repair', error: error.message };
}

export function captureEntry(vault: HeldVault, opts: CaptureOptions, context: CaptureContext = {}): CaptureResult {
  const prep = prepareEntry(vault, opts, context);
  if (prep.dedup) return { dedup: prep.dedup, state: dedupState(prep.dedup.kind) };
  try {
    const result = publishPreparedEntry(vault, prep, opts, context);
    if (result.dedup) return { dedup: result.dedup, state: dedupState(result.dedup.kind) };
    return { ...result, state: 'created' };
  } catch (error) {
    return { id: prep.id, path: prep.path, dedup: null, ...manifestRepair(error) };
  }
}

export function isPublicationCollision(error: unknown, prep: Prepared): boolean {
  const code = errorCode(error);
  // The writer can detect a link at the destination before the exclusive publish reports EEXIST.
  return code === 'EEXIST' || (code === VAULT_PATH_OUTSIDE && prep.data.type !== 'source');
}

export function writePreparedEntry(vault: HeldVault, prep: Prepared): void {
  const folder = join(vault, prep.folder);
  assertInsideVault(vault, folder);
  mkdirSync(folder, { recursive: true });
  writeEntry(prep.path, prep.data, prep.body, prep.order, vault, { exclusive: true });
}

export function publishPreparedEntry(vault: HeldVault, prep: Prepared, opts: CaptureOptions,
  context: CaptureContext, manifest?: ManifestUpkeep): Published | Compared {
  try { writePreparedEntry(vault, prep); }
  catch (error) {
    if (!isPublicationCollision(error, prep)) throw error;
    // Reuse the ordinary duplicate/id-taken classification after losing publication.
    const fresh = { ...context };
    if (fresh.readRows) {
      delete fresh.readRows;
      delete fresh.manifestEntries;
    }
    const raced = prepareEntry(vault, { ...opts, now: prep.data.created }, fresh);
    if (raced.dedup) return { dedup: raced.dedup };
    throw error;
  }
  if (manifest) manifest.wrote(vault, context.now);
  else rebuildManifest(vault, context.now);
  return { id: prep.id, path: prep.path, dedup: null };
}
