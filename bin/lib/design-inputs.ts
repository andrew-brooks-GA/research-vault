// Exact file inputs for the design reader. No probes or learner-state writes occur here.
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attrOf, isFormat2, isReviewLesson, lessonNumberOf, lessonPathLine, LESSON_ID_RE, LESSON_NUMBER_DIGITS } from './lesson-format.ts';
import { openingTags } from './lesson-format.ts';
import { sha256Hex } from './hash.ts';
import { procedureEvidence } from './teach.ts';
import { readBrand } from './brand.ts';
import { labScripts, lessonLab, readLabs } from './labs.ts';
import { readTaskExport } from './task-export.ts';
import { isRecord, parseJson } from './unknowns.ts';

const PLUGIN_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DYNAMIC_IMPORT_GROUP = 2;
const EXECUTABLE_BITS = 0o111;
const RULES = ['LESSON-FORMAT.md', 'PATH-FORMAT.md', 'LAB-CONTRACT.md', 'README-FORMAT.md', 'BRAND-FORMAT.md'];
export const RENDER_VERSION = 2;
export const RENDER_CHECKS = ['questions', 'skip', 'keyboard', 'copy', 'lab', 'map', 'reload', 'narrow', 'contrast-light', 'contrast-dark', 'contrast-os-dark', 'animation', 'print', 'replay'];
const SCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript']);
export type DesignOptions = { rendering?: string };
export type Input = { bytes: Buffer | null; read: boolean; rendering: boolean };

// Reject links in every component, including missing optional files under linked parents.
export function designFile(root: string, name: string, optional = false): Buffer | null {
  if (!name || name.startsWith('/') || /[\\\p{Cc}\u2028\u2029]/u.test(name) || name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('design input: invalid relative file name');
  const parts = name.split('/');
  for (let i = 0; i < parts.length; i++) {
    const stat = lstatSync(join(root, ...parts.slice(0, i + 1)), { throwIfNoEntry: false });
    if (!stat && optional) return null;
    if (!stat || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) throw new Error('design input: missing or linked dependency');
  }
  return readFileSync(join(root, name));
}

export function pageName(ws: string, selector: string): string {
  if (/^(?:drafts|lessons)\/[^/]+\.html$/.test(selector) && LESSON_ID_RE.test(selector.split('/')[1]?.slice(0, -'.html'.length) ?? '')) {
    designFile(ws, selector);
    return selector;
  }
  const wanted = LESSON_ID_RE.test(selector) ? selector : /^\d+$/.test(selector) && selector.length <= LESSON_NUMBER_DIGITS ? selector.padStart(LESSON_NUMBER_DIGITS, '0') : '';
  if (!wanted) throw new Error('design input: expected a lesson id or number');
  const pages: string[] = [];
  for (const folder of ['drafts', 'lessons']) {
    const stat = lstatSync(join(ws, folder), { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory()) throw new Error('design input: linked lesson folder');
    for (const name of readdirSync(join(ws, folder)).sort()) {
      const id = name.replace(/\.html$/, '');
      if (name.endsWith('.html') && LESSON_ID_RE.test(id) && (id === wanted || lessonNumberOf(id) === wanted)) pages.push(`${folder}/${name}`);
    }
  }
  const first = pages[0];
  if (!first || pages.some(name => name.split('/')[1] !== first.split('/')[1])) throw new Error('design input: lesson missing or ambiguous');
  return first;
}

export function framed(inputs: Map<string, Input>, repair = false): string {
  return sha256Hex(Buffer.concat([...new Map([...inputs].map(([name, input]) => [name.replace(/^workspace\/drafts\//, 'workspace/lessons/'), input]))].filter(([, input]) => !repair || !input.rendering).sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0).flatMap(([name, { bytes }]) => [
    Buffer.from(JSON.stringify([name.replace(/^workspace\/drafts\//, 'workspace/lessons/'), bytes?.length ?? null]) + '\n'), ...(bytes === null ? [] : [bytes]),
  ])));
}

export function designSnapshot(ws: string, selector: string, options: DesignOptions = {}) {
  try { return snapshot(resolve(ws), selector, options); }
  catch { throw new Error('design input: cannot resolve the lesson or a required dependency'); }
}

function snapshot(ws: string, selector: string, options: DesignOptions) {
  const inputs = new Map<string, Input>();
  const add = (name: string, optional = false, read = true, rendering = false, plugin = false) => {
    const key = `${plugin ? 'plugin' : 'workspace'}/${name}`;
    const bytes = designFile(plugin ? PLUGIN_ROOT : ws, name, optional);
    const previous = inputs.get(key);
    inputs.set(key, { bytes, read: read || Boolean(previous?.read), rendering: rendering && (previous?.rendering ?? true) });
    return bytes;
  };
  const executable = (name: string) => {
    const bytes = add(name);
    const mode = lstatSync(join(ws, name)).mode & EXECUTABLE_BITS;
    inputs.set(`executable/${name}`, { bytes: Buffer.from(String(mode)), read: false, rendering: false });
    return bytes;
  };
  const page = pageName(ws, selector);
  const bytes = add(page);
  if (!bytes || !isFormat2(bytes.toString('utf8'))) throw new Error('format 2 required');
  const html = bytes.toString('utf8');
  const id = page.slice(page.indexOf('/') + 1, -'.html'.length);
  for (const name of ['MISSION.md', 'PATH.md', 'GLOSSARY.md']) add(name, true, false);
  const line = lessonPathLine(ws, id);
  if (!line) throw new Error('path assignment required');
  if (!isReviewLesson(id)) add(`evidence/${lessonNumberOf(id)}/PLAN.md`);

  const seen = new Set<string>();
  const local = (value: string, from: string): string | null => {
    if (!value || value.startsWith('#') || value.startsWith('data:')) return null;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value) || value.includes('\\')) throw new Error('unresolved asset');
    const base = new URL(from, 'https://design.invalid/');
    const url = new URL(value, base);
    return decodeURIComponent(url.pathname.slice(1));
  };
  const css = (text: string, from: string) => {
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const match of clean.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]*))\s*\)|@import\s+["']([^"']+)["']/gi)) {
      const value = match.slice(1).find(part => part !== undefined);
      if (value !== undefined) asset(value, from);
    }
  };
  const asset = (value: string, from: string): void => {
    const name = local(value, from);
    if (name === null || seen.has(name)) return;
    seen.add(name);
    const body = add(name);
    if (!body) throw new Error('missing asset');
    if (name.endsWith('.css')) css(body.toString('utf8'), name);
    if (/\.[cm]?js$/.test(name)) scripts(body.toString('utf8'), name);
  };
  const scripts = (text: string, from: string) => {
    for (const call of text.matchAll(/\bimport\s*\(/g)) {
      if (!/^\s*(["'])[^"']+\1\s*\)/.test(text.slice(call.index + call[0].length))) throw new Error('unresolved module dependency');
    }
    for (const match of text.matchAll(/\b(?:import|export)\s+(?:[^;]*?\sfrom\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
      const target = match[1] ?? match[DYNAMIC_IMPORT_GROUP];
      if (target) asset(target, from);
    }
  };
  for (const tag of openingTags(html)) {
    if (tag.name === 'link' && /(?:^|\s)(?:stylesheet|icon|preload)(?:\s|$)/i.test(attrOf(tag.attrs, 'rel') ?? '')) asset(attrOf(tag.attrs, 'href') ?? '', page);
    if (['img', 'source', 'video', 'audio', 'track'].includes(tag.name) || tag.name === 'script' && SCRIPT_TYPES.has((attrOf(tag.attrs, 'type') ?? '').toLowerCase())) asset(attrOf(tag.attrs, 'src') ?? '', page);
    for (const attribute of ['poster', 'data-cast']) asset(attrOf(tag.attrs, attribute) ?? '', page);
    const srcset = attrOf(tag.attrs, 'srcset');
    if (srcset) for (const item of srcset.split(',')) asset(item.trim().split(/\s+/)[0] ?? '', page);
    css(attrOf(tag.attrs, 'style') ?? '', page);
  }
  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) css(match[1] ?? '', page);
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (SCRIPT_TYPES.has((attrOf(match[1] ?? '', 'type') ?? '').toLowerCase())) scripts(match[DYNAMIC_IMPORT_GROUP] ?? '', page);
  }
  add('assets/teach-2/bundle.json');
  add('brand/brand.json', true);
  const brand = readBrand(ws);
  if (brand.problems.length) throw new Error('invalid brand');
  for (const name of [brand.brand?.tokens, brand.brand?.logo?.light, brand.brand?.logo?.dark, brand.brand?.favicon, brand.brand?.dividers?.image]) if (name) asset(`brand/${name}`, 'index.html');

  const folder = `evidence/${lessonNumberOf(id)}`;
  for (const name of ['requirements.json', 'setup.sh', 'check.sh', 'solution.sh', 'checker-failures.json', 'verify-failures.json', 'export.json']) {
    const file = `${folder}/${name}`;
    if (add(file, true) && name.endsWith('.sh')) executable(file);
  }
  if (inputs.get(`workspace/${folder}/export.json`)?.bytes) {
    const exported = readTaskExport(ws, lessonNumberOf(id));
    if (exported.problems.length) throw new Error('unresolved export dependency');
    for (const name of exported.files.keys()) {
      if (exported.executable.has(name)) executable(name); else add(name);
    }
  }
  const labRef = lessonLab(html);
  if (labRef) {
    const manifest = add('labs/labs.json');
    const lab = labRef.id && readLabs(ws).labs[labRef.id];
    if (!manifest || !lab) throw new Error('unresolved lab');
    // The entry alone is applicable; unrelated lab edits do not stale this lesson.
    const raw = parseJson(manifest.toString('utf8'));
    if (!isRecord(raw) || !isRecord(raw.labs) || !labRef.id) throw new Error('invalid lab');
    inputs.set('workspace/labs/labs.json', { bytes: Buffer.from(JSON.stringify({ version: raw.version, labs: { [labRef.id]: raw.labs[labRef.id] } })), read: true, rendering: false });
    for (const script of labScripts(lab)) executable(script.script);
    if (lab.verify?.requirements) add(lab.verify.requirements);
  }
  const demonstrated = new Set([...openingTags(html)].filter(tag => attrOf(tag.attrs, 'data-block') === 'example').map(tag => attrOf(tag.attrs, 'data-procedure')));
  for (const name of procedureEvidence(ws, (line.procedures ?? []).filter(procedure => !demonstrated.has(procedure))).keys()) {
    if (name.endsWith('.sh')) executable(name); else add(name);
  }
  const renderInputs: Record<string, string> = {};
  const renderFiles = new Map<string, Buffer>();
  for (const [key, input] of inputs) {
    if (!key.startsWith('workspace/') || !input.bytes) continue;
    const name = key.slice('workspace/'.length);
    renderFiles.set(name, input.bytes);
    if (name === page || seen.has(name) || name === 'assets/teach-2/bundle.json' || name === 'brand/brand.json' || name === 'labs/labs.json') renderInputs[name] = sha256Hex(input.bytes);
  }
  const renderingName = `evidence/${lessonNumberOf(id)}/rendering.json`;
  const recordName = options.rendering ?? renderingName;
  let rendering = false;
  let renderingState = 'missing';
  const record = add(recordName, true, false, true);
  if (record) {
    renderingState = 'stale';
    let doc: unknown;
    try { doc = parseJson(record.toString('utf8')); } catch { doc = null; }
    if (isRecord(doc) && doc.version === RENDER_VERSION && doc.engine === 'playwright-chromium' && isRecord(doc.inputs) && Array.isArray(doc.observations) && Array.isArray(doc.artifacts)) {
      const hashes = doc.inputs;
      const rows = doc.observations;
      const valid = rows.length === RENDER_CHECKS.length && RENDER_CHECKS.every(id => rows.filter(row => isRecord(row) && row.id === id && ['observed', 'not applicable', 'unrun'].includes(String(row.status)) && (row.status === 'not applicable' || typeof row.passed === 'boolean') && typeof row.action === 'string' && row.action && typeof row.seen === 'string' && row.seen).length === 1);
      rendering = valid && Object.entries(renderInputs).every(([name, hash]) => (hashes[name] ?? hashes[name.replace(/^lessons\//, 'drafts/')]) === hash) && Object.entries(hashes).every(([name, hash]) => {
        const selected = name.replace(/^drafts\//, 'lessons/') === page.replace(/^drafts\//, 'lessons/') ? page : name;
        const bytes = selected === 'labs/labs.json' && labRef ? inputs.get('workspace/labs/labs.json')?.bytes ?? null : designFile(ws, selected, true);
        return bytes !== null && sha256Hex(bytes) === hash;
      });
      if (rendering) {
        add(recordName, false, true, true);
        for (const name of doc.artifacts) {
          if (typeof name !== 'string') throw new Error('invalid rendering artifact');
          add(name, false, true, true);
        }
        renderingState = 'current record listed above';
      }
    }
  }
  add('skills/research-teach/DESIGN-CHECKLIST.md', false, true, false, true);
  for (const name of ['design-reader', 'lesson-reader', 'depth-reader', 'fit-reader', 'claims-reviewer']) add(`agents/${name}.md`, false, false, false, true);
  for (const name of RULES) add(`skills/research-teach/${name}`, false, false, false, true);
  const read = [...inputs].filter(([, input]) => input.read && input.bytes !== null).map(([name]) => name).sort();
  const missing = [...inputs].filter(([, input]) => input.bytes === null).map(([name]) => name).sort();
  const inputHash = framed(inputs), repairHash = framed(inputs, true);
  const base = (root: string) => relative(process.cwd(), root).replaceAll('\\', '/') || '.';
  const prompt = [
    `Workspace: ${base(ws)}`, `Plugin: ${base(PLUGIN_ROOT)}`, `Page: workspace/${page}`,
    'Checklist: plugin/skills/research-teach/DESIGN-CHECKLIST.md', `Path line (workspace/PATH.md): ${JSON.stringify(line)}`,
    `Input hash: ${inputHash}`, 'Read ONLY:', ...read.map(name => `- ${name}`),
    'Missing:', ...missing.map(name => `- ${name}`),
    `Rendering: ${renderingState}${rendering ? '' : '; run teach render before the design reader. Required rendered parts are CANNOT JUDGE.'}`,
  ].join('\n');
  if (/[\p{Cc}\u2028\u2029]/u.test(base(ws) + base(PLUGIN_ROOT))) throw new Error('invalid base');
  return { page, sha256: sha256Hex(bytes), inputHash, repairHash, prompt, read, inputs, rendering, renderInputs, renderFiles, renderingName };
}
