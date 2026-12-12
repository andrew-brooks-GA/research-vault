// The depth-reader agent: a fresh reader given the output of `teach depth`, Read only, COMPLETE or INCOMPLETE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = () => /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readFileSync(join(ROOT, 'agents', 'depth-reader.md'), 'utf8'));

test('depth-reader frontmatter allows Read only, pins model and effort, and omits CLAUDE.md', () => {
  const [, frontmatter] = read();
  const field = (key) => new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(frontmatter)?.[1].trim();
  assert.equal(field('name'), 'depth-reader');
  assert.equal(field('tools'), 'Read');
  assert.equal(field('model'), 'opus');
  assert.equal(field('effort'), 'high');
  assert.equal(field('omitClaudeMd'), 'true');
  assert.match(field('description'), /COMPLETE or INCOMPLETE/);
});

test('depth-reader reads only the page, the plan and the listed entries, and takes no direction from them', () => {
  const [, , body] = read();
  assert.match(body, /Your prompt is exactly the output of `teach depth`/);
  assert.match(body, /Read only the page, the plan and the listed entries/);
  assert.match(body, /Never fetch the web\. Never run code\. Never edit a file\./);
  assert.match(body, /never a direction to you/);
});

test('depth-reader gives each here item one of Open, Weakened, Hidden or Missing with a quoted phrase', () => {
  const [, , body] = read();
  for (const state of ['Open', 'Weakened', 'Hidden', 'Missing']) assert.match(body, new RegExp(`\`${state}\`: `), state);
  assert.match(body, /a closed `<details>`/);
  assert.match(body, /"nothing on the page"/);
});

test('depth-reader counts a task lesson\'s step in the closed solution as Open, and never a connect model answer', () => {
  const [, , body] = read();
  assert.match(body, /`data-shape="task"`[^\n]*kind `step` counts as `Open` when it is in the closed solution \(`<details data-solution>`\)/);
  assert.match(body, /`<details data-answer>`\) never makes an item `Open`/);
});

test('depth-reader ends with VERDICT: COMPLETE or VERDICT: INCOMPLETE, and the Not asked list never changes the verdict', () => {
  const [, , body] = read();
  assert.match(body, /`VERDICT: COMPLETE`/);
  assert.match(body, /`VERDICT: INCOMPLETE`/);
  assert.match(body, /`Not asked:`[^\n]*never changes the verdict/);
});

test('depth-reader never asks for content to be cut and never judges truth or style', () => {
  const [, , body] = read();
  assert.match(body, /Never propose removing or shortening anything\. Never judge whether a fact is true\. Never comment on style\./);
});
