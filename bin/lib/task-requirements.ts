import { sha256Hex } from './hash.ts';
import { assertInsideWorkspaceFolder } from './containment.ts';
// Reads and validates a checked task's requirements file.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHECKER_VERSION, LAB_ID_RE, isLabText } from './labs.ts';
import { LOCAL_ID_RE, RECORD_ID_RE } from './lesson-format.ts';
import { show } from './escape.ts';
import { isRecord, isIntegerInRange, parseJson } from './unknowns.ts';

const CHECK_TIMEOUT_DEFAULT_S = 60;
const CHECK_TIMEOUT_MAX_S = 600;
const REQUIREMENT_TEXT_MAX = 300;

export const TASK_SCRIPTS = ['setup.sh', 'check.sh', 'solution.sh'];
export const TASK_REQUIREMENTS_FILE = 'requirements.json';
export const TASK_EVIDENCE_FILES = [...TASK_SCRIPTS, TASK_REQUIREMENTS_FILE];

export const missingTaskFiles = (hasFile: (name: string) => boolean): string[] => TASK_EVIDENCE_FILES.filter((name) => !hasFile(name));

export type Requirement = { id: string; text: string; read: string; records: string[]; procedures?: string[] };
type RequirementsResult = { checkerVersion?: number; timeout: number; requirements: unknown[]; problems: string[] };

const TASK_ID_RE = LAB_ID_RE;
const KEYS = ['id', 'text', 'records', 'read'];
const extraKey = (record: Record<string, unknown>, keys: readonly string[]) => Object.keys(record).find((key: string) => !keys.includes(key));
const recordIds = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.every((id: unknown) => typeof id === 'string');
export const requirementShape = (requirement: unknown): requirement is Requirement => isRecord(requirement) && typeof requirement.id === 'string' &&
  typeof requirement.text === 'string' && typeof requirement.read === 'string' && recordIds(requirement.records);

export const procedureIds = (ids: unknown): ids is string[] => recordIds(ids) && new Set(ids).size === ids.length && ids.every(id => id !== 'none' && LOCAL_ID_RE.test(id));

// evidence/NNNN/requirements.json: { timeout (seconds), requirements, problems }. With any problem, the timeout is 60
// and the list holds only the requirements whose id, text and read are valid, so the lint can still check each read
// and text; a value the file holds that broke its rule is printed through show.
export function readRequirements(ws: string, lessonNumber: string): RequirementsResult {
  const file = join(ws, 'evidence', lessonNumber, TASK_REQUIREMENTS_FILE);
  if (!existsSync(file)) return failedRequirements([`evidence/${lessonNumber}/requirements.json is missing`]);
  return readRequirementsFile(ws, file);
}

export function readRequirementsFile(ws: string, file: string): RequirementsResult {
  if (!existsSync(file)) return failedRequirements(['requirements.json is missing']);
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return failedRequirements(['requirements.json is not JSON']); }
  const data = parseRequirementsDocument(text);
  if ('problem' in data) return failedRequirements([data.problem]);
  return validateRequirements(ws, data.doc, data.requirements);
}

const failedRequirements = (problems: string[], requirements: unknown[] = []): RequirementsResult =>
  ({ timeout: CHECK_TIMEOUT_DEFAULT_S, requirements, problems });

// Read the authored requirement entries so checks on their ids can use the exact file bytes.
export function parseRequirementsDocument(text: string): { doc: Record<string, unknown>; requirements: unknown[] } | { problem: string } {
  let doc: unknown;
  try { doc = parseJson(text); } catch { return { problem: 'requirements.json is not JSON' }; }
  if (!isRecord(doc)) return { problem: 'requirements.json is not a JSON object' };
  return { doc, requirements: Array.isArray(doc.requirements) ? doc.requirements : [] };
}

function validateRequirements(ws: string, doc: Record<string, unknown>, list: unknown[]): RequirementsResult {
  const problems = [];
  const extra = extraKey(doc, ['version', 'timeout', 'requirements', 'checkerVersion']);
  if (extra !== undefined) problems.push(`requirements.json has the key ${show(extra)}, which is not allowed`);
  if (doc.checkerVersion !== undefined && doc.checkerVersion !== CHECKER_VERSION) problems.push('checkerVersion must be 2 when present');
  if (doc.version !== 1) problems.push('version must be 1');
  const { timeout } = doc;
  const timeoutOk = isIntegerInRange(timeout, 1, CHECK_TIMEOUT_MAX_S);
  if (timeout !== undefined && !timeoutOk) problems.push(`timeout must be a whole number of seconds from 1 to ${CHECK_TIMEOUT_MAX_S}`);
  if (!list.length) problems.push('requirements must be a list of one or more');
  const seen = new Set<unknown>();
  const usable = [];
  for (const [index, requirement] of list.entries()) {
    const at = `requirement ${index + 1}`;
    if (!isRecord(requirement)) { problems.push(`${at} is not an object`); continue; }
    const unexpectedKey = extraKey(requirement, [...KEYS, 'procedures']);
    if (unexpectedKey !== undefined) { problems.push(`${at} has the key ${show(unexpectedKey)}, which is not allowed`); continue; }
    if (KEYS.some((key: string) => !Object.hasOwn(requirement, key))) { problems.push(`${at} needs id, text, records and read`); continue; }
    const before = problems.length;
    const { id, records } = requirement;
    if (requirement.procedures !== undefined && !procedureIds(requirement.procedures)) problems.push(`${at}: procedures must be unique procedure ids (not none)`);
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
  if (problems.length) return failedRequirements(problems, usable);
  if (!list.every(requirementShape)) throw new Error('readRequirements: expected validated requirements');
  return { ...(doc.checkerVersion === CHECKER_VERSION ? { checkerVersion: doc.checkerVersion } : {}), timeout: timeoutOk ? timeout : CHECK_TIMEOUT_DEFAULT_S, requirements: list, problems };
}

// Shared revision for standalone check results; independent of paths and timestamps.
export function checkRevision(ws: string, number: string): string {
  if (!/^\d{4}$/.test(number)) throw new Error('invalid task identity');
  const evidence = join(ws, 'evidence');
  const files = ['requirements.json', 'check.sh'].map(name => {
    const file = join(evidence, number, name);
    assertInsideWorkspaceFolder(ws, evidence, file, { regular: true });
    return readFileSync(file, 'utf8');
  });
  return sha256Hex(JSON.stringify(['check-v2', ...files]));
}
