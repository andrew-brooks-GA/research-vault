// Entry used by the portable wrappers. All checker semantics live in task-runtime.ts.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { machineLines, parseChecker, reportLines, runChecker, runSetup, checkAttempt } from './task-runtime.ts';
import { checkRevision, readRequirements, requirementShape } from './task-requirements.ts';
import { assertInsideWorkspaceFolder } from './containment.ts';
import { MS_PER_SECOND } from './time.ts';
import { isRecord, parseJson } from './unknowns.ts';

const RESULT_VERSION = 2;
const LESSON_DIGITS = 4;
const JSON_INDENT = 2;
type Options = { out: (line: string) => void; now?: Date; runner?: typeof runChecker };
export async function standaloneTask(ws: string, args: string[], { out, now = new Date(), runner = runChecker }: Options): Promise<number> {
  try {
    const [action, ...rest] = args;
    const number = rest.find(value => /^\d{1,4}$/.test(value))?.padStart(LESSON_DIGITS, '0');
    if (!number || !['check', 'reset'].includes(action ?? '') || rest.some(value => !/^\d{1,4}$/.test(value) && !['--hints', '--no-hints', '--machine'].includes(value))) throw new Error('arguments');
    if (rest.includes('--machine') && (action !== 'check' || rest.includes('--hints') || rest.includes('--no-hints'))) throw new Error('arguments');
    const manifest = parseJson(readFileSync(join(ws, 'export.json'), 'utf8'));
    if (!isRecord(manifest) || manifest.version !== RESULT_VERSION || typeof manifest.course !== 'string' || typeof manifest.export !== 'string' || !isRecord(manifest.tasks)) throw new Error('manifest');
    const task = manifest.tasks[number];
    if (!isRecord(task) || typeof task.lesson !== 'string') throw new Error('task');
    if (action === 'reset') {
      const setup = await runSetup(ws, number, { signals: process });
      if (setup.problem || setup.code !== 0) { out('Reset did not complete.'); return RESULT_VERSION; }
      return 0;
    }
    const metadata = readRequirements(ws, number);
    if (metadata.problems.length || metadata.checkerVersion !== RESULT_VERSION) throw new Error('requirements');
    const requirements = metadata.requirements.filter(requirementShape);
    const attempts = join(ws, 'attempts');
    assertInsideWorkspaceFolder(ws, attempts);
    const result = await runner(ws, number, { signals: process, timeoutMs: metadata.timeout * MS_PER_SECOND });
    if ('problem' in result) { out('Checker could not complete.'); return RESULT_VERSION; }
    const parsed = parseChecker(requirements, result, RESULT_VERSION);
    if ('problem' in parsed) { out(parsed.problem); return RESULT_VERSION; }
    if (rest.includes('--machine')) {
      for (const line of machineLines(requirements, parsed)) out(line);
      return parsed.failed.length ? 1 : 0;
    }
    const hints = !rest.includes('--no-hints') && (rest.includes('--hints') || task.hints === true);
    const revision = checkRevision(ws, number);
    const checks = { revision, ...checkAttempt(requirements, parsed) };
    const document = { format: 'research-vault-attempts', version: RESULT_VERSION, course: manifest.course, export: manifest.export,
      attempts: [{ lesson: task.lesson, at: now.toISOString(), answers: {}, skipped: [], checks }] };
    assertInsideWorkspaceFolder(ws, attempts);
    mkdirSync(attempts, { recursive: true });
    const target = join(attempts, `${randomUUID()}.json`);
    assertInsideWorkspaceFolder(ws, attempts, target);
    writeFileSync(target, JSON.stringify(document, null, JSON_INDENT) + '\n', { flag: 'wx' });
    for (const line of reportLines(requirements, parsed, { hints, n: Number(number) })) out(line);
    return parsed.failed.length ? 1 : 0;
  } catch { out('Cannot use this exported task. Check its files and arguments.'); return RESULT_VERSION; }
}
