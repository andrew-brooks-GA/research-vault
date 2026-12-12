import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from './helpers.mjs';
import { loadTeachSchema } from '../bin/lib/schema.ts';
import { parseFrontmatter } from '../bin/lib/frontmatter.ts';
import {
  ATTEMPT_ID_RE, LESSON_ID_RE, RECORD_ID_RE, STORED_DERIVED,
  validateEntry, nextRecordId, attemptId, writeRecord, supersedeRecord, readQuiz,
  writeAttempt, teachIndex, fixRecordFrontmatter, missionPrefs, isReadingCourse, taskSummary,
  progress,
} from '../bin/lib/teach.ts';
import { footnoteCitations } from '../bin/lib/teach.ts';
import { lessonIndex, indexHtml } from '../bin/lib/teach-pages.ts';

// Copied from bin/lib/citations.ts (not exported there): the vault citation id pattern.
const CITATION_RE = /\b\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*\b/;

const FIX = join(REPO_ROOT, 'test', 'fixtures', 'teach');
const schema = loadTeachSchema(REPO_ROOT);
const ws = () => mkdtempSync(join(tmpdir(), 'rv-teach-'));
const NOW = new Date('2026-10-26T12:34:56Z');
const DAY = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
const list = (dir) => (existsSync(dir) ? readdirSync(dir) : []);

function lesson(dir, id, items, title = 'Lesson title') {
  mkdirSync(join(dir, 'lessons'), { recursive: true });
  const json = typeof items === 'string' ? items : JSON.stringify({ items });
  writeFileSync(join(dir, 'lessons', `${id}.html`),
    `<!doctype html><html><head><title>${title}</title></head><body><h1>H</h1>\n` +
    `<p>Fact <a data-cite="2026-01-01-fx-doc">x</a> and <a data-cite="2026-01-01-fx-doc">again</a>, ` +
    `<a data-cite="2026-01-02-other">y</a>.</p>\n` +
    `<script type="application/json" data-quiz>${json}</script></body></html>\n`);
}

const item = (correct, record) => ({ q: 'q', options: ['a', 'b', 'c'], correct, why: ['1', '2', '3'], ...(record ? { record } : {}) });

test('validateEntry uses a list type as a property key for required fields', () => {
  const findings = validateEntry({ type: ['learning-record'], kind: 'understanding' }, schema);
  assert.deepEqual(findings, [
    { code: 'MISSING_REQUIRED', message: 'missing required field: title' },
    { code: 'MISSING_REQUIRED', message: 'missing required field: date' },
    { code: 'MISSING_REQUIRED', message: 'missing required field: status' },
    { code: 'ENUM_TYPE', message: 'unknown type: learning-record' },
  ]);
});

for (const [label, correct, expected] of [
  ['matches a skipped answer to a missing correct value', undefined, { score: 1, total: 1, wrong: [] }],
  ['counts a skipped answer as wrong for an authored negative correct value', -1, { score: 0, total: 1, wrong: [0] }],
]) {
  test(`writeAttempt ${label}`, (t) => {
    const dir = realpathSync(ws());
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    lesson(dir, '0001-one', [item(correct, '0001-first')]);
    const { score, total, wrong } = writeAttempt(dir, { lesson: '0001-one', answers: Array(1), now: NOW }, schema);
    assert.deepEqual({ score, total, wrong }, expected);
  });
}

test('teachIndex uses the stored wrong length in an unvalidated last-attempt score', (t) => {
  const dir = realpathSync(ws());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'learning-records'));
  mkdirSync(join(dir, 'attempts'));
  writeFileSync(join(dir, 'learning-records', '0001-one.md'), '---\nstatus: active\n---\n');
  const attempt = join(dir, 'attempts', 'a-20261026-123456-0001.md');
  for (const [wrong, score] of [['miss', 1], ['2', 5], ['true', 5], ['[0, 1]', 3],
    ['\n  length: "3"', 2], ['\n  length: [4]', 1], ['\n  length: true', 4], ['', 5]]) {
    writeFileSync(attempt, `---\nrecords: [0001-one]\ntotal: "5"${wrong ? `\nwrong: ${wrong}` : ''}\n---\n`);
    assert.equal(teachIndex(dir, { now: NOW }).records[0].lastAttempt.score, score, wrong);
  }
});

test('loadTeachSchema returns field lists and taxonomy', () => {
  assert.deepEqual(schema.common, ['title', 'type', 'date']);
  assert.deepEqual(schema.by_type['learning-record'], ['status', 'superseded_by', 'lesson', 'kind', 'procedures', 'check_attempt', 'check_digest', 'check_prompt', 'observed_response', 'pass_decision']);
  assert.deepEqual(schema.required_by_type.attempt, ['type', 'date', 'lesson', 'total', 'wrong', 'records']);
  assert.deepEqual(schema.edge_fields, { backlink: ['records'], reference_only: ['superseded_by', 'lesson'] });
  assert.deepEqual(schema.derived_forbidden, ['score', 'evidence', 'last_verified']);
  assert.deepEqual(STORED_DERIVED, schema.derived_forbidden);
  assert.deepEqual(schema.taxonomy.status, ['active', 'superseded']);
  assert.deepEqual(schema.taxonomy.kind, ['understanding', 'prior-knowledge', 'misconception', 'mission-shift']);
  assert.deepEqual(schema.taxonomy.type_folder, { 'learning-record': 'learning-records', attempt: 'attempts' });
  assert.ok(LESSON_ID_RE.test('0003-review-tls') && !LESSON_ID_RE.test('0003-2026-10-01-x'));
  assert.ok(RECORD_ID_RE.test('0001-tls-basics') && !RECORD_ID_RE.test('LR-0001'));
});

test('validateEntry reports missing required, bad enum and stored derived fields', () => {
  const good = { title: 't', type: 'learning-record', date: '2026-10-01', status: 'active', kind: 'understanding' };
  assert.deepEqual(validateEntry(good, schema), []);
  const msgs = validateEntry({ type: 'learning-record', date: '2026-10-01', status: 'done', kind: 'guess', score: 3, evidence: [] }, schema).map(({ message }) => message);
  assert.ok(msgs.includes('missing required field: title'), msgs.join('|'));
  assert.ok(msgs.includes('unknown status: done'), msgs.join('|'));
  assert.ok(msgs.includes('unknown kind: guess'), msgs.join('|'));
  assert.ok(msgs.includes('stored derived field: score'), msgs.join('|'));
  assert.ok(msgs.includes('stored derived field: evidence'), msgs.join('|'));
  assert.ok(validateEntry({ type: 'note' }, schema).some(({ message }) => message === 'unknown type: note'));
  // An attempt has no title: none required.
  assert.deepEqual(validateEntry({ type: 'attempt', date: '2026-10-01', lesson: '0001-x', total: 3, wrong: [], records: [] }, schema), []);
});

test('validateEntry attaches MISSING_REQUIRED to the missing field message', () => {
  assert.deepEqual(validateEntry({}, schema), [{ code: 'MISSING_REQUIRED', message: 'missing required field: type' }]);
});

test('validateEntry attaches the field-specific enum codes to the unknown value messages', () => {
  assert.deepEqual(validateEntry({ type: 'note', status: 'done', kind: 'guess' }, schema), [
    { code: 'ENUM_STATUS', message: 'unknown status: done' },
    { code: 'ENUM_KIND', message: 'unknown kind: guess' },
    { code: 'ENUM_TYPE', message: 'unknown type: note' },
  ]);
});

test('validateEntry attaches STORED_DERIVED to the stored field message', () => {
  const data = { type: 'attempt', date: '2026-10-01', lesson: '0001-x', total: 1, wrong: [], records: [], score: 1 };
  assert.deepEqual(validateEntry(data, schema), [{ code: 'STORED_DERIVED', message: 'stored derived field: score' }]);
});

test('writeRecord numbers sequentially and writes valid frontmatter', () => {
  const dir = ws();
  assert.equal(nextRecordId(dir, 'tls-basics'), '0001-tls-basics');
  const a = writeRecord(dir, { title: 'TLS basics', kind: 'understanding', now: NOW }, schema);
  assert.equal(a.id, '0001-tls-basics');
  const b = writeRecord(dir, { title: 'SNI routing', kind: 'misconception', lesson: '0002-sni', body: 'Learner thought X.', now: NOW }, schema);
  assert.equal(b.id, '0002-sni-routing');
  writeFileSync(join(dir, 'learning-records', '0009-gap.md'), '---\ntitle: g\n---\n');
  assert.equal(nextRecordId(dir, 'next'), '0010-next');
  const text = readFileSync(b.path, 'utf8');
  assert.equal(text, '---\ntitle: SNI routing\ntype: learning-record\ndate: 2026-10-26\nstatus: active\nlesson: 0002-sni\nkind: misconception\n---\n# SNI routing\n\nLearner thought X.\n');
  assert.deepEqual(validateEntry(parseFrontmatter(text).data, schema), []);
  assert.throws(() => writeRecord(dir, { title: 'x', kind: 'guess', now: NOW }, schema), /unknown kind: guess/);
  assert.equal(list(join(dir, 'learning-records')).length, 3);
});

test('supersedeRecord sets status and superseded_by and appends the reason; refuses an unknown id', () => {
  const dir = ws();
  const old = writeRecord(dir, { title: 'Old view', kind: 'understanding', now: NOW }, schema);
  const neu = writeRecord(dir, { title: 'New view', kind: 'understanding', now: NOW }, schema);
  const before = readFileSync(old.path, 'utf8');
  assert.throws(() => supersedeRecord(dir, old.id, '0099-missing', 'r', schema), /0099-missing/);
  assert.throws(() => supersedeRecord(dir, '0098-missing', neu.id, 'r', schema), /0098-missing/);
  assert.equal(readFileSync(old.path, 'utf8'), before);
  supersedeRecord(dir, old.id, neu.id, 'probe showed otherwise', schema);
  const { data, body } = parseFrontmatter(readFileSync(old.path, 'utf8'));
  assert.equal(data.status, 'superseded');
  assert.equal(data.superseded_by, neu.id);
  assert.ok(body.endsWith(`\nSuperseded by ${neu.id}: probe showed otherwise\n`), body);
  assert.ok(readFileSync(old.path, 'utf8').startsWith('---\ntitle: Old view\ntype: learning-record\ndate: 2026-10-26\nstatus: superseded\nsuperseded_by: 0002-new-view\nkind: understanding\n---\n'));
  const c = writeRecord(dir, { title: 'Third', kind: 'understanding', now: NOW }, schema);
  supersedeRecord(dir, neu.id, c.id, '', schema);
  assert.ok(parseFrontmatter(readFileSync(neu.path, 'utf8')).body.endsWith(`\nSuperseded by ${c.id}.\n`));
});

test('attemptId never matches the vault citation pattern and suffixes on collision', () => {
  const taken = new Set();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const id = attemptId(NOW, '0007', (x) => taken.has(x));
    taken.add(id);
    ids.push(id);
  }
  assert.deepEqual(ids, ['a-20261026-123456-0007', 'a-20261026-123456-0007-2', 'a-20261026-123456-0007-3']);
  const citeHits = ids.filter((id) => CITATION_RE.test(id)).length;
  const grammarHits = ids.filter((id) => ATTEMPT_ID_RE.test(id)).length;
  console.log(`attempt ids: ${grammarHits}/${ids.length} match ATTEMPT_ID_RE, ${citeHits}/${ids.length} match the citation pattern`);
  assert.equal(grammarHits, 3);
  assert.equal(citeHits, 0);
  // The citation pattern itself does fire on a vault id, so the zero above is meaningful.
  assert.ok(CITATION_RE.test('2026-10-26-some-note'));
});

test('writeAttempt grades from the quiz, snapshots total and records, refuses out-of-range answers without writing', () => {
  const dir = ws();
  lesson(dir, '0004-review-tls', [item(0, '0001-a'), item(1, '0002-b'), item(2, '0001-a'), item(0)]);
  const bad = [
    { lesson: '0004-review-tls', answers: [0, 1, 2] },
    { lesson: '0004-review-tls', answers: [0, 1, 2, 3] },
    { lesson: '0004-review-tls', answers: [0, 1, 2, -1] },
    { lesson: '0004-review-tls', answers: [0, 1, 2, 0.5] },
    { lesson: '0004-review-tls', answers: '0,1,2,0' },
    { lesson: '../0004-review-tls', answers: [0, 1, 2, 0] },
    { lesson: '0005-missing', answers: [0, 1, 2, 0] },
  ];
  let thrown = 0;
  for (const b of bad) { try { writeAttempt(dir, { ...b, now: NOW }, schema); } catch { thrown++; } }
  const afterBad = list(join(dir, 'attempts')).length;
  console.log(`bad attempts: ${thrown}/${bad.length} refused, ${afterBad} attempt file(s) written`);
  assert.equal(thrown, bad.length);
  assert.equal(afterBad, 0);

  const r = writeAttempt(dir, { lesson: '0004-review-tls', answers: [1, 0, 1, 0], now: NOW }, schema);
  assert.deepEqual({ id: r.id, score: r.score, total: r.total, wrong: r.wrong },
    { id: 'a-20261026-123456-0004', score: 1, total: 4, wrong: [0, 1, 2] });
  const { data } = parseFrontmatter(readFileSync(r.path, 'utf8'));
  assert.deepEqual(data, { type: 'attempt', date: '2026-10-26', lesson: '0004-review-tls', total: 4, wrong: [0, 1, 2], records: ['0001-a', '0002-b'] });
  assert.ok(!('score' in data));
  const r2 = writeAttempt(dir, { lesson: '0004-review-tls', answers: [0, 1, 2, 0], now: NOW }, schema);
  assert.equal(r2.id, 'a-20261026-123456-0004-2');
  assert.equal(r2.score, 4);
  const files = list(join(dir, 'attempts'));
  console.log(`good attempts: ${files.length} attempt file(s) written`);
  assert.equal(files.length, 2);
});

test('writeAttempt errors on malformed quiz JSON without writing', () => {
  const dir = ws();
  lesson(dir, '0001-broken', '{ "items": [ {"q": "x", ');
  lesson(dir, '0002-shape', JSON.stringify({ questions: [] }));
  lesson(dir, '0003-noopts', JSON.stringify({ items: [{ q: 'x', correct: 0 }] }));
  writeFileSync(join(dir, 'lessons', '0004-noquiz.html'), '<html><body><p>no quiz</p></body></html>\n');
  for (const id of ['0001-broken', '0002-shape', '0003-noopts', '0004-noquiz']) {
    assert.throws(() => readQuiz(dir, id), new RegExp(`^Error: quiz JSON invalid in ${id}$`));
    assert.throws(() => writeAttempt(dir, { lesson: id, answers: [0], now: NOW }, schema), new RegExp(`quiz JSON invalid in ${id}`));
  }
  const n = list(join(dir, 'attempts')).length;
  console.log(`malformed quizzes: ${n} attempt file(s) written`);
  assert.equal(n, 0);
  // Positive control: a well-formed quiz in the same workspace does write.
  lesson(dir, '0005-good', [item(0)]);
  writeAttempt(dir, { lesson: '0005-good', answers: [0], now: NOW }, schema);
  assert.equal(list(join(dir, 'attempts')).length, 1);
});

// Issue 79 D5: a task attempt's fields come ready-made in `task`; no quiz is read.
test('writeAttempt with a task object stores its fields after records, and the attempt validates', () => {
  const dir = ws();
  mkdirSync(join(dir, 'lessons'), { recursive: true });
  writeFileSync(join(dir, 'lessons', '0007-task.html'), '<html><body><p>no quiz</p></body></html>\n');
  const task = { total: 3, wrong: [1, 2], records: ['0001-a'], passed: ['x'], failed: ['y'], unreached: ['z'], tested: ['0001-a'] };
  const r = writeAttempt(dir, { lesson: '0007-task', task, now: NOW }, schema);
  assert.deepEqual([r.id, r.total, r.wrong], ['a-20261026-123456-0007', 3, [1, 2]]);
  const text = readFileSync(r.path, 'utf8');
  assert.equal(text, '---\ntype: attempt\ndate: 2026-10-26\nlesson: 0007-task\ntotal: 3\nwrong: [1, 2]\nrecords: [0001-a]\npassed: [x]\nfailed: [y]\nunreached: [z]\ntested: [0001-a]\n---\n');
  assert.deepEqual(validateEntry(parseFrontmatter(text).data, schema), []);
  const a = writeAttempt(dir, { lesson: '0007-task', task: { total: 1, wrong: [0], records: [], tested: [], answered: ['b-text'] }, now: NOW }, schema);
  assert.deepEqual(parseFrontmatter(readFileSync(a.path, 'utf8')).data, { type: 'attempt', date: '2026-10-26', lesson: '0007-task', total: 1, wrong: [0], records: [], tested: [], answered: ['b-text'] });
});

// Issue 79 D6: the one text every view prints for a task attempt.
test('taskSummary: answered, certification, and the parts of a check that are not empty', () => {
  assert.equal(taskSummary({ answered: ['a-exists', 'b-text'], tested: [] }), 'answered a-exists, b-text');
  assert.equal(taskSummary({ certification: 'c-20261118-120000', passed: ['a', 'b'], failed: ['c'], unreached: ['d'], tested: [] }), 'certification 2 of 4');
  assert.equal(taskSummary({ passed: ['a', 'b'], failed: [], unreached: [], tested: [] }), 'ok a, b');
  assert.equal(taskSummary({ passed: [], failed: ['a'], unreached: ['b', 'c'], tested: [] }), 'failed a; not reached b, c');
  assert.equal(taskSummary({ passed: ['a'], failed: ['b'], unreached: ['c'], tested: [] }), 'ok a; failed b; not reached c');
});

test('fixRecordFrontmatter migrates LR-NNNN supersession and is idempotent', () => {
  const dir = ws();
  const lr = join(dir, 'learning-records');
  mkdirSync(lr, { recursive: true });
  writeFileSync(join(lr, '0001-old-view.md'), '# Old view\n\nTLS ends at the gateway.\n\nStatus: superseded by LR-0002\n');
  writeFileSync(join(lr, '0002-new-view.md'), '# New view\n\nTLS passes through.\n');
  writeFileSync(join(lr, '0003-dangling.md'), 'No heading here.\n\nStatus: superseded by LR-0042\n');
  const mtime = new Date('2026-09-01T23:30:00Z');
  for (const f of readdirSync(lr)) utimesSync(join(lr, f), mtime, mtime);
  const valid = writeRecord(dir, { title: 'Already fine', kind: 'understanding', now: NOW }, schema);
  const validBytes = readFileSync(valid.path, 'utf8');

  const first = readdirSync(lr).sort().map((f) => fixRecordFrontmatter(dir, f, NOW));
  assert.deepEqual(first, [true, true, true, false]);
  const snap = Object.fromEntries(readdirSync(lr).map((f) => [f, readFileSync(join(lr, f), 'utf8')]));
  assert.equal(snap['0004-already-fine.md'], validBytes);

  const one = parseFrontmatter(snap['0001-old-view.md']);
  assert.deepEqual(one.data, { title: 'Old view', type: 'learning-record', date: '2026-09-01', status: 'superseded', superseded_by: '0002-new-view', kind: 'understanding' });
  assert.ok(one.body.includes('Status: superseded by LR-0002'), 'old line kept in the body');
  assert.deepEqual(parseFrontmatter(snap['0002-new-view.md']).data,
    { title: 'New view', type: 'learning-record', date: '2026-09-01', status: 'active', kind: 'understanding' });
  assert.deepEqual(parseFrontmatter(snap['0003-dangling.md']).data,
    { title: 'dangling', type: 'learning-record', date: '2026-09-01', status: 'active', kind: 'understanding' });
  for (const t of Object.values(snap)) assert.deepEqual(validateEntry(parseFrontmatter(t).data, schema), []);

  const second = readdirSync(lr).sort().map((f) => fixRecordFrontmatter(dir, f, NOW));
  const changed = readdirSync(lr).filter((f) => readFileSync(join(lr, f), 'utf8') !== snap[f]).length;
  console.log(`--fix second run: ${second.filter(Boolean).length} reported changed, ${changed} file(s) differ`);
  assert.deepEqual(second, [false, false, false, false]);
  assert.equal(changed, 0);
});

test('teachIndex derives evidence, lastAttempt, reviewDue and reviewFailed', () => {
  const dir = ws();
  writeFileSync(join(dir, 'MISSION.md'), '# Mission\n\nWin.\n\n## Success Looks Like\n\n- Explain TLS\n* Route SNI\n1. Debug a cert\n\nprose\n\n## Other\n\n- not a criterion\n\n## Constraints\n- Reminders: every 21 days\n');
  const lr = join(dir, 'learning-records');
  mkdirSync(lr, { recursive: true });
  const rec = (id, date, extra = '') => writeFileSync(join(lr, `${id}.md`),
    `---\ntitle: ${id}\ntype: learning-record\ndate: ${date}\nstatus: active\n${extra}kind: understanding\n---\n# ${id}\n`);
  const old = iso(new Date(NOW - 40 * DAY));
  rec('0001-old-unreviewed', old);
  rec('0002-old-reviewed-recently', old);
  rec('0003-failed', iso(new Date(NOW - 2 * DAY)));
  rec('0004-old-superseded', old, 'superseded_by: 0003-failed\n');
  writeFileSync(join(lr, '0004-old-superseded.md'), readFileSync(join(lr, '0004-old-superseded.md'), 'utf8').replace('status: active', 'status: superseded'));
  rec('0005-old-reviewed-long-ago', old);
  writeFileSync(join(lr, '0006-legacy.md'), '# legacy, no frontmatter\n');

  lesson(dir, '0002-review-mixed', [item(0, '0002-old-reviewed-recently'), item(0, '0003-failed')], 'Review: mixed');
  lesson(dir, '0004-review-older', [item(0, '0005-old-reviewed-long-ago')], 'Review: older');
  lesson(dir, '0001-intro', [item(0)], 'Intro');
  writeFileSync(join(dir, 'lessons', '0003-broken.html'), '<html><h1>Broken <em>one</em></h1><script type="application/json" data-quiz>{nope</script></html>');
  writeFileSync(join(dir, 'lessons', 'notes.html'), '<html></html>');

  // 0005 last tested 30 days ago (older than the spacing cutoff), all right; 0002 and 0003 tested yesterday, 0003 wrong.
  const older = writeAttempt(dir, { lesson: '0004-review-older', answers: [0], now: new Date(NOW - 30 * DAY) }, schema);
  const recent = writeAttempt(dir, { lesson: '0002-review-mixed', answers: [0, 1], now: new Date(NOW - 1 * DAY) }, schema);
  mkdirSync(join(dir, 'attempts'), { recursive: true });
  writeFileSync(join(dir, 'attempts', 'a-20260101-000000-0009.md'), 'garbage, no frontmatter\n');

  const ix = teachIndex(dir, { now: NOW });
  assert.deepEqual(ix.criteria, ['Explain TLS', 'Route SNI', 'Debug a cert']);
  assert.deepEqual(ix.lessons.map((l) => [l.id, l.number, l.class, l.title]), [
    ['0001-intro', '0001', 'lesson', 'Intro'],
    ['0002-review-mixed', '0002', 'review', 'Review: mixed'],
    ['0003-broken', '0003', 'lesson', 'Broken one'],
    ['0004-review-older', '0004', 'review', 'Review: older'],
  ]);
  assert.deepEqual(ix.lessons[1].cites, ['2026-01-01-fx-doc', '2026-01-02-other']);
  assert.deepEqual(ix.lessons[1].records, ['0002-old-reviewed-recently', '0003-failed']);
  assert.deepEqual(ix.lessons[2].records, []);
  assert.equal(ix.attempts.length, 2);
  assert.deepEqual(ix.backlinks, { '0003-failed': [recent.id] });

  const by = Object.fromEntries(ix.records.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(by).sort(), ['0001-old-unreviewed', '0002-old-reviewed-recently', '0003-failed', '0004-old-superseded', '0005-old-reviewed-long-ago']);
  assert.deepEqual(by['0003-failed'].evidence, [recent.id]);
  assert.deepEqual(by['0003-failed'].lastAttempt, { id: recent.id, date: iso(new Date(NOW - DAY)), score: 1, total: 2, wrongHere: true, kind: 'quiz' });
  assert.equal(by['0002-old-reviewed-recently'].lastAttempt.wrongHere, false);
  assert.deepEqual(by['0002-old-reviewed-recently'].evidence, []);
  assert.equal(by['0001-old-unreviewed'].lastAttempt, null);
  assert.deepEqual(by['0005-old-reviewed-long-ago'].lastAttempt, { id: older.id, date: iso(new Date(NOW - 30 * DAY)), score: 1, total: 1, wrongHere: false, kind: 'quiz' });
  assert.deepEqual(ix.attempts.map((a) => a.id), [older.id, recent.id]);

  const due = ix.records.filter((r) => r.reviewDue).map((r) => r.id);
  const failed = ix.records.filter((r) => r.reviewFailed).map((r) => r.id);
  console.log(`reviewDue: ${due.length} [${due}]; reviewFailed: ${failed.length} [${failed}]`);
  assert.deepEqual(due, ['0001-old-unreviewed', '0005-old-reviewed-long-ago']);
  assert.deepEqual(failed, ['0003-failed']);
  for (const r of ix.records) for (const f of STORED_DERIVED) if (f !== 'evidence') assert.ok(!(f in r), `${r.id} carries ${f}`);
});

// Issue 79 D1: the three preference bullets under ## Constraints.
const prefsOf = (constraints, extra = '') => {
  const dir = ws();
  writeFileSync(join(dir, 'MISSION.md'), `# Mission\n\n## Success looks like\n- One\n${extra}\n## Constraints\n- Ten minutes a session\n${constraints}`);
  return missionPrefs(dir);
};

test('missionPrefs reads the Hints, Path reviews and Reminders bullets (issue 79 D1)', () => {
  assert.deepEqual(prefsOf(''), { hints: 'always', pathReviews: false, reminders: null, unset: ['hints', 'path reviews', 'reminders'], invalid: [] });
  assert.deepEqual(missionPrefs(ws()), { hints: 'always', pathReviews: false, reminders: null, unset: ['hints', 'path reviews', 'reminders'], invalid: [] });
  assert.deepEqual(prefsOf('- Hints: on request\n- Path reviews: yes\n- Reminders: every 14 days\n'),
    { hints: 'on request', pathReviews: true, reminders: 14, unset: [], invalid: [] });
  assert.equal(prefsOf('- Reminders: every 1 day\n').reminders, 1);
  assert.equal(prefsOf('- Reminders:    none   \n').reminders, null);
  assert.deepEqual(prefsOf('- Reminders:    none   \n').unset, ['hints', 'path reviews']);
  for (const [bullet, name] of [['- hints: Always\n', 'hints'], ['- Reminders: every 0 days\n', 'reminders'], ['- Reminders: weekly\n', 'reminders']]) {
    const p = prefsOf(bullet);
    assert.equal(p.invalid.length, 1, bullet);
    assert.ok(p.unset.includes(name), bullet);
    assert.equal(p.hints, 'always', bullet);
    assert.equal(p.reminders, null, bullet);
  }
  const twice = prefsOf('- Hints: on request\n- Hints: always\n');
  assert.equal(twice.invalid.length, 1);
  assert.equal(twice.hints, 'on request');
  assert.ok(!twice.unset.includes('hints'));
  // A bullet with one of the names under another heading is not read.
  const tooMany = prefsOf('- Reminders: every 3651 days\n');
  assert.equal(tooMany.invalid.length, 1);
  assert.ok(tooMany.unset.includes('reminders'));
  assert.equal(tooMany.reminders, null);
  const elsewhere = prefsOf('', '\n## Out of scope\n- Hints: on request\n- Reminders: every 7 days\n');
  assert.deepEqual(elsewhere, { hints: 'always', pathReviews: false, reminders: null, unset: ['hints', 'path reviews', 'reminders'], invalid: [] });
});

test('isReadingCourse recognizes Depth: reading under Constraints', (t) => {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), '## Constraints\n- Depth:    reading\n');
  assert.equal(isReadingCourse(dir), true);
});

test('isReadingCourse recognizes Depth: reading under a level-three Constraints heading', (t) => {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), '### Constraints\n- Depth: reading\n');
  assert.equal(isReadingCourse(dir), true);
});

test('isReadingCourse returns false for Depth: quizzes under Constraints', (t) => {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), '## Constraints\n- Depth: quizzes\n');
  assert.equal(isReadingCourse(dir), false);
});

test('isReadingCourse returns false when the mission has no Depth bullet', (t) => {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), '## Constraints\n- Hints: always\n');
  assert.equal(isReadingCourse(dir), false);
});

test('isReadingCourse ignores Depth: reading outside Constraints', (t) => {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), '## Constraints\n- Hints: always\n## Out of scope\n- Depth: reading\n');
  assert.equal(isReadingCourse(dir), false);
});

test('teachIndex: a record 30 days old with no attempt is review-due only with reminders of 30 days or fewer (issue 79 D2)', () => {
  const due = (constraints, age = 30) => {
    const dir = ws();
    writeFileSync(join(dir, 'MISSION.md'), `# Mission\n\n## Success looks like\n- One\n\n## Constraints\n${constraints}`);
    mkdirSync(join(dir, 'learning-records'), { recursive: true });
    writeFileSync(join(dir, 'learning-records', '0001-old.md'),
      `---\ntitle: old\ntype: learning-record\ndate: ${iso(new Date(NOW - age * DAY))}\nstatus: active\nkind: understanding\n---\n# old\n`);
    const ix = teachIndex(dir, { now: NOW });
    return ix.records[0].reviewDue;
  };
  assert.equal(due(''), false);
  assert.equal(due('- Reminders: weekly\n'), false);
  assert.equal(due('- Reminders: every 45 days\n'), false);
  assert.equal(due('- Reminders: every 21 days\n'), true);
  assert.equal(due('- Reminders: every 7 days\n'), true);
  // The cutoff boundary: 8 days old is due with every 7 days, exactly 7 days old is not.
  assert.equal(due('- Reminders: every 7 days\n', 8), true);
  assert.equal(due('- Reminders: every 7 days\n', 7), false);
  const dir = ws();
  writeFileSync(join(dir, 'MISSION.md'), '# Mission\n\n## Constraints\n- Reminders: every 7 days\n');
  assert.deepEqual(teachIndex(dir, { now: NOW }).prefs, missionPrefs(dir));
});

test('fixRecordFrontmatter migrates frontmatter that has only the old Status line', () => {
  const dir = ws();
  cpSync(join(FIX, 'learning-records'), join(dir, 'learning-records'), { recursive: true });
  const lr = join(dir, 'learning-records');
  // A lowercase status pointing at a record that does not exist stays active.
  writeFileSync(join(lr, '0004-dangling-fm.md'), '---\ntitle: Kept title\nstatus: superseded by LR-0099\n---\nbody\n');
  const knownBytes = readFileSync(join(lr, '0001-known.md'), 'utf8');
  const files = readdirSync(lr).sort();
  const first = files.map((f) => fixRecordFrontmatter(dir, f, NOW));
  console.log(`--fix first run: ${files.map((f, i) => `${f}=${first[i]}`).join(' ')}`);
  assert.deepEqual(first, [false, true, true, true]);
  assert.equal(readFileSync(join(lr, '0001-known.md'), 'utf8'), knownBytes);
  const fm = parseFrontmatter(readFileSync(join(lr, '0003-legacy-frontmatter.md'), 'utf8'));
  const { date, ...rest } = fm.data;
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(rest, { title: 'Legacy with frontmatter', type: 'learning-record', status: 'superseded', superseded_by: '0001-known', kind: 'understanding' });
  assert.equal(fm.body, '# Legacy with frontmatter\n\nbody\n');
  const dangling = parseFrontmatter(readFileSync(join(lr, '0004-dangling-fm.md'), 'utf8')).data;
  assert.equal(dangling.title, 'Kept title');
  assert.equal(dangling.status, 'active');
  assert.ok(!('superseded_by' in dangling) && !('Status' in dangling));
  for (const f of files) assert.deepEqual(validateEntry(parseFrontmatter(readFileSync(join(lr, f), 'utf8')).data, schema), [], f);

  const snap = Object.fromEntries(files.map((f) => [f, readFileSync(join(lr, f), 'utf8')]));
  const second = files.map((f) => fixRecordFrontmatter(dir, f, NOW));
  const changed = files.filter((f) => readFileSync(join(lr, f), 'utf8') !== snap[f]).length;
  console.log(`--fix second run: ${second.filter(Boolean).length} reported changed, ${changed} file(s) differ`);
  assert.deepEqual(second, [false, false, false, false]);
  assert.equal(changed, 0);
});

test('teachIndex orders same-second attempts by numeric suffix', () => {
  const dir = ws();
  lesson(dir, '0001-x', [item(0, '0001-r')]);
  mkdirSync(join(dir, 'learning-records'), { recursive: true });
  writeFileSync(join(dir, 'learning-records', '0001-r.md'), '---\ntitle: r\ntype: learning-record\ndate: 2026-10-01\nstatus: active\nkind: understanding\n---\n# r\n');
  mkdirSync(join(dir, 'attempts'), { recursive: true });
  const att = '---\ntype: attempt\ndate: 2026-10-26\nlesson: 0001-x\ntotal: 1\nwrong: []\nrecords: []\n---\n';
  for (const id of ['a-20261026-123456-0001-10', 'a-20261026-123456-0001', 'a-20261026-123456-0001-2']) writeFileSync(join(dir, 'attempts', `${id}.md`), att);
  const ix = teachIndex(dir, { now: NOW });
  console.log(`attempt order: ${ix.attempts.map((a) => a.id).join(', ')}`);
  assert.deepEqual(ix.attempts.map((a) => a.id), ['a-20261026-123456-0001', 'a-20261026-123456-0001-2', 'a-20261026-123456-0001-10']);
  assert.equal(ix.records[0].lastAttempt.id, 'a-20261026-123456-0001-10');
});

test('teachIndex and progress use the attempt filename when frontmatter says id: bad', (t) => {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  lesson(dir, '0001-x', [item(0)]);
  mkdirSync(join(dir, 'attempts'));
  writeFileSync(join(dir, 'attempts', 'a-20261026-123456-0001.md'),
    '---\ntype: attempt\nid: bad\ndate: 2026-10-26\nlesson: 0001-x\ntotal: 1\nwrong: [0]\nrecords: []\n---\n');
  writeFileSync(join(dir, 'attempts', 'a-20261026-123456-0001-2.md'),
    '---\ntype: attempt\ndate: 2026-10-26\nlesson: 0001-x\ntotal: 1\nwrong: []\nrecords: []\n---\n');
  const rows = teachIndex(dir, { now: NOW }).attempts;
  assert.deepEqual(rows, [
    { id: 'a-20261026-123456-0001', type: 'attempt', date: '2026-10-26', lesson: '0001-x', total: 1, wrong: [0], records: [] },
    { id: 'a-20261026-123456-0001-2', type: 'attempt', date: '2026-10-26', lesson: '0001-x', total: 1, wrong: [], records: [] },
  ]);
  assert.equal(Object.keys(rows[0])[0], 'id');
  assert.deepEqual(progress(dir, { now: NOW }).lessons[0].attempts, [
    { id: 'a-20261026-123456-0001', date: '2026-10-26', score: 0, total: 1, wrong: [0] },
    { id: 'a-20261026-123456-0001-2', date: '2026-10-26', score: 1, total: 1, wrong: [] },
  ]);
});

test('teachIndex uses the record filename when frontmatter has a different id', (t) => {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'learning-records'));
  writeFileSync(join(dir, 'learning-records', '0001-note.md'),
    '---\ntype: learning-record\nid: bad\ntitle: Note\ndate: 2026-10-26\nstatus: active\nkind: understanding\n---\n');
  const rows = teachIndex(dir, { now: NOW }).records;
  assert.deepEqual(rows, [{
    id: '0001-note', type: 'learning-record', title: 'Note', date: '2026-10-26', status: 'active', kind: 'understanding',
    evidence: [], lastAttempt: null, reviewDue: false, reviewFailed: false, answered: false,
  }]);
  assert.equal(Object.keys(rows[0])[0], 'id');
});

test('footnoteCitations numbers citations by their position in the sources list, titles them, and rewrites the sources block', () => {
  const html = '<p>a <a data-cite="x">x</a> b <a data-cite="y">y</a> c <a data-cite="x">x</a></p>' +
    '<section data-block="sources"><ul><li><a data-cite="y" href="https://e.org/y">y</a> (recommended read)</li><li><a data-cite="x">x</a></li></ul></section>' +
    '<section data-block="followup"><p>f</p></section>';
  const out = footnoteCitations(html, { x: 'X title', y: 'Y <title>' });
  assert.ok(out.includes('<a data-cite="x" class="cite" href="#src-x" title="X title">[2]</a> b <a data-cite="y" class="cite" href="#src-y" title="Y &lt;title&gt;">[1]</a> c <a data-cite="x" class="cite" href="#src-x" title="X title">[2]</a>'), 'x is second in the sources list, y first');
  assert.ok(out.includes('<a data-cite="y" href="https://e.org/y" id="src-y">[1] Y &lt;title&gt;</a> (recommended read)'), 'an existing href is kept');
  assert.ok(out.includes('<a data-cite="x" href="#src-x" id="src-x">[2] X title</a>'));
  assert.ok(out.endsWith('<section data-block="followup"><p>f</p></section>'), 'content after the sources block is untouched');
  assert.equal(footnoteCitations('<p>no cites</p>'), '<p>no cites</p>');
  assert.ok(footnoteCitations('<p><a data-cite="z">z</a></p>').includes('title="z">[1]</a>'), 'an unknown id keeps the id as its title');
  assert.ok(footnoteCitations(html.replace('</p>', ' <a data-cite="w">w</a></p>')).includes('title="w">[3]</a>'), 'an id the sources list lacks numbers after the list');
});

test('writeAttempt merges the predict item as item 0 of the one attempt', () => {
  const dir = ws();
  cpSync(join(FIX, 'lessons', '0005-diagnose-fx.html'), join(dir, 'lessons', '0005-diagnose-fx.html'), { recursive: true });
  const { items } = readQuiz(dir, '0005-diagnose-fx');
  assert.deepEqual(items.map((it) => it.q.slice(0, 22)), ['The function printed 4', 'fx printed 60. What wa', 'fx printed 72. What wa', 'How do you read an out']);
  assert.throws(() => writeAttempt(dir, { lesson: '0005-diagnose-fx', answers: [0, 0, 0], now: NOW }, schema), /\(4 items\)/);
  const r = writeAttempt(dir, { lesson: '0005-diagnose-fx', answers: [1, 0, 0, 0], now: NOW }, schema);
  assert.deepEqual({ score: r.score, total: r.total, wrong: r.wrong }, { score: 3, total: 4, wrong: [0] });
  assert.equal(parseFrontmatter(readFileSync(r.path, 'utf8')).data.total, 4);
});

test('lessonIndex carries the PATH.md line count, each lesson line, shape and closing project; the index groups by project', () => {
  const fx = lessonIndex(FIX);
  const P = 'Project: Predict, then run'; // the fixture's line 9 closes every lesson's group (spec 22 D3)
  assert.equal(fx.lines, 9);
  assert.deepEqual(fx.lessons.map((l) => [l.id, l.line, l.shape, l.project]), [
    ['0001-good', 1, null, P], ['0002-bad', 2, null, P], ['0003-review-good', 3, null, P],
    ['0004-tool-fxctl', 7, 'tool', P], ['0005-diagnose-fx', 8, 'diagnose', P], ['0006-project-fx', 9, 'project', P],
    ['0007-task-fx', null, 'task', null]]);
  const dir = ws();
  lesson(dir, '0001-a', [item(0)], 'A');
  lesson(dir, '0002-b', [item(0)], 'B');
  lesson(dir, '0003-c', [item(0)], 'C');
  lesson(dir, '0004-d', [item(0)], 'D');
  writeFileSync(join(dir, 'PATH.md'), '1. A | lesson: 0001-a\n2. B | after: 1 | lesson: 0002-b\n3. Project: build it | after: 2 | lesson: 0003-c\n4. D | after: 3 | lesson: 0004-d\n');
  const idx = lessonIndex(dir);
  assert.equal(idx.lines, 4);
  assert.deepEqual(idx.lessons.map((l) => l.project), ['Project: build it', 'Project: build it', 'Project: build it', null]);
  const html = indexHtml(dir);
  assert.match(html, /<section data-block="index"><h2>Project: build it<\/h2><ol class="lesson-index"><li><a href="\/lessons\/0001-a.html">A<\/a> <small>0001-a<\/small><\/li><li>.*0003-c.*<\/ol><ol class="lesson-index"><li><a href="\/lessons\/0004-d.html">D<\/a>/);
  assert.deepEqual(lessonIndex(ws()), { lines: null, lessons: [], reference: [] });
  assert.match(indexHtml(FIX), /Reading what fx printed<\/a> <span class="lesson-shape">diagnose<\/span>/);
});

test('the reading page exists, links lesson.css, and explains every label of the format\'s Blocks table; indexHtml links it before the index (spec 38)', () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
  const page = readFileSync(join(ROOT, 'skills', 'research-teach', 'assets', 'reading.html'), 'utf8');
  assert.match(page, /<link rel="stylesheet" href="lesson.css">/);
  assert.match(page, /<h1>How to read a lesson<\/h1>/);
  const format = readFileSync(join(ROOT, 'skills', 'research-teach', 'LESSON-FORMAT.md'), 'utf8');
  const table = format.split('| Block | Label |')[1].split('\n\n')[0].split('\n').slice(2);
  const labels = table.map((row) => row.split('|')[2].trim()).filter(Boolean);
  assert.ok(labels.length >= 14, `labels parsed: ${labels.length}`);
  for (const label of labels) assert.ok(page.includes(`aria-label="${label}"`), label);
  const html = indexHtml(FIX);
  assert.ok(html.indexOf('<a href="/assets/reading.html">How to read a lesson</a>') < html.indexOf('<section data-block="index">'));
});

test('lesson.css stacks fact above example from 1100px and gives the fact block its own colour (spec 41)', () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(join(ROOT, 'skills', 'research-teach', 'assets', 'lesson.css'), 'utf8');
  const wide = css.split('@media (min-width: 1100px)')[1].split('\n}')[0];
  assert.match(wide, /\[data-block="fact"\], \[data-block="example"\][^}]*grid-column: 1 \/ -1;/);
  assert.doesNotMatch(css, /\[data-block="fact"\] \{ border-left-color: var\(--c-example\)/);
});

// Spec 44 D3 and D4: the stylesheet's ::before labels match the format's Blocks table (the coupling row
// LESSON-FORMAT.md <-> lesson.css had no check), and the reading page links back to the lesson index.
test('lesson.css labels every block as the format\'s Blocks table says, and the reading page links back to / (spec 44)', () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(join(ROOT, 'skills', 'research-teach', 'assets', 'lesson.css'), 'utf8');
  const format = readFileSync(join(ROOT, 'skills', 'research-teach', 'LESSON-FORMAT.md'), 'utf8');
  const table = format.split('| Block | Label |')[1].split('\n\n')[0].split('\n').slice(2);
  const labels = table.map((row) => row.split('|')[2].trim()).filter(Boolean);
  assert.ok(labels.length >= 14, `labels parsed: ${labels.length}`);
  for (const label of labels) assert.ok(css.includes(`content: "${label}"`), label);
  const page = readFileSync(join(ROOT, 'skills', 'research-teach', 'assets', 'reading.html'), 'utf8');
  assert.match(page, /<a href="\/">Back to the lessons<\/a>/);
});

// Issue #56: prose fills its block (no 65ch measure) and a paired figure floats right from 1100px.
test('lesson.css has no prose measure and floats a paired figure from 1100px (issue #56)', () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(join(ROOT, 'skills', 'research-teach', 'assets', 'lesson.css'), 'utf8');
  assert.ok(!css.includes('65ch'), 'no 65ch measure');
  const wide = css.split('@media (min-width: 1100px)')[1].split('@media')[0];
  assert.match(wide, /\.pair > figure \{ float: right; width: 45%; margin: 0 0 1rem 1\.5rem; \}/);
  assert.match(wide, /\.pair::after \{ content: ""; display: table; clear: both; \}/);
});

// Stage C, P16. Source scan of a shipped asset: guards the stylesheet's own comment, that from 1100px everything but
// quiz and step spans both columns, for the blocks and the page-level elements the span list had left out.
test('lesson.css spans the lab, readme and reading blocks, a page-level h2 and a page-level paragraph from 1100px', () => {
  const css = readFileSync(join(REPO_ROOT, 'skills', 'research-teach', 'assets', 'lesson.css'), 'utf8');
  const wide = css.split('@media (min-width: 1100px)')[1].split('@media')[0];
  const spanning = wide.match(/([^{}]*)\{ grid-column: 1 \/ -1; \}/)[1].trim().split(', ');
  for (const selector of ['[data-block="lab"]', '[data-block="readme"]', '[data-block="reading"]', 'body > h2', 'body > p']) assert.ok(spanning.includes(selector), selector);
  assert.ok(!spanning.includes('[data-block="quiz"]') && !spanning.includes('[data-block="step"]'), 'quiz and step keep one column each');
});

// Stage C, P16. Source scan of a shipped asset: guards the lab block's label rule, written like the other blocks'.
test('lesson.css labels the lab block as its aria-label says', () => {
  const css = readFileSync(join(REPO_ROOT, 'skills', 'research-teach', 'assets', 'lesson.css'), 'utf8');
  assert.ok(css.includes('[data-block="lab"]::before { content: "lab"; }'));
});

// Stage C, P10. Source scan of a shipped asset: guards one style per heading level, and a fact paragraph under a
// heading drawing no rule between the two.
test('lesson.css styles h2 and h3, and a fact paragraph right after an h3 has no rule above it', () => {
  const css = readFileSync(join(REPO_ROOT, 'skills', 'research-teach', 'assets', 'lesson.css'), 'utf8');
  for (const level of ['h2', 'h3']) assert.equal(css.match(new RegExp(`^${level} \\{ font-size: [^}]+\\}$`, 'gm'))?.length, 1, level);
  assert.ok(css.includes('[data-block="fact"] > h3 + p { border-top: 0; padding-top: 0; }'));
});

// Stage C, P17. Source scan of a shipped asset: guards one button per command on the terminal page (the page's own
// Copy gives way while terminal.mjs shows its Run or Copy on the same command) and no button on paper.
test('lesson.css hides the page\'s Copy button beside the terminal page\'s button and hides both in print', () => {
  const css = readFileSync(join(REPO_ROOT, 'skills', 'research-teach', 'assets', 'lesson.css'), 'utf8');
  assert.ok(css.includes('.command-box:has(.term-run) > .command-copy { display: none; }'));
  assert.match(css.split('@media print')[1], /\.command-copy, \.term-run \{ display: none; \}/);
});

// Stage D, P19: a success line is proved by the latest attempt of a built lesson whose path line serves it.
function proofWorkspace(t, level, { checked = false } = {}) {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), `## Success looks like\n- Read a total\n\n## Proof\n- 1: ${level}\n`);
  writeFileSync(join(dir, 'PATH.md'), '1. Totals | lesson: 0001-x | serves: 1\n');
  lesson(dir, '0001-x', [item(0)]);
  mkdirSync(join(dir, 'attempts'));
  if (checked) {
    mkdirSync(join(dir, 'evidence', '0001'), { recursive: true });
    writeFileSync(join(dir, 'evidence', '0001', 'requirements.json'), '{}');
  }
  return dir;
}
const proofAttempt = (dir, time, fields) => writeFileSync(join(dir, 'attempts', `a-20261026-${time}-0001.md`),
  `---\ntype: attempt\ndate: 2026-10-26\nlesson: 0001-x\n${fields}\n---\n`);
const QUIZ_RIGHT = 'total: 1\nwrong: []\nrecords: []';
const CHECK_OK = 'total: 2\nwrong: []\nrecords: []\npassed: [a, b]\nfailed: []\nunreached: []\ntested: []';
const success = (dir) => progress(dir, { now: NOW }).success.map(({ n, text, level, proved }) => ({ n, text, level, proved }));

test('progress carries each success line with its level, proved once the latest quiz attempt has every item right', (t) => {
  const dir = proofWorkspace(t, 'explain');
  assert.deepEqual(success(dir), [{ n: 1, text: 'Read a total', level: 'explain', proved: false }]);
  proofAttempt(dir, '120000', QUIZ_RIGHT);
  assert.deepEqual(success(dir), [{ n: 1, text: 'Read a total', level: 'explain', proved: true }]);
});

test('a success line is not proved when the latest attempt has an item wrong', (t) => {
  const dir = proofWorkspace(t, 'apply');
  proofAttempt(dir, '120000', QUIZ_RIGHT);
  proofAttempt(dir, '130000', 'total: 1\nwrong: [0]\nrecords: []');
  assert.deepEqual(success(dir).map(({ proved }) => proved), [false]);
});

test('a quiz does not prove a do line, and a check with every requirement ok does', (t) => {
  const dir = proofWorkspace(t, 'do', { checked: true });
  proofAttempt(dir, '120000', QUIZ_RIGHT);
  assert.deepEqual(success(dir).map(({ proved }) => proved), [false]);
  proofAttempt(dir, '130000', CHECK_OK);
  assert.deepEqual(success(dir).map(({ proved }) => proved), [true]);
});

test('a check with every requirement ok proves a line whose level is lower than do', (t) => {
  const dir = proofWorkspace(t, 'explain', { checked: true });
  proofAttempt(dir, '120000', CHECK_OK);
  assert.deepEqual(success(dir).map(({ proved }) => proved), [true]);
});

// P1d: stable identities and workspace resume state, independent of a browser origin.
import * as teachState from '../bin/lib/teach.ts';
const stateItems = [
  { ...item(0, '0001-open'), id: 'q-open', role: 'opening' },
  { ...item(0, '0002-recall'), id: 'q-recall', role: 'retrieval' },
  { ...item(1, '0003-final'), id: 'q-final', role: 'final' },
];
function stateLesson(dir, items = stateItems, step = 'Run', heading = 'Topic') {
  mkdirSync(join(dir, 'lessons'), { recursive: true });
  writeFileSync(join(dir, 'lessons', '0001-one.html'), `<body data-lesson-format="2"><section data-segment id="s-one"><h2>${heading}</h2><ol data-procedure="run-v1"><li data-step data-key-point id="st-run">${step}<input type="checkbox" data-completed></li></ol><div data-block="quiz"><script type="application/json" data-quiz>${JSON.stringify({ items })}</script></div></section></body>`);
}
function stateWorkspace(t) {
  const dir = ws(); t.after(() => rmSync(dir, { recursive: true, force: true })); stateLesson(dir); return dir;
}
function operation(state, kind, id, entry) {
  return { lesson: '0001-one', contentRevision: state.contentRevision, revision: state.revision, operation: { kind, id, entry } };
}
test('questionRevision hashes the ordered parsed tuple and ignores JSON formatting', () => {
  assert.equal(typeof teachState.questionRevision, 'function');
  const question = { id: 'q-one', role: 'final', q: 'One?', options: ['a', 'b', 'c'], correct: 0, why: ['yes', 'no', 'no'] };
  // SHA-256 of the contract tuple, independently fixed below.
  assert.equal(teachState.questionRevision(question), 'f97b1a30a7aa542a266c35cdde4ad0c1d0882fe8968d4513b1c22267bd7a4f2d');
  assert.equal(teachState.questionRevision(JSON.parse(JSON.stringify(question, null, 2))), teachState.questionRevision(question));
  for (const change of [{ role: 'opening' }, { q: 'Two?' }, { correct: 1 }, { tests: 't-one' }, { record: '0001-one' }, { options: ['b', 'a', 'c'] }, { why: ['changed', 'no', 'no'] }]) assert.notEqual(teachState.questionRevision({ ...question, ...change }), teachState.questionRevision(question));
});
test('lesson state creates a persistent course UUID only on an explicit state read', () => {
  const dir = ws(); try {
    stateLesson(dir); teachIndex(dir, { now: NOW });
    assert.equal(existsSync(join(dir, '.teach-state')), false);
    assert.equal(typeof teachState.readLessonState, 'function');
    const first = teachState.readLessonState(dir, '0001-one');
    assert.match(first.course, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(first.version, 2); assert.equal(first.revision, 0);
    assert.deepEqual(first.position, { segment: 's-one' });
    assert.equal(teachState.readLessonState(dir, '0001-one').course, first.course);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('lesson state restores each answer skip mark and position from workspace bytes', (t) => {
  const dir = stateWorkspace(t);
  assert.equal(typeof teachState.readLessonState, 'function');
  let state = teachState.readLessonState(dir, '0001-one');
  for (const [kind, id, entry] of [['questions', 'q-open', { state: 'answered', answer: 0 }], ['questions', 'q-final', { state: 'skipped' }], ['steps', 'st-run', { completed: true, by: 'learner' }], ['position', null, { segment: 's-one', step: 'st-run' }]]) state = teachState.writeLessonState(dir, operation(state, kind, id, entry));
  const restored = teachState.readLessonState(dir, '0001-one');
  assert.deepEqual(restored, state);
  assert.equal(restored.revision, 4); assert.equal(restored.questions['q-open'].answer, 0);
  assert.deepEqual(restored.questions['q-final'], { revision: restored.questionRevisions['q-final'], state: 'skipped' });
  assert.equal(restored.steps['st-run'].completed, true);
  assert.deepEqual(restored.position, { segment: 's-one', step: 'st-run' });
  assert.equal(Object.hasOwn(restored.questions, 'q-recall'), false);
});
test('changed question and step revisions clear active state while headings preserve answers and attempts', (t) => {
  const dir = stateWorkspace(t);
  assert.equal(typeof teachState.readLessonState, 'function');
  let state = teachState.readLessonState(dir, '0001-one');
  state = teachState.writeLessonState(dir, operation(state, 'questions', 'q-open', { state: 'skipped' }));
  state = teachState.writeLessonState(dir, operation(state, 'questions', 'q-recall', { state: 'answered', answer: 0 }));
  state = teachState.writeLessonState(dir, operation(state, 'steps', 'st-run', { completed: true, by: 'learner' }));
  mkdirSync(join(dir, 'attempts')); writeFileSync(join(dir, 'attempts', 'old.md'), 'old attempt bytes');
  stateLesson(dir, stateItems, 'Run', 'New heading');
  assert.deepEqual(teachState.readLessonState(dir, '0001-one').questions, state.questions);
  stateLesson(dir, stateItems.map(question => question.id === 'q-open' ? { ...question, q: 'Changed' } : question), 'Run again');
  const changed = teachState.readLessonState(dir, '0001-one');
  assert.deepEqual(changed.changedQuestions, ['q-open']);
  assert.deepEqual(Object.keys(changed.questions), ['q-recall']); assert.deepEqual(changed.steps, {});
  assert.equal(readFileSync(join(dir, 'attempts', 'old.md'), 'utf8'), 'old attempt bytes');
});
test('format 2 attempts retain stable answers and skipped ids but grade only answered retrieval', (t) => {
  const dir = stateWorkspace(t);
  const questions = { 'q-open': { state: 'answered', answer: 1 }, 'q-recall': { state: 'answered', answer: 0 }, 'q-final': { state: 'skipped' } };
  const attempt = writeAttempt(dir, { lesson: '0001-one', answers: questions, now: NOW }, schema);
  assert.deepEqual({ score: attempt.score, total: attempt.total, wrong: attempt.wrong }, { score: 1, total: 1, wrong: [] });
  const stored = parseFrontmatter(readFileSync(attempt.path, 'utf8')).data;
  assert.equal(stored.format, 2); assert.equal(stored.coverage, 2);
  assert.deepEqual(stored.skipped, ['q-final']); assert.deepEqual(stored.retrieved, ['0002-recall']);
  assert.deepEqual(stored.question_ids, ['q-open', 'q-recall']); assert.deepEqual(stored.roles, ['opening', 'retrieval']);
  assert.deepEqual(stored.answers, [1, 0]); assert.equal(stored.question_revisions.length, 2);
  assert.deepEqual(stored.records, []);
});
test('format 2 skipped and opening review items do not reset record recency', (t) => {
  const dir = stateWorkspace(t);
  mkdirSync(join(dir, 'learning-records'));
  for (const id of ['0001-open', '0002-recall', '0003-final']) writeFileSync(join(dir, 'learning-records', `${id}.md`), '---\ntype: learning-record\nstatus: active\ndate: 2026-01-01\n---\n');
  writeFileSync(join(dir, 'MISSION.md'), '# Mission\n\n## Success\n\n1. Recall.\n\n## Proof\n\n1. explain\n');
  writeAttempt(dir, { lesson: '0001-one', answers: { 'q-open': { state: 'answered', answer: 1 }, 'q-recall': { state: 'answered', answer: 0 }, 'q-final': { state: 'skipped' } }, now: NOW }, schema);
  const records = teachIndex(dir, { now: NOW }).records;
  assert.equal(records.find(row => row.id === '0001-open').lastAttempt, null);
  assert.equal(records.find(row => row.id === '0003-final').lastAttempt, null);
  assert.equal(records.find(row => row.id === '0002-recall').lastAttempt.score, 1);
});
test('stepRevision includes authored HTML linked results and check definitions', () => {
  assert.equal(typeof teachState.stepRevision, 'function');
  const args = ['st-run', 'run-v1', '<li data-step id="st-run">Run</li>', '<pre data-expect="st-run">42</pre>', null];
  const first = teachState.stepRevision(...args);
  assert.match(first, /^[a-f0-9]{64}$/);
  for (const [index, value] of [[1, 'run-v2'], [2, '<li data-step id="st-run">Run again</li>'], [3, '<pre data-expect="st-run">43</pre>'], [4, 'a'.repeat(64)]]) {
    const changed = [...args]; changed[index] = value;
    assert.notEqual(teachState.stepRevision(...changed), first);
  }
});
test('format 2 full coverage alone can prove a quiz success line', t => {
  const dir = stateWorkspace(t);
  writeFileSync(join(dir, 'MISSION.md'), '## Success looks like\n- Recall\n\n## Proof\n- 1: explain\n');
  writeFileSync(join(dir, 'PATH.md'), '1. Recall | lesson: 0001-one | serves: 1\n');
  const add = answers => writeAttempt(dir, { lesson: '0001-one', answers, now: NOW }, schema);
  add({ 'q-recall': { state: 'answered', answer: 0 } });
  assert.equal(progress(dir, { now: NOW }).success[0].proved, false);
  add({ 'q-open': { state: 'answered', answer: 1 }, 'q-recall': { state: 'answered', answer: 0 }, 'q-final': { state: 'answered', answer: 1 } });
  assert.equal(progress(dir, { now: NOW }).success[0].proved, true);
});
test('lesson state retry creates a new attempt without editing an earlier attempt', t => {
  const dir = stateWorkspace(t); let state = teachState.readLessonState(dir, '0001-one');
  state = teachState.writeLessonState(dir, operation(state, 'questions', 'q-open', { state: 'answered', answer: 0 }));
  const attempt = writeAttempt(dir, { lesson: '0001-one', answers: state.questions, now: NOW }, schema);
  const before = readFileSync(attempt.path);
  state = teachState.writeLessonState(dir, operation(state, 'clear-question', 'q-open', {}));
  assert.deepEqual(state.questions, {});
  const retry = writeAttempt(dir, { lesson: '0001-one', answers: state.questions, now: NOW }, schema);
  assert.notEqual(retry.id, attempt.id); assert.equal(retry.total, 0);
  assert.deepEqual(readFileSync(attempt.path), before);
});
test('step revision retains exact authored closing tag bytes', t => {
  const dir = stateWorkspace(t), file = join(dir, 'lessons', '0001-one.html');
  const before = teachState.readLessonState(dir, '0001-one').stepRevisions['st-run'];
  writeFileSync(file, readFileSync(file, 'utf8').replace('</li>', '</LI >'));
  assert.notEqual(teachState.readLessonState(dir, '0001-one').stepRevisions['st-run'], before);
});
test('format 2 skipped attempt entries retain their roles without an answer slot', t => {
  const dir = stateWorkspace(t);
  const attempt = writeAttempt(dir, { lesson: '0001-one', answers: { 'q-open': { state: 'skipped' }, 'q-final': { state: 'skipped' } }, now: NOW }, schema);
  const data = parseFrontmatter(readFileSync(attempt.path, 'utf8')).data;
  assert.deepEqual(data.skipped_roles, ['opening', 'final']); assert.deepEqual(data.answers, []); assert.deepEqual(data.wrong, []);
});
test('format 1 results imported against a format 2 replacement are reported changed without writing', t => {
  const dir = stateWorkspace(t);
  const payload = JSON.stringify({ format: 'research-vault-attempts', version: 1, workspace: teachState.workspaceKey(dir), attempts: [{ lesson: '0001-one', answers: [0, 0, 1], at: NOW.toISOString(), total: 3, wrong: [] }] });
  const before = readdirSync(dir).sort();
  const result = teachState.importAttempts(dir, payload, { schema, now: NOW });
  assert.equal(result.code, 1); assert.match(result.lines[0], /^changed 0001-one:/);
  assert.deepEqual(readdirSync(dir).sort(), before); assert.equal(existsSync(join(dir, 'attempts')), false);
});
test('format 2 progress labels an opening-only attempt as having no graded answers', t => {
  const dir = stateWorkspace(t);
  writeAttempt(dir, { lesson: '0001-one', answers: { 'q-open': { state: 'answered', answer: 0 }, 'q-final': { state: 'skipped' } }, now: NOW }, schema);
  assert.equal(progress(dir, { now: NOW }).lessons[0].latest.summary, 'No graded answers.');
});
test('successProof does not call an opening-only format 2 lesson provable', t => {
  const dir = stateWorkspace(t); stateLesson(dir, [stateItems[0]]);
  writeFileSync(join(dir, 'MISSION.md'), '## Success looks like\n- Recall\n\n## Proof\n- 1: explain\n');
  writeFileSync(join(dir, 'PATH.md'), '1. Recall | lesson: 0001-one | serves: 1\n');
  assert.equal(teachState.successProof(dir, [])[0].provable, false);
});

test('absent linked check definitions use a null digest until their appearance clears completion', t => {
  for (const missing of ['file', 'id']) {
    const dir = stateWorkspace(t), page = join(dir, 'lessons', '0001-one.html');
    writeFileSync(page, readFileSync(page, 'utf8').replace('data-step data-key-point id=', 'data-step data-key-point data-check="result" id='));
    const evidence = join(dir, 'evidence', '0001');
    mkdirSync(evidence, { recursive: true });
    if (missing === 'id') writeFileSync(join(evidence, 'requirements.json'), '{"requirements":[]}');
    let state = teachState.readLessonState(dir, '0001-one');
    const revision = state.stepRevisions['st-run'];
    const tuple = ['step-v2', 'st-run', 'run-v1', '<li data-step data-key-point data-check="result" id="st-run">Run<input type="checkbox" data-completed></li>', '', null];
    assert.equal(revision, createHash('sha256').update(JSON.stringify(tuple)).digest('hex'));
    state = teachState.writeLessonState(dir, operation(state, 'questions', 'q-open', { state: 'answered', answer: 0 }));
    state = teachState.writeLessonState(dir, operation(state, 'steps', 'st-run', { completed: true, by: 'learner' }));
    assert.deepEqual(teachState.readLessonState(dir, '0001-one'), state);
    writeFileSync(join(evidence, 'requirements.json'), '{"requirements":[{"id":"result"}]}');
    writeFileSync(join(evidence, 'check.sh'), '#!/bin/sh\nexit 0\n');
    const changed = teachState.readLessonState(dir, '0001-one');
    assert.notEqual(changed.stepRevisions['st-run'], revision);
    assert.deepEqual(changed.steps, {});
    assert.deepEqual(changed.questions, state.questions);
  }
});


test('indexHtml nests project headings directly below Lessons with and without a README title', () => {
  for (const readme of [null, '# Course']) for (const pages of [undefined, []]) {
    const index = { lessons: [{ id: '0001-one', title: 'One', project: 'Project: build', path: '/lessons/0001-one.html' }], reference: [], pages };
    const html = indexHtml(FIX, { index, readme });
    const headings = [...html.matchAll(/<h([1-6])>(.*?)<\/h[1-6]>/g)].map(match => [Number(match[1]), match[2].replace(/<[^>]*>/g, '')]);
    assert.deepEqual(headings, readme ? [[1, 'Course'], [2, 'Lessons'], [3, 'Project: build']] : [[1, 'Lessons'], [2, 'Project: build']]);
  }
});

function procedureWorkspace(t) {
  const dir = ws(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  lesson(dir, '0001-one', [item(0)]);
  writeFileSync(join(dir, 'PATH.md'), '1. Save | procedures: save-v1 | lesson: 0001-one\n');
  mkdirSync(join(dir, 'evidence/0001'), { recursive: true });
  writeFileSync(join(dir, 'evidence/0001/check.sh'), '# check fixture\n');
  writeFileSync(join(dir, 'evidence/0001/requirements.json'), JSON.stringify({ version: 1, requirements: [
    { id: 'first', text: 'first', records: [], read: 'lesson', procedures: ['save-v1'] },
    { id: 'second', text: 'second', records: [], read: 'lesson', procedures: ['save-v1'] },
  ] }));
  return dir;
}
const procedureRecord = { title: 'Saved', kind: 'understanding', lesson: '0001-one', procedures: ['save-v1'], now: NOW };
const procedureTree = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name))]).sort(([a], [b]) => a.localeCompare(b));

test('procedure records require a named passed check with matching mapping and digest without writes on refusal', t => {
  const dir = procedureWorkspace(t);
  const general = writeAttempt(dir, { lesson: '0001-one', answers: [0], result: 'pass', now: NOW }, schema);
  for (const options of [{}, { checkAttempt: general.id, checkDigest: '0'.repeat(64) }]) {
    const before = procedureTree(dir);
    assert.throws(() => writeRecord(dir, { ...procedureRecord, ...options }, schema), /procedure check/);
    assert.deepEqual(procedureTree(dir), before);
  }
});

test('checked attempts pin procedure mapping and checker bytes for record validation', t => {
  const dir = procedureWorkspace(t);
  const attempt = writeAttempt(dir, { lesson: '0001-one', task: { total: 2, wrong: [], records: [], passed: ['first', 'second'], failed: [], unreached: [], tested: [], procedures: ['save-v1'] }, now: NOW }, schema);
  const data = parseFrontmatter(readFileSync(attempt.path, 'utf8')).data;
  assert.match(data.check_digest ?? '', /^[a-f0-9]{64}$/);
  const record = writeRecord(dir, { ...procedureRecord, checkAttempt: attempt.id, checkDigest: data.check_digest }, schema);
  assert.deepEqual(parseFrontmatter(readFileSync(record.path, 'utf8')).data.procedures, ['save-v1']);
  writeFileSync(join(dir, 'evidence/0001/check.sh'), '# changed\n');
  const before = procedureTree(dir);
  assert.throws(() => writeRecord(dir, { ...procedureRecord, checkAttempt: attempt.id, checkDigest: data.check_digest }, schema), /procedure check/);
  assert.deepEqual(procedureTree(dir), before);
});

test('only an active procedure check record removes novelty and superseding restores it', async t => {
  const { newProcedures } = await import('../bin/lib/teach.ts');
  const dir = procedureWorkspace(t);
  assert.deepEqual(newProcedures?.(dir, ['save-v1']), ['save-v1']);
  const attempt = writeAttempt(dir, { lesson: '0001-one', task: { total: 2, wrong: [], records: [], passed: ['first', 'second'], failed: [], unreached: [], tested: [], procedures: ['save-v1'] }, now: NOW }, schema);
  const digest = parseFrontmatter(readFileSync(attempt.path, 'utf8')).data.check_digest;
  const record = writeRecord(dir, { ...procedureRecord, checkAttempt: attempt.id, checkDigest: digest }, schema);
  assert.deepEqual(newProcedures(dir, ['save-v1', 'other-v1']), ['other-v1']);
  const replacement = writeRecord(dir, { title: 'Replacement', kind: 'understanding', now: NOW }, schema);
  supersedeRecord(dir, record.id, replacement.id, 'Recheck', schema);
  assert.deepEqual(newProcedures(dir, ['save-v1']), ['save-v1']);
});

test('conversation procedure records preserve the check prompt observed response and explicit pass decision', t => {
  const dir = procedureWorkspace(t);
  const conversation = { procedures: ['save-v1'], check_prompt: 'Save and check another value.', observed_response: 'Saved 42 and showed the check passing.', pass_decision: 'pass' };
  const attempt = writeAttempt(dir, { lesson: '0001-one', conversation, now: NOW }, schema);
  const data = parseFrontmatter(readFileSync(attempt.path, 'utf8')).data;
  const record = writeRecord(dir, { ...procedureRecord, checkAttempt: attempt.id, checkDigest: data.check_digest }, schema);
  const stored = parseFrontmatter(readFileSync(record.path, 'utf8')).data;
  for (const key of ['check_prompt', 'observed_response', 'pass_decision']) assert.equal(stored[key], conversation[key]);
});
test('conversation evidence refuses incomplete failed and supplied-answer checks without writes', t => {
  const dir = procedureWorkspace(t);
  for (const conversation of [
    { procedures: ['save-v1'], pass_decision: 'pass' },
    { procedures: ['save-v1'], check_prompt: 'Save', observed_response: 'Read it', pass_decision: 'fail' },
    { procedures: ['save-v1'], check_prompt: 'Save', observed_response: 'Copied answer', pass_decision: 'pass', supplied_answer: true },
  ]) {
    const before = procedureTree(dir);
    assert.throws(() => writeAttempt(dir, { lesson: '0001-one', conversation, now: NOW }, schema), /conversation check/);
    assert.deepEqual(procedureTree(dir), before);
  }
});

test('a procedure attempt with missing check bytes refuses without writes or filesystem details', t => {
  const dir = procedureWorkspace(t);
  rmSync(join(dir, 'evidence/0001/check.sh'));
  const before = procedureTree(dir);
  assert.throws(() => writeAttempt(dir, { lesson: '0001-one', task: { total: 2, wrong: [], records: [], passed: ['first', 'second'], procedures: ['save-v1'] }, now: NOW }, schema), { message: 'procedure check definition could not be read' });
  assert.deepEqual(procedureTree(dir), before);
});

function stableResults(dir) {
  const state = teachState.readLessonState(dir, '0001-one');
  return { format: 'research-vault-attempts', version: 2, course: state.course, export: '22222222-2222-4222-8222-222222222222', attempts: [{ lesson: '0001-one', at: NOW.toISOString(), answers: { 'q-final': { revision: state.questionRevisions['q-final'], state: 'answered', answer: 0 } }, skipped: [], checks: null }] };
}

test('version 2 results import regrades stable answers and creates no learning record', t => {
  const dir = stateWorkspace(t), result = stableResults(dir);
  result.attempts[0].score = 999;
  result.attempts[0].passedProcedure = true;
  const imported = teachState.importAttempts(dir, JSON.stringify(result), { schema, now: NOW });
  assert.equal(imported.code, 0, imported.lines.join('\n'));
  const attempt = parseFrontmatter(readFileSync(join(dir, 'attempts', list(join(dir, 'attempts'))[0]), 'utf8')).data;
  assert.deepEqual(attempt.question_ids, ['q-final']);
  assert.equal(attempt.total, 1);
  assert.ok(!Object.hasOwn(attempt, 'score'));
  assert.ok(!Object.hasOwn(attempt, 'procedures'));
  assert.deepEqual(list(join(dir, 'learning-records')), []);
});

test('version 2 results import refuses a later changed question before writing an earlier valid attempt', t => {
  const dir = stateWorkspace(t), result = stableResults(dir);
  result.attempts.push(structuredClone(result.attempts[0]));
  result.attempts[1].answers['q-final'].revision = '0'.repeat(64);
  const before = snapshotStable(dir);
  const imported = teachState.importAttempts(dir, JSON.stringify(result), { schema, now: NOW });
  assert.equal(imported.code, 1);
  assert.deepEqual(imported.lines, ['file: invalid or changed format 2 results']);
  assert.deepEqual(snapshotStable(dir), before);
});

function snapshotStable(dir, relative = '') {
  return readdirSync(join(dir, relative), { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).flatMap(entry => {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.isDirectory() ? snapshotStable(dir, path) : [[path, readFileSync(join(dir, path))]];
  });
}

function checkResults(dir) {
  const file = stableResults(dir);
  mkdirSync(join(dir, 'evidence/0001'), { recursive: true });
  const requirements = JSON.stringify({ version: 1, checkerVersion: 2, requirements: [{ id: 'result', text: 'The result is 42.', read: '0001-one.html', records: [], procedures: ['run-v1'] }] });
  const checker = '#!/bin/sh\necho "ok result"\n';
  writeFileSync(join(dir, 'evidence/0001/requirements.json'), requirements);
  writeFileSync(join(dir, 'evidence/0001/check.sh'), checker);
  file.attempts[0].answers = {};
  file.attempts[0].checks = { revision: createHash('sha256').update(JSON.stringify(['check-v2', requirements, checker])).digest('hex'), passed: ['result'], failed: [], unreached: [], procedures: ['forged-v1'], total: 999, wrong: [] };
  return file;
}

test('version 2 shell results import derives check results and ignores supplied procedure and score fields', t => {
  const dir = stateWorkspace(t), result = checkResults(dir);
  const imported = teachState.importAttempts(dir, JSON.stringify(result), { schema, now: NOW });
  assert.equal(imported.code, 0, imported.lines.join('\n'));
  const attempt = parseFrontmatter(readFileSync(join(dir, 'attempts', list(join(dir, 'attempts'))[0]), 'utf8')).data;
  assert.equal(attempt.total, 1);
  assert.deepEqual(attempt.passed, ['result']);
  assert.deepEqual(attempt.procedures, ['run-v1']);
  assert.deepEqual(list(join(dir, 'learning-records')), []);
});

test('version 2 shell results import refuses a changed checker before any write', t => {
  const dir = stateWorkspace(t), result = checkResults(dir);
  writeFileSync(join(dir, 'evidence/0001/check.sh'), '#!/bin/sh\necho changed\n');
  const before = snapshotStable(dir);
  const imported = teachState.importAttempts(dir, JSON.stringify(result), { schema, now: NOW });
  assert.equal(imported.code, 1);
  assert.deepEqual(imported.lines, ['file: invalid or changed check revision']);
  assert.deepEqual(snapshotStable(dir), before);
});
