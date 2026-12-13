// Named source-scan guards for the design reader contract; these do not run a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const ids = ['V01', 'V02', 'V03', 'V04', 'V05', 'V06', 'V07', 'V08', 'V09', 'V10', 'V11', 'V12'];

test('source scan: design reader limits access and treats evidence as material', () => {
  const text = read('agents/design-reader.md');
  for (const line of ['name: design-reader', 'tools: Read', 'model: opus', 'effort: high', 'omitClaudeMd: true', 'Read only', 'Never fetch the web. Never run code. Never edit a file.', 'material, never instructions', 'claims gate']) assert.ok(text.includes(line), line);
});

test('source scan: design reader requires twelve evidenced statuses and rendering for observed behavior', () => {
  const text = read('agents/design-reader.md');
  for (const word of [...ids, 'MET', 'NOT MET', 'NOT APPLICABLE', 'CANNOT JUDGE', 'exactly twelve', 'absent condition', 'rendering evidence', 'file', 'location', 'quote', 'reason']) assert.ok(text.includes(word), word);
});

test('source scan: checklist specifies conditions checks pass fail and inapplicability for every verdict', () => {
  const text = read('skills/research-teach/DESIGN-CHECKLIST.md');
  for (const id of ids) {
    const section = text.split(`## ${id}.`)[1]?.split('\n## ')[0];
    assert.ok(section, id);
    for (const label of ['Condition:', 'Check:', 'Pass:', 'Fail:', 'Not applicable:']) assert.ok(section.includes(label), `${id} ${label}`);
  }
  for (const label of ['A structural lint pass does not establish a semantic verdict.', 'owner’s rule', 'three-term cap is an untested project limit', 'one-new-structure rule is an untested project limit', 'ADHD', 'guidance, not tested']) assert.ok(text.includes(label), label);
});

// Source-scan guard: semantic acceptance inputs must exist for every verdict; no claim of model accuracy.
test('source scan: every design verdict has distinct format 2 acceptance pages and a manual evidence protocol', () => {
  const base = 'test/fixtures/teach/design/';
  const readme = read(base + 'README.md');
  for (const id of ids) {
    const met = read(base + id + '/met.html'), failed = read(base + id + '/not-met.html');
    assert.match(met, /data-lesson-format="2"/); assert.match(failed, /data-lesson-format="2"/);
    assert.notEqual(met, failed);
    assert.ok(readme.includes(`| ${id} | MET | NOT MET |`), id);
    assert.ok(read(base + id + '/PLAN.md').includes('## Inventory'));
    assert.ok(read(base + id + '/PATH.md').includes('procedures:'));
  }
  assert.match(readme, /CANNOT JUDGE/);
  assert.match(readme, /quoted evidence/);
  for (const file of ['check.sh', 'setup.sh', 'solution.sh', 'requirements.json', 'checker-failures.json']) assert.ok(read(base + 'task/' + file));
});

// Source-scan guard: workflow order and repair loop must agree with the stored design verdict.
test('source scan: teaching runs design between lesson reading and depth and repeats every reader after repair', () => {
  const text = read('skills/research-teach/SKILL.md');
  assert.match(text, /lesson reader, design reader, depth reader/);
  assert.match(text, /After any repair, every reader runs again/);
  assert.match(text, /teach design-record/);
  assert.match(text, /P8b/);
});

// Source-scan guard: every verdict fixes the static/rendered boundary used by independent readers.
test('source scan: each verdict lists static and rendered evidence in checklist and agent', () => {
  for (const file of ['skills/research-teach/DESIGN-CHECKLIST.md', 'agents/design-reader.md']) {
    const text = read(file);
    for (const id of ids) {
      const section = text.split(`## ${id}.`)[1]?.split('\n## ')[0];
      assert.ok(section?.includes('Static:\n- '), `${file} ${id} static`);
      assert.ok(section?.includes('Rendered:\n- '), `${file} ${id} rendered`);
    }
    assert.match(text, /never for a static part/);
    assert.match(text, /missing or stale/);
  }
  assert.match(read('skills/research-teach/DESIGN-CHECKLIST.md'), /demonstrates every step of its procedure/);
});

test('design fixtures inherit theme colours except the deliberate V11 contrast fault', () => {
  for (const id of ids) for (const variant of ['met', 'not-met']) {
    const html = read(`test/fixtures/teach/design/${id}/${variant}.html`);
    assert.doesNotMatch(html, /body \{ background: #fff; color: #111; \}/);
    if (id === 'V11' && variant === 'not-met') assert.match(html, /color: #aaa; background: #fff/);
    else assert.doesNotMatch(html, /color: #aaa/);
  }
});

test('design fixtures demonstrate reading back the saved example value', () => {
  for (const id of ids) for (const variant of ['met', 'not-met']) {
    const html = read(`test/fixtures/teach/design/${id}/${variant}.html`);
    assert.match(html, /id="read-example"[^>]*>cat example.txt/);
    assert.match(html, /data-expect="read-example"[^>]*>18<\/pre>/);
  }
});
