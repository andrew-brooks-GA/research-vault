// The Codex host payload includes bin/lib/research-withheld.ts.
// Spec 59 D2: `research withheld`. A person at a terminal reads the entries of a run that its review did not select,
// each with the reviewer's decision, its text with whole-file line numbers, and the findings on a flagged line with
// the reviewer's note. After a correction round these are the second candidate's, and then come the entries the first
// review flagged with what became of each. What is withheld follows from the selection, never from which files exist today. It takes no
// lock, needs no ticket and writes nothing, and it works after a cancel and after the expiry.
import { cleanHiddenCharacters } from './hidden-characters.ts';
import { becameOf, isRecordOf, recordRound, roundSelection } from './research-publication.ts';
import type { RoundSelection } from './research-publication.ts';
import { CORRECTION_ROUND } from './research-proposal.ts';
import type { Round } from './research-proposal.ts';
import { fileLines } from './research-review.ts';
import { isPlainObject, isReviewFirst, readRun, readRunJson, runFolder, SINGLE_LINE_FORBIDDEN } from './research-run.ts';
import type { TicketOptions } from './research-run.ts';
import { PUBLICATION_FILE } from './research-state.ts';
import { againstShape, verdictFile } from './research-verdict.ts';
import type { NamedEntry } from './research-verdict.ts';
import { realVaultPath, resolveVault } from './resolve.ts';
import { isoDay } from './time.ts';

type Refusal = 'not-a-terminal' | 'no-run' | 'old-run' | 'no-verdict' | 'state-io';
type PageRows = RoundSelection['pages'];
type Entry = RoundSelection['candidate']['entries'][number];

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
function findingLines(run: string, round: Round, { pages, verdict: { entries: named } }: RoundSelection): Map<string, string[]> {
  const under = new Map<string, string[]>();
  const saved = readRunJson(run, verdictFile(round));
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

// Entries of one round, each under a heading that says what `about` says of it, with that round's findings.
function entryText(entries: readonly Entry[], under: ReadonlyMap<string, readonly string[]>, about: (entry: Entry) => string): string[] {
  return entries.flatMap(entry => {
    const { kind, index, text } = entry;
    const entryLines = fileLines(text);
    const width = String(entryLines.length).length;
    return [`== ${kind} ${index}: ${about(entry)} ==`, ...entryLines.flatMap((line, at) => [`${String(at + 1).padStart(width)} | ${line}`,
      ...(under.get(`${kind} ${index} ${at + 1}`) ?? []).map(said => `${' '.repeat(width)} > ${said}`)]), ''];
  });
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
    const ctx = { run, vault, runKey, record, now: isoDay(new Date(record.created)) };
    const first = roundSelection(ctx, 1);
    if (first === 'not-ready' || first === 'pending') return { refusal: 'no-verdict' };
    if (typeof first === 'string') return { refusal: 'state-io' };
    const saved = readRunJson(run, PUBLICATION_FILE);
    const round = recordRound(saved) ?? 1;
    const shown = round === CORRECTION_ROUND ? roundSelection(ctx, round) : first;
    // A record names the selection. One that names anything else was edited.
    if (typeof shown === 'string' || (saved !== undefined && !isRecordOf(saved, runKey, shown, first))) return { refusal: 'state-io' };
    const decisionIn = ({ verdict }: RoundSelection, { kind, index }: Entry) => verdict.decisions.find(row => row.kind === kind && row.index === index)?.decision;
    const selected = new Set(shown.rows.map(row => row.id));
    const withheld = shown.candidate.entries.filter(entry => !selected.has(entry.id));
    const lines = saved === undefined ? ['unpublished: this run has a verdict and no publication record', ''] : [];
    if (!withheld.length) lines.push('nothing withheld', ...(shown === first ? [] : ['']));
    lines.push(...entryText(withheld, findingLines(run, round, shown), entry => {
      const decision = decisionIn(shown, entry);
      return decision === 'supported' ? 'supported, held back for what it names' : `${decision}`;
    }));
    if (shown !== first) {
      lines.push('first round: the entries its review flagged, and what became of each', '');
      lines.push(...entryText(first.candidate.entries.filter(entry => decisionIn(first, entry) === 'flagged'), findingLines(run, 1, first), entry => {
        const fate = becameOf(shown.candidate, entry);
        return `flagged, ${fate.became === 'replaced' ? `replaced by ${fate.by.kind} ${fate.by.index}` : fate.became}`;
      }));
    }
    return { text: lines.map(line => printable(line) + '\n').join('') };
  } catch { return { refusal: 'state-io' }; }
}
