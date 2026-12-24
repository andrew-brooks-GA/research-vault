// What teach lint advises on a short page beyond its shape, over text alone. Each finds one thing a build of a real
// lesson got wrong (SPEC-10); each can be mistaken about a page, so short-lesson.ts reports them as warnings.

import { CONSTRAINTS_HEADING, missionLines } from './teach.ts';
import { shellQuote } from './host-install.ts';
import { screenText, WORKSPACE_TEXT_MAX } from './screen.ts';
import { secretSafe } from './secrets.ts';
import { ISO_DAY_LENGTH, MS_PER_DAY } from './time.ts';
import { MIN_BODY_CHARS } from './stored-body.ts';

const COUNT = '(?:\\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|a few|a couple of|half an)';
const LENGTH = `(?:(?:about|around|under|roughly|only|just|less than) )?${COUNT}(?:(?: to |-|–)${COUNT})?[ -](?:minute|min|hour)s?\\b`;
// Said of the learner or of the lesson. A time in any other sentence is taken for a fact of the subject.
const TIME_PROMISES: readonly RegExp[] = [
  new RegExp(`\\b(?:In|Within) ${LENGTH},? (?:you|yours)(?: will\\b| can\\b|['’]ll\\b)`, 'i'),
  new RegExp(`\\b(?:lessons?|this course|this page) (?:takes?|lasts?|needs?|is|are) (?:you )?${LENGTH}`, 'i'),
  new RegExp(`\\blessons?\\b[^.!?]{0,40}\\b${LENGTH} each\\b`, 'i'),
  new RegExp(`\\b${LENGTH} (?:(?:a|per) )?lessons?\\b`, 'i'),
  new RegExp(`\\b${COUNT}[ -]min(?:ute)?[ -]read\\b`, 'i'),
];
const ONLY_TIME = new RegExp(`^${LENGTH}$`, 'i');

// The words with which a text promises how long a lesson takes, or null. `labels` are short texts that stand alone,
// where a bare time is one too.
export function promisedTime(text: string, labels: readonly string[] = []): string | null {
  for (const promise of TIME_PROMISES) {
    const match = promise.exec(text);
    if (match) return match[0];
  }
  return labels.find((label: string) => ONLY_TIME.test(label)) ?? null;
}

const unquoted = (text: string): string => text.replace(/["']/g, '');
// The files a command writes with a here-document: `cat > main.go <<'EOF'`, in either order. >> adds to a file.
const written = (command: string): string[] =>
  unquoted(command).split('\n').filter((line: string) => line.includes('<<')).flatMap((line: string) => [...line.matchAll(/(?<![>\d])>\s*([^\s<>&|;]+)/g)].map(([, file = '']: RegExpExecArray) => file));

// The files that the block making the lesson's folder writes and a later block writes again whole. A learner who
// starts over from the first block then has the old ones.
export function rewrittenFiles(commands: readonly string[]): string[] {
  const first = commands.findIndex((command: string) => /\bmktemp\b/.test(command));
  const files = new Set(first < 0 ? [] : written(commands[first] ?? ''));
  const later = commands.slice(first + 1).filter((command: string) => !/\bmktemp\b/.test(command)).flatMap(written);
  return [...new Set(later.filter((file: string) => files.has(file)))];
}

// Whether a text names a block by the file it writes: `> main.go`, and not `> main.go.old`.
export function namesWrite(text: string, file: string): boolean {
  const words = `> ${file}`;
  return unquoted(text).split(words).slice(1).some((rest: string) => !/^(?:[\w/-]|\.\w)/.test(rest));
}

// The version numbers of a text. An image's tag (golang:1.27.5) names a version and is not a tool's own word for it.
const versions = (text: string): string[] => text.split(/\s+/).filter((word: string) => !/\w(?<!version):v?\d/i.test(word)).flatMap((word: string) => word.match(/(?<![\d.])\d+(?:\.\d+)+/g) ?? []);

// A version that the sources' sentence on what was recorded gives and none of `recorded` holds, or null.
export function versionNotRecorded(sources: string, recorded: readonly string[]): string | null {
  const stated = sources.split(/[.!?]\s/).filter((sentence: string) => /\brecorded\b/i.test(sentence)).flatMap(versions);
  if (stated.length === 0) return null;
  const shown = recorded.flatMap(versions);
  return stated.find((version: string) => !shown.some((found: string) => found === version || found.startsWith(`${version}.`))) ?? null;
}

const LEARNER_PART = /^#{1,6}\s+(why|success looks like|background)\b/i;
// A line as it is compared: no list mark, and one space where there were more.
const plainLine = (line: string): string => line.replace(/^\s*(?:[-*]|\d+\.)(?:\s+|$)/, '').replace(/\s+/g, ' ').trim();

// Keep the heading and all its subsections, including the distinction between known and new.
export function learnerParts(mission: string): string {
  const parts: string[] = [];
  const written = mission.split(/\r?\n/);
  let depth = 0;
  let constraints = 0;
  for (const { line, lineIndex } of missionLines(mission)) {
    const level = /^(#{1,6})\s/.exec(line)?.[1]?.length;
    if (level) {
      if (constraints && level <= constraints) constraints = 0;
      if (depth && level <= depth) depth = 0;
      if (!constraints && CONSTRAINTS_HEADING.test(line)) constraints = level;
      if (LEARNER_PART.test(line) || /^#{1,6}\s+(floor|known tools|tools tried|known terms|new to me)\b/i.test(line)) {
        constraints = 0;
        if (!depth) depth = level;
      }
    }
    if (depth && !constraints) parts.push(written[lineIndex] ?? '');
  }
  return parts.join('\n');
}

// A day without a time can overlap any capture on that day.
function captureRange(id: string, date: unknown) {
  const value = typeof date === 'string' && /^\d{4}-\d\d-\d\d(?:T|$)/.test(date) && Number.isFinite(Date.parse(date))
    ? date : id.slice(0, ISO_DAY_LENGTH);
  const start = Date.parse(value);
  if (!Number.isFinite(start)) return { id, start: -Infinity, end: Infinity };
  return { id, start, end: value.length === ISO_DAY_LENGTH ? start + MS_PER_DAY - 1 : start };
}

export function retirementSteps(captures: ReadonlyMap<string, unknown>, matchingIds: ReadonlySet<string>, vault: string): string[] {
  const entries = Array.from(captures, ([id, date]) => captureRange(id, date));
  const latest = Math.max(...entries.map(({ start }) => start));
  const candidates = entries.filter(({ end }) => end >= latest);
  const withheld = 'The command cannot be printed safely.';
  const safe = (line: string) => screenText(line, WORKSPACE_TEXT_MAX) === line && secretSafe(line) === line;
  const verify = (retire: string, keep: string) =>
    `verify --id ${retire} --method human-spot-check --result outdated --superseded-by ${keep} --vault ${shellQuote(vault)}`;
  const keep = "Keep the statement whose text holds the mission's present lines.";
  const newest = candidates[0];
  if (!newest || candidates.length > 1) {
    const ids = candidates.map(({ id }) => id).join(', ');
    const message = `Capture order unknown for ${ids}. ${keep} If both do, keep the one captured last (the higher subject version). ${verify('<retire-id>', '<keep-id>')}`;
    return [safe(message) ? message : withheld];
  }
  if (!matchingIds.has(newest.id)) return [keep];
  const argument = (id: string) => /^[a-zA-Z0-9_-]+$/.test(id) ? id : shellQuote(id);
  return entries.filter(({ id }) => id !== newest.id).map(({ id }) => {
    const command = verify(argument(id), argument(newest.id));
    return safe(command) ? command : withheld;
  });
}

// Report only heading names, never the learner's words. Check length on the statements that hold every line.
export function learnerChecks(mission: string, statements: readonly { id: string; text: string }[], activeCount: number, confirmed: boolean) {
  const lines: { part: string; line: string }[] = [];
  let part: string | null = null;
  for (const { line } of missionLines(mission)) {
    if (/^#{1,6}\s/.test(line)) part = LEARNER_PART.exec(line)?.[1] ?? null;
    else if (part !== null && plainLine(line)) lines.push({ part, line: plainLine(line) });
  }
  const has = (heading: string) => lines.some(({ part }) => part.toLowerCase() === heading.toLowerCase());
  const missing = ['Why', 'Success looks like'].filter((heading) => !has(heading));
  const missionPartNotStored = (statement: string) => {
    const held = new Set(statement.split(/\r?\n/).map(plainLine));
    return lines.find(({ line }) => !held.has(line))?.part;
  };
  const matching = statements.filter(({ text }) => lines.length > 0 && !missionPartNotStored(text));
  const absent = missionPartNotStored(statements.at(-1)?.text ?? '');
  const tool = lines.some(({ part, line }) => part.toLowerCase() === 'background' && /^.+\bhave run it\W*$/i.test(line));
  return [
    { name: 'Background', holds: has('Background') && !tool, next: tool ? "move the tool marked “have run it” to Tools tried" : 'write a line under Background in MISSION.md' },
    { name: 'Why and success', holds: !missing.length, next: `write a line under ${missing.join(' and ')} in MISSION.md` },
    { name: 'one active statement holds all mission lines', holds: matching.length > 0,
      next: `after the learner's yes to the mission (item 8), capture the learner's statement${absent ? ` (missing: a line under ${absent})` : ''}` },
    { name: `stored text of at least ${MIN_BODY_CHARS} characters`, holds: matching.some(({ text }) => text.length >= MIN_BODY_CHARS),
      next: `the matching statement is too short for gate evidence, capture at least ${MIN_BODY_CHARS} characters` },
    { name: 'exactly one active statement for this mission', holds: activeCount === 1,
      next: 'retire the extra learner statements', matchingIds: new Set(matching.map(({ id }) => id)) },
    { name: 'the learner confirmed this mission', holds: confirmed,
      next: "ask the interview's last question (item 8), then on yes run teach learner <workspace> --confirm" },
  ];
}
