// Token shapes. Hits carry a kind and an offset only.

const TOKEN_SHAPES: Record<'aws-access-key' | 'github-token' | 'slack-token' | 'jwt' | 'private-key', RegExp> = {
  'aws-access-key': /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  'github-token': /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g,
  'slack-token': /\bxox[abpors]-[A-Za-z0-9-]{10,}/g,
  jwt: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g,
  'private-key': /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
};

type Hit = { kind: string; index: number };

// Buffer input uses byte offsets. With first, keep one hit per token kind.
export function findSecrets(text: string | Buffer, { first = false } = {}): Hit[] {
  const source = Buffer.isBuffer(text) ? text.toString('latin1') : text;
  const hits: Hit[] = [];
  for (const [kind, pattern] of Object.entries(TOKEN_SHAPES)) {
    for (const { index } of source.matchAll(pattern)) {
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
export function secretSafe(text: string): string {
  return findSecrets(text, { first: true }).length ? REDACTED : text;
}

// Report the first token shape in the text without quoting it.
export function secretWarning(text: string): string | null {
  const [hit] = findSecrets(text, { first: true }).sort((left, right) => left.index - right.index);
  return hit === undefined ? null : `line ${lineOf(text, hit.index)} looks like a secret (${hit.kind}); take it out before the vault is committed or shared`;
}
