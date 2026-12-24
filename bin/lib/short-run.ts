// What teach replay --store keeps of a passing replay: the lesson's snippet (the commands, in order) and its experiment
// (what each printed), written to the vault as capture and verify write an entry.
import { basename, dirname, join } from 'node:path';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { prepareEntry, publishPreparedEntry } from './capture-entry.ts';
import { assertInsideVault, displayPath } from './containment.ts';
import { readEntry, TYPE_FOLDER } from './fsutil.ts';
import { showHiddenCharacters } from './hidden-characters.ts';
import { lessonIdOf } from './lesson-format.ts';
import { buildManifest } from './manifest.ts';
import { loadProjectConfig } from './projectconfig.ts';
import type { VaultRoot } from './resolve.ts';
import { loadSchema } from './schema.ts';
import { screenText } from './screen.ts';
import { seal, storedRuns } from './short-checks.ts';
import type { ShortSubject, StoredRun } from './short-checks.ts';
import type { ReplayRoute, ReplayRow } from './short-replay.ts';
import { staleness } from './stale.ts';
import { fencedBlock } from './stored-body.ts';
import { isoDay } from './time.ts';
import { applyVerification } from './verification.ts';
import { takeWriterLock, writerLockRefusal } from './writer-lock.ts';

type ReplayedRun = { opening: string; route: ReplayRoute; imageId: string; network: boolean; rows: readonly ReplayRow[] };
type RunKind = 'commands' | 'output';
type RunText = Record<'title' | 'body', string>;
type Entries = ReturnType<typeof buildManifest>['entries'];

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const KIND_TYPE: Record<RunKind, 'snippet' | 'experiment'> = { commands: 'snippet', output: 'experiment' };
const RUN_AGENT = 'teach-replay';
const PROBE = 'tool-probe';
const RUN_ID_CHARS = 8;

// The kind of entry and the run stand first: an id holds the title's first six words, and these make it unlike any other.
const titleOf = (kind: RunKind, id: string, { file, workspace }: ShortSubject): string => `Replay ${kind} ${id} of lesson ${lessonIdOf(basename(file))} (${screenText(basename(workspace))}, `;
const RUN_ENTRY_ID: Record<RunKind, RegExp> = {
  commands: /^\d{4}-\d{2}-\d{2}-replay-commands-([0-9a-f]{8})-lesson-[a-z0-9-]+$/,
  output: /^\d{4}-\d{2}-\d{2}-replay-output-([0-9a-f]{8})-lesson-[a-z0-9-]+$/,
};

function runTexts(subject: ShortSubject, run: ReplayedRun, id: string, day: string): Record<RunKind, RunText> {
  const { route, rows, opening, imageId, network } = run;
  let hidden = false;
  const fenced = (text: string, language?: string): string => {
    const shown = showHiddenCharacters(text);
    hidden ||= shown !== text;
    return fencedBlock(shown, language);
  };
  const command = ({ command: text }: ReplayRow): string => fenced(text.replace(/\n+$/, ''), route.shell);
  const printed = ({ status, exit, actual }: ReplayRow): string => [
    `The block ended with exit status ${exit}. ${actual ? `It printed:\n\n${fenced(actual)}` : 'It printed nothing.'}`,
    status === 'varies' ? 'The page marks this output as different on every run, so it was not compared with the page.' : 'The page shows the same.',
  ].join('\n\n');
  const numbered = (level: string, text: (row: ReplayRow) => string): string => rows.map((row: ReplayRow) => `${level} Command ${row.index + 1}\n\n${text(row)}`).join('\n\n');
  const code = numbered('##', command);
  const result = numbered('###', (row: ReplayRow) => `${command(row)}\n\n${printed(row)}`);
  const setup = `\`teach replay\` ran the commands of \`${subject.file}\` on ${day} in one new container of the image \`${route.image}\` (image id \`${imageId}\`), ${network ? 'with' : 'with no'} network. They ran in page order in one \`${route.shell}\` script with a terminal attached and no one typing. The page's opening command, \`${opening.trim()}\`, was not run itself.${hidden ? ' A control, text-direction or tag character is written here as its number, as `\\u{1b}`.' : ''}`;
  const reading = 'Standard output and standard error are one stream, as a terminal shows them, without colour codes, carriage returns, white space at line ends and blank lines around the text. This run does not show the prompt of an interactive shell, a block pasted a second time, or what is left after leaving the shell.';
  return {
    commands: { title: `${titleOf('commands', id, subject)}${route.image})`, body: `${setup}\n\n${code}` },
    output: { title: `${titleOf('output', id, subject)}${route.image})`, body: `## Setup\n\n${setup}\n\n${reading}\n\n## Result\n\n${result}` },
  };
}

// The entry an id of a ledger row names, when it is active and titled as --store titles a run of this lesson in this
// workspace; else undefined. Whoever can write the ledger can name any entry in it. Of two entries with one id it is the
// first in folder order, which is the one applyVerification opens.
function runEntry(entries: Entries, id: string, kind: RunKind, subject: ShortSubject): Entries[number] | undefined {
  const entry = entries.find((candidate) => candidate.id === id);
  const [, run] = RUN_ENTRY_ID[kind].exec(id) ?? [];
  return entry && run !== undefined && entry.type === KIND_TYPE[kind] && entry.status === 'active' &&
    typeof entry.title === 'string' && entry.title.startsWith(titleOf(kind, run, subject)) ? entry : undefined;
}

const entryFile = (vaultPath: string, kind: RunKind, id: string): string => join(vaultPath, TYPE_FOLDER[KIND_TYPE[kind]], `${id}.md`);

// Throws when a run of this page could not be stored: asked before the container is made.
export function assertStorable(subject: ShortSubject, vaultPath: string): void {
  if (!statSync(vaultPath, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`no vault at ${displayPath(vaultPath)}`);
  for (const type of Object.values(KIND_TYPE)) assertInsideVault(vaultPath, join(vaultPath, TYPE_FOLDER[type]));
  storedRuns(subject, vaultPath);
}

// Stores a passing run, or keeps the pair a row of the page names when it is the same run. `record` writes the page's
// replay row with the pair's ids. A pending row precedes a new pair, so that whatever stops this later, the next
// run knows both ids and marks what was written as superseded. Every other pair the page's rows name is superseded.
export function storeRun(subject: ShortSubject, vaultPath: VaultRoot, run: ReplayedRun, runId: string, now: Date, record: (stored: StoredRun) => void, say: (line: string) => void): StoredRun {
  const lock = takeWriterLock(vaultPath, runId, now);
  if (lock.stage !== undefined) throw new Error(writerLockRefusal(vaultPath, lock));
  try {
    const { entries } = buildManifest(vaultPath, now);
    const schema = loadSchema(PLUGIN_ROOT, { vaultPath });
    const confirm = (id: string, notes: string) => applyVerification(vaultPath, { id, method: PROBE, result: 'confirmed', byId: RUN_AGENT, notes, clock: now });
    const read = (kind: RunKind, id: string) => readEntry(entryFile(vaultPath, kind, id), { vaultPath });
    const earlier = storedRuns(subject, vaultPath);
    let current = earlier.findLast(({ run: sealed, snippet, experiment }: StoredRun) =>
      runEntry(entries, snippet, 'commands', subject) && runEntry(entries, experiment, 'output', subject) &&
      seal(run, [read('commands', snippet).body, read('output', experiment).body]) === sealed);
    if (current) {
      // A new row changes the entry, and with it reopens the steps judged on it, so one is written only when it is due.
      for (const [kind, id] of [['commands', current.snippet], ['output', current.experiment]] as const) {
        const probed = (read(kind, id).data.verifications || []).some((row: Readonly<Record<string, unknown>>) => row.method === PROBE);
        if (!probed || staleness(runEntry(entries, id, kind, subject) ?? {}, schema, now)) confirm(id, 'teach replay ran the same commands again; every output it compares was the same.');
      }
      say(`kept ${current.snippet} and ${current.experiment}: the run was the same`);
    } else {
      const texts = runTexts(subject, run, runId.slice(0, RUN_ID_CHARS), isoDay(now));
      const context = { now };
      const common = { ...loadProjectConfig(subject.workspace, { schema, workspaceDir: subject.workspace })?.config.defaults, byId: RUN_AGENT, now: isoDay(now) };
      const commands = { ...common, ...texts.commands, type: 'snippet', language: run.route.shell, tested: true };
      const snippet = prepareEntry(vaultPath, commands, context);
      if (snippet.dedup) throw new Error(snippet.dedup.reason);
      const output = { ...common, ...texts.output, type: 'experiment', provider: 'local', modelId: 'none', outcome: 'success', related: snippet.id, task: `Run the commands of ${subject.file} in a clean container and compare what each prints with the page` };
      const experiment = prepareEntry(vaultPath, output, { ...context, pending: [snippet] });
      if (experiment.dedup) throw new Error(experiment.dedup.reason);
      current = { run: seal(run, [snippet.body, experiment.body]), snippet: snippet.id, experiment: experiment.id };
      record({ ...current, pending: true });
      for (const [prepared, options] of [[snippet, commands], [experiment, output]] as const) {
        const { dedup } = publishPreparedEntry(vaultPath, prepared, options, context);
        if (dedup) throw new Error(dedup.reason);
        confirm(prepared.id, 'teach replay ran the commands in a new container; every output it compares was what the page shows.');
        say(`stored ${prepared.id}`);
      }
    }
    record(current);
    const replaced = new Set<string>();
    const supersede = (id: string, by: string, kind: RunKind) => {
      if (id === by || replaced.has(id) || !runEntry(entries, id, kind, subject)) return;
      applyVerification(vaultPath, { id, method: PROBE, result: 'outdated', supersededBy: by, byId: RUN_AGENT, notes: 'teach replay stored a later run of the lesson that differs.', clock: now });
      replaced.add(id);
      say(`superseded ${id} by ${by}`);
    };
    for (const { snippet, experiment } of earlier) {
      supersede(snippet, current.snippet, 'commands');
      supersede(experiment, current.experiment, 'output');
    }
    return current;
  } finally { lock.release(); }
}
