// The checks of a short lesson page as a recorded sequence (SHORT-FORMAT.md, Checks): which hold for the page as it
// is now, and which step comes next. teach publish, teach serve and teach export ask here whether a page may be shown.
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isInsideWorkspaceFolder } from './containment.ts';
import type { ReadLedger } from './gate-ledger.ts';
import { appendLedgerRow, ledgerReader, ledgerRoot, ledgerRows } from './gate-ledger.ts';
import { contentHash } from './gate-format.ts';
import { teachGate } from './teach-gate.ts';
import { HTTP } from './http-status.ts';
import { isLessonWorkspace } from './lesson-format.ts';
import { CONTENT_TYPES } from './serve-file.ts';
import { handsOnPage, overShortMax, shortRouteFindings, hasShortCoursePage, isShortPage, shortBlocks, SHORT_COURSE_PAGE, SHORT_DIR } from './short-lesson.ts';
import { readEntry, TYPE_FOLDER } from './fsutil.ts';
import { sha256Hex } from './hash.ts';
import { replayRoute, replayRows, shownText } from './short-replay.ts';
import type { ReplayRoute, ReplayRow, ShortBlock } from './short-replay.ts';

export const READER_VERDICTS: readonly string[] = ['GETS THROUGH', 'STALLS'];

export type ShortSubject = { workspace: string; abs: string; file: string };
type ReplayState = 'PASS' | 'FAIL' | 'none' | 'not needed';
type ReaderState = 'GETS THROUGH' | 'STALLS' | 'STALLS, changed since' | 'GETS THROUGH, fixes not compared' | 'STALLS, fixes not compared' | 'none';
export type ShortState = { sha256: string; replay: ReplayState; reader: ReaderState; given: 'as it is' | 'changed since' | 'never'; claims: string | null; published: boolean; stored: boolean; storageProblem: string | null };
// The page's publish rows against its bytes: one for these bytes, only for earlier bytes, or none.
export type Publication = 'current' | 'changed' | 'never';
export type ShortCheck = { name: string; holds: boolean; says: string; next: string };
// A pending or completed store names both entries and seals the run and their bodies.
export type StoredRun = { run: string; snippet: string; experiment: string; pending?: true };
type ShortEvent = { event: 'replay'; verdict: 'PASS' | 'FAIL'; blocks: string; network: boolean } & Partial<StoredRun> | { event: 'reader-sent'; sha256: string; parts: Record<string, string | null> } | { event: 'reader'; sha256: string; verdict: string } | { event: 'reader-fixed'; sha256: string } | { event: 'publish'; sha256: string };
type ServedShort = { status: typeof HTTP.ok; body: Buffer; type: string } | { status: typeof HTTP.forbidden | typeof HTTP.notFound; body: string; type?: undefined };

// The short lesson page a path names, a regular file (not a link) in its workspace's own short/ folder, else null.
export function shortSubject(page: string): ShortSubject | null {
  const abs = resolve(page);
  const folder = dirname(abs);
  const workspace = dirname(folder);
  if (!isShortPage(abs) || !isLessonWorkspace(workspace) || !isInsideWorkspaceFolder(workspace, folder, abs)) return null;
  return lstatSync(abs, { throwIfNoEntry: false })?.isFile() ? { workspace, abs, file: `${SHORT_DIR}/${basename(abs)}` } : null;
}

// What a replay covers: the page's commands, the outputs it shows and the author's marks on them.
export const replayKey = (blocks: readonly ShortBlock[]): string =>
  contentHash(JSON.stringify(blocks.map(({ command, output, silent, varies }: ShortBlock) => [command, output, silent, varies])));

const rootOf = ({ abs, workspace }: ShortSubject, vaultPath: string) => ledgerRoot(abs, vaultPath, { workspaceDir: workspace });
export const hasLedger = (subject: ShortSubject, vaultPath: string): boolean => rootOf(subject, vaultPath) !== null;
const ledgerOf = (subject: ShortSubject, vaultPath: string) => {
  const root = rootOf(subject, vaultPath);
  if (!root) throw new Error('the page is not inside a repo bound with .research-vault.json');
  return { root, file: teachGate.ledgerKey(root, subject.abs) };
};

type LedgerOptions = { ledger?: ReadLedger };

function pageRows(subject: ShortSubject, vaultPath: string, { ledger }: LedgerOptions = {}) {
  const { root, file } = ledgerOf(subject, vaultPath);
  return { root, rows: ledgerRows(root, ledger).filter((row) => row.file === file) };
}

const publicationOf = (rows: ReturnType<typeof ledgerRows>, sha256: string): Publication => {
  const published = rows.filter((row) => row.event === 'publish');
  return published.some((row) => row.sha256 === sha256) ? 'current' : published.length ? 'changed' : 'never';
};
// A page with no ledger was never published.
export const publication = (subject: ShortSubject, vaultPath: string | null | undefined, content: Buffer, options?: LedgerOptions): Publication =>
  vaultPath && hasLedger(subject, vaultPath) ? publicationOf(pageRows(subject, vaultPath, options).rows, contentHash(content)) : 'never';

// What a ledger row says of a stored pair: the run, less an output marked data-varies, and the text of the two entries.
// So a pair whose text was edited since, or that joins two runs, is not taken for the run.
export const seal = ({ route, imageId, network, rows }: { route: ReplayRoute; imageId: string; network: boolean; rows: readonly ReplayRow[] }, bodies: readonly string[]): string => sha256Hex(JSON.stringify([
  route.image, route.shell, imageId, network,
  rows.map(({ command, status, exit, actual }: ReplayRow) => [command, status, exit, status === 'varies' ? null : actual]),
  bodies.map((body: string) => body.trim()),
]));

// A passing comparison supplies the commands and compared outputs. The experiment
// supplies the remaining inputs of the seal. Ignore exit lines inside fenced text.
function storageProblem(vaultPath: string, row: Record<string, unknown>, blocks: readonly ShortBlock[]): string | null {
  const bodies: string[] = [];
  for (const kind of ['snippet', 'experiment'] as const) {
    const id = row[kind];
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) return `${kind} id is missing or invalid`;
    const file = join(vaultPath, TYPE_FOLDER[kind], `${id}.md`);
    try {
      const stat = statSync(file, { throwIfNoEntry: false });
      if (!stat) return `${kind} is missing`;
      if (!stat.isFile()) return `cannot read ${kind}`;
      const { data, body } = readEntry(file, { vaultPath });
      if (data.type !== kind) return `${kind} has the wrong type`;
      if ((data.status ?? 'active') !== 'active') return `${kind} is not active`;
      bodies.push(body);
    } catch { return `cannot read ${kind}`; }
  }
  if (row.pending) return 'storage did not finish';
  const experiment = bodies[1] ?? '';
  const imageId = /^## Setup\n\n`teach replay` ran the commands of `[^`\n]+` on [\d-]+ in one new container of the image `[^`\n]+` \(image id `([^`\n]+)`\), with(?: no)? network\./m.exec(experiment)?.[1];
  const exits: number[] = [];
  let fence = '';
  for (const line of experiment.split('\n')) {
    if (fence) {
      if (line === fence) fence = '';
      continue;
    }
    fence = /^`{3,}/.exec(line)?.[0] ?? '';
    const exit = /^The block ended with exit status (\d+)\./.exec(line);
    if (exit) exits.push(Number(exit[1]));
  }
  const route = replayRoute(blocks[0]?.command ?? '');
  const rest = blocks.slice(1);
  const rows = replayRows(rest, rest.map(({ output }, index) => ({ text: shownText(output ?? ''), exit: exits[index] ?? 0, lineEnds: [] })));
  return route && imageId && typeof row.network === 'boolean' && exits.length === rest.length &&
    seal({ route, imageId, network: row.network, rows }, bodies) === row.run ? null : 'stored run or entry bodies changed';
}

// The recorded checks against `content`, the page's bytes. A replay counts for the same commands and outputs, and the
// latest one decides. The reader counts for the page, not its bytes: it has one round, which ends when its fixes were
// compared (reader-fixed). A STALLS on the bytes it was given for stays open. The claims verdict is gate status's own.
export function shortState(subject: ShortSubject, vaultPath: string, content: Buffer, { ledger = ledgerReader() }: LedgerOptions = {}): ShortState {
  const { root, rows } = pageRows(subject, vaultPath, { ledger });
  const sha256 = contentHash(content);
  const source = content.toString('utf8');
  const blocks = shortBlocks(source);
  const key = replayKey(blocks);
  const replayed = rows.findLast((row) => row.event === 'replay' && row.blocks === key);
  const stored = rows.findLast((row) => row.event === 'replay' && row.blocks === key && typeof row.run === 'string');
  const handsOn = handsOnPage(source);
  const problem = stored && handsOn ? storageProblem(vaultPath, stored, blocks) : null;
  const read = rows.findLast((row) => row.event === 'reader');
  const sent = rows.findLast((row) => row.event === 'reader-sent');
  const readAt = rows.findLastIndex((row) => row.event === 'reader');
  // A verdict with no prompt printed before it is from before prompts were: it holds by the rule it was recorded under.
  const settled = rows.findLastIndex((row) => row.event === 'reader-fixed') > readAt || !rows.slice(0, Math.max(readAt, 0)).some((row) => row.event === 'reader-sent');
  const { verdict } = teachGate.gateStatus(root, subject.abs, { workspaceDir: subject.workspace, content, vaultPath, ledger });
  return {
    sha256,
    replay: !handsOn ? 'not needed' : !replayed ? 'none' : replayed.verdict === 'PASS' ? 'PASS' : 'FAIL',
    reader: read?.verdict === 'GETS THROUGH' ? (settled ? 'GETS THROUGH' : 'GETS THROUGH, fixes not compared')
      : read?.verdict !== 'STALLS' ? 'none' : read.sha256 === sha256 ? 'STALLS' : settled ? 'STALLS, changed since' : 'STALLS, fixes not compared',
    given: !sent ? 'never' : sent.sha256 === sha256 ? 'as it is' : 'changed since',
    claims: typeof verdict === 'string' ? verdict : null,
    stored: !!stored && !problem, storageProblem: problem,
    published: publicationOf(rows, sha256) === 'current',
  };
}

// The hashes of the kept parts of the page the latest verdict was given for, or null when no prompt was printed for those
// bytes before it.
export function partsAsRead(subject: ShortSubject, vaultPath: string, options?: LedgerOptions): unknown {
  const { rows } = pageRows(subject, vaultPath, options);
  const readAt = rows.findLastIndex((row) => row.event === 'reader');
  const sent = rows.slice(0, Math.max(readAt, 0)).findLast((row) => row.event === 'reader-sent');
  return sent && sent.sha256 === rows[readAt]?.sha256 ? sent.parts : null;
}

export function recordShort(subject: ShortSubject, vaultPath: string, row: ShortEvent, now: Date, reader?: ReturnType<typeof ledgerReader>): void {
  const { root, file } = ledgerOf(subject, vaultPath);
  const { event, ...rest } = row;
  appendLedgerRow(root, { ts: now.toISOString(), event, file, ...rest }, { reader, now });
}

// The runs of this page that rows of its ledger name, oldest first.
export function storedRuns(subject: ShortSubject, vaultPath: string): StoredRun[] {
  const { root, file } = ledgerOf(subject, vaultPath);
  return ledgerRows(root).flatMap(({ event, file: page, run, snippet, experiment }) =>
    event === 'replay' && page === file && typeof run === 'string' && typeof snippet === 'string' && typeof experiment === 'string' ? [{ run, snippet, experiment }] : []);
}

export function replayLine({ replay, stored, storageProblem: problem }: ShortState): string {
  const comparison = `${replay} for the present commands and outputs`;
  return replay === 'not needed' ? 'not needed (reading page)'
    : replay === 'FAIL' && problem ? `${comparison}; ${problem}`
    : problem ?? (replay === 'PASS' && !stored ? `${comparison}; no run of them is stored (teach replay --store)` : comparison);
}

// The five checks in their order. The first that does not hold is the next step.
export function shortChecks(state: ShortState, lintFindings: number, learnerReady: boolean): ShortCheck[] {
  const { replay, reader, claims, storageProblem: problem } = state;
  return [
    { name: 'learner', holds: learnerReady, says: learnerReady ? 'mission confirmed and supported' : 'check the mission and statement', next: 'teach learner <workspace>' },
    { name: 'lint', holds: lintFindings === 0, says: lintFindings ? `${lintFindings} finding(s) for the page` : 'clean', next: 'teach lint, and fix what it names for the page' },
    { name: 'replay', holds: (replay === 'PASS' && !problem) || replay === 'not needed',
      says: replayLine(state),
      next: problem && replay === 'PASS' ? 'teach replay <page> --store' : replay === 'FAIL' ? 'fix the command or the output the page shows, then teach replay --store' : 'teach replay --store' },
    { name: 'reader', holds: reader === 'GETS THROUGH' || reader === 'STALLS, changed since', says: reader === 'STALLS' ? 'STALLS, page unchanged since' : reader,
      next: reader === 'STALLS' ? 'fix the stalls the reader named, or tell the person which step has no fix and why' : reader === 'none' ? 'teach reader <page>, and give the short-reader agent exactly what it prints' : 'apply the reader\'s fixes, then teach reader <page> FIXED' },
    { name: 'claims', holds: claims !== null, says: claims ?? 'no PASS or MERIT for the present content', next: 'the research-claims-gate skill on the page' },
  ];
}

// A page over the size limit is refused before it is parsed. A hands-on page also needs a supported route and a passing replay.
export function shortRefusal(subject: ShortSubject, vaultPath: string, content: Buffer, options?: LedgerOptions): string | null {
  const tooLarge = overShortMax(content);
  if (tooLarge) return tooLarge;
  let state: ShortState;
  try { state = shortState(subject, vaultPath, content, options); } catch { return 'its recorded checks cannot be read'; }
  if (state.claims === null) return 'needs a PASS or MERIT for its present content';
  try {
    const issue = shortRouteFindings(content.toString('utf8'), subject.workspace)[0];
    if (issue) return `${issue.code}: ${issue.message}`;
  } catch { return 'its task environment cannot be read'; }
  if (state.storageProblem) return state.storageProblem;
  return state.replay === 'PASS' || state.replay === 'not needed' ? null : 'needs a passing teach replay of its present commands and outputs';
}

// What teach serve answers for /short/<name>: the course page as it is, a lesson page's bytes when it may be shown, 403
// with the reason when it may not, and 404 for any other name. The bytes sent are the bytes judged.
export function serveShort(ws: string, name: string, vaultPath: string | undefined): ServedShort {
  const missing: ServedShort = { status: HTTP.notFound, body: 'not found\n' };
  const type = CONTENT_TYPES['.html'];
  if (type === undefined) throw new Error('serveShort: expected the type of an HTML page');
  // A name with a folder in it could reach another workspace's page.
  if (name !== basename(name)) return missing;
  try {
    if (name === SHORT_COURSE_PAGE) return hasShortCoursePage(ws) ? { status: HTTP.ok, body: readFileSync(join(ws, SHORT_DIR, name)), type } : missing;
    const subject = shortSubject(join(ws, SHORT_DIR, name));
    if (!subject) return missing;
    const body = readFileSync(subject.abs);
    const refusal = vaultPath === undefined ? 'no vault resolves, so its recorded checks cannot be read' : shortRefusal(subject, vaultPath, body);
    return refusal ? { status: HTTP.forbidden, body: `${subject.file} is not shown: ${refusal}\n` } : { status: HTTP.ok, body, type };
  } catch { return missing; }
}
