// Spec 34: one POST per batch to the operator-approved embedding endpoint.
import { existsSync, readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { join, dirname } from 'node:path';
import { setImmediate as yieldToTimers } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { escapePathControls } from './containment.ts';
import { networkAllowed } from './fetchsource.ts';
import { loadProjectConfig } from './projectconfig.ts';
import { loadSchema } from './schema.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';
import { MS_PER_SECOND } from './time.ts';
import { MIB } from './units.ts';

type EmbeddingConfig = NonNullable<NonNullable<ReturnType<typeof loadProjectConfig>>['config']['embedding']>;
// The gate checks the network opt-in, --ack-data-egress and destination approval.
// The brand is on the settings object, so spreading it with a different url keeps the type.
// embedTexts checks the destination again before sending the request.
export type AcknowledgedEgress = EmbeddingConfig & { readonly acknowledgedEgressBrand: never };
type EmbeddingDestination =
  | { display?: undefined; refusal: string; url?: undefined }
  | { display: string; refusal: string; url?: undefined }
  | { display: string; refusal?: undefined; url: string };
type RequestError = Error & { code: typeof EMBEDDING_REQUEST_FAILED };
type RequestHeaders = { 'Content-Type': string; Authorization?: string };
type EmbeddingRequest = { method: 'POST'; headers: RequestHeaders; body: string; redirect: 'error'; signal: AbortSignal };
type EmbeddingResponse = {
  ok?: boolean;
  status?: unknown;
  body?: ReadableStream<unknown> | null;
  bodyUsed?: boolean;
  headers?: Pick<Headers, 'get'> | null;
};
type FetchResult = EmbeddingResponse | null | undefined;
type EmbeddingFetch = (url: string, init: EmbeddingRequest) => FetchResult | PromiseLike<FetchResult>;
type EmbedOptions = { fetch?: EmbeddingFetch | undefined; timeoutMs?: number | undefined; maxBytes?: number | undefined };
type Cancelable = { cancel?: () => Promise<void> };
type CheckDeadline = () => void;
type IndexHeader = Record<string, unknown> & { url: string; model: string | null; dimensions: number };
type IndexChunk = Record<string, unknown> & { index: number; start: number; end: number; total: number };
type IndexRow = Record<string, unknown> & { id: string; chunk: IndexChunk; vector: number[] };
type EmbeddingIndex = { header: IndexHeader; rows: IndexRow[] };
type GateArgs = { cwd?: string | null | undefined; 'ack-data-egress'?: unknown };
type GateResult = { cfg: AcknowledgedEgress; display: string | undefined };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const INDEX: string = join('_index', 'embeddings.jsonl');
export const EMBEDDING_REQUEST_FAILED: 'EMBEDDING_REQUEST_FAILED' = 'EMBEDDING_REQUEST_FAILED';
export const EMBEDDING_INDEX_INVALID: 'EMBEDDING_INDEX_INVALID' = 'EMBEDDING_INDEX_INVALID';
export const EMBEDDING_TIMEOUT_MS: number = 120000;
const EMBEDDING_MAX_MIB = 64;
const READS_PER_YIELD = 1024;
const RESPONSE_BUFFER_GROWTH_FACTOR = 2;
export const EMBEDDING_MAX_BYTES: number = EMBEDDING_MAX_MIB * MIB;

export function parseUrl(address: string | undefined): URL | null {
  if (address === undefined) return null;
  try { return new URL(address); } catch { return null; }
}

export function embeddingDestination(address: string): EmbeddingDestination {
  const url = parseUrl(address);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return { refusal: 'embedding endpoint must be an http or https URL' };

  // URL parsing removes an empty user-info prefix. Check the original authority for it too.
  // Consume all leading slashes and controls before scanning the authority once, up to its first @ or delimiter.
  const userInfo = url.username || url.password || /^[^:]+:[/\\\t\r\n]*(?![/\\\t\r\n])[^/\\?#@]*@/.test(address);
  if (userInfo) {
    url.username = '';
    url.password = '';
  }
  const display = escapePathControls(url.href);
  if (userInfo) return { display, refusal: `embedding endpoint ${display} must not contain user-info` };

  if (parseUrl(process.env.RESEARCH_VAULT_EMBED_URL)?.href !== url.href) {
    return { display, refusal: `set RESEARCH_VAULT_EMBED_URL to ${display} to allow this embedding endpoint` };
  }
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '[::1]' || (isIPv4(host) && host.startsWith('127.'));
  if (url.protocol === 'http:' && !loopback) return { display, refusal: `embedding endpoint ${display} must use HTTPS or loopback HTTP` };
  return { display, url: url.href };
}

function requestError(message: string): RequestError {
  return Object.assign(new Error(message), { code: EMBEDDING_REQUEST_FAILED });
}

export function invalidVectorError(): RequestError {
  return requestError('embedding endpoint returned an invalid vector');
}

function isVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(Number.isFinite);
}

function cancelBody(body: Cancelable | null | undefined): void {
  void body?.cancel?.().catch(() => {});
}

async function fetchResponse(fetch: EmbeddingFetch, url: string, init: EmbeddingRequest, checkDeadline: CheckDeadline): Promise<FetchResult> {
  let res: FetchResult;
  try {
    res = await fetch(url, init);
  } catch {
    throw requestError('embedding endpoint request failed');
  } finally {
    try { checkDeadline(); } finally { if (init.signal.aborted) cancelBody(res?.body); }
  }
  return res;
}

async function readBody(reader: ReadableStreamDefaultReader<unknown>, maxBytes: number, checkDeadline: CheckDeadline): Promise<string> {
  let bytes = Buffer.alloc(0);
  let size = 0;
  let reads = 0;
  for (;;) {
    const { done, value } = await reader.read().catch(() => {
      checkDeadline();
      throw requestError('embedding endpoint request failed');
    });
    checkDeadline();
    if (done) {
      const text = new TextDecoder().decode(bytes.subarray(0, size));
      checkDeadline();
      return text;
    }
    if (!(value instanceof Uint8Array)) throw requestError('embedding endpoint request failed');
    const end = size + value.byteLength;
    if (end > maxBytes) throw sizeError(maxBytes);
    if (end > bytes.length) {
      const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(end, bytes.length * RESPONSE_BUFFER_GROWTH_FACTOR)));
      bytes.copy(grown, 0, 0, size);
      bytes = grown;
    }
    bytes.set(value, size);
    size = end;
    // Keep a stream of immediately available chunks from starving the deadline timer.
    if (++reads % READS_PER_YIELD === 0) await yieldToTimers();
  }
}

function sizeError(maxBytes: number): RequestError {
  return requestError(`embedding endpoint response is larger than ${maxBytes / MIB} MiB`);
}

async function readResponse(res: EmbeddingResponse, maxBytes: number, deadline: Promise<never>, checkDeadline: CheckDeadline): Promise<string> {
  const stream = res.body;
  if (!stream || typeof stream.getReader !== 'function' || stream.locked || res.bodyUsed) {
    throw requestError('embedding endpoint request failed');
  }
  if (Number(res.headers?.get('content-length')) > maxBytes) {
    cancelBody(stream);
    throw sizeError(maxBytes);
  }
  const reader = stream.getReader();
  try {
    return await Promise.race([readBody(reader, maxBytes, checkDeadline), deadline]);
  } catch (error) {
    cancelBody(reader);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function embedTexts(cfg: AcknowledgedEgress, texts: readonly string[], { fetch = globalThis.fetch, timeoutMs = EMBEDDING_TIMEOUT_MS, maxBytes = EMBEDDING_MAX_BYTES }: EmbedOptions = {}): Promise<number[][]> {
  const { url, refusal } = embeddingDestination(cfg.url);
  if (refusal !== undefined) throw new Error(refusal);
  const headers: RequestHeaders = { 'Content-Type': 'application/json' };
  if (process.env.RESEARCH_VAULT_EMBED_KEY) headers.Authorization = `Bearer ${process.env.RESEARCH_VAULT_EMBED_KEY}`;
  const body = JSON.stringify({ input: texts, model: cfg.model });
  const controller = new AbortController();
  const expiresAt = performance.now() + timeoutMs;
  const timeoutError = () => requestError(`embedding endpoint timed out after ${timeoutMs / MS_PER_SECOND} s`);
  const checkDeadline = () => {
    if (performance.now() >= expiresAt) {
      controller.abort();
      throw timeoutError();
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(timeoutError());
      controller.abort();
    }, timeoutMs);
  });
  let responseText;
  try {
    const res = await Promise.race([fetchResponse(fetch, url, { method: 'POST', headers, body, redirect: 'error', signal: controller.signal }, checkDeadline), deadline]);
    if (!res?.ok) {
      cancelBody(res?.body);
      const status = res?.status;
      throw requestError(Number.isInteger(status) ? `embedding endpoint ${status}` : 'embedding endpoint request failed');
    }
    responseText = await readResponse(res, maxBytes, deadline, checkDeadline);
  } finally {
    clearTimeout(timer);
  }
  let json;
  try {
    json = parseJson(responseText);
  } catch {
    throw requestError('embedding endpoint returned invalid JSON');
  }
  const data = isRecord(json) ? json.data : undefined;
  let vectors = isRecord(json) ? json.embeddings : undefined;
  if (data != null) vectors = Array.isArray(data) ? data.map((embeddingRow: unknown) => isRecord(embeddingRow) ? embeddingRow.embedding : undefined) : null;
  if (!Array.isArray(vectors)) throw requestError(`embedding endpoint returned no vectors for ${texts.length} texts`);
  if (vectors.length !== texts.length) throw requestError(`embedding endpoint returned ${vectors.length} vectors for ${texts.length} texts`);
  if (!vectors.every(isVector)) throw invalidVectorError();
  const [first] = vectors;
  if (first && !vectors.every(vector => vector.length > 0 && vector.length === first.length)) throw invalidVectorError();
  return vectors;
}

export function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) throw new Error('cosine: vectors differ in length');
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < left.length; i++) {
    const av = left[i], bv = right[i];
    if (av === undefined || bv === undefined) throw new Error('cosine: expected a number at every index');
    dot += av * bv; na += av * av; nb += bv * bv;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isIndexHeader(value: unknown): value is IndexHeader {
  return isRecord(value) && typeof value.url === 'string' && (typeof value.model === 'string' || value.model === null)
    && isNonNegativeInteger(value.dimensions);
}

function isIndexRow(value: unknown, dimensions: number): value is IndexRow {
  return isRecord(value) && typeof value.id === 'string' && isRecord(value.chunk) && isNonNegativeInteger(value.chunk.index)
    && isNonNegativeInteger(value.chunk.start) && isNonNegativeInteger(value.chunk.end) && isNonNegativeInteger(value.chunk.total)
    && isVector(value.vector) && value.vector.length === dimensions;
}

export function readIndex(vaultPath: string): EmbeddingIndex | null {
  const path = join(vaultPath, INDEX);
  if (!existsSync(path)) return null;
  try {
    const [header, ...rows] = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(parseJson);
    if (isIndexHeader(header) && rows.every((row: unknown): row is IndexRow => isIndexRow(row, header.dimensions))) return { header, rows };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
  }
  throw Object.assign(new Error('embedding index is not usable; run embed again'), { code: EMBEDDING_INDEX_INVALID });
}

function egressRefusal(args: GateArgs, display: string | undefined, refusal: string | undefined): string | null {
  if (!networkAllowed()) return `set RESEARCH_VAULT_ALLOW_NETWORK=1 to send text to ${display}`;
  if (!args['ack-data-egress']) return `--ack-data-egress is required (the text leaves this process for ${display})`;
  return refusal || null;
}

function isAcknowledged(_cfg: EmbeddingConfig, refusal: string | null): _cfg is AcknowledgedEgress {
  return refusal === null;
}

// Check before resolving the vault and collecting text. embedTexts checks again at the request.
export function embeddingGate(name: string, args: GateArgs): GateResult | null {
  const cfg = loadProjectConfig(args.cwd ?? process.cwd(), { schema: loadSchema(PLUGIN_ROOT) })?.config?.embedding;
  if (!cfg) { process.stderr.write(`${name} refused: no embedding endpoint in .research-vault.json\n`); return null; }
  const { display, refusal: destinationRefusal } = embeddingDestination(cfg.url);
  const refusal = egressRefusal(args, display, destinationRefusal);
  if (!isAcknowledged(cfg, refusal)) {
    process.stderr.write(`${name} refused: ${refusal}\n`);
    return null;
  }
  return { cfg, display };
}
