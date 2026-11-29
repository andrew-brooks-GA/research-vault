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

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const INDEX = join('_index', 'embeddings.jsonl');
export const EMBEDDING_REQUEST_FAILED = 'EMBEDDING_REQUEST_FAILED';
export const EMBEDDING_INDEX_INVALID = 'EMBEDDING_INDEX_INVALID';
export const EMBEDDING_TIMEOUT_MS = 120000;
const MIB = 1024 * 1024;
export const EMBEDDING_MAX_BYTES = 64 * MIB;

export function parseUrl(address) {
  if (address === undefined) return null;
  try { return new URL(address); } catch { return null; }
}

export function embeddingDestination(address) {
  const url = parseUrl(address);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return { refusal: 'embedding endpoint must be an http or https URL' };

  // URL parsing removes an empty user-info prefix. Check the original authority for it too.
  const userInfo = url.username || url.password || /^[^:]+:[/\\\t\r\n]*[^/\\?#]*@/.test(address);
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

function requestError(message) {
  return Object.assign(new Error(message), { code: EMBEDDING_REQUEST_FAILED });
}

export function invalidVectorError() {
  return requestError('embedding endpoint returned an invalid vector');
}

function isVector(value) {
  return Array.isArray(value) && value.every(Number.isFinite);
}

function cancelBody(body) {
  void body?.cancel?.().catch(() => {});
}

async function fetchResponse(fetch, url, init, checkDeadline) {
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw requestError('embedding endpoint request failed');
  } finally {
    try { checkDeadline(); } finally { if (init.signal.aborted) cancelBody(res?.body); }
  }
  return res;
}

async function readBody(reader, maxBytes, checkDeadline) {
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
      const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(end, bytes.length * 2)));
      bytes.copy(grown, 0, 0, size);
      bytes = grown;
    }
    bytes.set(value, size);
    size = end;
    // Keep a stream of immediately available chunks from starving the deadline timer.
    if (++reads % 1024 === 0) await yieldToTimers();
  }
}

function sizeError(maxBytes) {
  return requestError(`embedding endpoint response is larger than ${maxBytes / MIB} MiB`);
}

async function readResponse(res, maxBytes, deadline, checkDeadline) {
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

export async function embedTexts(cfg, texts, { fetch = globalThis.fetch, timeoutMs = EMBEDDING_TIMEOUT_MS, maxBytes = EMBEDDING_MAX_BYTES } = {}) {
  const { url, refusal } = embeddingDestination(cfg.url);
  if (refusal !== undefined) throw new Error(refusal);
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.RESEARCH_VAULT_EMBED_KEY) headers.Authorization = `Bearer ${process.env.RESEARCH_VAULT_EMBED_KEY}`;
  const body = JSON.stringify({ input: texts, model: cfg.model });
  const controller = new AbortController();
  const expiresAt = performance.now() + timeoutMs;
  const timeoutError = () => requestError(`embedding endpoint timed out after ${timeoutMs / 1000} s`);
  const checkDeadline = () => {
    if (performance.now() >= expiresAt) {
      controller.abort();
      throw timeoutError();
    }
  };
  let timer;
  const deadline = new Promise((_resolve, reject) => {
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
  if (data != null) vectors = Array.isArray(data) ? data.map(d => isRecord(d) ? d.embedding : undefined) : null;
  if (!Array.isArray(vectors)) throw requestError(`embedding endpoint returned no vectors for ${texts.length} texts`);
  if (vectors.length !== texts.length) throw requestError(`embedding endpoint returned ${vectors.length} vectors for ${texts.length} texts`);
  if (!vectors.every(isVector)) throw invalidVectorError();
  const [first] = vectors;
  if (first && !vectors.every(v => v.length > 0 && v.length === first.length)) throw invalidVectorError();
  return vectors;
}

export function cosine(a, b) {
  if (a.length !== b.length) throw new Error('cosine: vectors differ in length');
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i], bv = b[i];
    if (av === undefined || bv === undefined) throw new Error('cosine: expected a number at every index');
    dot += av * bv; na += av * av; nb += bv * bv;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isIndexHeader(value) {
  return isRecord(value) && typeof value.url === 'string' && (typeof value.model === 'string' || value.model === null)
    && isNonNegativeInteger(value.dimensions);
}

function isIndexRow(value, dimensions) {
  return isRecord(value) && typeof value.id === 'string' && isRecord(value.chunk) && isNonNegativeInteger(value.chunk.index)
    && isNonNegativeInteger(value.chunk.start) && isNonNegativeInteger(value.chunk.end) && isNonNegativeInteger(value.chunk.total)
    && isVector(value.vector) && value.vector.length === dimensions;
}

export function readIndex(vaultPath) {
  const path = join(vaultPath, INDEX);
  if (!existsSync(path)) return null;
  try {
    const [header, ...rows] = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(parseJson);
    if (isIndexHeader(header) && rows.every(row => isIndexRow(row, header.dimensions))) return { header, rows };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
  }
  throw Object.assign(new Error('embedding index is not usable; run embed again'), { code: EMBEDDING_INDEX_INVALID });
}

function egressRefusal(args, display, refusal) {
  if (!networkAllowed()) return `set RESEARCH_VAULT_ALLOW_NETWORK=1 to send text to ${display}`;
  if (!args['ack-data-egress']) return `--ack-data-egress is required (the text leaves this process for ${display})`;
  return refusal || null;
}

function isAcknowledged(cfg, refusal) {
  return refusal === null;
}

// Check before resolving the vault and collecting text. embedTexts checks again at the request.
export function embeddingGate(name, args) {
  const cfg = loadProjectConfig(args.cwd ?? process.cwd(), { schema: loadSchema(REPO_ROOT) })?.config?.embedding;
  if (!cfg) { process.stderr.write(`${name} refused: no embedding endpoint in .research-vault.json\n`); return null; }
  const { display, refusal: destinationRefusal } = embeddingDestination(cfg.url);
  const refusal = egressRefusal(args, display, destinationRefusal);
  if (!isAcknowledged(cfg, refusal)) {
    process.stderr.write(`${name} refused: ${refusal}\n`);
    return null;
  }
  return { cfg, display };
}
