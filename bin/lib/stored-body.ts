import { sha256Tagged } from './hash.ts';

const MIN_FENCE = 3; // at least three backticks
const ASCII_PUNCTUATION = /[!-\/:-@\[-`{-~]/g;
const ESCAPED_PUNCTUATION = new RegExp(String.raw`\\(${ASCII_PUNCTUATION.source})`, 'g');
const TITLE_CONTROLS = /[\p{Cc}\u2028\u2029]+/gu;

export const withoutCarriageReturns = (text: string) => text.replace(/\r/g, '');

export function fencedBlock(text: string, language: string = ''): string {
  const clean = withoutCarriageReturns(text);
  let length = MIN_FENCE;
  for (const [run] of clean.matchAll(/`+/g)) length = Math.max(length, run.length + 1);
  const fence = '`'.repeat(length);
  return `${fence}${language}\n${clean}\n${fence}`;
}

export function literalMarkdown(text: string, trim = true): string {
  return (trim ? text.trim() : text).replace(ASCII_PUNCTUATION, punctuation => '\\' + punctuation);
}

export const unescapeLiteralMarkdown = (text: string): string => text.replace(ESCAPED_PUNCTUATION, '$1');

export function sourceHeading(title: string): string {
  return `# ${literalMarkdown(title.replace(TITLE_CONTROLS, ' '), false)}\n`;
}

export const MIN_BODY_CHARS = 200;
export const MCP_CAPTURE_PREFIX = 'mcp:';

export function isMcpCapture(capturedVia: unknown): capturedVia is string {
  return typeof capturedVia === 'string' && capturedVia.startsWith(MCP_CAPTURE_PREFIX);
}

function mcpServer(capturedVia: unknown): string | null {
  return isMcpCapture(capturedVia) ? capturedVia.slice(MCP_CAPTURE_PREFIX.length) : null;
}

export function mcpSourceNotice(capturedVia: unknown): string | null {
  const server = mcpServer(capturedVia);
  return server === null ? null : `read through the MCP server ${server}; read it there and run verify`;
}

// Body text after the first `# ` title line, trimmed.
export function bodyText(body: string): string {
  const title = /(?:^|\n)# /.exec(body);
  if (!title) return body.trim();
  const end = body.indexOf('\n', title.index + title[0].length);
  return end < 0 ? '' : body.slice(end + 1).trim();
}

type StoredBodyFields = Readonly<Record<string, unknown>>;

export function hasStoredBody(body: string, data: StoredBodyFields = {}): boolean {
  if (!isMcpCapture(data.captured_via)) return bodyText(body).length >= MIN_BODY_CHARS;
  const text = body.trimStart();
  // A literal item can consist entirely of a Markdown heading. A legacy title-only stub
  // has the hash of the item it points to, not the hash of that heading.
  const message = text.startsWith('# ') ? bodyText(text) : text;
  return message.length > 0 || (body.length > 0 && sha256Tagged(body) === data.content_hash);
}
