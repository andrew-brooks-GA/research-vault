// Opt-in resumable publication protocol using the same writer lock as ordinary capture.
import * as fs from 'node:fs';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicTemporaryKind, publishRecoverably } from './atomic-file.ts';
import { entryReferences, entryText, prepareEntry } from './capture-entry.ts';
import { readEntry, walkEntries, writeAtomic, TYPE_FOLDER, ENTRY_FOLDERS } from './fsutil.ts';
import { loadSchema } from './schema.ts';
import { normalizeUrl, subjectVersionKey, verKey } from './ids.ts';
import { sha256Hex, sha256Tagged } from './hash.ts';
import { danglingEdges } from './manifest.ts';
import { publishManifest, snapshotManifest } from './manifest-stamp.ts';
import { assertInsideVault, isInside } from './containment.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';
import { realVaultPath } from './resolve.ts';
import type { VaultRoot } from './resolve.ts';
import type { ShapedFields } from './validate.ts';
import { isoDay } from './time.ts';
import { captureOperationsFolder, lockRefusal, waitForWriterLock, writerLockState } from './writer-lock.ts';
import type { HeldVault, LockWait } from './writer-lock.ts';
import { JSON_INDENT } from './units.ts';

type PlanInput = { spec: Record<string, unknown>; bytes: Buffer | null };
type RenderedEntry = Extract<ReturnType<typeof prepareEntry>, { dedup: null }> & { text: string };
type SourceCandidate = { data: ShapedFields; body: string };
type ReceiptRow = {
  index: number;
  id: string;
  path: string;
  fingerprint: unknown;
  state: 'pending' | 'created' | 'reused' | 'conflict' | 'failed';
  reason?: unknown;
  actualId?: unknown;
  reuseOf?: number;
};
type Receipt = {
  schemaVersion: 1;
  operationId: string;
  vault: string;
  inputDigest: unknown;
  schemaDigest: unknown;
  created: unknown;
  phase: 'prepared' | 'writing' | 'needs-repair' | 'complete';
  manifest: 'pending' | 'complete' | 'failed';
  results: ReceiptRow[];
  errors: unknown[];
};
type FaultCode = 'INPUT_INVALID' | 'INPUT_CHANGED' | 'DESTINATION_CONFLICT' | 'LOCK_BUSY' | 'RECEIPT_IO' | 'ARTIFACT_IO' | 'MANIFEST_IO';
type Fault = { code: FaultCode; retryable: boolean; error: unknown } & ({ index: number } | { phase: unknown });
type IndexedFailure = { index: number; message: unknown; code: string | undefined };
type OperationEvent =
  | [name: 'receipt' | 'manifest', detail: Receipt]
  | [name: 'artifact' | 'published', detail: ReceiptRow]
  | [name: 'before-lock', detail: { key: string }]
  | [name: 'locked', detail: { lock: string; key: string }];
// `frozen` (spec 58 part one): the rows a protected run's review decided on. The operation publishes only when what
// it rendered, under its lock and before it saves or writes anything, is exactly those ids, paths and bytes.
export type FrozenRow = { id: string; path: string; fingerprint: string };
type OperationOptions = { ackDataEgress?: boolean; pluginRoot?: string; now?: string; event?: (...event: OperationEvent) => void; frozen?: readonly FrozenRow[]; lockWait?: LockWait; whenHeld?: () => void };
type OutputExtra = { replay?: true; historical?: true; results?: unknown };
type OperationOutput = OutputExtra & {
  created: { index: number; id: string; path: string }[];
  skipped: { index: number; id: string; reason: unknown }[];
  errors: Fault[];
  recoveryStateCreated: boolean;
  operation?: Receipt;
};

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const operationKey = (key: unknown): key is string => typeof key === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(key);
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((key: string) => [key, canonical(value[key])]));
  return value;
}
const digest = (value: Record<string, unknown>): string => sha256Tagged(JSON.stringify(canonical(value)));
const retryableIO = (failure: unknown): boolean => ['EINTR', 'EBUSY', 'EAGAIN'].includes(errorCode(failure) ?? '');
function atomicJson(vault: string, path: string, value: object): void {
  writeAtomic(path, JSON.stringify(value, null, JSON_INDENT) + '\n', { vaultPath: vault, mode: 0o600 });
}
function unlinkInside(vault: string, path: string): void {
  assertInsideVault(vault, path);
  fs.unlinkSync(path);
}
function fault(code: FaultCode, where: unknown, error: unknown): Fault {
  return { code, ...(typeof where === 'number' ? { index: where } : { phase: where }), retryable: retryableIO(error), error: errorMessage(error) };
}
const errorMessage = (failure: unknown): unknown => failure instanceof Error || isRecord(failure) ? failure.message : undefined;
const errorIndex = (failure: unknown): unknown => isRecord(failure) ? failure.index ?? -1 : -1;
const indexedFailure = (failure: unknown, index: number): IndexedFailure => ({ index, message: errorMessage(failure), code: errorCode(failure) });
function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof value === 'string' || (value !== null && (typeof value === 'object' || typeof value === 'function') && Symbol.iterator in value && typeof value[Symbol.iterator] === 'function');
}
function failuresOf(caught: unknown): Iterable<unknown> {
  const failures = (isRecord(caught) && caught.failures) || [caught];
  // Rethrow the original value if its failures cannot be iterated.
  if (!isIterable(failures)) throw caught;
  return failures;
}
function loadPlan(planPath: string, opts: OperationOptions): { inputs: PlanInput[]; inputDigest: string } {
  const plan = parseJson(fs.readFileSync(planPath, 'utf8'));
  if (!Array.isArray(plan) || !plan.length) throw new Error('plan must be a non-empty JSON array');
  // Issue 72 item 6: every entry that cannot be read is reported, as prepare() reports every entry that fails.
  const failures: IndexedFailure[] = [], inputs: PlanInput[] = [];
  for (const [index, spec] of plan.entries()) {
    try {
      if (!isRecord(spec)) throw new Error('entry must be an object');
      let bytes = null;
      if (spec.contentFile) {
        if (typeof spec.contentFile !== 'string') throw new Error('contentFile must be a string');
        bytes = fs.readFileSync(resolve(dirname(planPath), spec.contentFile));
      }
      inputs.push({ spec, bytes });
    } catch (caught) { failures.push(indexedFailure(caught, index)); }
  }
  if (failures.length) throw { failures };
  return { inputs, inputDigest: digest({ plan, options: { ackDataEgress: !!opts.ackDataEgress }, files: inputs.map((input: PlanInput) => input.bytes ? sha256Tagged(input.bytes) : null) }) };
}
function render(vault: string, item: PlanInput, date: unknown, opts: OperationOptions, clock: Date): RenderedEntry {
  const spec = item.spec;
  for (const requiredField of ['title', 'type']) {
    const value = spec[requiredField];
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${requiredField} required`);
  }
  for (const listField of ['domain', 'topics', 'related', 'sources', 'contributingIds']) {
    const value = spec[listField];
    if (value !== undefined && typeof value !== 'string' && !(Array.isArray(value) && value.every((element: unknown) => typeof element === 'string'))) throw new Error(`invalid ${listField}`);
  }
  const csv = (listInput: unknown): unknown => Array.isArray(listInput) ? listInput.join(',') : listInput;
  const prep = prepareEntry(vault, { ...spec, ...Object.fromEntries(['domain', 'topics', 'related', 'sources', 'contributingIds'].map((listOption: string) => [listOption, csv(spec[listOption])])),
    content: item.bytes ? item.bytes.toString('utf8') : spec.content, contentBytes: item.bytes ?? spec.contentBytes,
    now: date, pluginRoot: opts.pluginRoot || PLUGIN_ROOT, ackDataEgress: !!opts.ackDataEgress, force: false,
  }, { ignoreExisting: true, now: clock });
  if (prep.dedup) throw new Error('render: expected a prepared entry');
  for (const [field, value] of Object.entries({ sources: prep.data.sources, contributing_ids: prep.data.contributing_ids })) if (value !== undefined && !value.length) throw new Error(`${field} must be non-empty`);
  if (spec.subjectVersion && !spec.subjectName) throw new Error('subjectVersion requires subjectName');
  return { ...prep, text: entryText(prep) };
}
// A source entry at the planned source's URL and version, and whether it may stand for the planned one. prepare() reuses
// a source by these rules, and a replay checks a reused source again by them (issue 72 item 5).
function sameSource(candidate: SourceCandidate, planned: RenderedEntry, plannedUrl?: string | null): boolean {
  if (candidate.data.type !== 'source' || candidate.data.source_url === undefined || candidate.data.excerpt_of) return false;
  let existingUrl;
  try { existingUrl = normalizeUrl(candidate.data.source_url); } catch { return false; }
  const subject = candidate.data.subject;
  return existingUrl === (plannedUrl ?? normalizeUrl(planned.data.source_url ?? '')) && subjectVersionKey(subject) === verKey(planned.data.subject?.version);
}
const suitable = (candidate: SourceCandidate, planned: RenderedEntry, spec: PlanInput['spec']): boolean => candidate.data.status === 'active' && !(planned.data.content_hash && planned.data.content_hash !== candidate.data.content_hash) && !(spec.storeBody && planned.body !== candidate.body);
function readAllEntries(vault: string) {
  return walkEntries(vault).map((path: string) => ({ ...readEntry(path, { folderChecked: true }), path, text: fs.readFileSync(path) }));
}
type AvailableEntry = ReturnType<typeof readAllEntries>[number] | RenderedEntry;
// Every reference of a planned entry names exactly one entry among those on disk and those planned before it.
function assertReferences(planned: RenderedEntry, availableIds: readonly string[]): void {
  for (const ref of entryReferences(planned.data)) {
    const found = availableIds.filter((availableId: string) => availableId === ref).length;
    if (found === 0) throw Object.assign(new Error(`unresolved reference: ${ref}; use actual reused IDs when replanning`), { reference: ref });
    if (found > 1) throw Object.assign(new Error(`ambiguous reference: ${ref}; use actual reused IDs when replanning`), { code: 'DESTINATION_CONFLICT', reference: ref });
  }
}
function prepare(vault: string, inputs: PlanInput[], date: string, opts: OperationOptions, clock: Date): { results: ReceiptRow[]; rendered: RenderedEntry[] } {
  const existing = readAllEntries(vault), available: AvailableEntry[] = [...existing], results: ReceiptRow[] = [], rendered: RenderedEntry[] = [], failures: IndexedFailure[] = [];
  for (const [index, item] of inputs.entries()) {
    try {
      const planned = render(vault, item, date, opts, clock);
      const plannedUrl = planned.data.type === 'source' ? normalizeUrl(planned.data.source_url ?? '') : null;
      const matches = plannedUrl === null ? [] : available.filter((sourceCandidate: AvailableEntry) => sameSource(sourceCandidate, planned, plannedUrl));
      if (matches.length > 1) throw Object.assign(new Error('ambiguous source URL/version'), { code: 'DESTINATION_CONFLICT' });
      let reused = matches[0];
      if (reused && !suitable(reused, planned, item.spec)) throw Object.assign(new Error(`unsuitable existing source: ${reused.id}`), { code: 'DESTINATION_CONFLICT' });
      const collision = available.filter((idCandidate: AvailableEntry) => idCandidate.id === planned.id);
      const first = collision[0];
      if (!reused && first) {
        const existingBytes = typeof first.text === 'string' ? Buffer.from(first.text) : first.text;
        if (collision.length !== 1 || !existingBytes.equals(Buffer.from(planned.text)) || first.data.type !== planned.data.type) {
          throw Object.assign(new Error(`destination conflict: ${planned.id}`), { code: 'DESTINATION_CONFLICT' });
        }
        reused = first;
      }
      const chosen = reused || planned;
      assertReferences(planned, available.map((referenceTarget: AvailableEntry) => referenceTarget.id));
      // Issue 72 item 4: the receipt's path uses '/' on every platform, the form validReceipt accepts.
      const rel = relative(vault, chosen.path).split(sep).join('/');
      const prior = reused && results.find((receiptRow: ReceiptRow) => receiptRow.path === rel);
      results.push({ index, id: chosen.id, path: rel, fingerprint: sha256Tagged(chosen.text), state: reused ? 'reused' : 'pending', ...(reused ? { reason: 'existing suitable entry', actualId: chosen.id, ...(prior ? { reuseOf: prior.index } : {}) } : {}) });
      rendered.push(planned);
      if (!reused) available.push(planned);
    } catch (caught) {
      // One error per failing entry, as legacy --batch reports. A failed entry is not in `available`, so an
      // entry that names it fails too and one that shares its id is not compared with it.
      failures.push(indexedFailure(caught, index));
    }
  }
  if (failures.length) throw { failures, results };
  return { results, rendered };
}
const RESEARCH_KINDS: readonly string[] = ['question', 'note', 'synthesis'];
export type PreparedResearchEntry = { index: number; id: string; path: string; bytes: Buffer; sha256: string; exists: boolean };
// Where a preparation fault comes from, set where it is raised: the caller maps a fault by this and not by its message.
export type ResearchFaultKind = 'destination' | 'unresolved-reference' | 'ambiguous-reference' | 'invalid-value' | 'input' | 'vault-read';
// A reference fault also names the id it could not resolve.
export type ResearchFault = Fault & { kind: ResearchFaultKind; reference?: string };
type ResearchPreparation = { entries: PreparedResearchEntry[]; schemaDigest: string; errors: ResearchFault[] };
type PlannedResearchEntry = { index: number; planned: RenderedEntry; bytes: Buffer; present: boolean };
const byIndex = (left: ResearchFault, right: ResearchFault): number => Number('index' in left && left.index) - Number('index' in right && right.index);
const conflict = (id: string): Error => Object.assign(new Error(`destination conflict: ${id}`), { code: 'DESTINATION_CONFLICT' });
// Spec 58 part one, plan step 1: what a protected run's questions, notes and synthesis would be written as, with
// the render() the operation publishes with. It takes no lock, saves no receipt and writes nothing. It prepares
// no source: source reuse can choose another entry than the one rendered, and a research plan writes none.
// The order matters (plan review nine, finding 155): every spec is rendered; each destination is then judged by
// lstat and its raw bytes, with nothing parsed; and only when no destination is in conflict is the vault walked,
// so the walk never opens a destination that is a folder, a FIFO or a link.
export function prepareResearchEntries(vaultPath: VaultRoot, specs: readonly unknown[], opts: OperationOptions & { now: string }): ResearchPreparation {
  const clock = new Date();
  const vault = fs.realpathSync(vaultPath);
  const schemaDigest = digest(loadSchema(opts.pluginRoot || PLUGIN_ROOT, { vaultPath: vault }));
  const errors: ResearchFault[] = [], rendered: PlannedResearchEntry[] = [];
  const fail = (kind: ResearchFaultKind, index: number, failure: unknown): void => {
    errors.push({ ...fault(errorCode(failure) === 'DESTINATION_CONFLICT' ? 'DESTINATION_CONFLICT' : 'INPUT_INVALID', index, failure), kind });
  };
  for (const [index, spec] of specs.entries()) {
    try {
      if (!isRecord(spec)) throw new Error('entry must be an object');
      if (!RESEARCH_KINDS.some((kind: string) => kind === spec.type)) throw new Error('a research entry is a question, a note or a synthesis');
      if (spec.contentFile !== undefined) throw new Error('a research entry takes no contentFile');
      const planned = render(vault, { spec, bytes: null }, opts.now, opts, clock);
      if (rendered.some((earlier: PlannedResearchEntry) => earlier.planned.id === planned.id)) throw new Error(`two entries of the plan have the id ${planned.id}`);
      rendered.push({ index, planned, bytes: Buffer.from(planned.text), present: false });
    } catch (renderFailure) {
      const message = renderFailure instanceof Error ? renderFailure.message : '';
      fail(message.startsWith('unknown ') && message.includes(' (allowed: ') ? 'invalid-value' : 'input', index, renderFailure);
    }
  }
  // The destination is a regular file in a real folder or it is free: a link there, or a folder that is a link,
  // is another entry's place even when what it leads to holds the planned bytes.
  // Raw bytes, not decoded text: two files can decode to one string and differ on disk.
  let occupied = false;
  for (const item of rendered) {
    const { planned, bytes } = item;
    try {
      const folder = fs.lstatSync(dirname(planned.path), { throwIfNoEntry: false }), destination = fs.lstatSync(planned.path, { throwIfNoEntry: false });
      if ((folder && !folder.isDirectory()) || (destination && !destination.isFile())) throw conflict(planned.id);
      item.present = destination !== undefined;
      if (item.present && !fs.readFileSync(planned.path).equals(bytes)) throw conflict(planned.id);
    } catch (destinationFailure) {
      occupied = true;
      fail('destination', item.index, errorCode(destinationFailure) === 'DESTINATION_CONFLICT' ? destinationFailure : conflict(planned.id));
    }
  }
  if (occupied) return { entries: [], schemaDigest, errors: errors.sort(byIndex) };
  let existing: ReturnType<typeof readAllEntries>;
  try { existing = readAllEntries(vault); }
  catch (walkFailure) {
    for (const item of rendered) fail('vault-read', item.index, walkFailure);
    return { entries: [], schemaDigest, errors };
  }
  const availableIds = existing.map((entry: ReturnType<typeof readAllEntries>[number]) => entry.id);
  const entries: PreparedResearchEntry[] = [];
  for (const { index, planned, bytes, present } of rendered) {
    const holders = existing.filter((entry: ReturnType<typeof readAllEntries>[number]) => entry.id === planned.id);
    const exists = present && holders.length === 1 && holders.every((holder: ReturnType<typeof readAllEntries>[number]) => holder.path === planned.path);
    if ((holders.length || present) && !exists) { fail('destination', index, conflict(planned.id)); continue; }
    try { assertReferences(planned, availableIds); }
    catch (referenceFailure) {
      fail(errorCode(referenceFailure) === 'DESTINATION_CONFLICT' ? 'ambiguous-reference' : 'unresolved-reference', index, referenceFailure);
      const last = errors.at(-1);
      if (last && isRecord(referenceFailure) && typeof referenceFailure.reference === 'string') last.reference = referenceFailure.reference;
      continue;
    }
    entries.push({ index, id: planned.id, path: relative(vault, planned.path).split(sep).join('/'), bytes, sha256: sha256Hex(bytes), exists });
    if (!exists) availableIds.push(planned.id);
  }
  return { entries, schemaDigest, errors: errors.sort(byIndex) };
}
function validReceipt(receipt: unknown, key: string, vault: string, count: number): asserts receipt is Receipt {
  if (!isRecord(receipt) || receipt.schemaVersion !== 1 || receipt.operationId !== key || receipt.vault !== vault || !/^\d{4}-\d{2}-\d{2}$/.test(String(receipt.created)) ||
    !['prepared', 'writing', 'needs-repair', 'complete'].some((phase: string) => phase === receipt.phase) || !['pending', 'complete', 'failed'].some((state: string) => state === receipt.manifest) || !Array.isArray(receipt.results) || receipt.results.length !== count) throw new Error('invalid receipt identity or structure');
  if (!Array.isArray(receipt.errors) || !/^sha256:[a-f0-9]{64}$/.test(String(receipt.inputDigest || '')) || !/^sha256:[a-f0-9]{64}$/.test(String(receipt.schemaDigest || ''))) throw new Error('inconsistent receipt state');
  const rows: unknown[] = receipt.results;
  if (!rows.every(isRecord)) throw new Error('invalid receipt result');
  if (receipt.phase === 'complete' && (receipt.manifest !== 'complete' || rows.some((row: Record<string, unknown>) => row.state !== 'created' && row.state !== 'reused'))) throw new Error('inconsistent receipt state');
  for (const [i, row] of rows.entries()) {
    if (row.index !== i || !['pending', 'created', 'reused', 'conflict', 'failed'].some((state: string) => state === row.state) || typeof row.id !== 'string' || !Object.values(TYPE_FOLDER).some((folder: string) => row.path === `${folder}/${row.id}.md`) || /[/\\]/.test(row.id) || !/^sha256:[a-f0-9]{64}$/.test(String(row.fingerprint))) throw new Error('invalid receipt result');
    if (row.reuseOf === undefined) continue;
    if (typeof row.reuseOf !== 'number' || !Number.isInteger(row.reuseOf) || row.reuseOf >= i || row.reuseOf < 0) throw new Error('invalid receipt reuse');
    const prior = planItem(rows, row.reuseOf);
    if (prior.path !== row.path || prior.fingerprint !== row.fingerprint) throw new Error('invalid receipt reuse');
  }
}
function loadReceipt(path: string, key: string, vault: string, count: number): Receipt {
  const receipt = parseJson(fs.readFileSync(path, 'utf8'));
  validReceipt(receipt, key, vault, count);
  return receipt;
}
function planItem<Item>(items: readonly Item[], index: number): Item {
  const item = items[index];
  if (item === undefined) throw new Error('planItem: expected an item for the receipt index');
  return item;
}

type CaptureState = {
  vault: string;
  receipt: Receipt | undefined;
  errors: Fault[];
  recoveryStateCreated: boolean;
};

type CaptureInputs = {
  vault: VaultRoot;
  key: string;
  inputs: PlanInput[];
  inputDigest: string;
  schemaDigest: string;
  receiptPath: string;
  options: OperationOptions;
  clock: Date;
  event: NonNullable<OperationOptions['event']>;
};

function operationOutput(state: CaptureState, extra: OutputExtra = {}): OperationOutput {
  const { vault, receipt, errors, recoveryStateCreated } = state;
  const rows = receipt?.results || [];
  return {
    created: rows.filter(row => row.state === 'created').map(row => ({ index: row.index, id: row.id, path: join(vault, row.path) })),
    skipped: rows.filter(row => row.state === 'reused').map(row => ({ index: row.index, id: row.id, reason: row.reason })),
    errors, recoveryStateCreated, ...(receipt ? { operation: receipt } : {}), ...extra,
  };
}

function loadOperationInputs(vaultPath: VaultRoot, planPath: string, key: unknown, options: OperationOptions,
  clock: Date, event: CaptureInputs['event']): CaptureInputs {
  if (!operationKey(key)) throw new Error('invalid operation key');
  const vault = realVaultPath(vaultPath);
  const loaded = loadPlan(resolve(planPath), options);
  const schemaDigest = digest(loadSchema(options.pluginRoot || PLUGIN_ROOT, { vaultPath: vault }));
  const receiptPath = join(captureOperationsFolder(vault), `${key}.json`);
  return { vault, key, ...loaded, schemaDigest, receiptPath, options, clock, event };
}

function readOperationReceipt(capture: CaptureInputs, state: CaptureState, changedMessage: string): 'failed' | 'continue' | 'historical' {
  const { vault, key, receiptPath, inputs, inputDigest, schemaDigest } = capture;
  try { assertInsideVault(vault, receiptPath); }
  catch (receiptPathError) { state.errors.push(fault('RECEIPT_IO', 'receipt', receiptPathError)); return 'failed'; }
  if (!fs.existsSync(receiptPath)) return 'continue';
  try {
    state.receipt = loadReceipt(receiptPath, key, vault, inputs.length);
    state.recoveryStateCreated = true;
  } catch (receiptReadError) {
    state.receipt = undefined;
    state.errors.push(fault('RECEIPT_IO', 'receipt', receiptReadError));
    return 'failed';
  }
  if (state.receipt.inputDigest !== inputDigest || state.receipt.schemaDigest !== schemaDigest) {
    state.errors.push(fault('INPUT_CHANGED', -1, new Error(changedMessage)));
    return 'failed';
  }
  // Historical success checks operation identity, never current artifact bytes.
  return state.receipt.phase === 'complete' ? 'historical' : 'continue';
}

async function acquireOperationLock(capture: CaptureInputs, errors: Fault[]) {
  const { vault, key, clock, event, options } = capture;
  event('before-lock', { key });
  const acquired = await waitForWriterLock(vault, key, { now: clock, ...options.lockWait });
  if (acquired.stage === undefined) return acquired;
  const refusal = lockRefusal(vault, acquired);
  const failure = refusal.kind === 'held'
    ? { ...fault('LOCK_BUSY', 'lock', acquired.error), retryable: writerLockState(vault).state === 'running' }
    : fault('RECEIPT_IO', acquired.stage === 'directory' ? 'prepared' : 'lock', acquired.error);
  errors.push({ ...failure, retryable: failure.retryable && !refusal.acknowledgementRequired, error: refusal.line });
  return undefined;
}

function unlinkAbandonedEntryTemps(vault: string): void {
  // Issue 72 item 1: recoverable publication can leave a temporary name beside the entry.
  // We hold the lock, so such a file is a dead writer's; the entry is a separate link.
  for (const entryFolder of ENTRY_FOLDERS) {
    const folder = join(vault, entryFolder);
    if (!isInside(vault, folder)) continue;
    let names: string[] = [];
    try { names = fs.readdirSync(folder); } catch {}
    for (const fileName of names) if (atomicTemporaryKind(fileName) === 'operation') { try { unlinkInside(vault, join(folder, fileName)); } catch {} }
  }
}

function writeOperationReceipt(capture: CaptureInputs, state: CaptureState, receipt: Receipt): void {
  const { vault, receiptPath, event } = capture;
  event('receipt', receipt);
  atomicJson(vault, receiptPath, receipt);
  state.recoveryStateCreated = true;
}

function tryWriteOperationReceipt(capture: CaptureInputs, state: CaptureState, receipt: Receipt,
  location: 'prepared' | 'writing' | number): boolean {
  try { writeOperationReceipt(capture, state, receipt); }
  catch (receiptWriteError) {
    state.errors.push(fault('RECEIPT_IO', location, receiptWriteError));
    return false;
  }
  return true;
}

function validateReviewedRows(rows: readonly ReceiptRow[], frozen: OperationOptions['frozen'], errors: Fault[]): boolean {
  const changed = frozen !== undefined && (rows.length !== frozen.length || rows.some((row, index) => {
    const reviewed = frozen[index];
    return reviewed === undefined || row.id !== reviewed.id || row.path !== reviewed.path || row.fingerprint !== reviewed.fingerprint;
  }));
  if (changed) errors.push(fault('INPUT_CHANGED', -1, new Error('the entries as rendered now are not the entries that were reviewed')));
  return !changed;
}

type PublicationPreparation = { receipt: Receipt; rendered: RenderedEntry[] } | { extra: OutputExtra };

function prepareEntriesAndWriteInitialReceipt(capture: CaptureInputs, state: CaptureState): PublicationPreparation {
  const { vault, key, inputs, inputDigest, schemaDigest, options, clock } = capture;
  const { errors } = state;
  const frozen = options.frozen;
  const date = options.now || isoDay(clock);
  let prepared: ReturnType<typeof prepare>;
  try { prepared = prepare(vault, inputs, date, options, clock); }
  catch (preparationError) {
    for (const failure of failuresOf(preparationError)) {
      errors.push(fault(errorCode(failure) === 'DESTINATION_CONFLICT' ? 'DESTINATION_CONFLICT' : 'INPUT_INVALID', errorIndex(failure), failure));
    }
    return { extra: { results: (isRecord(preparationError) && preparationError.results) || [] } };
  }
  const { rendered, results } = prepared;
  if (!validateReviewedRows(results, frozen, errors)) return { extra: {} };

  const receipt: Receipt = { schemaVersion: 1, operationId: key, vault, inputDigest, schemaDigest, created: date,
    phase: 'prepared', manifest: 'pending', results, errors: [] };
  state.receipt = receipt;
  if (!tryWriteOperationReceipt(capture, state, receipt, 'prepared')) return { extra: {} };
  return { receipt, rendered };
}

function renderPreparedEntries(capture: CaptureInputs, receipt: Receipt, errors: Fault[]): PublicationPreparation {
  const { vault, inputs, options, clock } = capture;
  const frozen = options.frozen;
  const date = receipt.created;
  const rendered = inputs.map(item => render(vault, item, date, options, clock));
  // Frozen defaults/renderer must also produce the prepared bytes.
  for (const row of receipt.results) if (row.state !== 'reused' && sha256Tagged(planItem(rendered, row.index).text) !== row.fingerprint) {
    errors.push(fault('INPUT_CHANGED', row.index, new Error('prepared content changed; implementation/defaults are incompatible')));
    return { extra: {} };
  }
  if (!validateReviewedRows(receipt.results, frozen, errors)) return { extra: {} };
  return { receipt, rendered };
}

function revalidateOperationReferences(vault: string, receipt: Receipt, rendered: RenderedEntry[], errors: Fault[]): boolean {
  // Revalidate ordered references against today's disk before any resumed publication.
  let availableIds;
  try { availableIds = readAllEntries(vault).map((entry: ReturnType<typeof readAllEntries>[number]) => entry.id); }
  catch (entriesReadError) { errors.push(fault('DESTINATION_CONFLICT', 'reconciliation', entriesReadError)); receipt.phase = 'needs-repair'; return false; }
  for (const row of receipt.results) {
    const planned = planItem(rendered, row.index);
    for (const ref of entryReferences(planned.data)) {
      if (availableIds.filter((id: string) => id === ref).length !== 1) {
        errors.push(fault('DESTINATION_CONFLICT', row.index, new Error(`reference disappeared or became ambiguous: ${ref}`)));
        return false;
      }
    }
    if (!availableIds.includes(row.id)) availableIds.push(row.id);
  }
  return true;
}

function writePublicationStart(capture: CaptureInputs, state: CaptureState, receipt: Receipt): boolean {
  receipt.errors = [];
  receipt.phase = 'writing';
  return tryWriteOperationReceipt(capture, state, receipt, 'writing');
}

function reconcileOperationEntries(capture: CaptureInputs, receipt: Receipt, rendered: RenderedEntry[], errors: Fault[]): void {
  const { vault, inputs } = capture;
  // Reconcile the whole incomplete operation before publishing anything else.
  for (const row of receipt.results) {
    try {
      if (row.reuseOf !== undefined && receipt.results[row.reuseOf]?.state === 'pending') continue;
      const path = join(vault, row.path);
      let found = false;
      try {
        assertInsideVault(vault, path);
        const stat = fs.lstatSync(path);
        if (!stat.isFile()) throw new Error('destination is not a regular file');
        const bytes = fs.readFileSync(path), entry = readEntry(path), planned = planItem(rendered, row.index);
        // Issue 72 item 5: this operation did not write a reused source, so it is checked again by the rules prepare()
        // reused it by, and an edit that keeps it suitable, such as a verification, is no conflict. Any other row,
        // a question reused because its bytes were the same among them, keeps its bytes.
        if (row.state === 'reused' && planned.data.type === 'source') { if (!sameSource(entry, planned) || !suitable(entry, planned, planItem(inputs, row.index).spec)) throw new Error('reused source no longer suitable'); }
        else if (sha256Tagged(bytes) !== row.fingerprint) throw new Error('destination fingerprint changed');
        found = true;
      } catch (destinationReadError) { if (errorCode(destinationReadError) !== 'ENOENT' || row.state !== 'pending') throw destinationReadError; }
      if (found && row.state === 'pending') row.state = 'created';
      if (row.state === 'conflict' || row.state === 'failed') throw new Error('repair the original conflict before replay');
    } catch (reconciliationError) { errors.push(fault('DESTINATION_CONFLICT', row.index, reconciliationError)); }
  }
}

function writePendingEntriesAndReceipts(capture: CaptureInputs, state: CaptureState, receipt: Receipt, rendered: RenderedEntry[]): boolean {
  const { vault, event } = capture;
  const { errors } = state;
  const check = (path: string) => assertInsideVault(vault, path);
  for (const row of receipt.results) {
    if (row.state !== 'pending') continue;
    const path = join(vault, row.path);
    try {
      event('artifact', row);
      const folder = dirname(path);
      check(folder);
      fs.mkdirSync(folder, { recursive: true });
      // Issue 72 item 2: the default mode, as capture without --operation-id writes an entry.
      publishRecoverably(path, planItem(rendered, row.index).text, check, () => {
        row.state = 'created';
        event('published', row);
      });
    } catch (publicationError) { errors.push(fault(errorCode(publicationError) === 'EEXIST' ? 'DESTINATION_CONFLICT' : 'ARTIFACT_IO', row.index, publicationError)); break; }
    if (!tryWriteOperationReceipt(capture, state, receipt, row.index)) return false;
  }
  return true;
}

function writeOperationManifest(vault: HeldVault, capture: CaptureInputs, receipt: Receipt, errors: Fault[]): void {
  const { clock, event } = capture;
  try {
    event('manifest', receipt);
    const snapshot = snapshotManifest(vault, clock);
    if (danglingEdges(snapshot.manifest).length) throw new Error('manifest has unresolved references');
    publishManifest(vault, snapshot);
    receipt.manifest = 'complete';
  } catch (manifestError) { receipt.manifest = 'failed'; errors.push(fault('MANIFEST_IO', 'manifest', manifestError)); }
}

function writeFinalReceipt(capture: CaptureInputs, state: CaptureState, receipt: Receipt): void {
  const { errors } = state;
  receipt.phase = errors.length ? 'needs-repair' : 'complete';
  receipt.errors = [...errors];
  try { writeOperationReceipt(capture, state, receipt); }
  catch (receiptWriteError) {
    receipt.phase = 'needs-repair';
    errors.push(fault('RECEIPT_IO', 'finalization', receiptWriteError));
  }
}

export async function captureOperation(vaultPath: VaultRoot, planPath: string, key: unknown, opts: OperationOptions = {}): Promise<OperationOutput> {
  const clock = new Date();
  const state: CaptureState = { vault: '', receipt: undefined, errors: [], recoveryStateCreated: false };
  const event = opts.event || (() => {});
  let release: (() => void) | undefined;
  let checkingHeld = false;
  try {
    const capture = loadOperationInputs(vaultPath, planPath, key, opts, clock, event);
    state.vault = capture.vault;
    const initialRead = readOperationReceipt(capture, state, 'operation inputs or schema changed; retain original inputs or use a new key for a revised plan');
    if (initialRead === 'failed') return operationOutput(state);
    if (initialRead === 'historical') return operationOutput(state, { replay: true, historical: true });

    const acquired = await acquireOperationLock(capture, state.errors);
    if (!acquired) return operationOutput(state);
    release = acquired.release;
    checkingHeld = true;
    opts.whenHeld?.();
    checkingHeld = false;
    unlinkAbandonedEntryTemps(capture.vault);
    // Another writer may have finished between our initial read and lock acquisition.
    const lockedRead = readOperationReceipt(capture, state, 'operation inputs or schema changed');
    if (lockedRead === 'failed') return operationOutput(state);
    if (lockedRead === 'historical') return operationOutput(state, { replay: true, historical: true });
    event('locked', { lock: acquired.lock, key: capture.key });

    const prepared = state.receipt
      ? renderPreparedEntries(capture, state.receipt, state.errors)
      : prepareEntriesAndWriteInitialReceipt(capture, state);
    if ('extra' in prepared) return operationOutput(state, prepared.extra);
    const { receipt, rendered } = prepared;
    if (!revalidateOperationReferences(capture.vault, receipt, rendered, state.errors)) return operationOutput(state);
    if (!writePublicationStart(capture, state, receipt)) return operationOutput(state);
    reconcileOperationEntries(capture, receipt, rendered, state.errors);
    if (!state.errors.length && !writePendingEntriesAndReceipts(capture, state, receipt, rendered)) return operationOutput(state);
    if (!state.errors.length) writeOperationManifest(acquired.held, capture, receipt, state.errors);
    writeFinalReceipt(capture, state, receipt);
    return operationOutput(state);
  } catch (operationError) {
    if (checkingHeld) throw operationError;
    for (const failure of failuresOf(operationError)) {
      state.errors.push(fault(state.receipt ? 'ARTIFACT_IO' : 'INPUT_INVALID', errorIndex(failure), failure));
    }
    return operationOutput(state);
  } finally { release?.(); }
}
