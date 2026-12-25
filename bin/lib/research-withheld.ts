// The Codex host payload includes bin/lib/research-withheld.ts.
// Spec 59 D2: `research withheld`. A person at a terminal reads the entries of a run that its review did not select,
// each with the reviewer's decision, its text with whole-file line numbers, and the findings on a flagged line with
// the reviewer's note. What is withheld follows from the selection, never from which files exist today. It takes no
// lock, needs no ticket and writes nothing, and it works after a cancel and after the expiry.
import { cleanHiddenCharacters } from './hidden-characters.ts';
import { reviewCandidate } from './research-candidate.ts';
import { selection, storedVerdict } from './research-publication.ts';
import { fileLines } from './research-review.ts';
import { isPlainObject, isReviewFirst, readRun, readRunJson, runFolder, SINGLE_LINE_FORBIDDEN } from './research-run.ts';
import type { TicketOptions } from './research-run.ts';
import { PUBLICATION_FILE, VERDICT_FILE } from './research-state.ts';
import { againstShape } from './research-verdict.ts';
import type { NamedEntry } from './research-verdict.ts';
import { realVaultPath, resolveVault } from './resolve.ts';
import { isoDay } from './time.ts';

type Refusal = 'not-a-terminal' | 'no-run' | 'old-run' | 'no-verdict' | 'state-io';
type PageRows = Exclude<ReturnType<typeof reviewCandidate>, string>['rows'];

const CONTROLS = new RegExp(SINGLE_LINE_FORBIDDEN, 'gu');
const TAB = '    '; // a tab of a code block, so that the words around it stay apart

// One line as the terminal gets it: page text can stand in it, so no control or hidden character is left.
const printable = (line: string): string => cleanHiddenCharacters(line).replaceAll('\t', TAB).replace(CONTROLS, '');

// What a finding was set against, as a person can look it up: the page's number and source, or the vault file.
function againstText(value: unknown, pages: PageRows, named: readonly NamedEntry[]): string[] {
  const against = againstShape(value);
  if (!against) return [];
  if ('entry' in against) {
    const file = named.find(entry => entry.handle === against.entry);
    return [`against ${file ? `${file.folder}/${file.name}` : 'unavailable'} line ${against.line}`];
  }
  const row = pages[against.page];
  const source = row && row.status !== 'failed' ? ` (${row.sourceId})` : '';
  return [`against page ${against.page}${source} ${'line' in against ? `line ${against.line}` : `claim ${against.claim}`}`];
}

// The lines printed under each flagged line, by `<kind> <index> <line>`. The note is read here and by no other
// answer: the report's reading of the verdict leaves it out.
function findingLines(run: string, pages: PageRows, named: readonly NamedEntry[]): Map<string, string[]> {
  const under = new Map<string, string[]>();
  const saved = readRunJson(run, VERDICT_FILE);
  const findings: readonly unknown[] = isPlainObject(saved) && isPlainObject(saved.result) && Array.isArray(saved.result.findings) ? saved.result.findings : [];
  for (const finding of findings) {
    if (!isPlainObject(finding)) continue;
    const { kind, index, line, code, reason, group, against, note } = finding;
    const place = `${kind} ${index} ${line}`;
    const says = [`${code}`, ...(reason === undefined ? [] : [`reason ${reason}`]), ...(group === undefined ? [] : [`group ${group}`]), ...againstText(against, pages, named)];
    under.set(place, [...under.get(place) ?? [], `finding: ${says.join(', ')}`, ...(note === undefined ? [] : [`note: ${note}`])]);
  }
  return under;
}

export function withheldText(runKey: string, { isTTY, ...options }: TicketOptions & { isTTY: boolean }): { refusal: Refusal } | { text: string } {
  if (!isTTY) return { refusal: 'not-a-terminal' };
  let vault, run, record;
  try {
    vault = realVaultPath(resolveVault(options).path);
    run = runFolder(vault, runKey);
    record = readRun(vault, runKey);
  } catch { return { refusal: 'no-run' }; }
  if (!isReviewFirst(record.schemaVersion)) return { refusal: 'old-run' };
  try {
    const review = reviewCandidate({ run, vault, runKey, record, now: isoDay(new Date(record.created)) });
    if (review === 'not-ready') return { refusal: 'no-verdict' };
    if (typeof review === 'string') return { refusal: 'state-io' };
    const { candidate, hash, rows: pages } = review;
    const verdict = storedVerdict(run, candidate, hash);
    if (verdict === undefined) return { refusal: 'no-verdict' };
    if (verdict === 'invalid') return { refusal: 'state-io' };
    const { rows } = selection(candidate, verdict.decisions);
    const published = readRunJson(run, PUBLICATION_FILE);
    // A record names the selection. One that names anything else was edited.
    if (published !== undefined && !(isPlainObject(published) && JSON.stringify(published.rows) === JSON.stringify(rows))) return { refusal: 'state-io' };
    const selected = new Set(rows.map(row => row.id));
    const under = findingLines(run, pages, verdict.entries);
    const lines = published === undefined ? ['unpublished: this run has a verdict and no publication record', ''] : [];
    const withheld = candidate.entries.filter(entry => !selected.has(entry.id));
    if (!withheld.length) lines.push('nothing withheld');
    for (const { kind, index, text } of withheld) {
      const decision = verdict.decisions.find(row => row.kind === kind && row.index === index)?.decision;
      lines.push(`== ${kind} ${index}: ${decision === 'supported' ? 'supported, held back for what it names' : decision} ==`);
      const entryLines = fileLines(text);
      const width = String(entryLines.length).length;
      for (const [at, line] of entryLines.entries()) {
        lines.push(`${String(at + 1).padStart(width)} | ${line}`);
        for (const said of under.get(`${kind} ${index} ${at + 1}`) ?? []) lines.push(`${' '.repeat(width)} > ${said}`);
      }
      lines.push('');
    }
    return { text: lines.map(line => printable(line) + '\n').join('') };
  } catch { return { refusal: 'state-io' }; }
}
