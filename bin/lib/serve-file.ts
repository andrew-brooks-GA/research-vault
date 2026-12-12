import { decodeHtmlEntities } from './extract.ts';
// Static workspace files and the navigation, citations and lab steps rendered on their pages.
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { isInside, isInsideWorkspaceFolder } from './containment.ts';
import { readTaskExport } from './task-export.ts';
import { escapeHtml } from './escape.ts';
import { HTTP } from './http-status.ts';
import { attrOf, commandElements, lessonElements, isFormat2, extractCites, lessonNumberOf, lessonPage, lessonShape, loadsQuizScript, parseBlocks } from './lesson-format.ts';
import { lessonLab, manifestLab, readLabs } from './labs.ts';
import { neighbours, pathPosition } from '../../skills/research-teach/assets/quiz.js';
import type { LessonIndex, LessonRow } from '../../skills/research-teach/assets/quiz.js';

type NavRow = LessonRow & { path: string; title: string };
type NavIndex = LessonIndex<NavRow> & { pages?: readonly NavRow[] | null | undefined };
type Titles = Readonly<Record<string, unknown>>;
type SourceHref = (id: string) => unknown;
type LabMode = 'open' | 'live' | CopyLabMode;
type LabStep = { script: string };
type LabSteps = { cost: string; up: LabStep; down: LabStep; verify?: LabStep | undefined };
type Labs = ReturnType<typeof readLabs>['labs'];
type CopyLabMode = {
  mode: 'copy';
  manifest: Labs | null;
  onLab: (block: NonNullable<ReturnType<typeof lessonLab>>, lab: Labs[string] | undefined) => void;
  onTask: (lessonNumber: string) => void;
};
type ServeOptions = { titles?: Titles | undefined; sourceHref?: SourceHref | undefined; bytes?: boolean | undefined; lab?: LabMode | undefined };
type ServeResult = { status: typeof HTTP.badRequest | typeof HTTP.notFound; body?: never; type?: never } |
  { status: typeof HTTP.ok; body?: never; type?: never } |
  { status: typeof HTTP.ok; body: string | Buffer; type: string };
type ImageOptions = { bytes?: boolean | undefined; dirs?: readonly string[] | undefined };
type ImageResult = { path: string; ok: false; body: null } | { path: string; ok: true; body: string | Buffer | undefined };

// The navigation bar of a page that does not load quiz.js; renderNav in quiz.js builds the same links
// (plus previous, next and the path position) on a lesson page. Spec 48 D3: given lessonIndex's index and a
// lesson id, it adds those three as renderNav does, for an exported lesson that fetches nothing. Spec 51 D4: previous
// and next follow index.pages, the reading order with the divider pages, when withDividers set it.
export function navHtml(index: NavIndex | null = null, id: string | null = null): string {
  const links = '<nav class="lesson-nav"><a class="lesson-nav-index" href="/">All lessons</a><a class="lesson-nav-progress" href="/progress">Progress</a><a class="lesson-nav-reading" href="/assets/reading.html">How to read</a>';
  if (!index) return links + '</nav>';
  const { prev, next } = neighbours(index.pages ?? index.lessons ?? [], id);
  const pos = pathPosition(index, id);
  const navLink = (destination: NavRow, text: string, cls: string): string => `<a class="${cls}" href="${escapeHtml(destination.path)}">${text}</a>`;
  return links + (prev ? navLink(prev, `&#8592; ${escapeHtml(prev.title)}`, 'lesson-nav-prev') : '') +
    (pos ? `<span class="lesson-nav-line">${pos}</span>` : '') + (next ? navLink(next, `${escapeHtml(next.title)} &#8594;`, 'lesson-nav-next') : '') + '</nav>';
}

// The server-inserted bar: after <body> on an HTML page that does not load quiz.js.
export const withNav = (html: string): string => (loadsQuizScript(html) ? html : html.replace(/<body\b[^>]*>/i, (bodyTag: string) => bodyTag + navHtml()));

export const STATIC_DIRS: string[] = ['lessons', 'reference', 'assets', 'brand'];
export const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
};

const SOURCES_CONTENT_GROUP = 3;

// Citations as the learner sees them: every `<a data-cite="ID">` outside the sources block becomes a
// numbered footnote `[n]` (its position in the sources list, as an unserved page's authored [n] is; an id
// the list lacks numbers after it) carrying the entry's title, and the sources block's
// anchors get `id="src-ID"`, their title as text, and their number. The file on disk is untouched, so
// the claims-gate hash is unaffected. `titles` maps vault id to title; an unknown id keeps the id as its title.
// `sourceHref(id)` is the href given a sources-block anchor that has none (`teach export` points it at sources.html).
export function footnoteCitations(html: string, titles: Titles = {}, sourceHref: SourceHref = (id: string) => `#src-${id}`): string {
  const srcRe = /(<[a-z][a-z0-9]*\b[^>]*\bdata-block\s*=\s*(["'])sources\2[^>]*>)([\s\S]*?)(<\/section>|<\/div>)/i;
  const sourcesMatch = srcRe.exec(html);
  const sources = sourcesMatch ? sourcesMatch[SOURCES_CONTENT_GROUP] : '';
  if (sources === undefined) throw new Error('footnoteCitations: expected sources contents');
  const order = sourcesMatch ? extractCites(sources) : [];
  const num = (id: string) => { let i = order.indexOf(id); if (i === -1) { order.push(id); i = order.length - 1; } return i + 1; };
  const before = sourcesMatch ? html.slice(0, sourcesMatch.index) : html;
  const after = sourcesMatch ? html.slice(sourcesMatch.index + sourcesMatch[0].length) : '';
  const anchor = /<a\b([^>]*)\bdata-cite\s*=\s*(["'])([^"']+)\2([^>]*)>([\s\S]*?)<\/a>/gi;
  const title = (id: string) => (Object.hasOwn(titles, id) ? titles[id] ?? id : id); // an id from the page: `constructor` is not a title (S-13)
  const body = before.replace(anchor, (_: string, pre: string, _q: string, id: string, post: string) => {
    const citationNumber = num(id);
    return `<a${pre}data-cite="${id}"${post} class="cite" href="#src-${escapeHtml(String(id))}" title="${escapeHtml(String(title(id)))}">[${citationNumber}]</a>`;
  });
  if (!sourcesMatch) return body;
  const srcBody = sources.replace(anchor, (_: string, pre: string, _q: string, id: string, post: string) => {
    const sourceNumber = num(id);
    const hrefOnly = /\bhref\s*=/.test(pre + post) ? '' : ` href="${escapeHtml(String(sourceHref(id)))}"`;
    return `<a${pre}data-cite="${id}"${post}${hrefOnly} id="src-${escapeHtml(String(id))}">[${sourceNumber}] ${escapeHtml(String(title(id)))}</a>`;
  });
  const [, opening, , , closing] = sourcesMatch;
  if (opening === undefined || closing === undefined) throw new Error('footnoteCitations: expected sources block tags');
  return body + opening + srcBody + closing + after;
}

const labCostHtml = (lab: LabSteps): string => `<p class="lab-cost">${escapeHtml(lab.cost)}</p>`;
// Spec 49 D3: what the server shows of a lab: its cost line and, under a closed <details> whose summary names the
// page's buttons in their order, the escaped paths of the scripts they run (up, verify when there is one, down).
// The server adds this at serve time, so the lint's closed-content rule, which reads the file, never sees it.
export const labStepsHtml = (lab: LabSteps): string => labCostHtml(lab) +
  `<details class="lab-scripts"><summary>What the Run${lab.verify ? ', Check my work' : ''} and Reset buttons run on this computer</summary>` +
  [lab.up, lab.verify, lab.down].filter((step: LabStep | undefined) => !!step).map((step: LabStep) => `<pre>${escapeHtml(step.script)}</pre>`).join('') + '</details>';

function copyCommand(id: string, label: string, command: string, expected: string, incomplete = false): string {
  return `<li data-step id="st-${id}">${escapeHtml(label)}<pre><code id="${id}" data-command${incomplete ? '="incomplete"' : ''} aria-describedby="e-${id}">${escapeHtml(command)}</code></pre><p id="e-${id}" data-expect="${id}">${escapeHtml(expected)}</p><label><input type="checkbox" data-completed> Completed</label></li>`;
}

function labCopyHtml(lab: Labs[string], task: boolean, format2 = false): string {
  if (format2) {
    return labCostHtml(lab) + "<p>Read the scripts before running them from the folder that holds index.html. Supply each blank before using its command.</p>" +
      '<ol>' + copyCommand('copy-permission', 'If a script is not executable, repair its permission.', 'chmod +x ____', 'No output. The named script is executable.', true) +
      (lab.env ?? []).map(name => copyCommand(`copy-env-${name.toLowerCase().replaceAll('_', '-')}`, `Set ${name} before starting.`, `export ${name}=____`, 'No output. The variable is set in this shell.', true)).join('') +
      (lab.checks ?? []).map((check, i) => copyCommand(`copy-prerequisite-${i + 1}`, check.message, `./${check.script}`, 'The prerequisite script exits successfully; otherwise resolve its reported prerequisite before starting.')).join('') +
      copyCommand('copy-start', 'Start the lab.', `./${lab.up.script}`, 'The start script exits successfully and the lab is available.') +
      (lab.shell ? copyCommand('copy-shell', 'Open a shell.', `./${lab.shell.script}`, 'The lab shell opens and shows its prompt.') : '') +
      (lab.verify ? copyCommand('copy-verify', 'Verify the work.', `./${lab.verify.script}`, 'The verifier reports the result of each check.') : '') +
      copyCommand('copy-stop', 'Stop the lab.', `./${lab.down.script}`, 'The shutdown script exits successfully and the lab is stopped.') +
      copyCommand('copy-reset', 'Reset the lab before starting again.', `./${lab.down.script}`, 'The shutdown script exits successfully. The lab can be started again with the Start command.') + '</ol>';
  }
  const command = (label: string, step: LabStep) => `<p>${escapeHtml(label)}</p><pre>./${escapeHtml(step.script)}</pre>`;
  return labCostHtml(lab) +
    "<p>The lab's scripts are in this copy, so read each one before running it from the folder that holds index.html.</p>" +
    '<p>If a script fails to start because it is not executable, use <code>chmod +x</code> on that script.</p>' +
    (lab.env?.length ? `<p>Before starting the lab, set these environment variables: ${lab.env.map((name) => `<code>${escapeHtml(name)}</code>`).join(', ')}.</p>` : '') +
    (lab.checks?.length ? '<p>Before you start</p>' + lab.checks.map((check) => command(check.message, check)).join('') : '') +
    command('Start', lab.up) + (lab.shell ? command('Open a shell', lab.shell) : '') +
    (!task && lab.verify ? command('Check your work', lab.verify) : '') + command('Stop', lab.down);
}

function withTaskCheck(html: string, lessonNumber: string, tools: string[] = []): string {
  const guidance = isFormat2(html) ? '<p>Read the scripts before running them from the folder that holds index.html. This copy includes its checker runtime. Shell checks save results in attempts; the page does not observe shell runs automatically.</p><ol>' +
    copyCommand('copy-task-reset', 'Reset this task.', `./reset ${Number(lessonNumber)}`, 'The task folder is reset to its starting state.') +
    copyCommand('copy-task-check', 'Check this task.', `./check ${Number(lessonNumber)}`, 'The checker prints ok for each result that holds, or FAIL with a diagnosis for a result that does not.') +
    tools.map((tool, i) => {
      const command = commandElements(html).find(element => element.text === `./${tool}` || element.text.startsWith(`./${tool} `));
      const result = command && lessonElements(html, 'data-expect').find(element => attrOf(element.attrs, 'data-expect') === command.id);
      return copyCommand(`copy-tool-${i + 1}`, `Use the ${tool} stand-in.`, command?.text ?? `./${tool} ____`, result ? decodeHtmlEntities(result.html.replace(/<[^>]*>/g, '')) : '', command?.incomplete ?? true);
    }).join('') + '</ol>' : `<p>This copy has no automatic check. <code>./check ${Number(lessonNumber)}</code> works only in the original course folder with the plugin. Use the hints and solution on this page to compare your result.</p>`;
  const task = parseBlocks(html).get('task');
  if (!task) return html.replace(/<\/body\s*>|$/i, (end) => guidance + end);
  const end = task.start + task.html.length;
  return html.slice(0, end) + guidance + html.slice(end);
}

export const LAB_OPEN_LINE: string = '<p class="lab-open">To run this lab from the page, open the lab address teach serve printed when it started.</p>';
// After the opening tag of the lab block parseBlocks returns, when labs/labs.json is valid and names its data-lab:
// the steps, then under --labs on a request without the lab cookie (`lab: 'open'`) the lab-open line. With the
// cookie (`lab: 'live'`) the opening tag gains data-lab-live, and data-lab-verify when the lab has one, which the
// widget's buttons need. A copy uses the manifest already read by export and shows commands for the reader.
function withLessonSteps(ws: string, page: string, html: string, mode: LabMode | undefined): string {
  const copy = typeof mode === 'object' && mode.mode === 'copy' ? mode : undefined;
  const task = copy && (lessonShape(html) === 'task' || (isFormat2(html) && lessonShape(html) === 'project' && lstatSync(join(ws, 'evidence', lessonNumberOf(page.split('/').at(-1) ?? ''), 'check.sh'), { throwIfNoEntry: false }))) ? lessonPage(page) : null;
  if (copy && task) {
    const lessonNumber = lessonNumberOf(task.id);
    copy.onTask(lessonNumber);
    html = withTaskCheck(html, lessonNumber, isFormat2(html) ? readTaskExport(ws, lessonNumber).tools : []);
  }
  const lessonBlock = lessonLab(html);
  if (!lessonBlock) return html;
  let labs: Labs | null;
  if (copy) labs = copy.manifest;
  else {
    if (!lessonBlock.id) return html;
    try { ({ labs } = readLabs(ws)); } catch { return html; }
  }
  const lab = labs && lessonBlock.id ? manifestLab(labs, lessonBlock.id) : undefined;
  copy?.onLab(lessonBlock, lab);
  if (!lab) return html;
  const live = mode === 'live' ? ` data-lab-live${lab.verify ? ' data-lab-verify' : ''}` : '';
  const steps = copy ? labCopyHtml(lab, task !== null, isFormat2(html)) : labStepsHtml(lab);
  return html.slice(0, lessonBlock.start - 1) + live + '>' + steps + (mode === 'open' ? LAB_OPEN_LINE : '') + html.slice(lessonBlock.start);
}

// The resolved file to serve for a URL path, or a status: 400 undecodable, 404 anything not allowlisted.
// `lab` selects teach serve --labs options or the lab steps for a copy.
export function serveFile(workspaceDir: string, urlPath: string, { titles, sourceHref, bytes = true, lab }: ServeOptions = {}): ServeResult {
  let decoded: string;
  try { decoded = decodeURIComponent(urlPath); } catch { return { status: HTTP.badRequest }; }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').some((seg: string) => seg.startsWith('.'))) return { status: HTTP.notFound };
  const target = join(workspaceDir, decoded);
  const glossary = target === join(workspaceDir, 'GLOSSARY.md');
  // Check the URL's own folder before following its links.
  const allowed = glossary || STATIC_DIRS.some((dir: string) => {
    const folder = join(workspaceDir, dir);
    return relative(folder, target) !== '' && isInside(folder, target, undefined, null) && isInsideWorkspaceFolder(workspaceDir, folder, target);
  });
  if (!allowed) return { status: HTTP.notFound };
  try {
    if (glossary && (!lstatSync(target).isFile() || !isInside(workspaceDir, target))) return { status: HTTP.notFound };
    if (!statSync(target).isFile()) return { status: HTTP.notFound };
    if (!bytes) return { status: HTTP.ok };
    const body = readFileSync(target);
    const isPage = /\.html$/i.test(target) && (decoded.startsWith('/lessons/') || decoded.startsWith('/reference/'));
    const text = isPage && decoded.startsWith('/lessons/') ? withLessonSteps(workspaceDir, target, body.toString('utf8'), lab) : isPage ? body.toString('utf8') : null;
    let out = text !== null ? footnoteCitations(text, titles ?? {}, sourceHref) : body;
    if (/\.html$/i.test(target)) {
      out = withNav(out.toString('utf8'));
    }
    return { status: HTTP.ok, body: out, type: CONTENT_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream' };
  } catch {
    return { status: HTTP.notFound };
  }
}

// The file `teach serve` returns for the URL of an <img> src on a page in fromDir, and under lessons/, reference/ or assets/
// (serveFile decodes, refuses a dot segment and a non-file): its workspace-relative path, ok, and the bytes (body null when
// there is no such file; with bytes false the file is only stat-ed and body is undefined).
export function imageTarget(ws: string, fromDir: string, src: string, { bytes = true, dirs = ['lessons', 'reference', 'assets'] }: ImageOptions = {}): ImageResult {
  const path = src.replace(/[?#].*/s, '');
  if (path.includes('\\')) return { path, ok: false, body: null };
  const raw = relative(ws, src.startsWith('/') ? join(ws, path) : resolve(fromDir, path)).split(sep).join('/');
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return { path: '', ok: false, body: null }; }
  const served: ServeResult = !decoded.startsWith('..') && dirs.includes(decoded.replace(/\/.*/s, '')) ? serveFile(ws, `/${raw}`, { bytes }) : { status: HTTP.notFound };
  return served.status === HTTP.ok ? { path: decoded, ok: true, body: served.body } : { path: decoded, ok: false, body: null };
}
