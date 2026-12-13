// The Inventory part of a lesson plan (LESSON-FORMAT.md, Plan before probe): its lines, the items one plan
// defers to a later path line, and what the depth reader is given. Reads plans and pages only inside the workspace.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { assertInsideWorkspaceFolder, isInsideWorkspaceFolder } from './containment.ts';
import { DRAFTS_DIR, HTML_EXT, LESSONS_DIR, LESSON_ID_RE, LESSON_NUMBER_DIGITS, extractCites, isReviewLesson, lessonIdOf, lessonNumberOf, lessonPathLine, readPath } from './lesson-format.ts';
import { readEntry, walkEntries } from './fsutil.ts';
import { OUT_OF_SCOPE_HEADING } from './rubric.ts';
import { listedPages, missionBullets } from './teach.ts';

export const INVENTORY_KINDS: readonly string[] = ['fact', 'step', 'edge', 'caveat'];
const INVENTORY_HEADING = /^#{1,6}\s+inventory\b/i;
const MARK = /^(?:here|line (\d+)|held: \S.*|out of scope: \S.*)$/;
const COURSE_MARK = /^(?:line (\d+)|held: \S.*|out of scope: \S.*|setup: \S.*|open: \S.*)$/;
const FIELDS_MIN = 5;
const ITEM_FIELD = 3;
const EVIDENCE_FOLDER = /^\d{4}$/;

// `line` is N of the mark `line N`, else null.
export type InventoryItem = { id: string; note: string; kind: string; text: string; mark: string; line: number | null };
type Inventory = { items: InventoryItem[]; problems: { line: string; why: string }[] };
type Page = { id: string; file: string; draft: boolean };
// `from` is RESEARCH or the number of the lesson whose plan marks the item `line N`; `page` is the lesson built for line N, a draft
// or a published page. `fromDraft`: no published lesson has the number `from`.
export type Deferral = {
  from: string; fromDraft: boolean; item: InventoryItem; line: number; page: Page | null;
  state: 'no line' | 'unbuilt' | 'no inventory' | 'not carried' | 'carried';
};

// `- I<n> | <note id> | fact|step|edge|caveat | <the item> | <mark>`, one list line each, from the Inventory heading to
// the next heading. The mark is the last field and holds no `|`; the item may. Null when the plan has no Inventory heading.
export function parseInventory(plan: string, course = false): Inventory | null {
  const lines = plan.split(/\r?\n/);
  const start = lines.findIndex((line) => INVENTORY_HEADING.test(line));
  if (start === -1) return null;
  const inventory: Inventory = { items: [], problems: [] };
  for (const raw of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(raw)) break;
    const line = raw.trim();
    if (!/^[-*]\s/.test(line)) continue;
    const fields = line.slice(1).split('|').map((field) => field.trim());
    const [id = '', note = '', kind = ''] = fields;
    const mark = fields.at(-1) ?? '';
    const text = fields.slice(ITEM_FIELD, -1).join(' | ');
    const marked = (course ? COURSE_MARK : MARK).exec(mark);
    const why = fields.length < FIELDS_MIN || !note || !text ? 'it needs five fields: I<n> | <note id> | fact|step|edge|caveat | <the item> | <mark>'
      : !/^I\d+$/.test(id) ? `the id "${id}" is not I<n>`
        : !INVENTORY_KINDS.includes(kind) ? `the kind "${kind}" is not ${INVENTORY_KINDS.slice(0, -1).join(', ')} or ${INVENTORY_KINDS.at(-1)}`
          : !marked ? `the mark "${mark}" is not ${course ? 'setup: <tool>, open: <question entry id or short words>' : 'here'}, line N, held: <what> or out of scope: <bullet>`
            : inventory.items.some((item) => item.id === id) ? `${id} is given twice` : null;
    if (why !== null || !marked) inventory.problems.push({ line, why: why ?? '' });
    else inventory.items.push({ id, note, kind, text, mark, line: marked[1] === undefined ? null : Number(marked[1]) });
  }
  return inventory;
}

// Course inventory is optional and read only from a regular file inside the workspace.
export function readResearch(ws: string): Inventory | null {
  const file = join(ws, 'RESEARCH.md');
  if (!isInsideWorkspaceFolder(ws, file) || !statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  return parseInventory(readFileSync(file, 'utf8'), true);
}

// evidence/NNNN/PLAN.md, or null when it is no regular file inside the workspace's evidence folder.
export function readPlan(ws: string, number: string): string | null {
  const evidence = join(ws, 'evidence');
  const plan = join(evidence, number, 'PLAN.md');
  return isInsideWorkspaceFolder(ws, evidence, plan) && statSync(plan, { throwIfNoEntry: false })?.isFile() ? readFileSync(plan, 'utf8') : null;
}

// The pages named by a lesson id or a four-digit number, drafts first.
function lessonPages(ws: string, wanted: string): Page[] {
  return [DRAFTS_DIR, LESSONS_DIR].flatMap((folder) => listedPages(ws, join(ws, folder), (name) => {
    const id = lessonIdOf(name);
    return name.endsWith(HTML_EXT) && LESSON_ID_RE.test(id) && (id === wanted || lessonNumberOf(id) === wanted);
  }).map((name) => ({ id: lessonIdOf(name), file: `${folder}/${name}`, draft: folder === DRAFTS_DIR })));
}

// Every item RESEARCH.md or a plan under evidence/ marks `line N`, with what became of it: PATH.md has no line N; line N has no draft
// and no published lesson; its lesson's plan has no Inventory part; that inventory does not hold a `here` item with the
// same note id and sentence; or it does.
export function deferrals(ws: string): Deferral[] {
  const evidence = join(ws, 'evidence');
  const numbers = isInsideWorkspaceFolder(ws, evidence) && statSync(evidence, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(evidence).filter((name) => EVIDENCE_FOLDER.test(name)).sort() : [];
  const path = readPath(ws) ?? [];
  const inventoryOf = (number: string) => {
    const plan = readPlan(ws, number);
    return plan === null ? null : parseInventory(plan);
  };
  const found: Deferral[] = [];
  for (const from of [...numbers, 'RESEARCH']) {
    const fromDraft = from !== 'RESEARCH' && !lessonPages(ws, from).some(({ draft }) => !draft);
    for (const item of (from === 'RESEARCH' ? readResearch(ws) : inventoryOf(from))?.items ?? []) {
      if (item.line === null) continue;
      const pathLine = path.find(({ n }) => n === item.line);
      const page = (pathLine?.lesson ? lessonPages(ws, pathLine.lesson)[0] : undefined) ?? null;
      const receiving = page && inventoryOf(lessonNumberOf(page.id));
      const state = !pathLine ? 'no line' : !page ? 'unbuilt' : !receiving ? 'no inventory'
        : receiving.items.some((held) => held.mark === 'here' && held.note === item.note && held.text === item.text) ? 'carried' : 'not carried';
      found.push({ from, fromDraft, item, line: item.line, page, state });
    }
  }
  return found;
}

// What `teach depth` prints for the depth reader: the page (a draft before a published page), its plan, the entries of
// type note or synthesis the page cites, course notes for its path line, every inventory source entry, and the mission's Out of scope bullets.
// Throws when the lesson or its plan is not a regular file in the workspace, and for a review lesson, which has no plan.
export function depthPrompt(ws: string, selector: string, entries: readonly { id: string; type?: unknown }[], vault: string, pageFile?: string): { page: string; plan: string; entries: string[]; outOfScope: string[] } {
  let wanted = selector;
  if (!LESSON_ID_RE.test(selector)) {
    if (!/^\d+$/.test(selector) || selector.length > LESSON_NUMBER_DIGITS) throw new Error('expected a lesson id or number');
    wanted = selector.padStart(LESSON_NUMBER_DIGITS, '0');
  }
  const pages = lessonPages(ws, wanted);
  const found = pageFile ? pages.find(page => page.file === pageFile) : pages[0];
  if (!found) throw new Error(`no draft or lesson ${wanted}`);
  if (pages.some(({ id }) => id !== found.id)) throw new Error(`more than one lesson ${wanted}; give the lesson id`);
  if (isReviewLesson(found.id)) throw new Error(`${found.id} is a review lesson: it has no plan and skips the depth reader`);
  const number = lessonNumberOf(found.id);
  const plan = readPlan(ws, number);
  if (plan === null) throw new Error(`no evidence/${number}/PLAN.md`);
  const page = join(ws, found.file);
  assertInsideWorkspaceFolder(ws, dirname(page), page, { regular: true });
  const cited = extractCites(readFileSync(page, 'utf8')).flatMap((id) => {
    const type = entries.find((entry) => entry.id === id)?.type;
    return type === 'note' || type === 'synthesis' ? [id] : [];
  });
  const line = lessonPathLine(ws, found.id)?.n;
  const courseNotes = (readResearch(ws)?.items ?? []).filter(item => item.line === line && entries.some(entry => entry.id === item.note && entry.type === 'note')).map(item => item.note);
  const ids = new Set([...cited, ...courseNotes, ...(parseInventory(plan)?.items ?? []).map((item) => item.note)]);
  const files = walkEntries(vault);
  const sources = Array.from(ids, (id) => {
    const matching = files.filter((file) => basename(file, '.md') === id);
    const [file] = matching;
    if (matching.length === 1 && file) {
      try {
        const { data } = readEntry(file, { vaultPath: vault });
        if (typeof data.type === 'string' && data.type) return `${id} [${data.type}] ${relative(vault, file)}`;
      } catch {
        // An unreadable source remains explicit in the reader's prompt.
      }
    }
    return `${id}: source entry could not be resolved`;
  });
  return { page, plan: join(ws, 'evidence', number, 'PLAN.md'), entries: sources, outOfScope: Array.from(missionBullets(ws, OUT_OF_SCOPE_HEADING), ({ text }) => text) };
}
