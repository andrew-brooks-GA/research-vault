import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

// Source-scan guard: count how many words a session reads from the skill files.
// Each ceiling is the present count and may only fall.
const TASKS = [
  {
    task: 'build a short lesson',
    ceiling: 5384,
    files: [
      'skills/research-teach/SKILL.md', // the skill the request loads
      'skills/research-teach/SHORT-FORMAT.md', // SKILL.md, Steps of a session, 3: "Follow [SHORT-FORMAT.md]"
      'skills/research-teach/PROBE-EVIDENCE.md', // SKILL.md, step 2; SHORT-FORMAT.md says it applies
      'skills/research-teach/short-examples/hands-on.html', // SHORT-FORMAT.md starts a hands-on page from a copy of it
      'skills/research-claims-gate/SKILL.md', // the skill that gates the page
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
