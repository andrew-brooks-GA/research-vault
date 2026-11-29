import { FOLDER } from './indexview.ts';
import { staleness } from './stale.ts';
import { markdownListText, markdownText, textValue, tryTextValue } from './escape.ts';
import { isEntryId } from './ids.ts';
import { CONTROLLED_FIELDS, isAllowedValue } from './validate.ts';

function wikilink(value, prefix = '') {
  const target = prefix + textValue(value);
  const segments = prefix && typeof value === 'string' ? value.split('/') : [value];
  return segments.every(id => typeof id === 'string' && isEntryId(id) && !/[[\]|#^`]|%%/.test(id) && markdownText(id) === id)
    ? `[[${target}]]` : markdownListText(target);
}

function wikilinks(ids) { return [...new Set(ids)].map(id => `- ${wikilink(id)}`); }

// Keep ASCII topic slugs: lowercase, collapse other characters to '-', trim and skip empties.
const topicTag = t => (typeof t === 'symbol' ? String(t) : tryTextValue(t))?.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

function isAllowedTagValue(schema, field, value) {
  return typeof value === 'string' && /^[\p{L}\p{N}_-]+$/u.test(value) && isAllowedValue(schema, field, value);
}

function tags(e, schema, now) {
  const s = tryTextValue(e.volatility) === undefined ? null : staleness(e, schema, now);
  const out = [];
  if (isAllowedTagValue(schema, 'artifact_type', e.type)) out.push(`type/${e.type}`);
  if (isAllowedTagValue(schema, CONTROLLED_FIELDS.status, e.status)) out.push(`status/${e.status}`);
  for (const d of e.domain) if (isAllowedTagValue(schema, CONTROLLED_FIELDS.domain, d)) out.push(`domain/${d}`);
  if (isAllowedTagValue(schema, CONTROLLED_FIELDS.volatility, e.volatility)) out.push(`volatility/${e.volatility}`);
  out.push(`freshness/${s === null ? 'unassessed' : s ? 'stale' : 'fresh'}`);
  out.push(...[...new Set(e.topics.map(topicTag).filter(Boolean))].sort().map(t => `topic/${t}`));
  return out;
}

// `now` must be a Date: staleness subtracts dates numerically and a string would mark everything fresh.
export function entryNote(manifest, e, { schema, now }) {
  const byRel = Object.groupBy(manifest.edges.filter(x => x.from === e.id), x => textValue(x.rel));
  // Ids, types and code symbols are strings from the vault or the code: own keys only (S-13).
  const back = Object.hasOwn(manifest.backlinks, e.id) ? manifest.backlinks[e.id] : [];
  const type = textValue(e.type);
  const folder = Object.entries(FOLDER).find(([t]) => t === type)?.[1];
  const id = markdownText(textValue(e.id));
  const out = [
    '---', 'tags:', ...tags(e, schema, now).map(t => `  - ${t}`), '---',
    `# ${markdownText(textValue(e.title || e.id))}`, '',
    `_Derived Obsidian view — do not edit. Canonical: ${folder}/${id}.md. Freshness as of ${now.toISOString().slice(0, 10)}; regenerate to refresh._`, '',
    `- type: ${markdownText(type)}`, `- status: ${markdownText(textValue(e.status))}`, `- verified: ${markdownText(textValue(e.last_verified || 'never'))}`, '',
  ];
  if (Object.keys(byRel).length) {
    out.push('## Links', '');
    for (const [rel, edges] of Object.entries(byRel)) {
      if (!edges) throw new Error('entryNote: expected a group of edges for the relation');
      out.push(`### ${markdownText(rel)}`, '', ...wikilinks(edges.map(x => x.to)), '');
    }
  }
  if (back?.length) out.push('## Backlinks', '', ...wikilinks(back), '');
  return out.join('\n').trimEnd() + '\n';
}

// A linked code file of the repo the vault lives in (spec 15): one heading per declaration and pins
// as text. Safe targets become wikilinks so Obsidian draws code → entry edges and backlinks.
export function codeNote(file, links) {
  // Reserve '(' for missing symbols. Prefixing other '(' keys leaves array-index key order intact.
  const bySym = Object.groupBy(links, ({ symbol }) => {
    if (symbol == null) return '(';
    const sym = textValue(symbol);
    return sym.startsWith('(') ? `(${sym}` : sym;
  });
  const path = markdownText(textValue(file));
  const out = ['---', 'tags:', '  - type/code', '---', `# ${path}`, '', `_Derived Obsidian view — do not edit. Canonical: ${path}._`, ''];
  for (const [key, ls] of Object.entries(bySym)) {
    if (!ls) throw new Error('codeNote: expected a group of links for the heading');
    const heading = key === '(' ? '(unattached)' : markdownText(key.startsWith('(') ? key.slice(1) : key);
    const rows = ls.map(l => {
      const pin = l.key ? ` @${markdownText(textValue(l.key))}=${markdownText(textValue(l.version))}` : '';
      return `- ${wikilink(l.id)}${pin} (line ${markdownText(textValue(l.line))})`;
    });
    out.push(`## ${heading}`, '', ...rows, '');
  }
  return out.join('\n').trimEnd() + '\n';
}

export function moc(manifest, codeNotes = []) {
  const byType = Object.groupBy(manifest.entries, e => textValue(e.type));
  const out = ['# Map of Content', '', '_Derived Obsidian view — regenerated from the manifest; do not edit._', ''];
  for (const [t, folder] of Object.entries(FOLDER)) {
    const rows = byType[t] || [];
    out.push(`## ${folder} (${rows.length})`, '', ...rows.map(e => `- ${wikilink(e.id)} ${markdownText(textValue(e.title || ''))}`.trimEnd()), '');
  }
  if (codeNotes.length) out.push(`## code (${codeNotes.length})`, '', ...codeNotes.map(c => `- ${wikilink(c.file, 'code/')}`), '');
  return out.join('\n').trimEnd() + '\n';
}

// Obsidian's graph settings for a fresh view: the MOC hidden (its links would pull
// the graph into one star), one colour per type tag with stale on top, labels at a lower zoom, wider
// spacing. Written once; Obsidian owns the file after that.
const group = (query, rgb) => ({ query, color: { a: 1, rgb } });
export function graphSettings() {
  return {
    'collapse-filter': false, search: '-file:MOC', showTags: false, showAttachments: false, hideUnresolved: false, showOrphans: false,
    'collapse-color-groups': false,
    colorGroups: [
      group('tag:#freshness/stale', 0xe74c3c), group('tag:#type/code', 0xff9f43), group('tag:#type/snippet', 0x9b59b6),
      group('tag:#type/note', 0x2ecc71), group('tag:#type/experiment', 0xf1c40f), group('tag:#type/source', 0x4c8bf5),
    ],
    'collapse-display': false, showArrows: true, textFadeMultiplier: -1.5, nodeSizeMultiplier: 1.3, lineSizeMultiplier: 1,
    'collapse-forces': false, centerStrength: 0.2, repelStrength: 18, linkStrength: 0.8, linkDistance: 400, scale: 0.6, close: false,
  };
}
