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

// Body text after the first `# ` title line, trimmed.
export function bodyText(body: string): string {
  const title = /(?:^|\n)# /.exec(body);
  if (!title) return body.trim();
  const end = body.indexOf('\n', title.index + title[0].length);
  return end < 0 ? '' : body.slice(end + 1).trim();
}
