import { FOLDER } from './indexview.ts';
import { staleness } from './stale.ts';
import { markdownListText, markdownText, textValue, tryTextValue } from './escape.ts';
import { isEntryId } from './ids.ts';
import { CONTROLLED_FIELDS, isAllowedValue } from './validate.ts';
import type { buildManifest } from './manifest.ts';
import type { loadSchema } from './schema.ts';
import { isoDay } from './time.ts';

type Manifest = ReturnType<typeof buildManifest>;
type ManifestEntry = Manifest['entries'][number];
type ManifestEdge = Manifest['edges'][number];
type Entry = Pick<ManifestEntry, 'id' | 'type' | 'title' | 'status' | 'last_verified' | 'volatility' | 'domain' | 'topics'>;
type EntryNoteManifest = { edges: readonly ManifestEdge[]; backlinks: Readonly<Record<string, readonly string[]>> };
type EntryNoteOptions = { schema: ReturnType<typeof loadSchema>; now: Date };
type CodeLink = { id: unknown; symbol?: unknown; line: unknown; key?: unknown; version?: unknown };
type MocEntry = Pick<ManifestEntry, 'type' | 'id' | 'title'>;
type MocManifest = { entries: readonly MocEntry[] };
type CodeNote = { file: unknown };

function wikilink(value: unknown, prefix: string = '') {
  const target = prefix + textValue(value);
  const segments = prefix && typeof value === 'string' ? value.split('/') : [value];
  return segments.every((id: unknown) => typeof id === 'string' && isEntryId(id) && !/[[\]|#^`]|%%/.test(id) && markdownText(id) === id)
    ? `[[${target}]]` : markdownListText(target);
}

function wikilinks(ids: readonly string[]) { return [...new Set(ids)].map((id: string) => `- ${wikilink(id)}`); }

// Keep ASCII topic slugs: lowercase, collapse other characters to '-', trim and skip empties.
const topicTag = (t: unknown) => (typeof t === 'symbol' ? String(t) : tryTextValue(t))?.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

function isAllowedTagValue(schema: ReturnType<typeof loadSchema>, field: string, value: unknown) {
  return typeof value === 'string' && /^[\p{L}\p{N}_-]+$/u.test(value) && isAllowedValue(schema, field, value);
}

function tags(entry: Entry, schema: ReturnType<typeof loadSchema>, now: Date) {
  const stale = tryTextValue(entry.volatility) === undefined ? null : staleness(entry, schema, now);
  const out = [];
  if (isAllowedTagValue(schema, 'artifact_type', entry.type)) out.push(`type/${entry.type}`);
  if (isAllowedTagValue(schema, CONTROLLED_FIELDS.status, entry.status)) out.push(`status/${entry.status}`);
  for (const d of entry.domain) if (isAllowedTagValue(schema, CONTROLLED_FIELDS.domain, d)) out.push(`domain/${d}`);
  if (isAllowedTagValue(schema, CONTROLLED_FIELDS.volatility, entry.volatility)) out.push(`volatility/${entry.volatility}`);
  out.push(`freshness/${stale === null ? 'unassessed' : stale ? 'stale' : 'fresh'}`);
  out.push(...[...new Set(entry.topics.map(topicTag).filter(Boolean))].sort().map((t: string | undefined) => `topic/${t}`));
  return out;
}

// `now` must be a Date: staleness subtracts dates numerically and a string would mark everything fresh.
export function entryNote(manifest: EntryNoteManifest, entry: Entry, { schema, now }: EntryNoteOptions): string {
  const byRel = Object.groupBy(manifest.edges.filter((x: ManifestEdge) => x.from === entry.id), (x: ManifestEdge) => textValue(x.rel));
  // Ids, types and code symbols are strings from the vault or the code: own keys only (S-13).
  const back = Object.hasOwn(manifest.backlinks, entry.id) ? manifest.backlinks[entry.id] : [];
  const type = textValue(entry.type);
  const folder = Object.entries(FOLDER).find(([t]: [string, string]) => t === type)?.[1];
  const id = markdownText(textValue(entry.id));
  const out = [
    '---', 'tags:', ...tags(entry, schema, now).map((t: string) => `  - ${t}`), '---',
    `# ${markdownText(textValue(entry.title || entry.id))}`, '',
    `_Derived Obsidian view — do not edit. Canonical: ${folder}/${id}.md. Freshness as of ${isoDay(now)}; regenerate to refresh._`, '',
    `- type: ${markdownText(type)}`, `- status: ${markdownText(textValue(entry.status))}`, `- verified: ${markdownText(textValue(entry.last_verified || 'never'))}`, '',
  ];
  if (Object.keys(byRel).length) {
    out.push('## Links', '');
    for (const [rel, edges] of Object.entries(byRel)) {
      if (!edges) throw new Error('entryNote: expected a group of edges for the relation');
      out.push(`### ${markdownText(rel)}`, '', ...wikilinks(edges.map((x: ManifestEdge) => x.to)), '');
    }
  }
  if (back?.length) out.push('## Backlinks', '', ...wikilinks(back), '');
  return out.join('\n').trimEnd() + '\n';
}

// A linked code file of the repo the vault lives in (spec 15): one heading per declaration and pins
// as text. Safe targets become wikilinks so Obsidian draws code → entry edges and backlinks.
export function codeNote(file: unknown, links: readonly CodeLink[]): string {
  // Reserve '(' for missing symbols. Prefixing other '(' keys leaves array-index key order intact.
  const bySym = Object.groupBy(links, ({ symbol }: CodeLink) => {
    if (symbol == null) return '(';
    const sym = textValue(symbol);
    return sym.startsWith('(') ? `(${sym}` : sym;
  });
  const path = markdownText(textValue(file));
  const out = ['---', 'tags:', '  - type/code', '---', `# ${path}`, '', `_Derived Obsidian view — do not edit. Canonical: ${path}._`, ''];
  for (const [key, ls] of Object.entries(bySym)) {
    if (!ls) throw new Error('codeNote: expected a group of links for the heading');
    const heading = key === '(' ? '(unattached)' : markdownText(key.startsWith('(') ? key.slice(1) : key);
    const rows = ls.map((l: CodeLink) => {
      const pin = l.key ? ` @${markdownText(textValue(l.key))}=${markdownText(textValue(l.version))}` : '';
      return `- ${wikilink(l.id)}${pin} (line ${markdownText(textValue(l.line))})`;
    });
    out.push(`## ${heading}`, '', ...rows, '');
  }
  return out.join('\n').trimEnd() + '\n';
}

export function moc(manifest: MocManifest, codeNotes: readonly CodeNote[] = []): string {
  const byType = Object.groupBy(manifest.entries, (e: MocEntry) => textValue(e.type));
  const out = ['# Map of Content', '', '_Derived Obsidian view — regenerated from the manifest; do not edit._', ''];
  for (const [t, folder] of Object.entries(FOLDER)) {
    const rows = byType[t] || [];
    out.push(`## ${folder} (${rows.length})`, '', ...rows.map((e: MocEntry) => `- ${wikilink(e.id)} ${markdownText(textValue(e.title || ''))}`.trimEnd()), '');
  }
  if (codeNotes.length) out.push(`## code (${codeNotes.length})`, '', ...codeNotes.map((c: CodeNote) => `- ${wikilink(c.file, 'code/')}`), '');
  return out.join('\n').trimEnd() + '\n';
}

// Obsidian's graph settings for a fresh view: the MOC hidden (its links would pull
// the graph into one star), one colour per type tag with stale on top, labels at a lower zoom, wider
// spacing. Written once; Obsidian owns the file after that.
const group = (query: string, rgb: number) => ({ query, color: { a: 1, rgb } });
const GRAPH_COLOURS = {
  'tag:#freshness/stale': 0xe74c3c,
  'tag:#type/code': 0xff9f43,
  'tag:#type/snippet': 0x9b59b6,
  'tag:#type/note': 0x2ecc71,
  'tag:#type/experiment': 0xf1c40f,
  'tag:#type/source': 0x4c8bf5,
};
export function graphSettings(): Record<string, unknown> {
  return {
    'collapse-filter': false, search: '-file:MOC', showTags: false, showAttachments: false, hideUnresolved: false, showOrphans: false,
    'collapse-color-groups': false,
    colorGroups: Object.entries(GRAPH_COLOURS).map(([query, rgb]) => group(query, rgb)),
    'collapse-display': false, showArrows: true, textFadeMultiplier: -1.5, nodeSizeMultiplier: 1.3, lineSizeMultiplier: 1,
    'collapse-forces': false, centerStrength: 0.2, repelStrength: 18, linkStrength: 0.8, linkDistance: 400, scale: 0.6, close: false,
  };
}
