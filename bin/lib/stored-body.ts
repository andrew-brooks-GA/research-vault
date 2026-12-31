const MIN_FENCE = 3; // at least three backticks
const ASCII_PUNCTUATION = /[!-\/:-@\[-`{-~]/g;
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

export function sourceHeading(title: string): string {
  return `# ${literalMarkdown(title.replace(TITLE_CONTROLS, ' '), false)}\n`;
}

export const MIN_BODY_CHARS = 200;
export const MCP_CAPTURE_PREFIX = 'mcp:';

function mcpServer(capturedVia: unknown): string | null {
  return typeof capturedVia === 'string' && capturedVia.startsWith(MCP_CAPTURE_PREFIX)
    ? capturedVia.slice(MCP_CAPTURE_PREFIX.length) : null;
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

export function hasStoredBody(body: string, capturedVia: unknown): boolean {
  const text = bodyText(body);
  return mcpServer(capturedVia) === null ? text.length >= MIN_BODY_CHARS : text.length > 0;
}
