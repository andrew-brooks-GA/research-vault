#!/usr/bin/env node
// Optional, non-load-bearing: before WebFetch/WebSearch, search the vault for the query or URL and
// hand the matches to the model as context. Never blocks the call; silent when no vault; always exits 0.
import { compareText } from '../bin/lib/ordering.ts';
import { startTrace } from '../bin/lib/trace.ts';
import { resolveVault, hasVaultContent } from '../bin/lib/resolve.ts';
import { walkEntries } from '../bin/lib/fsutil.ts';
import type { ShapedEntry } from '../bin/lib/fsutil.ts';
import { malformedNotice, readUnlessMalformed } from '../bin/lib/malformed.ts';
import type { MalformedEntry } from '../bin/lib/malformed.ts';
import { staleness } from '../bin/lib/stale.ts';
import { lastVerified } from '../bin/lib/manifest.ts';
import { termsOf } from '../bin/lib/terms.ts';
import { appendUsage } from '../bin/lib/usagelog.ts';
import { loadBlocklist, matchBlock } from '../bin/lib/blocklist.ts';
import { loadProjectConfig } from '../bin/lib/projectconfig.ts';
import { loadSchema } from '../bin/lib/schema.ts';
import { normalizeUrlSafe, verKey } from '../bin/lib/ids.ts';
import { screenText } from '../bin/lib/screen.ts';
import { textValue } from '../bin/lib/escape.ts';
import { isRecord, parseJson } from '../bin/lib/unknowns.ts';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_OK } from '../bin/lib/exit-codes.ts';
import { isoDay } from '../bin/lib/time.ts';

type WebInput = { query?: unknown; prompt?: unknown; url?: unknown };
type WebOptions = { now?: Date; text?: boolean; schema?: ReturnType<typeof loadSchema> };
type WebHit = { e: ShapedEntry; score: number };
type FreshnessRow = Parameters<typeof staleness>[0] & { id: string };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const QUERY_TERMS_MAX = 12;
const MULTI_MATCH_QUERY_TERMS_MIN = 3;
const MULTI_MATCH_SCORE_MIN = 2;
const QUERY_HITS_MAX = 5;

export function vaultContext(vaultPath: string, toolName: unknown, toolInput: WebInput = {}, opts: WebOptions = {}): string {
  // The URL key capture uses (normalizeUrl): host and scheme case and tracking parameters do not count, path and query case do.
  const url = toolName === 'WebFetch' ? normalizeUrlSafe(String(toolInput.url || '').trim()) : null;
  // The source blocklist (spec 32): name the reason before a fetch; a broken list never changes the answer.
  // Every value from the vault or the query passes screenText (S-11): one line each, no hidden characters.
  let block: ReturnType<typeof matchBlock> = null;
  try { block = url ? matchBlock(loadBlocklist(vaultPath), toolInput.url) : null; } catch { /* lint reports the list */ }
  const text = [toolInput.query, toolInput.prompt, toolInput.url].filter(Boolean).join(' ');
  const terms = termsOf(text).slice(0, QUERY_TERMS_MAX);
  // ponytail: term-count scoring over title+topics+summary; swap for the manifest search index if it proves too coarse.
  const min = terms.length >= MULTI_MATCH_QUERY_TERMS_MIN ? MULTI_MATCH_SCORE_MIN : 1;
  const schema = opts.schema ?? loadSchema(PLUGIN_ROOT);
  const now = new Date(isoDay(opts.now instanceof Date && Number.isFinite(opts.now.getTime()) ? opts.now : new Date()));
  if (!Number.isFinite(now.getTime())) throw new Error('buildManifest: now must be a Date');
  const edgeFields = [...schema.fields.edge_fields.backlink, ...schema.fields.edge_fields.reference_only];
  const freshness: FreshnessRow[] = [];
  const hits: WebHit[] = [];
  const urlHits: ShapedEntry[] = [];
  const malformed: MalformedEntry[] = [];
  for (const abs of walkEntries(vaultPath)) {
    const entry = readUnlessMalformed(abs, vaultPath, (omitted) => malformed.push(omitted));
    if (!entry) continue;
    // Keep the freshness inputs and edge check from the manifest pass. Matching needs the raw
    // values and walk order, including the distinction between a false summary and the string 'false'.
    freshness.push({ id: entry.id, volatility: entry.data.volatility || null, last_verified: lastVerified(entry.data.verifications) });
    for (const field of edgeFields) {
      if ([entry.data[field] ?? []].flat().some((ref) => ref && typeof ref !== 'string'))
        throw new Error('buildManifest: expected a string edge target');
    }
    if (entry.data.status === 'superseded' || entry.data.excerpt_of) continue; // The source it is cut from is the hit.
    if (url && normalizeUrlSafe(entry.data.source_url) === url) urlHits.push(entry);
    const topics = (entry.data.topics || []).map((topic: unknown) => textValue(topic ?? '')).join(' ');
    const hay = `${textValue(entry.data.title || '')} ${topics} ${textValue(entry.data.summary || '')}`.toLowerCase();
    const score = terms.filter((term: string) => hay.includes(term)).length;
    if (score >= min) hits.push({ e: entry, score });
  }
  const notice = malformedNotice(malformed, 'hook');
  const withNotices = (rest: string) => [
    block && `research-vault: this URL is on the vault's source blocklist (${screenText(block.pattern)}, ${screenText(block.scope)}): ${screenText(block.reason)}.`,
    rest,
    notice && `research-vault: ${notice}`,
  ].filter(Boolean).join('\n');
  freshness.sort((left, right) => compareText(left.id, right.id));
  const stale = new Set(freshness.filter((row) => staleness(row, schema, now)).map((row) => row.id));
  hits.sort((leftHit: WebHit, rightHit: WebHit) => rightHit.score - leftHit.score);
  const line = (entry: ShapedEntry) => `- ${screenText(entry.id)} [${screenText(entry.data.type)}${stale.has(entry.id) ? ', STALE' : ''}] ${screenText(entry.data.title)}`;
  const top = hits.slice(0, QUERY_HITS_MAX);
  // The usage log (spec 29): what was asked, what was surfaced. Free text only behind usage.text.
  urlHits.sort((leftEntry: ShapedEntry, rightEntry: ShapedEntry) => compareText(leftEntry.id, rightEntry.id));
  const ids = urlHits.length ? urlHits.map((urlEntry: ShapedEntry) => urlEntry.id) : top.map((hit: WebHit) => hit.e.id);
  try { appendUsage(vaultPath, { kind: 'queried', via: 'pre-web', tool: toolName, outcome: urlHits.length ? 'url-hit' : ids.length ? 'hits' : 'no-match', ids, text: opts.text ? terms.join(' ') : undefined }, opts.now); } catch { /* never change the hook's answer */ }
  const [urlHit] = urlHits;
  if (urlHit) {
    if (urlHits.length === 1) return withNotices(`research-vault: this URL is already captured as ${screenText(urlHit.id)}${stale.has(urlHit.id) ? ' (STALE: it is due for verification)' : ''}. A URL citation with the same normalized URL resolves to that entry. At the same URL and version, capture reports a duplicate, or unhashed when storing text against a source without a content hash.`);
    return withNotices(`research-vault: this URL is captured as more than one entry: ${urlHits.map((urlEntry: ShapedEntry) => {
      const subject = urlEntry.data.subject;
      return `${screenText(urlEntry.id)} (${screenText(verKey(isRecord(subject) ? subject.version : undefined) ?? 'no version')}, ${stale.has(urlEntry.id) ? 'STALE' : 'fresh'})`;
    }).join(', ')}; a citation by id selects a specific entry.`);
  }
  if (top.length) return withNotices(`Vault entries matching this query:\n${top.map((hit: WebHit) => line(hit.e)).join('\n')}`);
  return withNotices(terms.length ? `research-vault: no entry matches [${screenText(terms.join(', '))}].` : '');
}

// Entry point for this hook, called by the guard below when started directly and by the launcher after conversion.
export function main(): void {
  startTrace('pre-web', 'hook');
  const now = new Date();
  let input = '';
  process.stdin.on('data', (chunk: Buffer | string) => input += chunk);
  process.stdin.on('end', () => {
    try {
      const evt = parseJson(input || '{}');
      if (!isRecord(evt)) process.exit(EXIT_OK);
      if (evt.agent_type === 'research-vault:page-reader') process.exit(EXIT_OK);
      const { cwd, tool_name: toolName, tool_input: toolInput } = evt;
      if (cwd != null && typeof cwd !== 'string') process.exit(EXIT_OK);
      const { path: vaultPath } = resolveVault({ cwd });
      if (!hasVaultContent(vaultPath)) process.exit(EXIT_OK);
      const schema = loadSchema(PLUGIN_ROOT);
      const cfg = loadProjectConfig(cwd || process.cwd(), { schema })?.config;
      const ctx = vaultContext(vaultPath, toolName, isRecord(toolInput) ? toolInput : {}, { text: cfg?.usage?.text === true, now, schema });
      if (ctx) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: ctx } }) + '\n');
    } catch { /* never block the call */ }
    process.exit(EXIT_OK);
  });
}
