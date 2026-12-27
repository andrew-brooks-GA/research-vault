// The Codex host payload includes bin/lib/research-resume.ts.
import type { ResumeRefusal } from './research-contract.ts';
import { createRunFile, isReviewFirst, issueRunTickets, loadRun, readRun, replaceRunJson, runClosure, runFile,
  RUN_KEY, RUN_RECORD, runLockWait } from './research-run.ts';
import type { RunLockOptions } from './research-run.ts';
import { VERDICT_FILE } from './research-state.ts';
import { researchProgress } from './research-step.ts';
import { LOCK_BUSY, withWriterLock } from './writer-lock.ts';

const RESUME_LIMIT = 2;
const PAGES_PER_LANE = 2;
const LANE = 'any kind of source that bears on the question';

type ResumeOptions = Omit<RunLockOptions, 'event'> & { event?: (point: 'waiting-for-writer-lock' | 'after-resume-file') => void };
type LoadedRun = NonNullable<ReturnType<typeof loadRun>>;
type Refused = { refusal: ResumeRefusal };

function nextResumeFile(run: string): string | undefined {
  for (let number = 1; number <= RESUME_LIMIT; number++) {
    const name = `resume-${number}.json`;
    if (!runFile(run, name).entry) return name;
  }
  return undefined;
}

export function resumeUnderLock(runKey: string, { vault, run }: LoadedRun, options: ResumeOptions = {}) {
  const record = readRun(vault, runKey);
  const now = options.now ?? new Date();
  const closed = runClosure(run, record, now);
  if (closed) return { refusal: closed } satisfies Refused;
  if (runFile(run, VERDICT_FILE).entry) return { refusal: 'verdict-stored' } satisfies Refused;
  const { slots, next, stage } = researchProgress({ runKey, vault, run, record }, () => now);
  if (!slots || next === 'done' || next === 'no-pages' || next === 'stop') return { refusal: 'nothing-to-resume' } satisfies Refused;
  const file = nextResumeFile(run);
  if (!file) return { refusal: 'no-resume-left' } satisfies Refused;
  const version = record.schemaVersion;
  const { tickets, hashes } = issueRunTickets(runKey, version, slots.length);
  if (!createRunFile(run, file, { at: now.toISOString(), next })) throw new Error('research resume record already exists');
  options.event?.('after-resume-file');
  replaceRunJson(run, RUN_RECORD, { ...record, ...hashes });
  return { question: record.question, runKey, tickets, version, lanes: slots.map(() => LANE),
    pagesPerLane: PAGES_PER_LANE, resumed: true, expires: record.expires, slots, next, stage };
}

export async function resumeResearch(runKey: string, options: ResumeOptions = {}) {
  if (!RUN_KEY.test(runKey)) return { refusal: 'bad-arguments' } satisfies Refused;
  const loaded = loadRun(runKey, options);
  if (!loaded) return { refusal: 'no-run' } satisfies Refused;
  if (!isReviewFirst(loaded.record.schemaVersion)) return { refusal: 'old-run' } satisfies Refused;
  try {
    return await withWriterLock(loaded.vault, `${runKey}-resume`, runLockWait(options), () => resumeUnderLock(runKey, loaded, options));
  } catch (error) {
    if (error === LOCK_BUSY) return { refusal: 'lock-busy' } satisfies Refused;
    throw error;
  }
}
