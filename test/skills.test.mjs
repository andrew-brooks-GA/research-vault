import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FLOATING } from '../bin/lib/fill.ts';
import { slugify } from '../bin/lib/ids.ts';
import { UNPROTECTED_RESEARCH_WARNING } from '../bin/lib/research-warning.ts';
import { MENTION_RE } from '../bin/lib/teach-export.ts';
import { context, extract } from '../scripts/deps.ts';
import { readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const WORKFLOW = join('skills', 'research-orchestrate', 'workflow');
const PROTECTED_WORKFLOW = join('skills', 'research-orchestrate', 'protected-workflow');
const ctx = context();
const skillMarkdown = ctx.files.filter(f => /^skills\/[^/]+\/.+\.md$/.test(f));
const skillAndCommandMarkdown = [...skillMarkdown, ...ctx.files.filter(f => /^commands\/[^/]+\.md$/.test(f))];
const readBody = file => read(file).replace(/^---\n[\s\S]*?\n---\n/, '');
const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

// Guard the owner decision of 2026-12-13: workspace instructions also apply without a terminal beside the page.
test('source scan: lesson workspace instructions apply in whatever terminal the learner uses', () => {
  const format = read('skills/research-teach/LESSON-FORMAT.md');
  const paragraph = format.split('\n').find(line => line.startsWith('A step whose commands need a folder'));
  assert.ok(paragraph);
  assert.ok(paragraph.includes('The step tells the learner to change to the workspace folder before the first command that needs it, in whatever terminal the learner uses.'));
  const example = /This sentence holds none of those phrases: "([^"]+)"/.exec(paragraph)?.[1];
  assert.equal(example, 'Before the first command that needs this folder, change to it.');
  assert.doesNotMatch(example, MENTION_RE);
  assert.doesNotMatch(paragraph, /terminal beside/);
});

// Guard copyable CLI commands against reliance on a PATH shim in Claude skill and command Markdown.
test('source scan: skills and command files contain no bare research-vault invocations', () => {
  const bare = new RegExp(`(?<![\\w./-])research-vault[ \\t]+(?:${ctx.commands.join('|')})\\b`);
  for (const file of skillAndCommandMarkdown) {
    assert.doesNotMatch(read(file), bare, file);
  }
});

// Guard plugin document pointers in skill and command bodies against resolving in the user's repo.
// Only a resolving relative link destination is exempt. Link labels and code examples still count.
test('source scan: skill and command document pointers use the plugin root or resolving relative links', () => {
  const bare = /(?<![\w-]|\$\{CLAUDE_PLUGIN_ROOT\}\/)docs\/(?:[\w.-]+\/)*[\w.-]+\.md\b/;
  const markup = /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$|(`+)[^\n]*?\2|((?<!\\)\[[^\]\n]+\]\()([.\w][\w./-]*)((?:#[^)\s]*)?(?:[ \t]+"[^"\n]*")?\))/gm;
  for (const file of skillAndCommandMarkdown) {
    const body = readBody(file).replace(markup, (match, _fence, _code, label, target, suffix) =>
      target && bare.test(target) && isFile(resolve(ROOT, dirname(file), target)) ? label + suffix : match);
    assert.equal(bare.exec(body)?.[0], undefined, file);
  }
});

test('source scan: plugin-root document pointers name existing repository files', () => {
  const rooted = /\$\{CLAUDE_PLUGIN_ROOT\}\/(docs\/(?:[\w.-]+\/)*[\w.-]+\.md)\b/g;
  for (const file of skillAndCommandMarkdown) {
    for (const [, target] of readBody(file).matchAll(rooted)) {
      assert.ok(isFile(join(ROOT, target)), `${file} names missing document ${target}`);
    }
  }
});

test('skills that use the CLI define its plugin-root entry point', () => {
  const definition = '- CLI: `node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs"`.';
  const usingCLI = new Set(skillMarkdown.filter(f => extract(f, read(f), ctx).some(e => e.kind === 'invokes-cli'))
    .map(f => f.split('/')[1]));
  for (const name of usingCLI) {
    const file = `skills/${name}/SKILL.md`;
    assert.ok(read(file).split('\n').some(line => line.startsWith(definition)), file);
  }
});

test('research-claims-gate skill exists with the expected frontmatter', () => {
  // Regex, not parseFrontmatter: the vault parser rejects the `argument-hint` key.
  const [, fm, body] = read('skills/research-claims-gate/SKILL.md').match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.match(fm, /^name: research-claims-gate$/m);
  assert.match(fm, /^description: Use when a draft that cites vault evidence is about to be shown, sent or taught/m);
  assert.match(fm, /^argument-hint: \S/m);
  for (const s of ['check --check', 'gate evidence', 'subagent_type: research-vault:claims-reviewer', 'GATE-LOG.md', 'gate record']) {
    assert.ok(body.includes(s), `skill body lacks ${s}`);
  }
});

test('research-capture skill lists every authority_basis value (spec 14 D6)', () => {
  const listed = read('skills/research-capture/SKILL.md').match(/--authority-basis <([^>]+)>/)[1].split('|');
  assert.deepEqual(listed, JSON.parse(read('schema/taxonomy.json')).authority_basis);
});

test('teach, orchestrate and authoring skills name research-claims-gate', () => {
  for (const s of ['research-teach', 'research-orchestrate', 'research-authoring']) {
    assert.match(read(`skills/${s}/SKILL.md`), /`research-claims-gate` skill/, s);
  }
  assert.match(read('skills/research-teach/SKILL.md'), /RERUNS\.md/);
  assert.match(read('skills/research-teach/SKILL.md'), /research-vault:claims-reviewer/);
});

test('teach skill no longer writes the in-draft claims-gate marker', () => {
  assert.doesNotMatch(read('skills/research-teach/SKILL.md'), /<!-- claims-gate:/);
});

test('LESSON-FORMAT.md names every block, the quiz rules and PLAN.md', () => {
  const f = read('skills/research-teach/LESSON-FORMAT.md');
  for (const b of ['mission', 'fact', 'example', 'quiz', 'step', 'sources', 'followup', 'prereq', 'note', 'complete', 'predict', 'connect', 'scaffold']) {
    assert.ok(f.includes(`\`${b}\``), `format lacks block ${b}`);
  }
  for (const s of [
    'lessons/NNNN-slug.html', 'lessons/NNNN-review-slug.html', 'reference/<slug>.html', 'data-cite', 'data-quiz', 'data-lesson',
    '"record"', 'data-introduces', 'at most three', '`model`', '<dfn>', 'PATH-FORMAT.md', 'at least 3 items', '3 non-empty options by default; 4 are allowed', 'nameable misreading', '`Not this one`', 'item 0', '1.6', 'evidence/NNNN/PLAN.md', '## Revisions', 'data-shape', 'Elements',
    'You can ask Claude follow-up questions in the terminal where this course runs.', '../assets/lesson.css', '../assets/quiz.js', 'teach lint',
  ]) {
    assert.ok(f.includes(s), `format lacks ${s}`);
  }
});

// The full format 1 example starts with a doctype; format 2 also has HTML snippets. Its body runs up to,
// not including, the closing ``` line, so it ends with the fixture's own trailing newline.
test('the format file example is byte-identical to the good fixture', () => {
  const f = read('skills/research-teach/LESSON-FORMAT.md');
  const fences = [...f.matchAll(/^```html\n(<!doctype html>\n[\s\S]*?)^```$/gm)];
  assert.equal(fences.length, 1, `html fences: ${fences.length}`);
  assert.equal(fences[0][1], read('test/fixtures/teach/lessons/0001-good.html'));
});

test('LEARNING-RECORD-FORMAT.md carries the frontmatter template and kind values', () => {
  const f = read('skills/research-teach/LEARNING-RECORD-FORMAT.md');
  assert.match(f, /^<!-- Adapted from the `teach` skill in mattpocock\/skills \(MIT/);
  for (const s of [
    'type: learning-record', 'status: active', 'superseded_by', 'kind: ', 'lesson: ',
    'understanding', 'prior-knowledge', 'misconception', 'mission-shift',
    'NNNN-slug', 'teach record add', 'teach record supersede', 'teach lint --fix',
  ]) {
    assert.ok(f.includes(s), `record format lacks ${s}`);
  }
  assert.doesNotMatch(f, /Status: superseded by LR-NNNN`? rather than/);
});

test('teach skill names teach next, PLAN.md, teach lint, the assets copy, teach serve and the open command', () => {
  const s = read('skills/research-teach/SKILL.md');
  assert.match(s.split('## 2.')[1].split('## 3.')[0], /position varies/, 'section 2 names the hygiene rule (spec 40)');
  for (const x of [
    'LESSON-FORMAT.md', 'teach next', 'evidence/NNNN/PLAN.md', '## Revisions', 'teach lint', 'teach assets upgrade', 'AskUserQuestion', 'up to four terms per call', '`Pass` is not always last', '.gitignore',
    '.teach-serve.json', 'kill -0', 'teach serve', 'http://127.0.0.1:<port>/lessons/<id>.html', 'xdg-open', '`open`',
    'attempts/', 'teach record add', 'teach record supersede', 'lessons/NNNN-review-slug.html', 'review-due', 'review-failed', 'fringe:', 'inner:', 'teach path candidates', 'teach path edges',
  ]) {
    assert.ok(s.includes(x), `teach skill lacks ${x}`);
  }
  const pf = read('skills/research-teach/PATH-FORMAT.md');
  for (const x of ['PATH_AFTER_FORWARD', 'PATH_AFTER_CYCLE', 'fringe', 'WARN_PATH_TERM_UNPLANNED', 'teach path edges']) assert.ok(pf.includes(x), `PATH-FORMAT lacks ${x}`);
  // Lint comes before the gate in §5.
  const s5 = s.slice(s.indexOf('## 5.'), s.indexOf('## 6.'));
  assert.ok(s5.indexOf('teach lint') >= 0 && s5.indexOf('teach lint') < s5.indexOf('`research-claims-gate` skill'), 'lint before gate in §5');
});

test('the teach skill and formats state the three preferences and reviews as offers (issue 79 D1, D2)', () => {
  const s = read('skills/research-teach/SKILL.md');
  for (const x of ['preferences:', 'preferences-unset:', 'Hints:', 'Path reviews:', 'Reminders:', 'Path reviews: yes']) assert.ok(s.includes(x), `teach skill lacks ${x}`);
  assert.ok(!s.includes('21 days') && !s.includes('Cepeda'), 'the skill keeps no fixed review gap');
  const mf = read('skills/research-teach/MISSION-FORMAT.md');
  for (const x of ['- Hints: always', 'on request', '- Path reviews: yes', '- Reminders: none', 'every <N> days', 'MISSION_PREF_INVALID']) assert.ok(mf.includes(x), `MISSION-FORMAT lacks ${x}`);
  assert.ok(read('skills/research-teach/PATH-FORMAT.md').includes('Path reviews: yes'), 'PATH-FORMAT plans reviews only with Path reviews: yes');
});

// Guard the 2026-12-12 interview fault: four terms per call must not cap the whole interview.
test('source scan: the teach interview asks every success or scope term across calls', () => {
  const section = read('skills/research-teach/SKILL.md').split('## 2.')[1].split('## 3.')[0];
  const terms = section.split('\n4. Terms:')[1].split('\n5. Tools:')[0];
  for (const phrase of [
    'Ask every term that a success line or the scope rests on, each in its own question.',
    'Ask up to four terms per call. When there are more than four, use more than one call.',
    'A term left unasked is not written to the Floor.',
  ]) assert.ok(terms.includes(phrase), `item 4 lacks: ${phrase}`);
});

// Guard against treating preference defaults written to MISSION.md as a completed interview.
test('source scan: the teach interview states preferences before research and completion', () => {
  const section = read('skills/research-teach/SKILL.md').split('## 2.')[1].split('## 3.')[0];
  const preferences = section.split('Preferences are not asked.')[1].split('\n\n')[0];
  for (const phrase of [
    'Tell the learner in two or three plain sentences what the three mean',
    'State these preferences to the learner before the research run.',
    'Until they are stated, the interview is not complete and `MISSION.md` does not count as written.',
  ]) assert.ok(preferences.includes(phrase), `preferences paragraph lacks: ${phrase}`);
});

// Issue 158, stage H: the interview asks what the evidence does not decide and states the rest.
test('the teach interview asks for facts, writes the preferences as defaults and reads the success lines back after item 5 (issue 158)', () => {
  const s = read('skills/research-teach/SKILL.md');
  const s2 = s.split('## 2.')[1].split('## 3.')[0];
  for (const gone of ['how they learn best', 'diagram first', 'have run it', 'too low or too high', '`daily`', 'Before item 4', 'item 7', 'Item 4 still asks those terms']) {
    assert.ok(!s.includes(gone), `the teach skill still holds: ${gone}`);
  }
  for (const x of [
    'Ask only what this section lists', 'has the learner done this kind of thing before', 'who is it for',
    'near misses', 'A correct pick is recognition', 'After item 5, state the success lines once', 'Do not ask the learner to pick a level',
    'Offer no option that drops a line', '`Hints: always`, `Path reviews: yes` and `Reminders: every 7 days`', 'untested default',
    '`command -v docker`', '`Yes, use that`', '`None, as stated`', '`No, start here`', 'no review lessons and no reminders', 'fit one sitting',
  ]) assert.ok(s2.includes(x), `section 2 of the teach skill lacks: ${x}`);
  assert.ok(s2.indexOf('\n5. Tools:') < s2.indexOf('After item 5, state the success lines once'), 'the success lines are read back after item 5');
  assert.ok(s2.indexOf('\n4. Terms:') > s2.indexOf('\n3. Depth:'), 'item 4 follows item 3 with no read-back between');
  assert.ok(!s2.slice(s2.indexOf('\n3. Depth:'), s2.indexOf('\n4. Terms:')).includes('success line'), 'no success line is read back before item 4');
  const s4 = s.slice(s.indexOf('## 4.'), s.indexOf('## 5.'));
  assert.match(s4, /`preferences-unset:`, do not ask/);
  const mf = read('skills/research-teach/MISSION-FORMAT.md');
  for (const gone of ['learns best', 'learn best', 'daily', 'item 7', 'Item 6', 'before item 4']) assert.ok(!mf.includes(gone), `MISSION-FORMAT still holds: ${gone}`);
  for (const x of ['the read-back after item 5', 'does not ask', 'Path reviews: yes', 'Reminders: every 7 days', 'recognised']) assert.ok(mf.includes(x), `MISSION-FORMAT lacks: ${x}`);
  const pf = read('skills/research-teach/PATH-FORMAT.md');
  assert.ok(!pf.includes('daily') && !pf.includes('item 7'), 'PATH-FORMAT names no daily tool and no item 7');
  assert.ok(pf.includes('whose tool the learner has said they already use') && pf.includes('planned from scratch too'), 'PATH-FORMAT states the cut by what the learner showed, for every path');
  const lf = read('skills/research-teach/LESSON-FORMAT.md');
  assert.equal(lf.split('carries `tool:` or `terms:`').length - 1, lf.split('carries `tool:` or `terms:` and is not a `Project:` line').length - 1, 'every tool-or-terms condition of LESSON-FORMAT excludes Project: lines');
});

test('the teach skill and LESSON-FORMAT state the checked task form: ./check and requirements.json (issue 79 D3, D4)', () => {
  const s = read('skills/research-teach/SKILL.md');
  for (const x of ['./check', 'requirements.json', './check --dry-run --hints', 'ok <id>', 'FAIL <id>: <hint>', 'echo /check >> .gitignore']) assert.ok(s.includes(x), `teach skill lacks ${x}`);
  const f = read('skills/research-teach/LESSON-FORMAT.md');
  for (const x of ['./check', 'requirements.json', 'FAIL <id>', 'not reached', 'TASK_REQUIREMENTS_INVALID']) assert.ok(f.includes(x), `LESSON-FORMAT lacks ${x}`);
  for (const old of ['prints `PASS`', 'FAIL: <requirement>']) assert.ok(!s.includes(old) && !f.includes(old), `the old checker output is still stated: ${old}`);
});

test('the format gives a task step one action and its expected result, and the learner resets with ./reset N', () => {
  const f = read('skills/research-teach/LESSON-FORMAT.md');
  for (const x of ['data-expect', 'one action', './reset N', 'LESSON_STEP_OVERLOADED', 'LESSON_STEP_NO_EXPECT', 'guidance, not tested']) assert.ok(f.includes(x), `LESSON-FORMAT lacks ${x}`);
  for (const old of ['name `evidence/NNNN/setup.sh`', 'names `evidence/NNNN/setup.sh`', 'run `evidence/NNNN/setup.sh`', '`evidence/NNNN/setup.sh` and `./check N`']) assert.ok(!f.includes(old), `the format still sends the learner to the script: ${old}`);
  const s = read('skills/research-teach/SKILL.md');
  for (const x of ['data-expect', 'one action', 'teach reset "$@"', 'chmod +x check reset', 'echo /reset >> .gitignore']) assert.ok(s.includes(x), `teach skill lacks ${x}`);
});

test('the format, the skill and the lab contract name the Docker baseline\'s tool stand-in and when to use it', () => {
  const f = read('skills/research-teach/LESSON-FORMAT.md');
  const labs = f.slice(f.indexOf('\n## Labs\n'), f.indexOf('\n## Secret checks\n'));
  const s = read('skills/research-teach/SKILL.md');
  const section3 = s.slice(s.indexOf('\n## 3. '), s.indexOf('\n## 4. '));
  assert.ok(labs.length > 0 && section3.length > 0, 'sections found');
  for (const [name, text] of [['LESSON-FORMAT (Labs)', labs], ['teach skill section 3', section3]]) {
    for (const x of ['baseline/docker/tool.sh', './<tool>', 'stand-in', 'own editor', 'in one sentence', 'the taught tool']) assert.ok(text.includes(x), `${name} lacks ${x}`);
    assert.match(text, /learner's files stay in the course folder/, name);
  }
  const c = read('skills/research-teach/LAB-CONTRACT.md');
  for (const x of ['baseline/docker/tool.sh', 'stand-in', '`./check`', 'outside the workspace']) assert.ok(c.includes(x), `LAB-CONTRACT lacks ${x}`);
  // The page's lab box, in the learner's words.
  for (const x of ['<details class="lab-scripts">', 'Show the full output']) assert.ok(labs.includes(x), `LESSON-FORMAT (Labs) lacks ${x}`);
  assert.ok(!f.includes('The author ran:'), 'the format still states the old line');
  assert.ok(isFile(join(ROOT, 'skills/research-teach/baseline/docker/tool.sh')));
});

test('the teach skill states the certification run: --start, --certify, --cancel and its state file (issue 79 D8)', () => {
  const s = read('skills/research-teach/SKILL.md');
  for (const x of ['./check --start <N>', '--minutes <M>', '--pass <P>', '--no-hints', './check --certify', './check --cancel', 'certification: open', '.teach-certify.json', 'echo .teach-certify.json >> .gitignore']) assert.ok(s.includes(x), `teach skill lacks ${x}`);
});

test('the teach skill gives the answer and records it with --answered (issue 79 D7)', () => {
  const s = read('skills/research-teach/SKILL.md');
  for (const x of ['teach attempt add --lesson <id> --answered <ids>', 'answered:']) assert.ok(s.includes(x), `teach skill lacks ${x}`);
  assert.ok(!s.includes('turns the attempt into a read'), 'reading the solution is no longer a read');
});

test('research-authoring has a Code section whose first sentence states the code block condition (spec 15 D5)', () => {
  const s = read('skills/research-authoring/SKILL.md');
  const section = s.slice(s.indexOf('## Code\n'));
  const first = section.split('\n\n')[1].split('. ')[0];
  assert.match(first, /applies only when the binding has a `code` block and the file you are editing matches its `code\.globs`/);
  for (const x of ['<id>@<key>=<version>', 'versions:', 'node "${CLAUDE_PLUGIN_ROOT}/bin/research-vault.mjs" check', '--superseded-by', 'Never move a pin']) assert.ok(section.includes(x), `Code section lacks ${x}`);
  assert.match(read('agents/claims-reviewer.md'), /A `sym:<name>` unit is a code symbol/);
  assert.match(read('agents/claims-reviewer.md'), /`unit sym:<name> <file>:<start>-<end> <status>`/);
});

test('research-vault-usage tells the agent to take search terms from manifest --topics (spec 18 D5)', () => {
  const skill = read('skills/research-vault-usage/SKILL.md');
  assert.ok(skill.includes('`manifest --topics`'));
  assert.ok(skill.includes('rather than inventing a synonym'));
});

test('the claims-gate skill holds the packet rules and the rule for edits after round two (spec 54 items 5 and 7)', () => {
  const skill = read('skills/research-claims-gate/SKILL.md');
  for (const s of ['--packet', '--run <run key>', 'can fail a draft and cannot pass one', 'After round two change only the sentences a finding names', 'record `MERIT`, never `PASS`']) assert.ok(skill.includes(s), s);
  assert.ok(read(WORKFLOW).includes('--run ${args.runKey}'), 'the Write step puts the run key in its quote rows');
});

// R-17: a compaction re-attaches only the first part of a skill (about 14,500 bytes of these files), so the
// gate rules sit in a block that ends well before that. Offsets are bytes, not characters.
test('the gate rules of research-teach and research-orchestrate sit in an Invariants block within the first 12,000 bytes', () => {
  for (const [skill, names] of [
    ['research-teach', ['teach lint', 'lesson-reader', 'research-claims-gate', 'MERIT']],
    ['research-orchestrate', ['research-claims-gate', 'Close out', 'MERIT', 'Write step', 'research report', 'research cancel', 'before any unprotected web request']],
  ]) {
    const bytes = readFileSync(join(ROOT, `skills/${skill}/SKILL.md`));
    const start = bytes.indexOf('\n## Invariants\n');
    assert.ok(start >= 0, `${skill} has no ## Invariants heading`);
    const end = bytes.indexOf('\n## ', start + 1);
    assert.ok(end > start && end < 12000, `${skill}: the Invariants block ends at byte ${end}`);
    const block = bytes.subarray(start, end).toString('utf8');
    for (const n of names) assert.ok(block.includes(n), `${skill}: the Invariants block lacks ${n}`);
  }
});

function workflowSection() {
  return read('skills/research-orchestrate/SKILL.md').split('\n## 2. Run the workflow\n')[1].split('\n## ')[0];
}

test('orchestrate section 2 has no fenced JavaScript block', () => {
  assert.doesNotMatch(workflowSection(), /^[ \t]*(?:`{3,}|~{3,})[ \t]*javascript\b/im);
});

test('orchestrate section 2 names a Workflow script file under the plugin root', () => {
  const reference = workflowSection().match(/`(\$\{CLAUDE_PLUGIN_ROOT\}\/skills\/research-orchestrate\/[^`\s]+)`/);
  assert.ok(reference, 'section 2 names the script under the plugin root');
  const path = resolve(reference[1].replace('${CLAUDE_PLUGIN_ROOT}', ROOT));
  assert.equal(path, join(ROOT, PROTECTED_WORKFLOW));
  assert.ok(statSync(path).isFile(), reference[1]);
});

// Scan the prompt and STOPWORDS declaration for candidates so an addition on either side is tested through slugify.
test('source scan: the Workflow Write prompt lists the stopwords slugify drops', () => {
  const listed = read(WORKFLOW).match(/ the words ([a-z, ]+) dropped, and the first /);
  assert.ok(listed, 'the Write prompt lists its slug stopwords');
  const expected = new Set(listed[1].split(', '));
  const declared = read('bin/lib/ids.ts').match(/const STOPWORDS = new Set\(\[([^\]]*)\]\)/);
  assert.ok(declared, 'ids.ts lists the stopword probe candidates');
  const sourceWords = [...declared[1].matchAll(/['"]([a-z0-9]+)['"]/g)].map(m => m[1]);
  const candidates = new Set([...expected, ...sourceWords]);
  const control = 'quartz';
  assert.equal(slugify(control), control, 'the control word is kept');
  const dropped = new Set([...candidates].filter(word => slugify(`${word} ${control}`) === control));
  assert.deepEqual(dropped, expected);
});

test('the Workflow Write prompt states the word limit slugify applies', () => {
  const stated = read(WORKFLOW).match(/the first ([a-z]+) remaining words joined by hyphens/);
  assert.ok(stated, 'the Write prompt states a word limit');
  const counts = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven'];
  assert.equal(slugify('amber birch cedar dogwood elm fir gum').split('-').length, counts.indexOf(stated[1]));
});

test('the Workflow Write prompt states the prefix slugify uses when no word remains', () => {
  const stated = read(WORKFLOW).match(/When no word is left, the slug is ([a-z0-9]+-) and a hash/);
  assert.ok(stated, 'the Write prompt states a prefix');
  const slug = slugify('日本語');
  assert.ok(slug.startsWith(stated[1]), `${slug} should start with ${stated[1]}`);
});

// Pull request 71 shipped a reference script the Workflow tool cannot take; this is the smallest check that fails on it.
test('the orchestrate skill\'s reference script is a Workflow script', () => {
  const skill = read('skills/research-orchestrate/SKILL.md');
  const script = read(WORKFLOW);
  assert.match(script, /^export const meta = \{/);
  assert.doesNotMatch(script, /\bagent\(\s*\{/, 'agent takes a prompt string');
  assert.doesNotMatch(script, /\bimport\b|\brequire\(|Date\.now\(|Math\.random\(|new Date\(\)/);
  // It parses as the body of an async function once `export` is dropped (never run here).
  const AsyncFunction = (async () => {}).constructor;
  assert.doesNotThrow(() => new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', script.replace(/^export /, '')));
  // Every bare call outside the prompts is to a Workflow hook, a keyword or a name the script defines;
  // the prompts are template literals and are cut out first.
  const code = script.replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``');
  const defined = [...code.matchAll(/\b(?:const|let|function)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  const allowed = new Set(['agent', 'parallel', 'pipeline', 'phase', 'log', 'workflow', 'if', 'for', 'while', 'switch', 'catch', 'Map', 'Set', 'String', 'Number', 'Boolean', ...defined]);
  const calls = [...code.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(calls)].filter((c) => !allowed.has(c)), []);
  // Every phase the script enters or assigns is one meta declares.
  const titles = [...script.slice(0, script.indexOf('\n}\n')).matchAll(/title: '([^']+)'/g)].map((m) => m[1]);
  const used = [...script.matchAll(/phase\('([^']+)'\)|phase: '([^']+)'/g)].map((m) => m[1] || m[2]);
  assert.ok(titles.length > 0);
  assert.deepEqual([...new Set(used)].filter((t) => !titles.includes(t)), []);
  for (const flag of ['--operation-id', '--vault', 'recoveryStateCreated', '--quotes']) assert.ok(script.includes(flag), flag);
  // Spec 53: three phases, so two agents plus one per lane, and no agent that reads a page a second time.
  assert.deepEqual(titles, ['Recon', 'Research', 'Write']);
  // The lanes are the user's choice: the script reads them from args and holds no list of its own.
  assert.ok(script.includes('const lanes = args.lanes') && !/const lanes = \[/.test(script), 'lanes come from args.lanes');
  assert.ok(script.includes('args.pagesPerLane') && script.includes('up to ${PER_LANE} of the most authoritative URLs'), 'pages a lane come from args');
  for (const s of ['Interview the user once', '`args.lanes`', '`args.pagesPerLane`', 'Do not add a requirement the user did not state']) assert.ok(skill.includes(s), s);
  // Every agent names its model: one with none runs on the session's model, whatever that is.
  const agents = code.match(/(?<![.\w$])agent\(/g).length;
  assert.ok(agents >= 3);
  assert.equal(code.match(/\bmodel: 'opus'/g)?.length, agents, 'every agent() call in the script carries model: opus');
});

// Issues 74, 75 and 76: the script repairs an address before the Write step, and the prompts say the rest.
test('the orchestrate script hands the Write step https addresses and no version on a floating address', async () => {
  const skill = read('skills/research-orchestrate/SKILL.md');
  const script = read(WORKFLOW);
  const page = (url, extra = {}) => ({ url, title: 't', domain: 'd', topics: 'x', authorityTier: 'a', authorityBasis: 'b', summary: 's', claims: [{ claim: 'c', quote: 'q' }], ...extra });
  const v = { subjectName: 'X', subjectVersion: '2.0' };
  const lanePages = [
    page('http://example.com/blog/a/'), page('https://example.com/docs/latest/r', v), page('https://example.com/x/v10.15.0/r.md', v),
    page('https://example.com/a?ref=main', v), page('https://example.com/mainline/a', v), page('https://example.com/blog/a/'),
    page('HTTP://Example.com/Docs/Main/x', v), page('https://example.com?next=/main/', v), page('http://example.com:8080/x'), page('http://user:pw@example.com/x'),
    page('https://main/x', v), page('https://example.com/a#/main/', v), page('http://example.com?x=1'),
  ];
  let prompt = '';
  const agent = async (text, opts) => (opts.phase === 'Recon' ? 'none' : opts.phase === 'Research' ? { pages: structuredClone(lanePages) } : ((prompt = text), { status: 'complete', lint: '' }));
  const AsyncFunction = (async () => {}).constructor;
  await new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', script.replace(/^export /, ''))(
    agent, (fns) => Promise.all(fns.map((f) => f())), null, () => {}, () => {}, { question: 'q', cli: '/cli', vault: '/v', today: '2026-11-17', runKey: 'run-test01', storeText: true, lanes: ['one lane'], pagesPerLane: 4 });
  const got = JSON.parse(prompt.slice(prompt.lastIndexOf('PAGES: ') + 7)).map((p) => [p.url, p.subjectName ?? null, p.subjectVersion ?? null, p.claims.length]);
  assert.deepEqual(got, [
    ['https://example.com/blog/a/', null, null, 2],
    ['https://example.com/docs/latest/r', 'X', null, 1],
    ['https://example.com/x/v10.15.0/r.md', 'X', '2.0', 1],
    ['https://example.com/a?ref=main', 'X', '2.0', 1],
    ['https://example.com/mainline/a', 'X', '2.0', 1],
    ['https://Example.com/Docs/Main/x', 'X', null, 1],
    ['https://example.com?next=/main/', 'X', '2.0', 1],
    ['http://example.com:8080/x', null, null, 1],
    ['http://user:pw@example.com/x', null, null, 1],
    ['https://main/x', 'X', '2.0', 1],
    ['https://example.com/a#/main/', 'X', '2.0', 1],
    ['https://example.com?x=1', null, null, 1],
  ]);
  // The script's word list is a copy of FLOATING in bin/lib/fill.ts.
  const inFill = [...FLOATING];
  const inScript = script.match(/const FLOATING = \/\\\/\(([^)]*)\)/)[1].split('|');
  assert.deepEqual(inScript, inFill);
  for (const s of ['[--subject-name <subjectName>] [--subject-version <subjectVersion>]', 'Pass each of the two only when the page has that field; never make up a version.', 'A PDF may give no text to check (the one PDF probed gave none): where a paper or a report has an HTML page of its full text, read that page and give its address; give a PDF address only when there is none, and its quotes may then stay unchecked.']) assert.ok(script.includes(s), s);
  for (const s of ['A PDF source answers `no-text`', '`capture --fill <id> --content-file <file> --ack-data-egress`']) assert.ok(skill.includes(s), s);
  // The unprotected sequential steps list the same nine words.
  const byHand = skill.slice(skill.indexOf("The script's address repair does not run here")).split('\n')[0];
  assert.deepEqual([...byHand.matchAll(/`([a-z]+)`/g)].map((m) => m[1]), inFill);
  for (const s of ['give an `http://` address with no port in its `https://` form', 'pass no `--subject-version`']) assert.ok(byHand.includes(s), s);
});

// Issue 73: a raw file and its rendered page are one document at two addresses. The script marks the second page,
// and the Write step tests the mark with the quote check before it captures that page.
test('the orchestrate script marks a page that may be a second address of an earlier page', async () => {
  const skill = read('skills/research-orchestrate/SKILL.md');
  const script = read(WORKFLOW);
  const page = (url, extra = {}) => ({ url, title: 't', domain: 'd', topics: 'x', authorityTier: 'a', authorityBasis: 'b', summary: 's', claims: [{ claim: 'c', quote: 'q' }], ...extra });
  const v = { subjectName: 'X', subjectVersion: '9.0' };
  const lanePages = [
    page('https://raw.githubusercontent.com/eslint/eslint/main/docs/src/rules/max-lines.md'), page('https://eslint.org/docs/latest/rules/max-lines'),
    page('https://eslint.org/docs/latest/rules/max-depth'), page('https://eslint.org/docs/v9.x/rules/max-lines', v),
    page('https://github.com/a/b/blob/main/README.md'), page('https://example.com/project/readme'), page('https://example.com'), page('https://example.org/'),
    page('https://Mirror.example.net/Docs/Max-Lines.HTML?x=1#top'), page('https://example.com/a/faq/'), page('https://example.org/b/faq'),
    page('https://example.org/copy/max-depth.html', { claims: [] }), page('https://example.com/x/index.html'), page('https://example.org/y/index'),
    page('https://one.example/guide/setup'), page('https://one.example/v2/guide/setup'), page('https://two.example/setup.md'),
    page('https://one.example/v3/setup'), page('https://three.example/tagged/v9/max-lines.md', v),
  ];
  let prompt = '';
  const agent = async (text, opts) => (opts.phase === 'Recon' ? 'none' : opts.phase === 'Research' ? { pages: structuredClone(lanePages) } : ((prompt = text), { status: 'complete', lint: '' }));
  const AsyncFunction = (async () => {}).constructor;
  const out = await new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', script.replace(/^export /, ''))(
    agent, (fns) => Promise.all(fns.map((f) => f())), null, () => {}, () => {}, { question: 'q', cli: '/cli', vault: '/v', today: '2026-11-17', runKey: 'run-test73', storeText: true, lanes: ['one lane'], pagesPerLane: 4 });
  const want = [null, 0, null, null, null, null, null, null, 0, null, 9, null, null, null, null, null, 14, null, 3];
  assert.deepEqual(JSON.parse(prompt.slice(prompt.lastIndexOf('PAGES: ') + 7)).map((p) => p.maybeSameAs ?? null), want, 'marks in the Write prompt');
  assert.deepEqual(out.pages.map((p) => p.maybeSameAs ?? null), want, "marks in the script's return");
  for (const s of [
    '1. Sources. Leave out every page that has maybeSameAs: step 3 decides whether it gets a source.',
    'If more than half of this page\'s quotes are found, the two pages are one document: run no capture and no fill for this page; its row has status reused, the sourceId of page <maybeSameAs>, the reason "same document as page <maybeSameAs>"',
  ]) assert.ok(script.includes(s), s);
  for (const s of [
    'capture each `source`, a page marked `maybeSameAs` only when the quote check says it is another document or the page the mark names has no source or failed;',
    'A page marked `maybeSameAs` gets no source of its own when more than half of its quotes are found in the text of the page the mark names',
    'The script\'s mark for one document at two addresses does not run here either: when two kept pages on different hosts have the same last path segment, less its extension, and the same subject version or none on both, and that name is not "index" or "readme"',
  ]) assert.ok(skill.includes(s), s);
});

test('the teach interview skips what an answer made redundant and keeps a question whole (issue 158, first run)', () => {
  const s2 = read('skills/research-teach/SKILL.md').split('## 2.')[1].split('## 3.')[0];
  for (const gone of ['or run commands in a terminal, before', 'Give bare numbers as examples', 'Read the Floor, the goal and the first four lines back']) {
    assert.ok(!s2.includes(gone), `section 2 of the teach skill still holds: ${gone}`);
  }
  for (const x of [
    'When the answer is the subject for its own sake, do not ask it', 'Put everything a question depends on inside the question itself',
    '`30 minutes`', 'Do not restate the goal or the Floor', 'ask nothing here: say that the course starts at the first line',
    'offer no sentences to pick', 'is a setup fact',
  ]) assert.ok(s2.includes(x), `section 2 of the teach skill lacks: ${x}`);
});

test('the teach interview asks about no tool that is not a subject of the course, and lessons give such commands (issue 158)', () => {
  const s = read('skills/research-teach/SKILL.md');
  const s2 = s.split('## 2.')[1].split('## 3.')[0];
  for (const gone of ['names an everyday command of the tool', 'two near misses, and `Pass`; the learner\'s own sentence arrives through the free-text answer. The hygiene rule applies as in item 4']) {
    assert.ok(!s2.includes(gone), `section 2 of the teach skill still holds: ${gone}`);
  }
  for (const x of ['Ask about no tool', 'gives its commands ready to copy', 'only when the learner says so unasked']) assert.ok(s2.includes(x), `section 2 of the teach skill lacks: ${x}`);
  assert.ok(s.includes('`data-gives`'), 'the teach skill names data-gives');
  const lf = read('skills/research-teach/LESSON-FORMAT.md');
  for (const x of ['`data-gives`', 'ready to copy', 'does not explain']) assert.ok(lf.includes(x), `LESSON-FORMAT lacks: ${x}`);
});

test('teach profile formats share their markers and interview references', () => {
  const skill = read('skills/research-teach/SKILL.md');
  const mission = read('skills/research-teach/MISSION-FORMAT.md');
  for (const text of ['- Draft:', '- Depth:', 'teach-profile']) {
    assert.ok(skill.includes(text), `skill lacks ${text}`);
    assert.ok(mission.includes(text), `mission format lacks ${text}`);
  }
  assert.ok(skill.includes('--topic teach-profile'));
  assert.ok(mission.includes('--topics teach-profile'));
  assert.ok(skill.includes('AUTHOR-INTERVIEW.md'));
  const rule = read('skills/research-teach/PATH-FORMAT.md').split('\n').find(line => line.startsWith('- **Cut a profile'));
  assert.ok(rule.includes('PATH_PROJECT_AFTER'));
});

test('source scan: the unprotected section names its installed workflow file', () => {
  const unprotected = read('skills/research-orchestrate/SKILL.md').split('\n## Unprotected mode\n')[1];
  const reference = unprotected.match(/`(\$\{CLAUDE_PLUGIN_ROOT\}\/skills\/research-orchestrate\/workflow)`/);
  assert.ok(reference);
  assert.ok(statSync(resolve(reference[1].replace('${CLAUDE_PLUGIN_ROOT}', ROOT))).isFile());
});

// Guard the research interview and protected run instructions in the sections the session uses.
for (const [name, pattern] of [
  ['the source kinds interview limits the run to eight readers', /\*\*Kinds of source\*\*.*one reader for each kind, eight at most/],
  ['the breadth interview offers two or four pages per lane', /\*\*Breadth\*\*.*two pages a lane, or four/],
  ['the page text interview describes storing a copy or refetching for quotes', /\*\*Page text\*\*.*--store-text.*may this run store page text.*a copy of someone else's page kept in the vault\. Without it, the protected step may fetch pages again as needed to check quotes\./],
  ['protected start derives live checking from storage and defaults to no storage', /With `--store-text yes` pass `--live-check no`\. With `--store-text no` pass `--live-check yes`\. With no user use `--store-text no --live-check yes`/],
  ['the protected skill starts a run with the selected slots and text choices', /`research start --question <text> --slots <count of kinds> --store-text <yes\|no> --live-check <yes\|no>`/],
  ['the protected skill reports the completed or stopped run', /When the script returns a result, run `research report <run key>`/],
  ['the protected skill cancels a stopped run', /report the code and the report's state, run `research cancel <run key>`, and stop/],
  ['the protected skill keeps the server tools out of the session', /The session does not call the server's tools\./],
]) {
  test('source scan: ' + name, () => {
    assert.match(read('skills/research-orchestrate/SKILL.md'), pattern);
  });
}

function orchestrateSection(heading) {
  const section = read('skills/research-orchestrate/SKILL.md').split(`\n## ${heading}\n`)[1];
  assert.ok(section, heading);
  return section.split('\n## ')[0];
}

test('source scan: the research interview has exactly three questions', () => {
  const interview = orchestrateSection('1. Clarify, then check the vault first');
  assert.deepEqual([...interview.matchAll(/^   - \*\*(.*?)\*\*/gm)].map(([, title]) => title),
    ['Kinds of source', 'Breadth', 'Page text']);
});

test('source scan: protected startup uses the project vault and offers the warned alternative for another vault', () => {
  const startup = orchestrateSection('2. Run the workflow');
  assert.match(startup, /vault that resolves for this project with no `--vault` flag.*cannot serve it from this project and offer to stop or continue unprotected with the warning and consent in §3/);
  assert.match(startup, /using that project vault's absolute path as `--vault`, run `research start/);
});

test('source scan: the unprotected consent question discloses refetching whatever the storage choice', () => {
  const stops = orchestrateSection('3. If the protected run cannot start or stops');
  assert.match(stops, /Show the warning below\..*ask once whether to continue unprotected, saying that the old flow fetches pages again for quote checks regardless of the page-text choice\. Proceed only if they agree\./);
});

test('source scan: a stop after the readers start never enters unprotected mode', () => {
  const stops = orchestrateSection('3. If the protected run cannot start or stops');
  assert.match(stops, /For any other stop code,.*and stop\. A stop after the readers start never leads to Unprotected mode\./);
});

test('source scan: a missing Workflow result is reported before cancelling even when report fails', () => {
  const stops = orchestrateSection('3. If the protected run cannot start or stops');
  assert.match(stops, /Workflow call throws or returns nothing, run `research report <run key>` and tell the user its state, or say that the report failed\. Then run `research cancel <run key>` even if the report failed, and stop/);
});

test('source scan: protected close-out requires a pass and synthesis text and explains a changed synthesis', () => {
  const close = orchestrateSection('4. Close out from the protected report');
  assert.match(close, /close an older question[\s\S]*only when the review is `passed` and the report’s `view.synthesis` contains its `text`\./i);
  assert.match(close, /If the review is `passed` and `view.synthesis` has `code: "changed"`, say that the recorded pass was for the earlier text\./);
});

for (const file of ['skills/research-orchestrate/SKILL.md', 'commands/research.md']) {
  test('source scan: ' + file + ' has the exact unprotected warning', () => {
    const warnings = read(file).split('\n').filter(line => line.startsWith('> Unprotected web research.'));
    assert.deepEqual(warnings, ['> ' + UNPROTECTED_RESEARCH_WARNING]);
  });
}

async function runUnprotected(lanes, pages) {
  const actions = [];
  const AsyncFunction = (async () => {}).constructor;
  const run = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow',
    read(WORKFLOW).replace(/^export /, ''));
  const output = await run(async (_task, { phase }) => {
    actions.push(['agent', phase]);
    if (phase === 'Recon') return 'none';
    if (phase === 'Research') return { pages };
    return { status: 'complete', lint: '' };
  }, fns => Promise.all(fns.map(fn => fn())), null, title => actions.push(['phase', title]),
  message => actions.push(['log', message]), { question: 'q', cli: '/cli', vault: '/v', today: '2026-11-17',
    runKey: 'run-sample', storeText: false, lanes, pagesPerLane: 2 });
  return { actions, output };
}

test('the unprotected workflow logs the fixed warning as its first action', async () => {
  const { actions } = await runUnprotected([], []);
  assert.deepEqual(actions[0], ['log', UNPROTECTED_RESEARCH_WARNING]);
});

for (const [name, lanes, pages] of [
  ['no lanes', [], []],
  ['no pages', ['documentation'], []],
  ['a completed write', ['documentation'], [{ url: 'https://example.org/guide', claims: [] }]],
]) {
  test('the unprotected workflow returns the fixed warning with ' + name, async () => {
    const { output } = await runUnprotected(lanes, pages);
    assert.equal(output.warning, UNPROTECTED_RESEARCH_WARNING);
  });
}

// Source-scan guard: both repair instructions must preserve prerequisites before use.
test('source scan: teach repairs needed deferrals before use and allows only safe later deferrals', () => {
  const skill = read('skills/research-teach/SKILL.md');
  for (const line of skill.split('\n').filter(line => line.includes('On `INCOMPLETE`') && line.includes('research-vault:depth-reader'))) {
    assert.match(line, /put the item before its use or move the task that needs it/);
    assert.match(line, /`safe later`/);
  }
  const format = read('skills/research-teach/LESSON-FORMAT.md');
  assert.match(format, /put the item before its use or move the task that needs it/);
  for (const line of format.split('\n').filter(line => line.includes('later path line') && (line.includes('debrief') || line.includes('block has no room')))) {
    assert.match(line, /only what the current task or explanation does not need/);
  }
});

// P7 wording guards: keep the evidence labels next to the authoring requirements.
test('teach labels every three-term cap as an untested project limit', () => {
  for (const file of ['SKILL.md', 'LESSON-FORMAT.md', 'PATH-FORMAT.md']) {
    const paragraphs = read(`skills/research-teach/${file}`).split('\n\n');
    const limits = paragraphs.filter(text => /at most three(?: terms|, matching|, each)/.test(text));
    assert.ok(limits.length, file);
    for (const text of limits) assert.ok(text.includes('The three-term cap is an untested project limit.'), file);
  }
});

test('teach labels every one-new-structure rule as an untested project limit', () => {
  for (const file of ['SKILL.md', 'LESSON-FORMAT.md']) {
    const limits = read(`skills/research-teach/${file}`).split('\n\n').filter(text => /adds one `new` structure/.test(text));
    assert.ok(limits.length, file);
    for (const text of limits) assert.ok(text.includes('The one-new-structure rule is an untested project limit.'), file);
  }
});

test('teach labels open teaching content as the owner rule', () => {
  for (const file of ['skills/research-teach/SKILL.md', 'skills/research-teach/LESSON-FORMAT.md', 'agents/depth-reader.md']) {
    assert.ok(read(file).includes("Keeping teaching text open is the owner's rule."), file);
  }
});

test('teach states the full untested ADHD feedback condition', () => {
  assert.ok(read('skills/research-teach/SKILL.md').includes('Give results at once. Keep the command or question and its result visible with the feedback. This use for learners with ADHD is untested.'));
});

for (const [claim, replacement, removed] of [
  ['retention', 'A lesson can teach an incorrect claim. Check its claims before publication.', 'lessons are built for retention'],
  ['working memory and scope', 'Keep one clear win in each lesson. Give the instruction needed to reach it.', 'Working memory is small.'],
  ['difficulty and order', 'Show a worked example before a procedure that is new to the learner.', 'Difficulty is the enemy of acquisition'],
  ['fluency and retrieval', 'Reading fluently does not establish learning. Use retrieval to check what the learner can recall or apply.', 'the quiz is where learning happens'],
]) {
  test(`teach bounds its ${claim} claim to the approved contract`, () => {
    const skill = read('skills/research-teach/SKILL.md');
    assert.ok(skill.includes(replacement));
    assert.ok(!skill.includes(removed));
    if (claim === 'difficulty and order') assert.ok(skill.includes('The wider order of attempt and instruction is unsettled.'));
  });
}

for (const topic of ['Short one-topic paragraphs', 'One action per step', 'Outline headings', 'Expected output', 'Progress marks', 'Pasteable commands']) {
  test(`teach labels ${topic.toLowerCase()} as guidance, not tested`, () => {
    for (const file of ['SKILL.md', 'LESSON-FORMAT.md']) {
      assert.ok(read(`skills/research-teach/${file}`).includes(`${topic}: guidance, not tested.`), file);
    }
    if (['One action per step', 'Expected output', 'Pasteable commands'].includes(topic)) {
      assert.ok(read('skills/research-teach/README-FORMAT.md').includes(`${topic}: guidance, not tested.`));
    }
  });
}

test('glossary reuse is guidance rather than a demonstrated learning effect', () => {
  const format = read('skills/research-teach/GLOSSARY-FORMAT.md');
  assert.ok(format.includes('Reusing glossary terms is guidance, not tested.'));
  assert.ok(!format.includes('This is what makes complex terms easier to grasp later.'));
});

test('the followup describes practice without claiming the win was learned', () => {
  const format = read('skills/research-teach/LESSON-FORMAT.md');
  assert.ok(format.includes('one sentence stating the win practised'));
  assert.ok(!format.includes('the win now held'));
  // The reading page of the old assets stays as it is, because published format 1 lessons use it.
  const page = read('skills/research-teach/assets/teach-2/reading.html');
  assert.ok(page.includes('What you practised, and a reminder that you can ask follow-up questions.'));
  assert.ok(!page.includes('What you can now do,'));
});

test('teach review scheduling does not equate due dates with memory decay', () => {
  const skill = read('skills/research-teach/SKILL.md');
  assert.ok(skill.includes('These schedules flag records for review; they do not measure forgetting.'));
  assert.ok(!skill.includes('Same mechanism, two kinds of decay.'));
});

for (const [name, file, old, replacement] of [
  ['glossary definitions', 'GLOSSARY-FORMAT.md', 'Building it is itself part of learning: compressing a concept into a tight definition is evidence the user understands it.', 'Ask the learner to define a concept, then check whether they can use it correctly before adding it.'],
  ['record-based lesson choice', 'LEARNING-RECORD-FORMAT.md', 'They are used to calculate the zone of proximal development.', 'Use them to choose what to teach next; they do not calculate a tested learning boundary.'],
  ['misconception records', 'LEARNING-RECORD-FORMAT.md', 'These are high-value: they predict future stumbling blocks for related topics.', 'Use these records to choose follow-up questions; their ability to predict later difficulties is untested.'],
]) {
  test(`teach qualifies ${name} without asserting an untested learning effect`, () => {
    const format = read(`skills/research-teach/${file}`);
    assert.ok(format.includes(replacement));
    assert.ok(!format.includes(old));
  });
}

// Source-scan guards for stage K's authoring contract; research and learning outcomes are not tested.
test('source scan: teaching starts course research after preferences and before path planning with scoped choices', () => {
  const text = read('skills/research-teach/SKILL.md');
  for (const phrase of ['One research run per course', 'Write `MISSION.md` before the run', 'section 2 of `research-orchestrate`', 'section 1 and its invariant "Check the vault first" are set aside', 'no narrowing questions', 'no stop for fresh vault entries', 'no second source interview', 'four pages a lane', 'official documentation', 'books and long-form writing by practitioners', 'community writeups and critiques', 'issue trackers', 'topic and scoped subjects only', 'no text from the Why or success lines', 'not offered and not skippable', 'already has `RESEARCH.md`', 'profile carrying a path']) assert.ok(text.includes(phrase), phrase);
  assert.ok(text.indexOf('One research run per course') < text.indexOf('When the interview starts with no path'));
});
test('source scan: teaching asks only page-text retention with reason options and measured time qualified to one run', () => {
  const text = read('skills/research-teach/SKILL.md');
  for (const phrase of ['keep the page text', 'do not keep it', 'reviewed summary to plan from', 'later checks reread them', "copies of other people’s pages", 'takes time before the first lesson (in one test run the first reading took about six minutes and a follow-up reading about five; not measured on other topics)', 'answer to `NOTES.md`, never under `## Constraints`', 'protected run cannot start', 'warning and consent question']) assert.ok(text.includes(phrase), phrase);
});
test('source scan: teaching continues without research file when no reviewed result is usable', () => {
  const text = read('skills/research-teach/SKILL.md');
  for (const phrase of ['declines the unprotected run', 'host cannot run it', 'stop code', 'review was not recorded', 'write no `RESEARCH.md`', 'tell the learner in one sentence', 'plan the path as today', 'Delete none of the entries', 'lesson’s own claims gate']) assert.ok(text.includes(phrase), phrase);
});
test('source scan: teaching plans from course inventory and retries a fresh course reader before read-back', () => {
  const text = read('skills/research-teach/SKILL.md');
  for (const phrase of ['research-vault:course-research-reader', 'synthesis, the run’s notes and question entries, and nothing else', 'On `INCOMPLETE`, add the missing lines', 'fresh reader again', 'before the path is read back', 'how many items the research found', 'how many are planned into lessons', 'how many are held or out of scope', 'any item that fits nowhere', 'offer to list them', 'items marked for its line plus what the lesson’s own sources add', '| `RESEARCH.md` |']) assert.ok(text.includes(phrase), phrase);
});
test('source scan: course format states exhaustive provenance marks and coordinated renumbering', () => {
  const text = read('skills/research-teach/PATH-FORMAT.md');
  for (const phrase of ['Synthesis: <entry id>', '## Inventory', 'every item', 'no filter', 'second field', 'no note states', '`here` is not valid', '`setup: <tool>`', 'not a `Review of` line', 'No Out of scope bullet is added', 'renumbered or a line is added', 'same change', 'never deleted', '`teach export` does not carry']) assert.ok(text.includes(phrase), phrase);
  const lesson = read('skills/research-teach/LESSON-FORMAT.md');
  assert.match(lesson, /RESEARCH.md/);
  assert.match(lesson, /setup:.*only.*RESEARCH.md/);
});

// Source-scan guards for D14's failed-review recovery contract; no research run is executed.
test('source scan: failed course review keeps clean notes and researches only failed subjects once', () => {
  const text = read('skills/research-teach/SKILL.md');
  for (const phrase of ['When the review fails', 'notes with no finding', 'Nothing stated only by a failed synthesis line goes in as a fact', 'one short follow-up research run', 'only the subjects of the failed sentences', 'no text from the Why or success lines', 'same kinds of source', 'two pages a lane', "learner’s page-text choice", 'follow-up at section 2', 'section 1 and its vault-first invariant set aside', 'its own review', 'At most one follow-up run for each course', 'how many sentences failed', 'those subjects were researched again', 'which subjects stay not established']) assert.ok(text.includes(phrase), phrase);
});
test('source scan: course open subjects are documented and counted apart in read-back', () => {
  for (const file of ['SKILL.md', 'PATH-FORMAT.md', 'LESSON-FORMAT.md']) {
    const text = read('skills/research-teach/' + file);
    assert.ok(text.includes('open: <question entry id or short words>'), file);
    assert.ok(text.includes('not established'), file);
  }
  assert.ok(read('skills/research-teach/SKILL.md').includes('how many are not established, counted apart'));
  const path = read('skills/research-teach/PATH-FORMAT.md');
  for (const phrase of ['notes with no finding', 'failed synthesis', 'one follow-up', 'never owed as a fact']) assert.ok(path.includes(phrase), phrase);
  assert.match(read('skills/research-teach/LESSON-FORMAT.md'), /open:.*only.*RESEARCH.md/);
});

// Source-scan guards for D15 wording; author and reader behaviour is not tested.
test('source scan: frontmatter findings concern the claim', () => {
  for (const file of ['SKILL.md', 'PATH-FORMAT.md']) {
    assert.ok(read('skills/research-teach/' + file).includes('A review finding on a synthesis frontmatter title or summary line concerns what that line claims; the subject of the finding is that claim.'), file);
  }
});
test('source scan: clean-note facts survive a failed sentence', () => {
  for (const file of ['SKILL.md', 'PATH-FORMAT.md', 'LESSON-FORMAT.md']) {
    assert.ok(read('skills/research-teach/' + file).includes('A fact stated by a note with no finding gets a normal mark even when a failed sentence states it too; only the part of the failed sentence that no note with no finding states becomes an `open:` line.'), file);
  }
});
test('source scan: filed questions each get an open line', () => {
  const reader = read('agents/course-research-reader.md');
  for (const phrase of ['every note and question entry', 'notes and question entries listed in the prompt', 'List each question entry from either run that has no `open:` line with its id as the mark’s value']) assert.ok(reader.includes(phrase), phrase);
  for (const file of ['SKILL.md', 'PATH-FORMAT.md']) {
    assert.ok(read('skills/research-teach/' + file).includes('Each question entry filed by the first run or the follow-up gets one `open:` line in `RESEARCH.md`, with the question entry’s id as the mark’s value.'), file);
  }
});
test('source scan: course items include summary-only statements', () => {
  assert.ok(read('agents/course-research-reader.md').includes('Read the notes’ summary lines as well as their bodies, including statements made only in a summary.'));
  for (const file of ['SKILL.md', 'PATH-FORMAT.md', 'LESSON-FORMAT.md']) {
    assert.ok(read('skills/research-teach/' + file).includes('For `RESEARCH.md`, take items from a note’s summary line as well as its body; a statement made only in its summary still gets a line.'), file);
  }
});
test('source scan: later reviewed contradictions leave clean-note items open', () => {
  for (const file of ['SKILL.md', 'PATH-FORMAT.md', 'LESSON-FORMAT.md']) {
    assert.ok(read('skills/research-teach/' + file).includes('If a later reviewed statement of the same course research contradicts an item of a note with no finding, give that item an `open:` line, not a factual line.'), file);
  }
});
test('source scan: unplaced items go to the learner without a holding path line', () => {
  for (const file of ['SKILL.md', 'PATH-FORMAT.md']) {
    assert.ok(read('skills/research-teach/' + file).includes('Do not add a path line only to hold items that fit no existing line and no Out of scope bullet; put those items to the learner in the path read-back sentence and ask where they belong.'), file);
  }
});

// Wording guard for the owner's 2026-12-13 output-term rule; author behaviour is not tested.
test('teach author guidance introduces terms shown by output before their planned lesson', () => {
  for (const file of ['skills/research-teach/LESSON-FORMAT.md', 'skills/research-teach/SKILL.md']) {
    const text = read(file);
    assert.match(text, /When output or a quoted message on the page shows a term that `PATH.md` saves for a later lesson, introduce it briefly in this lesson/);
    assert.match(text, /add it to `data-introduces`, put a `<dfn>` where it is first explained, and explain it in one plain sentence/);
    assert.match(text, /Move the term from the later path line's `terms:` to this lesson's `terms:` so the later lesson no longer counts it as new/);
    assert.match(text, /Do not talk around the word/);
    assert.match(text, /at most three terms/);
  }
});

// Wording guard for C1's writing guidance and C2's author check; author behaviour is not tested.
test('teach writing rules precede the procedure and step 5 links the author checklist', () => {
  const section = read('skills/research-teach/SKILL.md').split('## 4. Build the lesson\n')[1].split('\n## 5.')[0];
  const guidance = section.split('Procedure, in order:')[0];
  assert.ok(guidance.includes('Writing rules: guidance, not tested.'));
  for (const rule of [
    'One idea in each sentence. One topic in each paragraph. Aim for 20 words or fewer in a sentence.',
    'Give each fact one main explanation. Retrieval questions, expected output and short reminders that the format requires are allowed. Within the block order of `LESSON-FORMAT.md`, do not explain a thing before the learner needs it.',
    'Write for the learner, never for a reviewer. Do not add clauses to satisfy a gate.',
    'When a claim exceeds the evidence, remove the unsupported part, state the condition the evidence supports, or run a probe. A precise condition is allowed ("in this course, hints are on"). A vague hedge ("may", "usually", "in some cases") is not. Never drop an inventory item (`LESSON-FORMAT.md`, Plan before probe).',
    'Name what must run before the first step, before that step.',
  ]) assert.ok(guidance.includes(rule), rule);
  const step = section.split('Procedure, in order:')[1].split('\n5. ')[1].split('\n6. ')[0];
  assert.ok(step.includes('Before the first reader runs, and after each substantive repair, check the draft against [WRITING-CHECKLIST.md](WRITING-CHECKLIST.md) and repair each fault found.'));
});

// Wording guard for C2's ten linked fault examples; author behaviour is not tested.
test('teach author checklist has ten faults with examples and existing rule links', () => {
  const file = 'skills/research-teach/WRITING-CHECKLIST.md';
  assert.ok(isFile(join(ROOT, file)));
  const text = read(file);
  assert.ok(text.includes('an author aid, not a gate input'));
  assert.ok(text.includes('adds no new requirement'));
  const items = text.split(/^## /m).slice(1);
  assert.deepEqual(items.map(item => item.split('\n')[0]), [
    '1. Author voice on the page',
    '2. A term before its definition',
    '3. A fact with no reason or consequence',
    '4. One fact explained twice',
    '5. New material after the task',
    '6. A quiz item about a source and not the subject',
    '7. A rule contradicted by a later example',
    '8. A general claim from one probed case',
    '9. Setup not named before the first step',
    '10. One word in two meanings',
  ]);
  for (const item of items) {
    assert.match(item, /^Fault: .+/m);
    assert.match(item, /^Repair: .+/m);
    const links = [...item.matchAll(/\[[^\]\n]+\]\(([^)]+)\)/g)];
    assert.ok(links.length > 0, item);
    for (const [, target] of links) {
      const destination = resolve(ROOT, dirname(file), target.split('#')[0]);
      assert.ok(destination.startsWith(ROOT + '/'), target);
      assert.ok(isFile(destination), target);
    }
  }
});

// Wording guard for C3's explanation repair rule; author behaviour is not tested.
test('teach reader repairs keep the affected explanation within the writing rules', () => {
  const section = read('skills/research-teach/SKILL.md').split('## 5. Gate and publish the draft\n')[1].split('\n## 6.')[0];
  assert.ok(section.includes('A reader finding about a limit, exception or caveat is answered by rewording or moving it, never by cutting it. A repair must leave the affected explanation within the writing rules. If it cannot, rewrite that explanation.'));
});

// Wording guard for C4's two-round stop and owner decision; author behaviour is not tested.
test('teach reader stops repairs after two unsuccessful rounds for an owner decision', () => {
  const section = read('skills/research-teach/SKILL.md').split('## 5. Gate and publish the draft\n')[1].split('\n## 6.')[0];
  assert.ok(section.includes('After two unsuccessful rounds of one reader, stop the repairs. For a format 2 lesson, run the fix checker. Show the owner the distinct faults that stay open. Recommend a targeted repair, a rewrite of the affected explanation, or a rewrite of the page. The owner decides. Keep earlier keep decisions. Do not clear the ledger for a rewrite.'));
  assert.ok(section.includes('The stop rule applies to the lesson, design, depth and course research readers, and to the lesson reader on a reference doc or a README. For course research, a reference doc or a README there is no fix checker: take the open findings straight to the owner. The fit gate keeps its own rule for a third `MISFIT`. A page that the depth reader finds lacking an item is still not shown.'));
  assert.ok(section.includes('Do not treat an unresolved `REVISE` as `READS`.'));
  assert.ok(!section.includes('When repeated reader rounds still return'));
});
