// Spec 50: a workspace's brand package, brand/brand.json and the files it names, put on every served and exported page.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isInsideWorkspaceFolder } from './containment.ts';
import { escapeHtml } from './escape.ts';
import { errorCode, isRecord as isObj, parseJson } from './unknowns.ts';
import { HEX_RADIX } from './units.ts';

type Brand = {
  name?: string;
  logo?: { light: string; dark?: string; alt?: string };
  favicon?: string;
  color?: { light?: Record<string, string>; dark?: Record<string, string> };
  font?: { body?: string; code?: string };
  footer?: { classification?: string | Record<string, string>; copyright?: string };
  audience?: string;
  tokens?: string;
  voice?: { avoid: { term: string; use?: string }[] };
  dividers?: { image: string; alt?: string };
};
type BrandProblem = { code: string; message: string };
type BrandResult = { brand: Brand | null; problems: BrandProblem[] };
type BrandOptions = { position?: [number, number] | null; year?: number | undefined };
type TokenResult = { value: unknown; problem?: never } | { problem: string; value?: never };

const SHORT_HEX_LENGTH = 4;
const HEX_CHANNEL_DIGITS = 2;
const RGB_CHANNEL_MAX = 255;
// WCAG 2.2 relative luminance and contrast ratio.
const SRGB_LINEAR_THRESHOLD = 0.04045;
const SRGB_LINEAR_DIVISOR = 12.92;
const SRGB_TRANSFER_OFFSET = 0.055;
const SRGB_TRANSFER_SCALE = 1.055;
const SRGB_TRANSFER_EXPONENT = 2.4;
const CONTRAST_LUMINANCE_OFFSET = 0.05;
const TOKEN_ALIAS_HOPS_MAX = 8;

// D2: the tokens a brand may set are the custom properties of lesson.css's first :root block.
const CSS = readFileSync(new URL('../../skills/research-teach/assets/lesson.css', import.meta.url), 'utf8');
const ROOT_BLOCK = CSS.slice(CSS.indexOf(':root {'), CSS.indexOf('}', CSS.indexOf(':root {')));
export const BRAND_TOKENS: string[] = [...ROOT_BLOCK.matchAll(/--[a-z0-9-]+(?=\s*:)/g)].map((m: RegExpMatchArray) => m[0]);
// D7: lesson.css's own value of each token in light (that block) and in dark (its :root[data-theme="dark"] rule).
const values = (block: string): Record<string, string> => Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map(([, key, value]: RegExpMatchArray): [string, string] => {
  if (key === undefined || value === undefined) throw new Error('values: expected a property and value');
  return [key, value.trim()];
}));
const DARK_AT = CSS.indexOf(':root[data-theme="dark"] {');
export const BRAND_DEFAULTS: { light: Record<string, string>; dark: Record<string, string> } = { light: values(ROOT_BLOCK), dark: values(CSS.slice(DARK_AT, CSS.indexOf('}', DARK_AT))) };
// D7 and WCAG 2.2: the contrast ratio (L1 + 0.05) / (L2 + 0.05) of two #rgb or #rrggbb colours, L the relative luminance.
const luminance = (hex: string) => {
  const hexDigits = hex.length === SHORT_HEX_LENGTH ? hex.replace(/[0-9a-f]/gi, (d: string) => d + d).slice(1) : hex.slice(1);
  const channels = {
    red: { offset: 0, weight: 0.2126 },
    green: { offset: 2, weight: 0.7152 },
    blue: { offset: 4, weight: 0.0722 },
  };
  return Object.values(channels).reduce((s: number, { offset, weight }) => {
    const c = parseInt(hexDigits.slice(offset, offset + HEX_CHANNEL_DIGITS), HEX_RADIX) / RGB_CHANNEL_MAX;
    return s + (c <= SRGB_LINEAR_THRESHOLD ? c / SRGB_LINEAR_DIVISOR : ((c + SRGB_TRANSFER_OFFSET) / SRGB_TRANSFER_SCALE) ** SRGB_TRANSFER_EXPONENT) * weight;
  }, 0);
};
export const contrast = (a: string, b: string): number => {
  const x = luminance(a), y = luminance(b);
  const [l1, l2]: [number, number] = x < y ? [y, x] : [x, y];
  return (l1 + CONTRAST_LUMINANCE_OFFSET) / (l2 + CONTRAST_LUMINANCE_OFFSET);
};

const KEYS = ['name', 'logo', 'favicon', 'color', 'font', 'footer', 'audience', 'tokens', 'voice', 'dividers'];
const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const REF_RE = /^\{([^{}]+)\}$/;
const NAME_RE = /^[A-Za-z0-9 -]*[A-Za-z0-9][A-Za-z0-9 -]*$/;
const isPath = (p: unknown): p is string => typeof p === 'string' && p.split('/').every((s: string) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(s));
const isHex = (c: unknown): c is string => typeof c === 'string' && HEX_RE.test(c);
const isFamily = (f: unknown): f is string => typeof f === 'string' && f.split(',').every((n: string) => NAME_RE.test(n));
export const brandUrl = (p: string): string => '/brand/' + p.split('/').map(encodeURIComponent).join('/');

// D6: `{a.b.c}` is the `$value` at that dotted path of the tokens file; a `$value` that is itself `{...}` is an alias,
// followed at most eight times. Returns { value } or { problem }.
function lookup(tokens: unknown, ref: string): TokenResult {
  let tokenValue: unknown = ref;
  for (let hops = 0; typeof tokenValue === 'string' && REF_RE.test(tokenValue); hops++) {
    if (hops > TOKEN_ALIAS_HOPS_MAX) return { problem: `${ref}: more than eight aliases` };
    if (!tokens) return { problem: `${ref}: no tokens file` };
    let node: unknown = tokens;
    for (const k of tokenValue.slice(1, -1).split('.')) node = isObj(node) && Object.hasOwn(node, k) ? node[k] : undefined;
    if (!isObj(node) || !Object.hasOwn(node, '$value')) return { problem: `${tokenValue} is not a token of the tokens file` };
    tokenValue = node.$value;
  }
  return { value: tokenValue };
}

// The brand of workspace `ws`: { brand: null, problems: [] } with no brand/ folder; else the brand with every reference
// resolved, or brand null and one { code, message } per problem of brand/brand.json (D1, D5, D6).
export function readBrand(ws: string): BrandResult {
  const dir = join(ws, 'brand');
  const problems: BrandProblem[] = [];
  const bad = (message: string, code: string = 'BRAND_INVALID'): false => { problems.push({ code, message }); return false; };
  const read = (name: string) => {
    const file = join(dir, name);
    if (!isInsideWorkspaceFolder(ws, dir, file)) throw new Error('brand file is outside brand/ or cannot be resolved');
    return parseJson(readFileSync(file, 'utf8'));
  };
  let doc: unknown;
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })) return { brand: null, problems: [] };
    doc = read('brand.json');
  } catch (e) {
    bad(`brand/brand.json is ${errorCode(e) === 'ENOENT' ? 'missing' : 'not JSON'}`);
    return { brand: null, problems };
  }
  const keys = (v: unknown, where: string, allowed: string[]): v is Record<string, unknown> => {
    if (!isObj(v)) return bad(`${where} must be an object`);
    for (const k of Object.keys(v)) if (!allowed.includes(k)) bad(`${where}: unknown key ${k}`);
    return true;
  };
  const str = (v: unknown, where: string) => typeof v === 'string' || bad(`${where} must be a string`);
  const path = (v: unknown, where: string): v is string => isPath(v) || bad(`${where} must be a path under brand/ whose segments are [A-Za-z0-9._-], none starting with .`);
  if (!keys(doc, 'brand.json', KEYS)) return { brand: null, problems };
  let tokens: unknown = null;
  if (doc.tokens !== undefined && path(doc.tokens, 'tokens')) {
    try { tokens = read(doc.tokens); } catch { bad(`tokens: brand/${doc.tokens} is not a JSON file`); }
  }
  // A value written as a {reference} is looked up, then `fromTokens` turns the token's $value into the form `ok` takes.
  const value = (v: unknown, where: string, ok: (v: unknown) => v is string, what: string, fromTokens: (x: unknown) => unknown) => {
    if (typeof v === 'string' && REF_RE.test(v)) {
      const r = lookup(tokens, v);
      if (r.problem) return bad(`${where}: ${r.problem}`);
      v = fromTokens(r.value);
    }
    return ok(v) ? v : bad(`${where} must be ${what}`);
  };
  const out = { ...doc };
  const validate = (out: Record<string, unknown>): out is Brand => {
    if (doc.name !== undefined) str(doc.name, 'name');
    if (doc.favicon !== undefined) path(doc.favicon, 'favicon');
    if (doc.logo !== undefined && keys(doc.logo, 'logo', ['light', 'dark', 'alt'])) {
      path(doc.logo.light, 'logo.light');
      if (doc.logo.dark !== undefined) path(doc.logo.dark, 'logo.dark');
      if (doc.logo.alt !== undefined) str(doc.logo.alt, 'logo.alt');
    }
    // Spec 51 D2: one image for every divider page; its alt is optional here and lint's BRAND_ALT_MISSING.
    if (doc.dividers !== undefined && keys(doc.dividers, 'dividers', ['image', 'alt'])) {
      path(doc.dividers.image, 'dividers.image');
      if (doc.dividers.alt !== undefined) str(doc.dividers.alt, 'dividers.alt');
    }
    if (doc.color !== undefined && keys(doc.color, 'color', ['light', 'dark'])) {
      const color: Record<string, unknown> = out.color = {};
      for (const scheme of ['light', 'dark']) {
        const m = doc.color[scheme];
        if (m === undefined || !keys(m, `color.${scheme}`, Object.keys(m ?? {}))) continue;
        const colors: Record<string, string | false> = color[scheme] = {};
        for (const [t, v] of Object.entries(m)) {
          if (!BRAND_TOKENS.includes(t)) bad(`color.${scheme}: ${t} is not a token of lesson.css`, 'BRAND_TOKEN_UNKNOWN');
          colors[t] = value(v, `color.${scheme}.${t}`, isHex, '#rgb, #rrggbb or a {reference}', (x: unknown) => (isObj(x) ? x.hex : x));
        }
      }
    }
    if (doc.font !== undefined && keys(doc.font, 'font', ['body', 'code'])) {
      const font: Record<string, string | false> = out.font = {};
      for (const k of ['body', 'code']) {
        if (doc.font[k] === undefined) continue;
        font[k] = value(doc.font[k], `font.${k}`, isFamily, 'comma-separated names of letters, digits, spaces and hyphens, or a {reference}',
          (x: unknown) => (Array.isArray(x) && x.every((s: unknown) => typeof s === 'string') ? x.join(', ') : x));
      }
    }
    const classification = isObj(doc.footer) ? doc.footer.classification : undefined;
    if (doc.footer !== undefined && keys(doc.footer, 'footer', ['classification', 'copyright'])) {
      if (classification !== undefined && typeof classification !== 'string' && !(isObj(classification) && Object.values(classification).every((v: unknown) => typeof v === 'string'))) {
        bad('footer.classification must be a string or an object of audience to string');
      }
      if (doc.footer.copyright !== undefined) str(doc.footer.copyright, 'footer.copyright');
    }
    if (doc.audience !== undefined) str(doc.audience, 'audience');
    if (isObj(classification) && !(typeof doc.audience === 'string' && Object.hasOwn(classification, doc.audience))) {
      bad(doc.audience === undefined ? 'audience is not set, and footer.classification is by audience' : `audience ${JSON.stringify(doc.audience)} is not a key of footer.classification`);
    } else if (!isObj(classification) && doc.audience !== undefined) bad('audience needs a footer.classification by audience');
    if (doc.voice !== undefined && keys(doc.voice, 'voice', ['avoid'])) {
      const ok = Array.isArray(doc.voice.avoid) && doc.voice.avoid.every((a: unknown) => isObj(a) && typeof a.term === 'string' && a.term !== '' &&
        Object.keys(a).every((k: string) => k === 'term' || (k === 'use' && typeof a.use === 'string')));
      if (!ok) bad('voice.avoid must be a list of { "term": string, "use": string (optional) }');
    }
    return problems.length === 0;
  };
  return validate(out) ? { brand: out, problems } : { brand: null, problems };
}

// D2 and D3: the one <style>: the colours in lesson.css's three selector blocks, the fonts, and the slot rules.
const darkRule = (sel: string, body: string) => `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"])${sel} { ${body} } }\n:root[data-theme="dark"]${sel} { ${body} }\n`;
const decls = (o: Record<string, string> = {}) => Object.entries(o).map(([k, v]: [string, string]) => `${k}: ${v};`).join(' ');
export function brandCss(brand: Brand): string {
  let css = '';
  const light = decls(brand.color?.light);
  if (light) css += `:root { ${light} }\n`;
  const dark = decls(brand.color?.dark);
  if (dark) css += darkRule('', dark);
  if (brand.font?.body) css += `body, a.cite, a[data-cite]:not(.cite):not([href]) { font-family: ${brand.font.body}; }\n`;
  if (brand.font?.code) css += `code, pre { font-family: ${brand.font.code}; }\n`;
  css += '.brand-header, .brand-footer { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; color: var(--muted); font-size: 0.85rem; }\n';
  css += '.brand-header img { max-height: 3rem; width: auto; }\n';
  if (brand.dividers) css += '.brand-divider { grid-column: 1 / -1; margin: 0; }\n.brand-divider img { width: 100%; height: auto; }\n'; // spec 51 D2
  if (brand.logo?.dark) css += '.brand-logo-dark { display: none; }\n' + darkRule(' .brand-logo-light', 'display: none;') + darkRule(' .brand-logo-dark', 'display: inline;');
  return css;
}

// D3: the favicon link and the <style> before the first </head>; the header after the nav bar, else after <body>; the
// footer before the last </body>, its spans apart by a space so the export's phrase check reads each as its own words.
// `position` is [n, m] on a lesson, else null; `year` replaces {year}. All brand text is escaped. With no brand the html
// is returned as it is.
export function withBrand(html: string, brand: Brand | null, { position = null, year }: BrandOptions = {}): string {
  if (!brand) return html;
  const pageBrand = brand;
  const head = (pageBrand.favicon ? `<link rel="icon" href="${escapeHtml(brandUrl(pageBrand.favicon))}">` : '') + `<style>\n${brandCss(pageBrand)}</style>`;
  const img = (f: string, cls: string) => `<img class="${cls}" src="${escapeHtml(brandUrl(f))}" alt="${escapeHtml(pageBrand.logo?.alt ?? '')}">`;
  const logo = pageBrand.logo ? `<a href="/">${img(pageBrand.logo.light, 'brand-logo-light')}${pageBrand.logo.dark ? img(pageBrand.logo.dark, 'brand-logo-dark') : ''}</a>` : '';
  const name = pageBrand.name !== undefined ? `<span class="brand-name">${escapeHtml(pageBrand.name)}</span>` : '';
  const header = logo || name ? `<header class="brand-header">${logo}${name}</header>` : '';
  const footerFields = pageBrand.footer ?? {};
  const classification = typeof footerFields.classification === 'string' ? footerFields.classification : footerFields.classification?.[String(pageBrand.audience)];
  const spans = [classification, footerFields.copyright?.replaceAll('{year}', String(year)), position && `lesson ${position[0]} of ${position[1]}`];
  const footer = classification !== undefined || footerFields.copyright !== undefined
    ? `<footer class="brand-footer">${spans.filter((s: string | null | undefined) => typeof s === 'string').map((s: string) => `<span>${escapeHtml(s)}</span>`).join(' ')}</footer>` : '';
  let out = html.replace(/<\/head>/i, (m: string) => head + m);
  const nav = /<nav class="lesson-nav">[\s\S]*?<\/nav>/.exec(out);
  out = nav ? out.slice(0, nav.index + nav[0].length) + header + out.slice(nav.index + nav[0].length) : out.replace(/<body\b[^>]*>/i, (m: string) => m + header);
  const bodyEnd = out.toLowerCase().lastIndexOf('</body>');
  return bodyEnd === -1 ? out : out.slice(0, bodyEnd) + footer + out.slice(bodyEnd);
}
