import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

// Source-scan guard. It reads skill files, two of them code (lesson.css and quiz.js), as text because
// it guards how many words a task makes a session read. Each ceiling is the present count and may only fall.
const TASKS = [
  {
    task: 'build a short lesson',
    ceiling: 6763,
    files: [
      'skills/research-teach/SKILL.md', // the skill the request loads
      'skills/research-teach/SHORT-FORMAT.md', // SKILL.md, Steps of a session, 1: "follow [SHORT-FORMAT.md]"
      'skills/research-teach/PROBE-EVIDENCE.md', // SKILL.md, step 3, "in either format"; SHORT-FORMAT.md says it applies
      'skills/research-teach/short-examples/hands-on.html', // SHORT-FORMAT.md starts a hands-on page from a copy of it
      'skills/research-claims-gate/SKILL.md', // the skill that gates the page
    ],
  },
  {
    task: 'build a long lesson',
    ceiling: 21211,
    files: [
      'skills/research-teach/SKILL.md', // the skill the request loads
      'skills/research-teach/PROBE-EVIDENCE.md', // SKILL.md, Steps of a session, 3, "in either format"
      'skills/research-teach/LONG-BUILD.md', // SKILL.md, step 4: "Read [LONG-BUILD.md]"
      'skills/research-teach/TASK-AND-LAB.md', // SKILL.md, step 4: only for a checked task, a lab or a terminal recording
      'skills/research-teach/LESSON-FORMAT.md', // PROBE-EVIDENCE.md and LONG-BUILD.md §4: the plan, the shape and the page follow it
      'skills/research-teach/assets/lesson.css', // LONG-BUILD.md §4: "Read `assets/` before writing"; step 4 copies it there
      'skills/research-teach/assets/quiz.js', // the same two sentences
      'skills/research-teach/assets/reading.html', // the same two sentences
      'skills/research-claims-gate/SKILL.md', // LONG-BUILD.md §5: the skill that gates the draft
    ],
  },
];

for (const { task, ceiling, files } of TASKS) {
  test(`the files a session reads to ${task} hold exactly the recorded number of words`, () => {
    let total = 0;
    const counts = files.map((file) => {
      const url = new URL(`../${file}`, import.meta.url);
      assert.ok(existsSync(url), `${file} is on the list to ${task} and does not exist: correct the list`);
      const words = (readFileSync(url, 'utf8').match(/[^ \t\n\v\f\r]+/g) ?? []).length; // as wc -w counts
      total += words;
      return `  ${words} ${file}`;
    });
    const advice = total > ceiling
      ? `${total - ceiling} above the ceiling of ${ceiling}. The ceiling may only fall: cut as many words from these files`
      : `${ceiling - total} below the ceiling of ${ceiling}. Record the new ceiling in test/task-words.test.mjs: ${total}`;
    assert.ok(total === ceiling, `To ${task} a session reads ${total} words, ${advice}\n${counts.join('\n')}`);
  });
}
