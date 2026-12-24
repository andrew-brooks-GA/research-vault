// Token shapes and literal values. Hits carry a kind and an offset only.

export const TOKEN_SHAPES: Record<'aws-access-key' | 'github-token' | 'slack-token' | 'jwt' | 'private-key', RegExp> = {
  'aws-access-key': /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  'github-token': /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g,
  'slack-token': /\bxox[abpors]-[A-Za-z0-9-]{10,}/g,
  jwt: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g,
  'private-key': /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
};

type Hit = { kind: string; index: number };
type ShapeMatch = Hit & { example?: string | undefined };
export type SecretValues = readonly (readonly [string, string])[];

const KEY_BODY = /[^\S\n]*\n(?:(?![ \t\r]*-----(?:BEGIN|END) )[^\n]*\n)*[ \t\r]*-----END [A-Z ]*PRIVATE KEY-----/y;

// A private-key header is a hit even when the capture is incomplete. Only a complete key can match an example.
function* shapeMatches(text: string, kind: string, pattern: RegExp): Generator<ShapeMatch> {
  const body = new RegExp(KEY_BODY);
  for (const match of text.matchAll(pattern)) {
    const { index } = match;
    if (kind !== 'private-key') { yield { kind, index, example: match[0] }; continue; }
    body.lastIndex = index + match[0].length;
    const end = body.exec(text);
    const closing = match[0].replace('-----BEGIN ', '-----END ');
    yield { kind, index, example: end?.[0].endsWith(closing) ? match[0] + end[0].replace(/\r/g, '') : undefined };
  }
}

// Text from an author's marked elements, for comparison across files.
export function secretExamples(texts: Iterable<string>): Set<string> {
  const examples = new Set<string>();
  for (const text of texts) for (const [kind, pattern] of Object.entries(TOKEN_SHAPES)) {
    for (const { example } of shapeMatches(text, kind, pattern)) if (example !== undefined) examples.add(example);
  }
  return examples;
}

// Shapes are a handful of fixed prefixes. Literal values always count, including inside a marked example.
// Buffer input uses byte offsets and preserves the original bytes for literal comparison.
// When a replay is checked by scanCast, omit it from shapeText and still check the full raw text for values.
export function findSecrets(text: string | Buffer, values: SecretValues = [], examples?: ReadonlySet<string>,
  { shapeText = text, first = false }: { shapeText?: string | Buffer | null; first?: boolean } = {}): Hit[] {
  const bytes = Buffer.isBuffer(text);
  const source = bytes ? text.toString('latin1') : text;
  const hits: Hit[] = [];
  if (shapeText !== null) {
    const shapeBytes = Buffer.isBuffer(shapeText);
    const shapeSource = shapeText === text ? source : shapeBytes ? shapeText.toString('latin1') : shapeText;
    for (const [kind, pattern] of Object.entries(TOKEN_SHAPES)) {
      for (const { index, example } of shapeMatches(shapeSource, kind, pattern)) {
        if (example !== undefined && examples?.size && examples.has(shapeBytes ? Buffer.from(example, 'latin1').toString('utf8') : example)) continue;
        hits.push({ kind, index });
        if (first) break;
      }
    }
  }
  for (const [kind, value] of values) {
    if (!value) continue;
    const needle = bytes ? Buffer.from(value).toString('latin1') : value;
    for (let index = source.indexOf(needle); index !== -1; index = source.indexOf(needle, index + 1)) {
      hits.push({ kind, index });
      if (first) break;
    }
  }
  return hits;
}

export function lineOf(text: string, index: number, fromIndex = 0, fromLine = 1): number {
  let line = fromLine;
  for (let i = text.indexOf('\n', fromIndex); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

export const REDACTED = '[redacted]';
// Some diagnostics quote author-written text. Keep such quotes out of output if they contain a match.
export function secretSafe(text: string, values: SecretValues = []): string {
  return findSecrets(text, values, undefined, { first: true }).length ? REDACTED : text;
}
