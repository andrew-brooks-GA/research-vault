import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readPath } from '../bin/lib/lesson-format.ts';
import { buildRubric, decideCodeLines, rubricEvidence } from '../bin/lib/rubric.ts';
import { courseKind, isReadingCourse } from '../bin/lib/teach.ts';

const ID = '0004-compose';
const mission = `# Mission
## Why
- This is not a requirement.
## Success looks like
- Find the total myself.
- Explain why the total changes.
## Floor
### Known tools
- Bash
- sed
### Known terms
- pipeline
## Out of scope
- Cloud accounts.
## Constraints
- Depth: tasks first
- Hints:  always
- PATH REVIEWS: no
- Reminders: none
- DRAFT: no
- Task environment: local
- Use plain words.
- Keep it short.
`;

function workspace(t, { answer = mission, path = 'tool: awk', title = 'Find the total' } = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'rv-rubric-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeFileSync(join(ws, 'MISSION.md'), answer);
  writeFileSync(join(ws, 'PATH.md'), `4. ${title} | ${path} | lesson: ${ID}\n`);
  const evidence = join(ws, 'evidence', '0004');
  mkdirSync(evidence, { recursive: true });
  for (const name of ['setup.sh', 'check.sh', 'solution.sh']) writeFileSync(join(evidence, name), '# Task fixture\n');
  writeFileSync(join(evidence, 'requirements.json'), JSON.stringify({
    version: 1,
    requirements: ['total', 'explain'].map((id) => ({ id, text: id, read: ID + '.html', records: [] })),
  }));
  return ws;
}

const rubric = (ws) => buildRubric(ws, readPath(ws, { answers: true })[0]);
const EXAMPLE_FIRST = "The page shows a worked example before the task: the procedure's commands run on another object, with what they print. The task asks for a different result than the example reached, and the commands that reach the task's own result are not printed where the learner sees them before trying.";
const TASK_FIRST = { id: 'task-first', absence: true, from: 'Depth: tasks first', by: 'reader', text: "The task comes before the page shows what the task's commands print. The page does not show the output of the task's commands, or of the same commands on another object, before the task." };
const expected = [
  { id: 'task-checked', absence: false, from: 'Depth: tasks first', by: 'code', shape: 'task', text: 'The lesson is a checked task: evidence/NNNN/ holds setup.sh, check.sh, solution.sh and requirements.json. The lesson uses data-shape="task".' },
  { id: 'task-result', absence: false, from: 'Depth: tasks first', by: 'reader', text: 'The page gives the learner a task: it states a result to reach, and it does not print the commands that reach that result where the learner sees them before trying. Commands inside a hint or a solution that the learner must open do not count.' },
  { id: 'example-first', absence: false, from: 'Depth: tasks first', by: 'reader', text: EXAMPLE_FIRST },
  { id: 'hints', absence: false, from: 'Hints:  always', by: 'code', text: 'The page holds one closed hint for each requirement id of requirements.json: an element <details data-hint="<id>"> without the attribute open.' },
  { id: 'known-tools', absence: true, from: 'Bash, sed', by: 'reader', text: 'The page does not teach these tools: bash, sed. It does not explain what one of their commands or options does, and it does not walk the learner through one of their commands with its output. Stating a limit, an exception or a behaviour of one of these tools that the lesson\'s subject depends on is not teaching the tool.' },
  { id: 'path-tool', absence: false, from: 'tool: awk', by: 'reader', text: 'awk is the tool the page teaches, and what the page asks the learner to do makes the learner use it.' },
  { id: 'success', absence: false, from: 'Find the total myself. / Explain why the total changes.', by: 'reader', text: "The page names the line of the list below that the lesson serves: it gives that line's own words, whole or in part, and says that the lesson serves it. A sentence that only has the same subject as a line does not count. What the page asks the learner to do proves a part of that line.\n- Find the total myself.\n- Explain why the total changes." },
  { id: 'out-of-scope', absence: true, from: 'Cloud accounts.', by: 'reader', text: 'The page does not teach a subject of this list:\n- Cloud accounts.' },
  { id: 'constraint-1', absence: false, from: 'Use plain words.', by: 'reader', text: "The page respects this, in the learner's words: Use plain words." },
  { id: 'constraint-2', absence: false, from: 'Keep it short.', by: 'reader', text: "The page respects this, in the learner's words: Keep it short." },
];

test('the rubric builds the fixed interview requirements in order', (t) => {
  assert.deepEqual(rubric(workspace(t)), expected);
});

// Stage D, P19: the Proof section and a serves: field are read by no rubric line, so they change no fit hash.
test('a Proof section in the mission and a serves field on the path line leave the rubric lines as they were', (t) => {
  const ws = workspace(t, { answer: `${mission}## Proof\n- 1: do\n- 2: explain\n`, path: 'tool: awk | serves: 1, 2' });
  assert.deepEqual(rubric(ws), expected);
});

test('the same mission and path give the same ordered rubric on each read', (t) => {
  const ws = workspace(t);
  assert.deepEqual(rubric(ws), expected);
  assert.deepEqual(rubric(ws), expected);
});

test('the rubric quotes the terms field when the path has no tool', (t) => {
  const ws = workspace(t, { path: 'Terms: total, subtotal' });
  assert.deepEqual(rubric(ws).filter(({ id }) => id.startsWith('path-')), [
    { id: 'path-terms', absence: false, from: 'Terms: total, subtotal', by: 'reader', text: 'The page teaches these terms: total, subtotal.' },
  ]);
});

// A path line carries only what is new to the learner, so tool: or terms: means the procedure is new: a worked example comes first.
const orderLines = (ws) => rubric(ws).filter(({ id }) => id === 'example-first' || id === 'task-first');
for (const [description, options, lines] of [
  ['a tool', { path: 'tool: awk' }, [{ id: 'example-first', absence: false, from: 'Depth: tasks first', by: 'reader', text: EXAMPLE_FIRST }]],
  ['terms', { path: 'terms: total, subtotal' }, [{ id: 'example-first', absence: false, from: 'Depth: tasks first', by: 'reader', text: EXAMPLE_FIRST }]],
  ['neither a tool nor terms', { path: 'serves: 1' }, [TASK_FIRST]],
  ['a tool on a Project line', { path: 'tool: awk', title: 'Project: find the total' }, [TASK_FIRST]],
  ['terms on a Project line', { path: 'terms: total', title: 'Project: find the total' }, [TASK_FIRST]],
]) {
  test(`in a tasks course a path line with ${description} gets ${lines[0].id} and not the other`, (t) => {
    assert.deepEqual(orderLines(workspace(t, options)), lines);
  });
}

test('example-first stands where task-first stood, after task-result', (t) => {
  assert.deepEqual(rubric(workspace(t, { path: 'serves: 1' })).slice(0, 3).map(({ id }) => id), ['task-checked', 'task-result', 'task-first']);
  assert.deepEqual(rubric(workspace(t)).slice(0, 3).map(({ id }) => id), ['task-checked', 'task-result', 'example-first']);
});

test('a Learns best bullet gives no constraint line and a Session length bullet still gives one (issue 158)', (t) => {
  const answer = mission.replace('- Use plain words.\n', '- Learns best: diagram first\n- LEARNS BEST : read\n- Session length: 30 minutes\n- Use plain words.\n');
  assert.deepEqual(rubric(workspace(t, { answer })).filter(({ id }) => id.startsWith('constraint-')).map(({ id, from }) => [id, from]),
    [['constraint-1', 'Session length: 30 minutes'], ['constraint-2', 'Use plain words.'], ['constraint-3', 'Keep it short.']]);
});

test('default hints add no rubric requirement', (t) => {
  assert.equal(rubric(workspace(t, { answer: mission.replace('- Hints:  always\n', '') })).some(({ id }) => id === 'hints'), false);
});

test('explicit hints add a requirement only for a checked task', (t) => {
  const ws = workspace(t);
  rmSync(join(ws, 'evidence', '0004', 'solution.sh'));
  assert.equal(rubric(ws).some(({ id }) => id === 'hints'), false);
});

for (const [description, first, second, met] of [
  ['one closed hint per requirement', '<details data-hint="total"></details>', '<details data-hint=explain></details>', true],
  ['a missing hint', '<details data-hint="total"></details>', '', false],
  ['a hint in a comment', '<!-- <details data-hint="total"></details> -->', '<details data-hint=explain></details>', false],
  ['an open hint', '<details data-hint="total" OPEN="false"></details>', '<details data-hint=explain></details>', false],
  ['a repeated hint', '<details data-hint="total"></details><details data-hint=total></details>', '<details data-hint=explain></details>', false],
]) {
  test(`the hints line evaluates ${description}`, (t) => {
    const ws = workspace(t);
    const results = decideCodeLines(rubric(ws), first + second, rubricEvidence(ws, ID));
    assert.deepEqual(results.find(({ id }) => id === 'hints'), { id: 'hints', met });
  });
}

for (const [value, kind] of [['tasks first', 'tasks'], ['do it unaided', 'tasks'], ['quizzes', 'quizzes'],
  ['explain it with a diagram', 'quizzes'], ['apply it to a case', 'quizzes'], ['reading', 'reading'], ['unknown', null], ['', null]]) {
  test(`course kind reads ${value || 'an absent Depth bullet'}`, (t) => {
    const depth = value ? `- Depth: ${value}\n` : '';
    const ws = workspace(t, { answer: `## Why\n- Depth: reading\n## Constraints\n${depth}` });
    assert.equal(courseKind(ws), kind);
    assert.equal(isReadingCourse(ws), kind === 'reading');
  });
}


test('reading course success and tool requirements leave activities out', (t) => {
  const ws = workspace(t, { answer: mission.replace('Depth: tasks first', 'Depth: reading') });
  assert.deepEqual(rubric(ws).filter(({ id }) => id === 'success' || id === 'path-tool').map(({ text }) => text), [
    'awk is the tool the page teaches.',
    "The page names the line of the list below that the lesson serves: it gives that line's own words, whole or in part, and says that the lesson serves it. A sentence that only has the same subject as a line does not count.\n- Find the total myself.\n- Explain why the total changes.",
  ]);
});
