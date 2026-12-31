// The source blocklist (spec 32): `meta/source-blocklist.json` in the vault, an array of rows
// `{ pattern, scope: 'url' | 'domain', reason, added }`. Absent means empty. A `domain` row covers
// its subdomains; a `url` row is a prefix after normalisation. Read by capture, lint and the
// pre-web hook; never written by the plugin.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isInside } from './containment.ts';
import { normalizeUrlSafe } from './ids.ts';
import { isRecord, parseJson } from './unknowns.ts';

export const BLOCKLIST: string = join('meta', 'source-blocklist.json');
export const SOURCE_BLOCKED: 'SOURCE_BLOCKED' = 'SOURCE_BLOCKED';

type BlockRow = { pattern: string; scope: 'url' | 'domain'; reason: string };

function isBlockRow(row: unknown): row is BlockRow {
  return isRecord(row) && typeof row.pattern === 'string' && !!row.pattern &&
    (row.scope === 'url' || row.scope === 'domain') && typeof row.reason === 'string' && !!row.reason;
}

export function loadBlocklist(vaultPath: string): BlockRow[] {
  const blocklistPath = join(vaultPath, BLOCKLIST);
  if (!existsSync(blocklistPath)) return [];
  // The list is the vault's own file: one that a link takes outside the vault is not read.
  if (!isInside(vaultPath, blocklistPath)) throw new Error('invalid meta/source-blocklist.json: it resolves outside the vault');
  let text: string;
  try { text = readFileSync(blocklistPath, 'utf8'); } catch (caught) {
    if (!(caught instanceof Error)) throw caught;
    throw new Error(`invalid meta/source-blocklist.json: ${caught.message}`);
  }
  let rows: unknown;
  // A fixed message: the parser's own message quotes the start of the file.
  try { rows = parseJson(text); } catch { throw new Error('invalid meta/source-blocklist.json: not valid JSON'); }
  if (!Array.isArray(rows)) throw new Error('invalid meta/source-blocklist.json: must be a JSON array');
  return rows.map((row: unknown, i: number) => {
    if (isBlockRow(row)) return row;
    throw new Error(`invalid meta/source-blocklist.json: row ${i} needs a pattern, a scope of url or domain and a reason`);
  });
}

// Whether a host is the named domain or below it.
export function isHostWithin(host: string, domain: string): boolean {
  const name = undottedHost(host);
  const pattern = undottedHost(domain);
  return name === pattern || name.endsWith('.' + pattern);
}

function undottedHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '');
}

function blockAddress(address: string): URL | null {
  const parsed = URL.parse(address);
  if (parsed) parsed.hostname = undottedHost(parsed.hostname);
  return parsed;
}

export function matchBlock(rows: readonly BlockRow[], url: unknown): BlockRow | null {
  const address = String(url ?? '');
  const parsed = blockAddress(address);
  const host = parsed?.hostname;
  const norm = normalizeUrlSafe(parsed?.href ?? address);
  if (typeof norm !== 'string') return null;
  return rows.find((row: BlockRow) => {
    if (row.scope === 'domain') {
      return host !== undefined && isHostWithin(host, row.pattern);
    }
    const pattern = normalizeUrlSafe(blockAddress(row.pattern)?.href ?? row.pattern);
    return typeof pattern === 'string' && norm.startsWith(pattern);
  }) || null;
}

export function blockedSourceMessage({ pattern, scope, reason }: BlockRow, screen: (value: string) => string = String): string {
  return `blocked source: ${screen(pattern)} (${screen(scope)}): ${screen(reason)}`;
}

export function sourceBlockCheck(rows: readonly BlockRow[]): (url: unknown) => void {
  return (url: unknown) => {
    const block = matchBlock(rows, url);
    if (block) throw Object.assign(new Error(blockedSourceMessage(block)), { code: SOURCE_BLOCKED, block });
  };
}
