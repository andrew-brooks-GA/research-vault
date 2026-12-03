// Reads and validates a checked task's requirements file.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LAB_ID_RE, isLabText } from './labs.ts';
import { RECORD_ID_RE } from './lesson-format.ts';
import { show } from './escape.ts';
import { isRecord, isIntegerInRange, parseJson } from './unknowns.ts';

const CHECK_TIMEOUT_DEFAULT_S = 60;
const CHECK_TIMEOUT_MAX_S = 600;
const REQUIREMENT_TEXT_MAX = 300;

export type Requirement = { id: string; text: string; read: string; records: string[] };
type RequirementsResult = { timeout: number; requirements: unknown[]; problems: string[] };

const TASK_ID_RE = LAB_ID_RE;
const KEYS = ['id', 'text', 'records', 'read'];
const extraKey = (record: Record<string, unknown>, keys: readonly string[]) => Object.keys(record).find((key: string) => !keys.includes(key));
const recordIds = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.every((id: unknown) => typeof id === 'string');
export const requirementShape = (requirement: unknown): requirement is Requirement => isRecord(requirement) && typeof requirement.id === 'string' &&
  typeof requirement.text === 'string' && typeof requirement.read === 'string' && recordIds(requirement.records);

// evidence/NNNN/requirements.json: { timeout (seconds), requirements, problems }. With any problem, the timeout is 60
// and the list holds only the requirements whose id, text and read are valid, so the lint can still check each read
// and text; a value the file holds that broke its rule is printed through show.
export function readRequirements(ws: string, lessonNumber: string): RequirementsResult {
  const fail = (problems: string[], requirements: unknown[] = []) => ({ timeout: CHECK_TIMEOUT_DEFAULT_S, requirements, problems });
  const file = join(ws, 'evidence', lessonNumber, 'requirements.json');
  if (!existsSync(file)) return fail([`evidence/${lessonNumber}/requirements.json is missing`]);
  let doc: unknown;
  try { doc = parseJson(readFileSync(file, 'utf8')); } catch { return fail(['requirements.json is not JSON']); }
  if (!isRecord(doc)) return fail(['requirements.json is not a JSON object']);
  const problems = [];
  const extra = extraKey(doc, ['version', 'timeout', 'requirements']);
  if (extra !== undefined) problems.push(`requirements.json has the key ${show(extra)}, which is not allowed`);
  if (doc.version !== 1) problems.push('version must be 1');
  const { timeout, requirements } = doc;
  const timeoutOk = isIntegerInRange(timeout, 1, CHECK_TIMEOUT_MAX_S);
  const list: unknown[] = Array.isArray(requirements) ? requirements : [];
  if (timeout !== undefined && !timeoutOk) problems.push(`timeout must be a whole number of seconds from 1 to ${CHECK_TIMEOUT_MAX_S}`);
  if (!list.length) problems.push('requirements must be a list of one or more');
  const seen = new Set<unknown>();
  const usable = [];
  for (const [index, requirement] of list.entries()) {
    const at = `requirement ${index + 1}`;
    if (!isRecord(requirement)) { problems.push(`${at} is not an object`); continue; }
    const unexpectedKey = extraKey(requirement, KEYS);
    if (unexpectedKey !== undefined) { problems.push(`${at} has the key ${show(unexpectedKey)}, which is not allowed`); continue; }
    if (KEYS.some((key: string) => !Object.hasOwn(requirement, key))) { problems.push(`${at} needs id, text, records and read`); continue; }
    const before = problems.length;
    const { id, records } = requirement;
    if (typeof id !== 'string' || !TASK_ID_RE.test(id)) problems.push(`${at}: id ${show(id)} does not match ^[a-z][a-z0-9-]{0,39}$`);
    else if (id === 'all') problems.push(`${at}: id "all" is reserved for --answered all`);
    else if (seen.has(id)) problems.push(`${at}: id ${id} is repeated`);
    seen.add(id);
    for (const textField of ['text', 'read']) if (!isLabText(requirement[textField], REQUIREMENT_TEXT_MAX)) problems.push(`${at}: ${textField} must be 1 to ${REQUIREMENT_TEXT_MAX} characters with no control, line-separator or bidi character`);
    if (problems.length === before) usable.push(requirement);
    if (!recordIds(records)) problems.push(`${at}: records must be a list of learning-record ids`);
    else for (const id of records) {
      if (!RECORD_ID_RE.test(id) || !existsSync(join(ws, 'learning-records', `${id}.md`))) problems.push(`${at}: record ${RECORD_ID_RE.test(id) ? id : show(id)} is not in learning-records/`);
    }
  }
  if (problems.length) return fail(problems, usable);
  if (!list.every(requirementShape)) throw new Error('readRequirements: expected validated requirements');
  return { timeout: timeoutOk ? timeout : CHECK_TIMEOUT_DEFAULT_S, requirements: list, problems };
}
