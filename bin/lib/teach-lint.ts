// research-teach lint and path: the findings for a workspace of short lessons, its records and its PATH.md.
import { compareText } from './ordering.ts';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseFrontmatter } from './frontmatter.ts';
import { matchRows, topicExpander } from './manifest.ts';
import type { buildManifest } from './manifest.ts';
import { isInside } from './containment.ts';
import { traverse } from './graph.ts';
import { LESSON_ID_RE, RECORD_ID_RE, readPath, attrNames, attrOf, openingTags, isProject, isReviewLesson, uniq, lessonIdOf } from './lesson-format.ts';
import { ASSET_DIR, imageTarget } from './serve-file.ts';
import { findSecrets, lineOf, secretSafe } from './secrets.ts';
import { DECIMAL_RADIX, HEX_RADIX, MIB } from './units.ts';
import { codeCitations, codeStateReader } from './code-citations.ts';
import { listedPages, LONG_LESSONS_NOTICE, readMissionList, refusedPath, retiredLessonFolders, validateEntry, WORKSPACE_READS } from './teach.ts';
import { sha256Hex } from './hash.ts';
import { builtPages, courseFindings, pageNumber } from './short-course.ts';
import { bodyText } from './stored-body.ts';
import { lintShortFolder, SHORT_DIR } from './short-lesson.ts';
import type { StoredTexts } from './short-lesson.ts';
import { learnerChecks, learnerParts } from './short-advice.ts';
import type { ReadLedger } from './gate-ledger.ts';
import { ledgerReader, ledgerRoot, ledgerRows } from './gate-ledger.ts';
import { teachGate } from './teach-gate.ts';
import { readEntry, TYPE_FOLDER } from './fsutil.ts';
import { normalizeUrlSafe } from './ids.ts';

const SHORT_COMMIT = 12;

export type Finding = { code: string; file: string; message: string; warning: boolean; ledgerError?: boolean };

type PathLine = NonNullable<ReturnType<typeof readPath>>[number];
type LabConfig = { docs: readonly string[]; uses: readonly string[]; bypass: readonly string[] };
type LintContext = {
  entries: ReturnType<typeof buildManifest>['entries'];
  teachSchema: Parameters<typeof validateEntry>[1];
  vaultPath?: string | null | undefined;
  ledger?: ReadLedger;
  lab?: LabConfig | undefined;
};
type MissionFloor = { knownTerms: Set<string> | null; newTerms: Set<string> | null };
type PathProposal = { after: number; term: string; by: PathLine };
type PathEdgeGroup = { line: PathLine; proposals: PathProposal[] };
type CandidateEntry = {
  id: string;
  topics: readonly unknown[];
  type?: unknown;
  title?: unknown;
  summary?: unknown;
  status?: unknown;
};
type CandidateOptions = {
  lines: readonly PathLine[];
  floor: MissionFloor;
  cites: readonly string[];
  manifest: Omit<Parameters<typeof traverse>[0], 'entries'> & { entries: readonly CandidateEntry[] };
  topics: readonly string[];
  aliases?: Readonly<Record<string, unknown>>;
  readBody?: (id: string) => unknown;
};
type CandidateHit = { id: string; type: unknown; title: unknown; queries: string[] };
type CandidateReason = 'uncited' | 'linked';
type Candidate = CandidateHit & { reasons: CandidateReason[] };
type Candidates = {
  poolTopics: [unknown, number][];
  pool: number;
  cited: string[];
  groups: { line: PathLine; candidates: Candidate[] }[];
  noLine: Candidate[];
  uncovered: { term: string; hits: CandidateHit[] }[];
};
type QueryHit = { q: string; body: boolean };
const PROJECT_PREREQUISITES_MIN = 2;
const CANDIDATE_LINK_DEPTH = 2;
const TOOL_TERM_RANK = 2;

const listDir = (dir: string, ext: string) => (existsSync(dir) ? readdirSync(dir).filter((fileName: string) => fileName.endsWith(ext)).sort() : []);

// --- Scripts that are not the plugin's ---
// A script in a page runs where the learner opens the page, so each one that is not the plugin's shipped file is named.
const SHIPPED_TEACH_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'research-teach');
// The type values a browser runs: none, module, importmap and the JavaScript MIME types of the HTML standard.
const SCRIPT_TYPES = new Set(['', 'module', 'importmap', 'application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2', 'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5',
  'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript']);
const ADDRESS_ATTRS = ['href', 'src', 'action', 'formaction', 'xlink:href', 'data'];
const MAX_CODE_POINT = 0x10ffff;
// A browser decodes character references and drops controls and spaces before it reads the scheme.
const scriptAddress = (value: string): boolean => /^javascript:/i.test(value
  .replace(/&#x([0-9a-f]+);?/gi, (_reference: string, hex: string) => String.fromCodePoint(Math.min(Number.parseInt(hex, HEX_RADIX), MAX_CODE_POINT)))
  .replace(/&#(\d+);?/g, (_reference: string, digits: string) => String.fromCodePoint(Math.min(Number.parseInt(digits, DECIMAL_RADIX), MAX_CODE_POINT)))
  .replace(/&(?:Tab|NewLine);/g, '').replace(/&colon;/g, ':')
  .replace(/[\p{Cc} ]/gu, ''));
const OWN_SCRIPT_TAIL = '; read it before you show this page';
const OTHER_ADDRESS_RE = /^[a-z][a-z0-9+.-]*:|^\/\//i;

function isShippedScript(ws: string, page: string, src: string): boolean {
  const target = imageTarget(ws, dirname(page), src, { bytes: false, dirs: [ASSET_DIR] });
  // A path that leaves the workspace, as written or through a link, is named whatever is there.
  if (relative(ws, resolve(ws, target.path)).startsWith('..') || !isInside(ws, join(ws, target.path))) return false;
  // A file the workspace does not hold is not served, so it cannot run.
  if (!existsSync(join(ws, target.path))) return true;
  if (!target.ok) return false;
  try { return readFileSync(join(ws, target.path)).equals(readFileSync(join(SHIPPED_TEACH_DIR, target.path))); } catch { return false; }
}

function ownScriptFindings(html: string, ws: string, page: string, add: (code: string, message: string) => void) {
  const handlers: string[] = [];
  const addresses: string[] = [];
  // One line for each different message, so a page that repeats a script does not repeat the work or the line.
  const said = new Set<string>();
  const warn = (message: string) => {
    if (said.has(message)) return false;
    said.add(message);
    add('WARN_LESSON_OWN_SCRIPT', message + OWN_SCRIPT_TAIL);
    return true;
  };
  const checked = new Map<string, boolean>();
  for (const { name, attrs, complete } of openingTags(html)) {
    if (!complete) continue;
    const names = attrNames(attrs);
    for (const attr of names) if (/^on[a-z]+$/.test(attr)) handlers.push(`${attr} on <${name}>`);
    for (const attr of ADDRESS_ATTRS) if (names.includes(attr) && scriptAddress(attrOf(attrs, attr) ?? '')) addresses.push(`${attr} on <${name}>`);
    if (name === 'base') warn('a <base> element, which changes where the page loads its scripts from');
    if (name === 'iframe' && names.includes('srcdoc')) warn('an <iframe> with srcdoc, whose markup can hold a script');
    if (name !== 'script' || !SCRIPT_TYPES.has((attrOf(attrs, 'type') ?? '').trim().toLowerCase())) continue;
    // The file a script names, without the query or fragment a page can vary to repeat one file.
    const src = (attrOf(attrs, 'src') ?? attrOf(attrs, 'href') ?? attrOf(attrs, 'xlink:href'))?.trim().replace(/[?#].*/s, '');
    if (!src) warn('an inline script');
    else if (OTHER_ADDRESS_RE.test(src)) warn(`script ${src} is loaded from another address`);
    else {
      // One look for each file, however a page spells its path.
      const file = imageTarget(ws, dirname(page), src, { bytes: false, dirs: [ASSET_DIR] }).path;
      if (checked.has(file)) continue;
      checked.set(file, isShippedScript(ws, page, src));
      if (checked.get(file) === false) warn(`script ${src} is not the plugin's shipped copy`);
    }
  }
  if (handlers.length) warn(`${handlers.length} event-handler attribute(s), the first ${handlers[0]}`);
  if (addresses.length) warn(`${addresses.length} javascript: address(es), the first ${addresses[0]}`);
}

// --- Floor and path ---
// The mission's Floor: terms they can define, terms they named as new.
export function missionFloor(workspaceDir: string): MissionFloor {
  return {
    knownTerms: readMissionList(workspaceDir, /^#{1,6}\s+known terms\b/i),
    newTerms: readMissionList(workspaceDir, /^#{1,6}\s+new to me\b/i),
  };
}

const blankQuotes = (line: string) => line.replace(/"[^"]*"|'[^']*'/g, '""');
// With the binding's `lab` block, each `.sh` under evidence/ is on the repo's lab when a non-comment, non-echo line holds a
// `uses` string (raw line, since a library is sourced through a quoted path); else the first non-comment line holding a
// `bypass` string (quoted strings read as empty) is one advisory finding, unless evidence/NNNN/PLAN.md has an
// `own environment: <reason>` line. Reads each line as written: a quoted `bypass` string is blanked, an unquoted $(...)
// and a heredoc body are read as lines, and a called script counts only when it is itself a .sh there.
function lintLab(ws: string, lab: LabConfig): Finding[] {
  const findings: Finding[] = [];
  const dir = 'evidence';
  if (existsSync(join(ws, dir))) {
    for (const rel of readdirSync(join(ws, dir), { recursive: true, encoding: 'utf8' }).filter((relPath: string) => relPath.endsWith('.sh') && statSync(join(ws, dir, relPath), { throwIfNoEntry: false })?.isFile()).sort()) {
      const file = `${dir}/${rel.split(/[\\/]/).join('/')}`;
      const lines = readFileSync(join(ws, file), 'utf8').split(/\r?\n/).map((rawLine: string, i: number): [number, string] => [i + 1, rawLine]).filter(([, numberedLine]: [number, string]) => numberedLine.trim() && !numberedLine.trim().startsWith('#'));
      if (lines.some(([, scriptLine]: [number, string]) => !/^\s*echo\b/.test(scriptLine) && lab.uses.some((use: string) => scriptLine.includes(use)))) continue;
      const hit = lines.flatMap(([lineNumber, bypassLine]: [number, string]) => lab.bypass.filter((marker: string) => blankQuotes(bypassLine).includes(marker)).map((marker: string): [number, string] => [lineNumber, marker]))[0];
      if (!hit) continue;
      const lessonNumber = file.match(/^evidence\/(\d{4})\//)?.[1];
      const plan = lessonNumber && join(ws, 'evidence', lessonNumber, 'PLAN.md');
      if (plan && existsSync(plan) && /^own environment:[ \t]*\S/m.test(readFileSync(plan, 'utf8'))) continue;
      findings.push({ code: 'WARN_LAB_BYPASSED', file, message: `line ${hit[0]}: ${hit[1]}; the binding's lab is ${lab.docs[0]}`, warning: true });
    }
  }
  return findings;
}

function workspaceLink(ws: string, file: string): Finding | null {
  const message = refusedPath(ws, file);
  return message === null ? null : { code: 'WORKSPACE_LINK', file, message, warning: false };
}

// The vault lint's store codes, over learning-records/.
export function lintStore(workspaceDir: string, ctx: Pick<LintContext, 'teachSchema'>): Finding[] {
  const ws = workspaceDir;
  const { teachSchema } = ctx;
  const findings: Finding[] = [];
  const folder = 'learning-records';
  const refusedFolder = workspaceLink(ws, folder);
  if (refusedFolder) return [refusedFolder];
  // A page moved to parked/ still resolves: the records that name it keep their history.
  const target = { superseded_by: (id: string) => RECORD_ID_RE.test(id) && existsSync(join(ws, folder, `${id}.md`)),
    lesson: (id: string) => LESSON_ID_RE.test(id) && ['parked', SHORT_DIR].some(place => existsSync(join(ws, place, `${id}.html`))) };
  for (const name of listDir(join(ws, folder), '.md')) {
    const file = `${folder}/${name}`;
    const add = (code: string, message: string) => findings.push({ code, file, message, warning: code.startsWith('WARN_') });
    const refusedRecord = workspaceLink(ws, file);
    if (refusedRecord) {
      findings.push(refusedRecord);
      continue;
    }
    const raw = readFileSync(join(ws, folder, name), 'utf8');
    if (!/^\uFEFF?---/.test(raw)) {
      add('WARN_RECORD_FRONTMATTER_MISSING', 'no frontmatter; run teach lint --fix');
      continue;
    }
    let data;
    try { ({ data } = parseFrontmatter(raw)); } catch (caught) {
      if (!(caught instanceof Error)) throw new Error('lintStore: expected a frontmatter parse error');
      add('PARSE', caught.message);
      continue;
    }
    for (const { code, message } of validateEntry(data, teachSchema)) {
      if (code === undefined) throw new Error('lintStore: expected a validation finding code');
      add(code, message);
    }
    const folders = teachSchema.taxonomy.type_folder;
    const typeKey = String(data.type);
    const want = Object.hasOwn(folders, typeKey) ? folders[typeKey] : undefined; // own key only (S-13)
    if (data.type && want !== folder) add('TYPE_FOLDER', `type ${data.type} in folder ${folder}`);
    for (const [refField, resolves] of Object.entries(target)) {
      const val = data[refField];
      if (val === undefined || val === null || val === '') continue;
      for (const ref of Array.isArray(val) ? val : [val]) {
        if (!resolves(String(ref))) add('DANGLING_REF', `${refField} -> missing id ${ref}`);
      }
    }
    if (data.type === 'learning-record') {
      if (data.status === 'superseded' && !data.superseded_by) add('SUPERSEDE', 'superseded without superseded_by');
      if (data.status === 'active' && data.superseded_by) add('SUPERSEDE', 'superseded_by on an active record');
    }
  }
  return findings;
}

// Over PATH.md: a line is taken when short/ has a page with its number, whether or not that page has passed its checks.
// `fringe`: every untaken line whose after: values are all `floor` or a taken line's number, file order (the first is the
// default). `inner`: every taken line whose page is not a review and that no other such line names in after:, most recently
// built first. A `Project:` line counts as a review here, so a built project keeps the lines it names inner.
export function pathFringe(workspace: string, lines: readonly PathLine[]): { fringe: PathLine[]; inner: PathLine[]; complete: boolean } {
  const pages = new Map(builtPages(workspace).map((page: string) => [pageNumber(page), lessonIdOf(page)]));
  const built = new Map(lines.flatMap((line): [PathLine, string][] => {
    const id = pages.get(line.n);
    return id ? [[line, id]] : [];
  }));
  const taken = new Set([...built.keys()].map(({ n }) => String(n)));
  const fringe = lines.filter((line) => !built.has(line) && line.after.every((prerequisite) => prerequisite === 'floor' || taken.has(prerequisite)));
  const items = [...built].filter(([line, id]) => !isReviewLesson(id) && !isProject(line));
  const needed = new Set(items.flatMap(([line]) => line.after));
  const inner = items.filter(([line]) => !needed.has(String(line.n))).sort(([, left], [, right]) => (left < right ? 1 : -1)).map(([line]) => line);
  return { fringe, inner, complete: built.size === lines.length };
}

// Spec 17 D2. PATH_AFTER_FORWARD per after: value naming a missing, later or own line (a prerequisite has a
// smaller number); PATH_AFTER_CYCLE once per loop, written from its smallest line. Both are violations.
// Spec 22 D3: PATH_PROJECT_AFTER when a `Project:` line's after: names fewer than two lines.
export function lintPath(lines: readonly Pick<PathLine, 'n' | 'title' | 'after'>[]): Finding[] {
  const findings: Finding[] = [];
  const add = (code: string, message: string) => findings.push({ code, file: 'PATH.md', message, warning: false });
  const byN = new Map(lines.map((pathLine: Pick<PathLine, 'n' | 'title' | 'after'>) => [String(pathLine.n), pathLine]));
  for (const pathLine of lines) {
    const named = pathLine.after.filter((prerequisite: string) => prerequisite !== 'floor').length;
    if (isProject(pathLine) && named < PROJECT_PREREQUISITES_MIN) add('PATH_PROJECT_AFTER', `line ${pathLine.n} is a Project: line whose after: names ${named} line(s); a project integrates at least two`);
    for (const prerequisite of pathLine.after) {
      if (prerequisite === 'floor') continue;
      if (!byN.has(prerequisite)) add('PATH_AFTER_FORWARD', `line ${pathLine.n} after: ${prerequisite} names no line`);
      else if (Number(prerequisite) === pathLine.n) add('PATH_AFTER_FORWARD', `line ${pathLine.n} after: ${prerequisite} names itself`);
      else if (Number(prerequisite) > pathLine.n) add('PATH_AFTER_FORWARD', `line ${pathLine.n} after: ${prerequisite} names a later line`);
    }
  }
  const state = new Map<number, 'gray' | 'black'>(); // 'gray' on the stack, 'black' done; a gray hit is one simple cycle
  const walk = (lineNumber: number, stack: number[]): void => {
    if (state.get(lineNumber) === 'black') return;
    if (state.get(lineNumber) === 'gray') {
      const loop = stack.slice(stack.indexOf(lineNumber));
      const cycleStart = loop.indexOf(Math.min(...loop));
      const rot = [...loop.slice(cycleStart), ...loop.slice(0, cycleStart)];
      add('PATH_AFTER_CYCLE', `lines ${[...rot, rot[0]].join(' -> ')} form an after: cycle`);
      return;
    }
    state.set(lineNumber, 'gray');
    const line = byN.get(String(lineNumber));
    if (!line) throw new Error('lintPath: expected a path line for the number being visited');
    for (const prerequisite of line.after) if (byN.has(prerequisite)) walk(Number(prerequisite), [...stack, lineNumber]);
    state.set(lineNumber, 'black');
  };
  for (const pathLine of lines) walk(pathLine.n, []);
  return findings;
}

// One proposal per (line, introducer line, term) when a line's title names a term or tool that an earlier line introduces
// and the line's after: does not reach. No proposals for a `Project:` line; it uses every term it integrates.
export function pathEdges(lines: readonly PathLine[]): PathEdgeGroup[] {
  const byN = new Map(lines.map((pathLine: PathLine) => [String(pathLine.n), pathLine]));
  const introducer = new Map<string, PathLine>();
  for (const sourceLine of lines) for (const introducedTerm of [...sourceLine.terms, ...(sourceLine.tool ? [sourceLine.tool] : [])]) {
    const previous = introducer.get(introducedTerm);
    if (!previous || previous.n > sourceLine.n) introducer.set(introducedTerm, sourceLine);
  }
  const reach = (line: PathLine) => {
    const seen = new Set<string>();
    const stack = [...line.after];
    while (stack.length) {
      const prerequisite = stack.pop();
      if (prerequisite === undefined || seen.has(prerequisite)) continue;
      const next = byN.get(prerequisite);
      if (!next) continue;
      seen.add(prerequisite);
      stack.push(...next.after);
    }
    return seen;
  };
  const out = [];
  for (const line of lines) {
    if (isProject(line)) continue;
    const reachable = reach(line);
    const slug = topicSlug(line.title);
    const proposals: PathProposal[] = [];
    for (const term of introducer.keys()) {
      if (!slug.includes(topicSlug(term))) continue;
      const introducingLine = introducer.get(term);
      if (!introducingLine || introducingLine.n >= line.n || reachable.has(String(introducingLine.n)) || proposals.some((proposal: PathProposal) => proposal.term === term)) continue;
      proposals.push({ after: introducingLine.n, term, by: introducingLine });
    }
    if (proposals.length) out.push({ line: line, proposals: proposals.sort((left: PathProposal, right: PathProposal) => left.after - right.after || (left.term < right.term ? -1 : left.term > right.term ? 1 : 0)) });
  }
  return out;
}

// One advisory per `New to me` term that no line plans to introduce.
export function lintPathTerms(lines: readonly Pick<PathLine, 'terms'>[], newTerms: Iterable<string>): Finding[] {
  const planned = new Set(lines.flatMap((line: Pick<PathLine, 'terms'>) => line.terms));
  return [...newTerms].filter((term: string) => !planned.has(term)).map((term: string) => ({
    code: 'WARN_PATH_TERM_UNPLANNED', file: 'PATH.md', warning: true,
    message: `New to me term "${term}" is on no line's terms: (PATH-FORMAT: every New to me term appears on a line); teach path candidates lists the vault's entries for it`,
  }));
}

// Spec 20 D2-D3: `teach path candidates`, pure over readPath's lines, missionFloor's sets, the cited ids,
// the manifest, the topic list and the taxonomy's topic_aliases; `readBody(id)` returns an entry's body
// (pool entries only are read). Candidates come from the vault's own filters (matchRows) and traverse.
export const topicSlug = (topic: unknown): string => String(topic).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
export function pathCandidates({ lines, floor, cites, manifest, topics, aliases = {}, readBody = () => '' }: CandidateOptions): Candidates {
  const expand = topicExpander(aliases);
  const rows = manifest.entries.filter((row: CandidateEntry) => row.status !== 'superseded');
  // Topic and text filters do not need domain.
  const searchable = (entries: readonly CandidateEntry[]) => entries.map((row: CandidateEntry) => ({
    row, domain: [], topics: row.topics, title: row.title, summary: row.summary,
  }));
  const vocab = new Map<unknown, number>();
  for (const row of rows) for (const topic of row.topics.map(expand)) vocab.set(topic, (vocab.get(topic) ?? 0) + 1);
  const missionTerms = uniq([...(floor.knownTerms ?? []), ...(floor.newTerms ?? [])]);
  const terms = uniq([...missionTerms, ...lines.flatMap((pathLine: PathLine) => [...pathLine.terms, ...(pathLine.tool ? [pathLine.tool] : [])])]);
  // Pool topics: the given ones, plus a term's slug (or its plural) when the vocabulary has it.
  const poolTopics = uniq([...topics.map(expand), ...terms.map(topicSlug).flatMap((termSlug: string) => [termSlug, `${termSlug}s`]).filter((topic: string) => vocab.has(topic))]);
  const pool = new Map<string, { row: CandidateEntry; topics: unknown[] }>(); // id -> { row, topics }
  const searchRows = searchable(rows);
  for (const topic of poolTopics) for (const { row: matchedEntry } of matchRows(searchRows, { topic: topic }, aliases)) {
    let entry = pool.get(matchedEntry.id);
    if (!entry) pool.set(matchedEntry.id, entry = { row: matchedEntry, topics: [] });
    entry.topics.push(topic);
  }
  const cited = new Set(cites);
  const poolRows = [...pool.values()].map(({ row }) => row).filter(({ id }) => !cited.has(id));
  const searchPool = searchable(poolRows);
  // Term hits: term -> Map(id -> queries), each query in the CLI's own words so the author can rerun it.
  const query = (id: string, flag: '--text' | '--body', needle: string) => {
    const entry = pool.get(id);
    if (!entry) throw new Error('pathCandidates: expected the row of a candidate');
    return `search --topic ${entry.topics[0]} ${flag} "${needle}"`;
  };
  const hits = new Map<string, Map<string, QueryHit[]>>(); // term -> Map(id -> [{ q, body }])
  for (const term of terms) {
    const termHits = new Map<string, QueryHit[]>();
    const add = (id: string, queryText: string, body: boolean) => {
      let queries = termHits.get(id);
      if (!queries) termHits.set(id, queries = []);
      queries.push({ q: queryText, body });
    };
    for (const { row: matchedEntry } of matchRows(searchPool, { text: term }, aliases)) add(matchedEntry.id, query(matchedEntry.id, '--text', term), false);
    const termSlug = topicSlug(term);
    if (termSlug !== term) for (const { row: matchedEntry } of matchRows(searchPool, { text: termSlug }, aliases)) add(matchedEntry.id, query(matchedEntry.id, '--text', termSlug), false);
    for (const poolRow of poolRows) if (String(readBody(poolRow.id)).toLowerCase().includes(term)) add(poolRow.id, query(poolRow.id, '--body', term), true);
    hits.set(term, termHits);
  }
  const cands = new Map<string, { row: CandidateEntry; reasons: CandidateReason[]; queries: string[] }>(); // id -> { row, reasons, queries }
  const cand = (row: CandidateEntry) => {
    let storedCandidate = cands.get(row.id);
    if (!storedCandidate) cands.set(row.id, storedCandidate = { row, reasons: [], queries: [] });
    return storedCandidate;
  };
  for (const { row, topics: ts } of pool.values()) {
    if (cited.has(row.id)) continue;
    const uncitedCandidate = cand(row);
    uncitedCandidate.reasons.push('uncited');
    uncitedCandidate.queries.push(...ts.map((topic: unknown) => `search --topic ${topic}`));
  }
  const byId = new Map(rows.map((row: CandidateEntry) => [row.id, row]));
  for (const citedId of cites) {
    for (const reachedNode of traverse(manifest, citedId, { depth: CANDIDATE_LINK_DEPTH, direction: 'both' }).nodes) {
      const linkedEntry = byId.get(reachedNode.id);
      if (!linkedEntry || reachedNode.distance === 0 || cited.has(reachedNode.id) || (linkedEntry.type !== 'note' && linkedEntry.type !== 'synthesis')) continue;
      const linkedCandidate = cand(linkedEntry);
      linkedCandidate.reasons.push('linked');
      linkedCandidate.queries.push(`related ${citedId} --depth ${CANDIDATE_LINK_DEPTH}`);
    }
  }
  // Grouping: a candidate follows the line one of whose terms it is a --text hit for (title, topics and
  // summary; body hits are evidence, not grouping), the line's terms: before a mission term in its title
  // before its tool: (the tool is often the product's name), the highest-numbered line among equals.
  const lineTerms = (pathLine: PathLine): [number, string][] => {
    const ranked: [number, string[]][] = [[0, pathLine.terms], [1, missionTerms.filter((missionTerm: string) => topicSlug(pathLine.title).includes(topicSlug(missionTerm)))], [TOOL_TERM_RANK, pathLine.tool ? [pathLine.tool] : []]];
    return ranked.flatMap(([rank, ts]: [number, string[]]) => ts.map((rankedTerm: string): [number, string] => [rank, rankedTerm]));
  };
  const groups = new Map<number, Candidate[]>(lines.map((pathLine: PathLine) => [pathLine.n, []]));
  const noLine = [];
  for (const candidate of [...cands.values()].sort((left: { row: CandidateEntry }, right: { row: CandidateEntry }) => compareText(left.row.id, right.row.id))) {
    let best: { line: PathLine; rank: number; qs: string[] } | null = null;
    for (const pathLine of lines) {
      for (const [rank, rankedTerm] of lineTerms(pathLine)) {
        const qs = (hits.get(rankedTerm)?.get(candidate.row.id) ?? []).filter((hit: QueryHit) => !hit.body).map((hit: QueryHit) => hit.q);
        if (qs.length && (!best || rank < best.rank || (rank === best.rank && pathLine.n > best.line.n))) best = { line: pathLine, rank, qs };
      }
    }
    const out = { id: candidate.row.id, type: candidate.row.type, title: candidate.row.title ?? candidate.row.id, reasons: uniq(candidate.reasons), queries: uniq([...candidate.queries, ...(best?.qs ?? [])]) };
    if (best) {
      const candidates = groups.get(best.line.n);
      if (!candidates) throw new Error('pathCandidates: expected a group for the best line');
      candidates.push(out);
    } else noLine.push(out);
  }
  // Uncovered mission terms: every New to me term, and a Known term only when the pool holds an entry for it
  // (the Floor needs no lesson; an entry on a known term that no line teaches is still worth a look).
  const covered = (term: string) => lines.some((pathLine: PathLine) => pathLine.terms.includes(term) || pathLine.tool === term || topicSlug(pathLine.title).includes(topicSlug(term)));
  const known = new Set(floor.knownTerms ?? []);
  const uncovered = missionTerms.filter((term: string) => !covered(term) && (!known.has(term) || hits.get(term)?.size)).map((uncoveredTerm: string) => ({
    term: uncoveredTerm, hits: [...(hits.get(uncoveredTerm) ?? [])].sort(([leftId]: [string, QueryHit[]], [rightId]: [string, QueryHit[]]) => compareText(leftId, rightId)).map(([id, hs]: [string, QueryHit[]]) => {
      const entry = pool.get(id);
      if (!entry) throw new Error('pathCandidates: expected the term hit in the pool');
      const hitEntry = entry.row;
      return { id, type: hitEntry.type, title: hitEntry.title ?? id, queries: uniq(hs.map((hit: QueryHit) => hit.q)) };
    }),
  }));
  return {
    poolTopics: poolTopics.map((topic: unknown) => [topic, vocab.get(topic) ?? 0]), pool: pool.size, cited: [...cited],
    groups: lines.flatMap((pathLine: PathLine) => {
      const candidates = groups.get(pathLine.n);
      if (!candidates) throw new Error('pathCandidates: expected a group for each path line');
      return candidates.length ? [{ line: pathLine, candidates }] : [];
    }), noLine, uncovered,
  };
}

export const COURSE_SECRET_PLACES = {
  dirs: [ASSET_DIR, SHORT_DIR, 'evidence', 'learning-records'],
  files: ['MISSION.md', 'GLOSSARY.md', 'NOTES.md', 'GATE-LOG.md', 'PATH.md', 'README.md'],
};
const COURSE_SECRET_MAX_MIB = 8;
const COURSE_SECRET_MAX = COURSE_SECRET_MAX_MIB * MIB;
const overSecretCap = (size = 0): boolean => size > COURSE_SECRET_MAX;

function courseSecretFiles(ws: string, unreadable: (path: string) => void): Map<string, number> {
  const files = new Map<string, number>();
  function visit(path: string, descend: boolean, fileAllowed: boolean) {
    try {
      const st = lstatSync(join(ws, path), { throwIfNoEntry: false });
      if (fileAllowed && st?.isFile()) files.set(path, st.size);
      if (!descend || !st?.isDirectory()) return;
      for (const name of readdirSync(join(ws, path))) if (!name.startsWith('.')) visit(path + '/' + name, true, true);
    } catch { unreadable(path); }
  }
  for (const dir of COURSE_SECRET_PLACES.dirs) visit(dir, true, false);
  for (const file of COURSE_SECRET_PLACES.files) visit(file, false, true);
  return files;
}

// The stored texts a short page's advice is checked against. An entry that cannot be read holds nothing.
export function storedTexts(workspaceDir: string, { entries, vaultPath, ledger = ledgerReader() }: Pick<LintContext, 'entries' | 'vaultPath' | 'ledger'>) {
  const texts = (folder: string, ids: readonly string[], captures?: Map<string, unknown>) => ids.flatMap((id: string) => {
    if (!vaultPath) return [];
    try {
      const { body, data } = readEntry(join(vaultPath, folder, `${id}.md`));
      captures?.set(id, (data.verifications || []).find((item) => item.method === 'captured')?.date);
      return [{ id, text: folder === TYPE_FOLDER.source ? bodyText(body) : body.replace(/^\s*# .*/, '') }];
    } catch { return []; }
  });
  const idsOf = (type: string, holds: (entry: LintContext['entries'][number]) => boolean): string[] => entries.filter((entry) => entry.type === type && entry.status === 'active' && holds(entry)).map(({ id }) => id);
  // Resolve only local file names. Never open the target of a stored URL.
  const namesMission = (file: string) => {
    const real = realpathSync.native(file);
    const known = [file, real].flatMap((path) => [`file://${path}`, pathToFileURL(path).href]).map(normalizeUrlSafe);
    return (address: unknown) => {
      if (typeof address !== 'string' || !address.startsWith('file:///')) return false;
      try {
        if (realpathSync.native(fileURLToPath(address)) === real) return true;
      } catch { /* A broken link or unescaped percent still gets the original comparison. */ }
      return known.includes(address);
    };
  };
  const typeOf = new Map(entries.map(({ id, type }) => [id, type]));
  const folders = new Map(Object.entries(TYPE_FOLDER));
  const stateOf = codeStateReader(workspaceDir);
  return {
    code: (source, cites) => {
      const named = cites.flatMap((id) => {
        const type = typeOf.get(id);
        const folder = typeof type === 'string' ? folders.get(type) : undefined;
        return folder === undefined ? [] : texts(folder, [id]).map(({ text }) => ({ text, where: ` (in ${id})` }));
      });
      const changed = new Set<string>();
      const unchecked = new Set<string>();
      for (const { where, text } of [{ where: '', text: source }, ...named]) {
        for (const citation of codeCitations(text)) {
          const found = stateOf(citation);
          if (found.state === 'same') continue;
          const place = `${citation.path}:${citation.first}-${citation.last}@${citation.commit.slice(0, SHORT_COMMIT)}${where}`;
          if (found.state === 'unavailable') unchecked.add(place);
          else {
            const reason = found.state === 'moved' ? `the lines now stand at ${found.first}-${found.last}`
              : found.state === 'changed' ? 'the lines have changed since that commit' : 'the last commit has no such file';
            changed.add(`${place}: ${reason}`);
          }
        }
      }
      const warnings = Array.from(changed, (message) => ({ code: 'WARN_LESSON_CODE_CHANGED', message }));
      const [first] = unchecked;
      if (first !== undefined) warnings.push({ code: 'WARN_LESSON_CODE_UNCHECKED',
        message: `${unchecked.size} code citation(s) could not be compared in the repository of this workspace, the first ${first}` });
      return warnings;
    },
    experiments: (cites) => texts(TYPE_FOLDER.experiment, idsOf('experiment', ({ id }) => cites.includes(id))).map(({ text }) => text),
    learner: (missionFile: string) => {
      const matches = namesMission(missionFile);
      const statementIds = idsOf('source', ({ source_url: address }) => matches(address));
      const captures = new Map<string, unknown>(statementIds.map((id) => [id, undefined]));
      const statements = texts(TYPE_FOLDER.source, statementIds, captures);
      const mission = readFileSync(missionFile, 'utf8');
      const root = vaultPath ? ledgerRoot(missionFile, vaultPath, { workspaceDir: dirname(missionFile) }) : null;
      const file = root ? teachGate.ledgerKey(root, missionFile) : null;
      const sha256 = sha256Hex(learnerParts(mission));
      const event = 'learner-confirmed';
      let confirmed = false;
      let ledgerCause: Error | undefined;
      try {
        confirmed = root !== null && ledgerRows(root, ledger).some((row) => row.event === event && row.file === file && row.sha256 === sha256);
      } catch (error) {
        ledgerCause = error instanceof Error ? error : new Error('cannot read the mission ledger');
      }
      return { captures, checks: learnerChecks(mission, statements, statementIds.length, confirmed),
        ledgerError: ledgerCause !== undefined, ledgerCause, root, row: { event, file, sha256 } };
    },
  } satisfies StoredTexts;
}

export function lintWorkspace(workspaceDir: string, ctx: LintContext): Finding[] {
  const findings: Finding[] = retiredLessonFolders(workspaceDir).map((folder) => ({
    code: 'WARN_LONG_LESSONS', file: `${folder}/`, message: LONG_LESSONS_NOTICE, warning: true,
  }));
  const unreadable = (file: string) => findings.push({
    code: 'WARN_SECRET_FILE_UNREADABLE', file, message: 'cannot be read by the secret check', warning: true,
  });
  const ledger = ctx.ledger ?? ledgerReader();
  findings.push(...lintShortFolder(workspaceDir, listedPages(workspaceDir, join(workspaceDir, SHORT_DIR), (file) => file.endsWith('.html')), storedTexts(workspaceDir, { ...ctx, ledger })), ...courseFindings(workspaceDir, ctx.vaultPath, { ledger }));
  for (const [file, size] of courseSecretFiles(workspaceDir, unreadable)) {
    if (overSecretCap(size)) {
      findings.push({ code: 'WARN_SECRET_FILE_TOO_LARGE', file, message: `over ${COURSE_SECRET_MAX_MIB} MiB and skipped by the secret check`, warning: true });
      continue;
    }
    let body: string;
    try { body = readFileSync(join(workspaceDir, file), 'utf8'); } catch { unreadable(file); continue; }
    if (dirname(file) === SHORT_DIR && file.endsWith('.html')) {
      ownScriptFindings(body, workspaceDir, join(workspaceDir, file), (code, message) => findings.push({ code, file, message, warning: true }));
    }
    let fromIndex = 0, line = 1;
    const hits = findSecrets(body).sort((left, right) => left.index - right.index);
    for (const { kind, index } of hits) {
      line = lineOf(body, index, fromIndex, line);
      fromIndex = index;
      findings.push({ code: 'LESSON_SECRET', file, message: `line ${line}: ${kind}`, warning: false });
    }
  }
  for (const file of WORKSPACE_READS) {
    const finding = workspaceLink(workspaceDir, file);
    if (finding) findings.push(finding);
  }
  findings.push(...lintStore(workspaceDir, ctx));
  if (ctx.lab) findings.push(...lintLab(workspaceDir, ctx.lab));
  const path = readPath(workspaceDir);
  if (path !== null) {
    findings.push(...lintPath(path));
    const newTerms = missionFloor(workspaceDir).newTerms;
    if (newTerms !== null) findings.push(...lintPathTerms(path, newTerms));
  }
  return findings.map((finding) => ({ ...finding, file: secretSafe(finding.file), message: secretSafe(finding.message) }))
    .sort((left: Finding, right: Finding) => (left.file < right.file ? -1 : left.file > right.file ? 1 : left.code < right.code ? -1 : left.code > right.code ? 1 : 0));
}
