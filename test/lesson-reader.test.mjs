// The lesson-reader agent: a fresh reader with no context, Read only, READS or REVISE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const raw = readFileSync(join(ROOT, 'agents', 'lesson-reader.md'), 'utf8');
const fm = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
const field = (k) => new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(fm[1])?.[1].trim();

test('lesson-reader frontmatter allows Read only, pins model and effort, and omits CLAUDE.md', () => {
  assert.ok(fm, 'frontmatter present');
  assert.equal(field('name'), 'lesson-reader');
  assert.equal(field('tools'), 'Read');
  assert.equal(field('model'), 'opus');
  assert.equal(field('effort'), 'high');
  assert.equal(field('omitClaudeMd'), 'true');
});

test('lesson-reader body reads only the lesson and ends with READS or REVISE', () => {
  assert.match(fm[2], /Read only that file\. Never read MISSION\.md, NOTES\.md, GATE-LOG\.md/);
  assert.match(fm[2], /Never fetch the web\. Never run code\. Never edit a file\./);
  assert.match(fm[2], /VERDICT: READS/);
  assert.match(fm[2], /VERDICT: REVISE/);
  assert.match(fm[2], /Do not comment on whether the facts are true/);
  assert.match(fm[2], /the model, fact and example blocks tell one story/, 'Thread check reads the three (spec 41)');
});

// Stage D, P20 and P19: the closed model answer of a connect prompt, and the new-case rule for an apply item.
test('lesson-reader leaves the closed model answer of a connect prompt out of its reading', () => {
  assert.match(fm[2], /Leave closed hints, the closed solution and the closed model answer of a `connect` prompt out of your reading of the page's teaching\./);
});

test('lesson-reader checks that a quiz item meant to test applying uses an object the page did not show', () => {
  assert.match(fm[2], /\*\*Quiz\.\*\*[^\n]*An item meant to test applying uses an object the page did not show/);
});

// Source-scan guards for the owner's 2026-12-13 lesson checks; reader behaviour is not tested.
test('source scan: lesson-reader quotes both contradictory sentences', () => {
  const lesson = fm[2].split('## README mode')[0];
  assert.ok(lesson.includes('9. **Contradictions.** Two sentences of the page that cannot both be true for the learner. Quote both.'));
});

test('source scan: lesson-reader names setup missing before the first step', () => {
  const lesson = fm[2].split('## README mode')[0];
  assert.ok(lesson.includes('10. **Before the first step.** What the learner must have on the machine, or must have running, before the first step or command, that the page does not name before that step. Name the step and what is missing.'));
});

test('source scan: lesson-reader quotes words missing their meaning for the learner', () => {
  const lesson = fm[2].split('## README mode')[0];
  assert.ok(lesson.includes('11. **Meaning for the learner.** A word or phrase whose meaning for the learner the page does not state where it first appears: what it means for what they do, see or keep. Quote it.'));
});

test('lesson-reader has a README mode that reads a workspace README.md as a newcomer and reports terms, register and setup (issue 66)', () => {
  assert.match(fm[2], /^## README mode$/m);
  assert.match(fm[2], /When the path is a workspace's `README\.md`, read it as a newcomer who has not opened a lesson/);
  assert.match(fm[2], /\*\*Terms\.\*\*[\s\S]*\*\*Register\.\*\*[\s\S]*\*\*Setup\.\*\*/);
  assert.match(fm[2], /`VERDICT: READS` or `VERDICT: REVISE` as for a lesson/);
});
