import { sha256Hex } from './hash.ts';

const SLUG_WORDS_MAX = 6;
const EMPTY_SLUG_HASH_DIGITS = 8;

const STOPWORDS = new Set(['a','an','the','of','to','in','on','for','and','or','with','is','are','be']);
const TRACKING = new Set(['utm_source','utm_medium','utm_campaign','utm_term','utm_content','ref','gclid','fbclid']);

// `hashEmpty: false` gives the plain ASCII slug, possibly empty: the teach workspace key keeps it (R-57).
export function slugify(title: unknown, { hashEmpty = true }: { hashEmpty?: boolean | undefined } = {}): string {
  const words = String(title).toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/[\s-]+/).filter(Boolean)
    .filter((word: string) => !STOPWORDS.has(word));
  const slug = words.slice(0, SLUG_WORDS_MAX).join('-');
  // R-57: a title with no ASCII word left (Japanese, all stopwords) gets `t-` and a hash of the title, so ids stay distinct.
  return slug || !hashEmpty ? slug : `t-${sha256Hex(String(title)).slice(0, EMPTY_SLUG_HASH_DIGITS)}`;
}

export function makeId(date: string, title: string): string { return `${date}-${slugify(title)}`; }

// An EntryId has passed the validator, which checks for a nonempty string
// without a leading dot or any slash, backslash or Unicode Cc character.
export type EntryId = string & { readonly entryIdBrand: never };

function isValidatedEntryId(id: unknown): id is EntryId {
  return typeof id === 'string' && id !== '' && !id.startsWith('.') && !/[/\\\p{Cc}]/u.test(id);
}

export function isEntryId(id: unknown): boolean {
  return isValidatedEntryId(id);
}

export function entryIdOrNull(id: unknown): EntryId | null {
  return isValidatedEntryId(id) ? id : null;
}

export function normalizeUrl(url: ConstructorParameters<typeof URL>[0]): string {
  const parsedUrl = new URL(url);
  parsedUrl.protocol = parsedUrl.protocol.toLowerCase();
  parsedUrl.hostname = parsedUrl.hostname.toLowerCase();
  for (const key of [...parsedUrl.searchParams.keys()]) if (TRACKING.has(key.toLowerCase())) parsedUrl.searchParams.delete(key);
  let normalized = parsedUrl.toString();
  normalized = normalized.replace(/\?$/, '').replace(/\/$/, '');
  return normalized;
}

// A hand-authored source_url can be un-parsable; keep the raw value rather than throw
// (callers like the manifest builder must not crash a whole run on one bad URL).
export function normalizeUrlSafe(url: unknown): unknown {
  if (!url) return null;
  try { return normalizeUrl(url); } catch { return url; }
}

// A subject version for comparison: absent and empty are the same, anything else is its string.
export const verKey = (version: unknown): string | null => (version == null || version === '') ? null : String(version);

export function subjectVersionKey(subject: object | '' | null | undefined): string | null {
  return verKey(subject && 'version' in subject ? subject.version : undefined);
}
