import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { testEnv } from './helpers.mjs';
import { join, dirname } from 'node:path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderNav, shuffleOptions, grade, answerLengthSpread, lessonIdFrom, neighbours, pathPosition, mergeQuizzes, answerMark, renderQuiz, resultsFile, renderLab, renderCopy, labOutput, labStatus, labPlain, LAB_ENDED_EARLY } from '../skills/research-teach/assets/quiz.js';

const QUIZ = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills/research-teach/assets/quiz.js');

test('shuffleOptions keeps why aligned, remaps correct, and order maps back', () => {
  const item = { q: 'q', options: ['a', 'b', 'c'], correct: 2, why: ['wa', 'wb', 'wc'] };
  // Fisher-Yates walks i = 2 then i = 1 and swaps i with floor(rand() * (i + 1)).
  // Returns 0 then 0.5: i=2 swaps with 0 (c,b,a), i=1 swaps with floor(0.5 * 2) = 1 (no-op), so reversed.
  const seq = [0, 0.5];
  const out = shuffleOptions(item, () => seq.shift());
  assert.deepEqual(out.options, ['c', 'b', 'a']);
  assert.deepEqual(out.why, ['wc', 'wb', 'wa']);
  assert.equal(out.correct, 0);
  assert.deepEqual(out.order, [2, 1, 0]);
  assert.equal(out.q, 'q');
  assert.deepEqual(item, { q: 'q', options: ['a', 'b', 'c'], correct: 2, why: ['wa', 'wb', 'wc'] });
  assert.equal(seq.length, 0);
});

// Stage D, P11: an item may name the fact paragraph it tests; the widget carries the key and reads nothing from it.
test('shuffleOptions and grade take an item with a tests key as one without', () => {
  const item = { q: 'q', options: ['a', 'b', 'c'], correct: 2, why: ['wa', 'wb', 'wc'] };
  const plain = shuffleOptions(item, () => 0.999);
  const { tests, ...rest } = shuffleOptions({ ...item, tests: 'fact:1' }, () => 0.999);
  assert.equal(tests, 'fact:1');
  assert.deepEqual(rest, plain);
  assert.deepEqual(grade([{ ...item, tests: 'fact:1' }], [2]), { total: 1, wrong: [] });
});

test('grade uses authored-order answers and lists wrong item indexes', () => {
  const items = [{ correct: 0 }, { correct: 2 }, { correct: 1 }, { correct: 3 }];
  assert.deepEqual(grade(items, [0, 1, 1, 0]), { total: 4, wrong: [1, 3] });
  assert.deepEqual(grade(items, [0, 2, 1, 3]), { total: 4, wrong: [] });
  assert.deepEqual(grade(items, [0, 2]), { total: 4, wrong: [2, 3] });
});

test('answerLengthSpread is longest over shortest and 1 for one option', () => {
  assert.equal(answerLengthSpread({ options: ['ab', 'abcd', 'abc'] }), 2);
  assert.equal(answerLengthSpread({ options: ['abc', 'xyz'] }), 1);
  assert.equal(answerLengthSpread({ options: ['only one'] }), 1);
});

test('lessonIdFrom prefers the served path, falls back to data-lesson, else null', () => {
  assert.equal(lessonIdFrom('/lessons/0002-tls.html', '0001-other'), '0002-tls');
  assert.equal(lessonIdFrom('/lessons/0002-tls.html', undefined), '0002-tls');
  for (const p of ['/', '/lessons/0002-tls.htm', '/lessons/x/0002-tls.html', '/reference/0002-tls.html', '/lessons/0002-TLS.html', '']) {
    assert.equal(lessonIdFrom(p, '0001-other'), '0001-other', p);
  }
  assert.equal(lessonIdFrom('/index.html', undefined), null);
  assert.equal(lessonIdFrom(undefined, undefined), null);
});

test('importing quiz.js in Node touches no DOM', (t) => {
  // A child process with no document and counting getters on window, location and fetch.
  // document stays undefined so the module's typeof guard is what is under test.
  const script = `
    let touched = 0;
    for (const k of ['window', 'location', 'fetch']) {
      const real = globalThis[k];
      Object.defineProperty(globalThis, k, { configurable: true, get() { touched++; return real; } });
    }
    const m = await import(${JSON.stringify(QUIZ)});
    console.log(JSON.stringify({ touched, hasDocument: typeof document !== 'undefined', exports: Object.keys(m).sort() }));
  `;
  const dir = mkdtempSync(join(tmpdir(), 'rv-quiz-import-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, 'check.mjs');
  writeFileSync(entry, script);
  const out = JSON.parse(execFileSync(process.execPath, [entry], { env: testEnv(), encoding: 'utf8', timeout: 10000 }));
  console.log(`exports=${out.exports.length} dom_accesses=${out.touched}`);
  assert.deepEqual(out.exports, ['LAB_ENDED_EARLY', 'answerLengthSpread', 'answerMark', 'grade', 'labOutput', 'labPlain', 'labStatus', 'lessonIdFrom', 'mergeQuizzes', 'mountReplays', 'neighbours', 'pathPosition', 'renderCopy', 'renderLab', 'renderNav', 'renderQuiz', 'resultsFile', 'shuffleOptions']);
  assert.equal(out.touched, 0);
  assert.equal(out.hasDocument, false);
});

test('neighbours gives prev and next around the current lesson, null at the ends or when absent', () => {
  const list = [{ id: '0001-a' }, { id: '0002-b' }, { id: '0003-c' }];
  assert.deepEqual(neighbours(list, '0002-b'), { prev: { id: '0001-a' }, next: { id: '0003-c' } });
  assert.deepEqual(neighbours(list, '0001-a'), { prev: null, next: { id: '0002-b' } });
  assert.deepEqual(neighbours(list, '0003-c'), { prev: { id: '0002-b' }, next: null });
  assert.deepEqual(neighbours(list, '0009-z'), { prev: null, next: null });
  assert.deepEqual(neighbours([], null), { prev: null, next: null });
});

test('pathPosition gives line N of M from /lessons.json, null without a line or a count', () => {
  const index = { lines: 10, lessons: [{ id: '0004-x', line: 4 }, { id: '0005-y', line: null }] };
  assert.equal(pathPosition(index, '0004-x'), 'line 4 of 10');
  assert.equal(pathPosition(index, '0005-y'), null);
  assert.equal(pathPosition(index, '0009-z'), null);
  assert.equal(pathPosition({ lines: null, lessons: [{ id: '0004-x', line: 4 }] }, '0004-x'), null);
});

test('mergeQuizzes puts the predict item first, so it is item 0 of the one graded attempt', () => {
  const predict = { predict: true, items: [{ correct: 0 }] };
  const quiz = { predict: false, items: [{ correct: 1 }, { correct: 2 }, { correct: 0 }] };
  const merged = mergeQuizzes([quiz, predict]);
  assert.deepEqual(merged, [predict, quiz]);
  assert.deepEqual(grade(merged.flatMap((p) => p.items), [1, 1, 2, 2]), { total: 4, wrong: [0, 3] });
});

test('answerMark is the visible text of a revealed option', () => {
  assert.equal(answerMark(2, 2), 'Correct');
  assert.equal(answerMark(0, 2), 'Not this one');
});

// The smallest DOM renderQuiz touches: enough to read roles, labels and texts back.
function fakeDocument(dataset = {}) {
  const make = (tag) => {
    const node = {
      tag, children: [], attrs: {}, listeners: {}, className: '', id: '', textContent: '',
      classList: { add(c) { node.className += ` ${c}`; } },
      setAttribute(k, v) { node.attrs[k] = v; },
      removeAttribute(k) { delete node.attrs[k]; },
      append(...c) { node.children.push(...c); },
      prepend(...c) { node.children.unshift(...c); },
      addEventListener(t, f) { node.listeners[t] = f; },
      click() { node.clicked = true; }, remove() { node.removed = true; },
      querySelectorAll(sel) { const out = []; const walk = (n) => n.children.forEach((c) => { if (c.tag === sel) out.push(c); walk(c); }); walk(node); return out; },
    };
    return node;
  };
  const body = make('body');
  body.dataset = { lesson: '0005-diagnose-fx', ...dataset };
  return { createElement: make, body };
}

test('renderQuiz: one attempt over predict and quiz, group roles, status roles, aria-disabled and visible marks', async () => {
  globalThis.document = fakeDocument();
  globalThis.location = { pathname: '/lessons/0005-diagnose-fx.html' };
  try {
    const item = (q) => ({ q, options: ['a', 'b', 'c'], correct: 0, why: ['wa', 'wb', 'wc'] });
    const predictBox = document.createElement('div');
    const quizBox = document.createElement('div');
    const posts = [];
    renderQuiz(mergeQuizzes([{ container: quizBox, items: [item('q1'), item('q2')] }, { container: predictBox, items: [item('p0')], predict: true }]),
      { rand: () => 0.999, submit: async (p) => { posts.push(p); return 'recorded a-1: 2/3'; } });
    const boxes = [...predictBox.children[0].children, ...quizBox.children[0].children].filter((c) => c.className === 'quiz-item');
    assert.deepEqual(boxes.map((b) => b.children[0].textContent), ['p0', 'q1', 'q2']);
    for (const b of boxes) {
      assert.equal(b.attrs.role, 'group');
      assert.equal(b.attrs['aria-labelledby'], b.children[0].id);
      assert.equal(b.children.at(-1).className, 'quiz-why');
      assert.equal(b.children.at(-1).attrs.role, 'status');
    }
    const result = quizBox.children[0].children.at(-1);
    assert.equal(result.className, 'quiz-result');
    assert.equal(result.attrs.role, 'status');
    assert.equal(predictBox.children[0].children.some((c) => c.className === 'quiz-result'), false);
    // rand 0.999 leaves the authored order, so option 0 is correct.
    const opts = (b) => b.querySelectorAll('button');
    await opts(boxes[0])[0].listeners.click();
    assert.equal(opts(boxes[0])[0].textContent, 'Correct: a');
    assert.ok(opts(boxes[0]).every((b) => b.attrs['aria-disabled'] === 'true' && b.disabled === undefined));
    await opts(boxes[0])[1].listeners.click(); // a second answer is ignored
    assert.equal(opts(boxes[0])[1].textContent, 'b');
    await opts(boxes[1])[1].listeners.click();
    assert.equal(opts(boxes[1])[1].textContent, 'Not this one: b');
    assert.equal(boxes[1].children.at(-1).textContent, 'wb');
    await opts(boxes[2])[0].listeners.click();
    assert.deepEqual(posts, [{ lesson: '0005-diagnose-fx', answers: [0, 1, 0] }]);
    assert.equal(result.textContent, 'Score: 2/3');
  } finally {
    delete globalThis.document;
    delete globalThis.location;
  }
});

// Spec 48 D4: with data-export on <body>, the default submit stores the attempt in localStorage under the workspace
// key, never fetches, and the Export my results button downloads resultsFile of what is stored plus what is held.
test('export mode: the attempt goes to localStorage, and Export my results carries it even when storage throws (spec 48)', async () => {
  const realCreate = URL.createObjectURL;
  const blobs = [];
  globalThis.location = { pathname: '/Users/me/out/lessons/0005-diagnose-fx.html', origin: 'http://127.0.0.1:8080' };
  const fetched = [];
  globalThis.fetch = (u) => { fetched.push(u); return new Promise(() => {}); };
  URL.createObjectURL = (b) => { blobs.push(b); return 'blob:x'; };
  const item = (q) => ({ q, options: ['a', 'b', 'c'], correct: 0, why: ['wa', 'wb', 'wc'] });
  const answer = async (picks) => {
    const box = document.createElement('div');
    renderQuiz([{ container: box, items: [item('q1'), item('q2')] }], { rand: () => 0.999 });
    const items = box.children[0].children.filter((c) => c.className === 'quiz-item');
    for (const [i, k] of picks.entries()) await items[i].querySelectorAll('button')[k].listeners.click();
    return box.children[0].children.at(-1);
  };
  const exported = async (result) => {
    const btn = result.children.find((c) => c.className === 'quiz-export');
    assert.equal(btn.textContent, 'Export my results');
    btn.listeners.click();
    const a = document.body.children.at(-1);
    assert.ok(a.clicked && a.removed);
    assert.match(a.download, /^results-learn-ws-\d{8}-\d{6}\.json$/);
    return JSON.parse(await blobs.at(-1).text());
  };
  try {
    globalThis.document = fakeDocument({ export: 'learn-ws' });
    const store = new Map();
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
    const before = new Date().toISOString();
    const result = await answer([0, 1]);
    assert.equal(result.textContent, 'Score: 1/2');
    assert.equal(result.children[0].textContent, ' Saved in this browser.');
    const saved = JSON.parse(store.get('research-vault-attempts:learn-ws'));
    assert.equal(saved.length, 1);
    assert.deepEqual(Object.keys(saved[0]), ['lesson', 'answers', 'at', 'total', 'wrong']);
    assert.deepEqual({ ...saved[0], at: undefined }, { lesson: '0005-diagnose-fx', answers: [0, 1], at: undefined, total: 2, wrong: [1] });
    assert.ok(saved[0].at >= before && saved[0].at <= new Date().toISOString());
    const file = await exported(result);
    assert.equal(await blobs.at(-1).text(), resultsFile('learn-ws', saved));
    assert.deepEqual(file, { format: 'research-vault-attempts', version: 1, workspace: 'learn-ws', attempts: saved });

    // Storage that throws on every read and write: the attempt is held in memory and still exported.
    globalThis.localStorage = { getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('QuotaExceededError'); } };
    const result2 = await answer([0, 0]);
    assert.equal(result2.children[0].textContent, ' Not saved in this browser.');
    const file2 = await exported(result2);
    assert.equal(file2.attempts.length, 1);
    assert.deepEqual({ ...file2.attempts[0], at: undefined }, { lesson: '0005-diagnose-fx', answers: [0, 0], at: undefined, total: 2, wrong: [] });
    assert.deepEqual(fetched, []);
  } finally {
    URL.createObjectURL = realCreate;
    for (const k of ['document', 'location', 'fetch', 'localStorage']) delete globalThis[k];
  }
});

test('export mode on a page whose data-block is progress: the stored attempts, linked, with the button, and no nav fetch (spec 48)', async () => {
  const doc = fakeDocument({ export: 'learn-ws' });
  const section = doc.createElement('section');
  doc.querySelectorAll = () => [];
  doc.querySelector = (sel) => (sel === '[data-block="progress"]' ? section : null);
  const attempt = { lesson: '0001-one', answers: [0, 1], at: '2026-11-11T20:57:00.690Z', total: 2, wrong: [1] };
  globalThis.document = doc;
  // A 127.0.0.1 origin, where a served page's renderNav would fetch /lessons.json.
  globalThis.location = { pathname: '/lessons/0001-one.html', origin: 'http://127.0.0.1:8080' };
  const fetched = [];
  globalThis.fetch = (u) => { fetched.push(u); return new Promise(() => {}); };
  // A null and a number among the stored entries are dropped, not rendered or exported.
  globalThis.localStorage = { getItem: (k) => (k === 'research-vault-attempts:learn-ws' ? JSON.stringify([null, attempt, 7]) : null), setItem() {} };
  const realCreate = URL.createObjectURL;
  let blob;
  URL.createObjectURL = (b) => { blob = b; return 'blob:x'; };
  try {
    await import(`${QUIZ}?progress`); // a fresh module instance, so its auto-run block runs on this document
    const [table, btn] = section.children;
    const rows = table.children.map((r) => r.children.map((c) => c.children[0]?.textContent ?? c.textContent));
    assert.deepEqual(rows, [['lesson', 'date', 'score'], ['0001-one', '2026-11-11', '1/2']]);
    assert.equal(table.children[1].children[0].children[0].href, 'lessons/0001-one.html');
    assert.equal(btn.textContent, 'Export my results');
    btn.listeners.click();
    assert.equal(await blob.text(), resultsFile('learn-ws', [attempt]));
    assert.deepEqual(fetched, []);
  } finally {
    URL.createObjectURL = realCreate;
    for (const k of ['document', 'location', 'fetch', 'localStorage']) delete globalThis[k];
  }
});

// The served widget (no data-export, no submit option): one POST /attempt, the recorded line, no export button,
// no local progress table, and localStorage never read or written.
test('served mode: the default submit posts once, with no export button, no local progress and no localStorage (spec 48)', async () => {
  const doc = fakeDocument();
  const section = doc.createElement('section');
  doc.querySelectorAll = () => [];
  doc.querySelector = () => section;
  const calls = [];
  let storage = 0;
  globalThis.document = doc;
  globalThis.location = { pathname: '/lessons/0005-diagnose-fx.html', origin: 'http://127.0.0.1:8080' };
  globalThis.fetch = async (u, o) => {
    calls.push([u, o?.method ?? 'GET', o?.body]);
    return u === '/attempt' ? { ok: true, json: async () => ({ id: 'a-1', score: 1, total: 2, wrong: [1] }) } : { ok: false };
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { storage++; return { getItem() { storage++; return null; }, setItem() { storage++; } }; } });
  try {
    const m = await import(`${QUIZ}?served`); // a fresh module instance, so its auto-run block runs on this served document
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(section.children.length, 0);
    const item = (q) => ({ q, options: ['a', 'b', 'c'], correct: 0, why: ['wa', 'wb', 'wc'] });
    const box = doc.createElement('div');
    m.renderQuiz([{ container: box, items: [item('q1'), item('q2')] }], { rand: () => 0.999 });
    const items = box.children[0].children.filter((c) => c.className === 'quiz-item');
    await items[0].querySelectorAll('button')[0].listeners.click();
    await items[1].querySelectorAll('button')[1].listeners.click();
    assert.deepEqual(calls, [['/lessons.json', 'GET', undefined], ['/attempt', 'POST', JSON.stringify({ lesson: '0005-diagnose-fx', answers: [0, 1] })]]);
    const result = box.children[0].children.at(-1);
    assert.equal(result.textContent, 'Score: 1/2');
    assert.deepEqual(result.children.map((c) => [c.tag, c.className, c.textContent]), [['span', '', ' recorded a-1: 1/2']]);
    assert.equal(storage, 0);
  } finally {
    for (const k of ['document', 'location', 'fetch', 'localStorage']) delete globalThis[k];
  }
});

test('labOutput routes sign-of-life lines to the newest activity', () => {
  const latest = 'lab: still running, 4 s';
  assert.deepEqual(labOutput('', `lab: still running, 2 s\nworking\n${latest}\n`), {
    append: 'working\n', activity: latest, pending: '',
  });
});

test('labOutput only recognises a whole runner line', () => {
  const line = 'lab: still running, 2 s';
  const output = `prefix ${line}\n> ${line}\n${line} suffix\n${line}\r\n`;
  assert.deepEqual(labOutput('', output), { append: output, activity: null, pending: '' });
});

test('labOutput holds an unfinished line until its end arrives', () => {
  const first = labOutput('', 'lab: still run');
  assert.deepEqual(first, { append: '', activity: null, pending: 'lab: still run' });
  assert.deepEqual(labOutput(first.pending, 'ning, 2 s\n'), {
    append: '', activity: 'lab: still running, 2 s', pending: '',
  });
});

test('labOutput appends plain complete lines unchanged', () => {
  const output = '  working\n\nfinished  \n';
  assert.deepEqual(labOutput('', output), { append: output, activity: null, pending: '' });
});

function openLabReplies(t) {
  globalThis.document = fakeDocument();
  globalThis.location = { origin: 'http://127.0.0.1:8080' };
  const previousFetch = globalThis.fetch;
  t.after(() => {
    delete globalThis.document;
    delete globalThis.location;
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  });
  const section = document.createElement('section');
  section.dataset = { lab: 'demo', labLive: '', labVerify: '' };
  const replies = new Map();
  const enc = new TextEncoder();
  globalThis.fetch = async (url) => ({
    ok: true,
    body: new ReadableStream({ start(c) { replies.set(url, c); } }),
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  renderLab(section);
  const [bar] = section.children;
  const child = (cls) => section.children.find((node) => node.className === cls);
  // output holds what Check my work printed; raw, inside the log details, what Run and Reset printed.
  const output = child('lab-output');
  const status = child('lab-status');
  const log = child('lab-log');
  const raw = log.children.find((node) => node.className === 'lab-raw');
  const action = child('lab-action');
  const activity = section.children.find((node) => node.className === 'lab-activity');
  const start = (label, action) => {
    const button = bar.children.find((b) => b.textContent === label);
    assert.equal(button.disabled, false, `${label} is enabled`);
    const done = button.listeners.click();
    const reply = replies.get(`/lab/${action}`);
    let ended = false;
    const end = () => {
      if (!ended) reply.close();
      ended = true;
      return done;
    };
    t.after(end);
    return { push: (chunk) => reply.enqueue(enc.encode(chunk)), end };
  };
  return {
    run: start('Run', 'run'),
    check: () => start('Check my work', 'verify'),
    stop: () => start('Stop', 'stop'),
    reset: () => start('Reset', 'reset'),
    section, output, raw, log, status, activity, action, tick,
  };
}

test('renderLab keeps sign-of-life lines out of Run and Check my work output', { timeout: 5000 }, async (t) => {
  const { run, check, output, raw } = openLabReplies(t);
  run.push('run output\nlab: still running, 4 s\n');
  await run.end();
  assert.equal(raw.textContent, 'run output\n');

  const verify = check();
  verify.push('checked\nlab: still running, 2 s\n');
  await verify.end();
  assert.equal(output.textContent, 'checked\n');
});

test('renderLab clears the newest sign of life when its reply ends', { timeout: 5000 }, async (t) => {
  const { run, stop, activity, tick } = openLabReplies(t);
  const stopping = stop();
  stopping.push('lab: still running, 2 s\n');
  await tick();
  assert.equal(activity.textContent, 'lab: still running, 2 s');
  run.push('lab: still running, 4 s\n');
  await tick();
  assert.equal(activity.textContent, 'lab: still running, 4 s');
  await stopping.end();
  assert.equal(activity.textContent, 'lab: still running, 4 s');
  await run.end();
  assert.equal(activity.textContent, '');
});

test('renderLab gives the sign-of-life element no role', { timeout: 5000 }, (t) => {
  const { activity } = openLabReplies(t);
  assert.equal(Object.hasOwn(activity.attrs, 'role'), false);
});

test('renderLab appends an unfinished last line when its reply ends', { timeout: 5000 }, async (t) => {
  const { run, raw, tick } = openLabReplies(t);
  run.push('tail');
  await tick();
  assert.equal(raw.textContent, '');
  await run.end();
  assert.equal(raw.textContent, 'tail');
});

test('renderLab replaces the previous Check my work report', { timeout: 5000 }, async (t) => {
  const { run, check, output } = openLabReplies(t);
  await run.end();
  const verify = check();
  const first = 'FAIL prediction: try again\nlab: verify fail (exit 1)\n';
  verify.push(first);
  await verify.end();
  assert.equal(output.textContent, first);

  const next = check();
  assert.equal(output.textContent, '');
  const latest = 'ok prediction: correct\nlab: verify pass\n';
  next.push(latest);
  await next.end();
  assert.equal(output.textContent, latest);
});

// Spec 49 test 2, browser side, and test 7's widget half: renderLab on a fake section with a stub fetch whose replies
// stream chunks the test releases.
test('renderLab: buttons follow open replies, each chunk appended through textContent, the status from the final lab: line only (spec 49)', async () => {
  const doc = fakeDocument();
  const section = doc.createElement('section');
  section.dataset = { lab: 'demo', labLive: '', labVerify: '' };
  globalThis.document = doc;
  globalThis.location = { pathname: '/lessons/0001-lab.html', origin: 'http://127.0.0.1:8080' };
  const calls = [];
  const replies = [];
  const enc = new TextEncoder();
  globalThis.fetch = async (u, o) => {
    calls.push([u, o.method, o.headers['Content-Type'], o.body]);
    let ctl;
    const body = new ReadableStream({ start(c) { ctl = c; } });
    const r = { push: (s) => ctl.enqueue(enc.encode(s)), end: () => ctl.close(), fail: () => ctl.error(new Error('reset')) };
    replies.push(r);
    const [status, text] = u === '/lab/reset' && replies.length === 5 ? [409, 'busy: demo run\n'] : [200, null];
    if (text) { r.push(text); r.end(); }
    return { ok: status < 400, status, body };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  try {
    renderLab(section);
    const [bar] = section.children;
    const child = (cls) => section.children.find((node) => node.className === cls);
    const status = child('lab-status');
    const output = child('lab-output'); // Check my work
    const raw = child('lab-log').children.find((node) => node.className === 'lab-raw'); // Run and Reset
    assert.equal(output.tag, 'pre');
    assert.equal(raw.tag, 'pre');
    assert.deepEqual(section.children.map((node) => node.className), ['lab-buttons', 'lab-action', 'lab-status', 'lab-output', 'lab-log', 'lab-activity'], 'the status line comes before the output');
    assert.equal(status.attrs.role, 'status');
    const b = Object.fromEntries(bar.children.map((c) => [c.className.slice(4), c]));
    assert.deepEqual(bar.children.map((c) => [c.textContent, c.type]), [['Run', 'button'], ['Stop', 'button'], ['Reset', 'button'], ['Check my work', 'button']]);
    const state = () => ['run', 'stop', 'reset', 'verify'].map((k) => (b[k].disabled ? '-' : k)).join(' ');
    assert.equal(state(), 'run - reset verify');
    // Run: three chunks, an earlier "> lab: verify pass" line, then the server's final line.
    const run = b.run.listeners.click();
    await tick();
    assert.equal(state(), '- stop - -', 'while Run is open, only Stop is enabled');
    const chunks = ['pid 1\n', '> lab: verify pass\n', 'tick\nlab: exit 0\n'];
    for (const [i, c] of chunks.entries()) {
      replies[0].push(c);
      await tick();
      assert.equal(raw.textContent, chunks.slice(0, i + 1).join(''));
    }
    replies[0].end();
    await run;
    assert.equal(status.textContent, 'The lab is running.');
    assert.equal(state(), 'run - reset verify');
    assert.deepEqual(calls[0], ['/lab/run', 'POST', 'application/json', '{"lab":"demo"}']);
    // Only Stop is enabled while Check my work is open.
    const verify = b.verify.listeners.click();
    await tick();
    assert.equal(state(), '- stop - -');
    replies[1].push('lab: verify pass\n');
    replies[1].end();
    await verify;
    assert.equal(status.textContent, 'Your work passed the check.');
    assert.equal(state(), 'run - reset verify');
    // Reset: Stop disabled while it is open; a body with no final lab: line is "ended early".
    const reset = b.reset.listeners.click();
    await tick();
    assert.equal(state(), '- - - -');
    assert.deepEqual([output.textContent, raw.textContent], ['', ''], 'Run and Reset start a fresh output');
    replies[2].push('removed\n');
    replies[2].end();
    await reset;
    assert.equal(status.textContent, LAB_ENDED_EARLY);
    // A reply that fails part way is "ended early" too; Stop posts and leaves the output alone.
    const run2 = b.run.listeners.click();
    await tick();
    replies[3].push('x\n');
    replies[3].fail();
    await run2;
    assert.equal(status.textContent, LAB_ENDED_EARLY);
    // A 4xx reply's body becomes the status and is not output.
    await b.reset.listeners.click();
    assert.deepEqual([status.textContent, output.textContent, raw.textContent], ['busy: demo run', '', '']);
    assert.deepEqual(calls.map((c) => c[0]), ['/lab/run', '/lab/verify', '/lab/reset', '/lab/run', '/lab/reset']);
  } finally {
    for (const k of ['document', 'location', 'fetch']) delete globalThis[k];
  }
  assert.equal(labStatus('a\n> lab: verify pass\n', true), LAB_ENDED_EARLY);
  assert.equal(labStatus('a\nlab: exit 0\n', false), LAB_ENDED_EARLY);
  assert.equal(labStatus('a\nlab: exit 0\n', true), 'lab: exit 0');
  assert.equal(labStatus('lab:exit 0\n', true), LAB_ENDED_EARLY);
});

test('renderLab adds nothing without data-lab-live, on an exported page, off the server\'s origin, or with no lab section; no verify button without data-lab-verify (spec 49)', () => {
  const cases = [
    [{ lab: 'demo' }, {}, 'http://127.0.0.1:8080'],
    [{ lab: 'demo', labLive: '' }, { export: 'learn-ws' }, 'http://127.0.0.1:8080'],
    [{ lab: 'demo', labLive: '' }, {}, 'null'],
    [{ lab: 'demo', labLive: '' }, {}, 'http://localhost:8080'],
  ];
  try {
    for (const [data, body, origin] of cases) {
      globalThis.document = fakeDocument(body);
      globalThis.location = { pathname: '/lessons/0001-lab.html', origin };
      const section = document.createElement('section');
      section.dataset = data;
      renderLab(section);
      assert.equal(section.children.length, 0, JSON.stringify([data, body, origin]));
    }
    renderLab(null);
    globalThis.document = fakeDocument();
    globalThis.location = { pathname: '/lessons/0001-lab.html', origin: 'http://127.0.0.1:8080' };
    const section = document.createElement('section');
    section.dataset = { lab: 'demo', labLive: '' };
    renderLab(section);
    assert.deepEqual(section.children[0].children.map((c) => c.textContent), ['Run', 'Stop', 'Reset']);
  } finally {
    for (const k of ['document', 'location']) delete globalThis[k];
  }
});

// Guard all lab widget branches against HTML/code sinks; exercising replies cannot prove
// that an unvisited branch never interprets a reply as markup or code.
// This scan includes comments, so a comment that names a sink fails it.
test('source scan: the lab widget has no unsafe DOM or code sinks', () => {
  const src = readFileSync(QUIZ, 'utf8');
  const start = src.search(/\bexport\s+const\s+LAB_ENDED_EARLY\b/);
  const end = src.search(/\bif\s*\(\s*typeof\s+document\s*!==\s*['"]undefined['"]\s*\)/);
  assert.ok(start >= 0 && end > start, 'widget boundaries');
  const widget = src.slice(start, end);
  assert.doesNotMatch(widget, /\b(?:innerHTML|outerHTML|srcdoc|setHTMLUnsafe|insertAdjacent\w*|DOMParser|createContextualFragment|eval|Function)\b|\bdocument\s*\.\s*write\b|\b(?:setTimeout|setInterval)\s*\(\s*['"`]/);
});

test('the navigation bar links the reading page (spec 38)', async (t) => {
  globalThis.document = fakeDocument();
  globalThis.location = { origin: 'http://127.0.0.1:8080', pathname: '/lessons/0001-one.html' };
  t.after(() => { delete globalThis.document; delete globalThis.location; });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ lessons: [] }) });
  t.after(() => { if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch; });
  await renderNav();
  const links = document.body.querySelectorAll('a').filter((a) => a.className === 'lesson-nav-reading');
  assert.deepEqual(links.map((a) => [a.href, a.textContent]), [['/assets/reading.html', 'How to read']]);
});

// Stage C, P12: the line is the page's own; the server's lab: lines are as before.
test('renderLab names the action in a line above its output when one starts, and keeps it after the reply ends', { timeout: 5000 }, async (t) => {
  const { run, check, stop, action, raw, tick } = openLabReplies(t);
  assert.equal(action.textContent, 'Run');
  run.push('run output\nlab: exit 0\n');
  await run.end();
  assert.deepEqual([action.textContent, raw.textContent], ['Run', 'run output\nlab: exit 0\n']);
  const verify = check();
  assert.equal(action.textContent, 'Check my work');
  const stopping = stop();
  await tick();
  assert.equal(action.textContent, 'Check my work', 'Stop leaves the line alone');
  await stopping.end();
  await verify.end();
  assert.equal(action.textContent, 'Check my work');
});

// The lab box for a learner: one plain line first, the raw log of Run and Reset behind a closed details.
test('renderLab after a successful Run shows a plain status line and keeps the raw log in a closed details', { timeout: 5000 }, async (t) => {
  const { run, section, status, log, raw, output, tick } = openLabReplies(t);
  await tick();
  assert.equal(status.textContent, 'Starting the lab.');
  const logText = 'Docker target: unix:///var/run/docker.sock\nLab label: research-vault.lab=demo-1\nlab: exit 0\n';
  run.push(logText);
  await run.end();
  assert.equal(status.textContent, 'The lab is running.');
  assert.equal(status.attrs.role, 'status');
  assert.ok(section.children.indexOf(status) < section.children.indexOf(log), 'the status line is first');
  assert.equal(log.tag, 'details');
  assert.deepEqual([log.open, log.hidden], [false, false]);
  assert.deepEqual(log.children.map((node) => [node.tag, node.textContent]), [['summary', 'Show the full output'], ['pre', logText]]);
  assert.equal(raw.textContent, logText);
  assert.equal(output.textContent, '', 'the raw log is nowhere outside the details');
});

test('renderLab after a failed Run or Reset opens the details, so the failure is in view', { timeout: 5000 }, async (t) => {
  const { run, reset, status, log, raw } = openLabReplies(t);
  run.push('pull access denied\nlab: exit 1\n');
  await run.end();
  assert.equal(status.textContent, 'The lab did not start (exit 1).');
  assert.deepEqual([log.open, log.hidden, raw.textContent], [true, false, 'pull access denied\nlab: exit 1\n']);

  const down = reset();
  assert.equal(log.open, false, 'a new action closes the details again');
  down.push('removed\nlab: exit 0\n');
  await down.end();
  assert.equal(status.textContent, 'The lab is removed. Select Run to start a fresh one.');
  assert.equal(log.open, false);

  const again = reset();
  again.push('cut off\n');
  await again.end();
  assert.deepEqual([status.textContent, log.open], [LAB_ENDED_EARLY, true]);
});

test('renderLab shows the output of Check my work in full, outside the details', { timeout: 5000 }, async (t) => {
  const { run, check, status, log, raw, output, tick } = openLabReplies(t);
  assert.equal(log.hidden, false);
  await run.end();
  const verify = check();
  await tick();
  assert.equal(status.textContent, 'Checking your work.');
  const report = 'ok folder: teach-0001 exists\nFAIL output: the program printed nothing\nlab: verify fail (exit 1)\n';
  verify.push(report);
  await verify.end();
  assert.equal(output.textContent, report);
  assert.equal(output.tag, 'pre');
  assert.deepEqual([log.hidden, raw.textContent], [true, ''], 'no details hides or repeats the check lines');
  assert.equal(status.textContent, 'Your work did not pass the check (exit 1).');
});

test('labPlain turns the server\'s final line into the learner\'s line and says whether the action worked', () => {
  assert.deepEqual(labPlain('run', 'lab: exit 0'), { text: 'The lab is running.', ok: true });
  assert.deepEqual(labPlain('run', 'lab: exit 3'), { text: 'The lab did not start (exit 3).', ok: false });
  assert.deepEqual(labPlain('run', 'lab: not started, 1 check(s) failed'), { text: 'The lab did not start (not started, 1 check(s) failed).', ok: false });
  assert.deepEqual(labPlain('run', 'lab: stopped'), { text: 'The lab did not start (stopped).', ok: false });
  assert.deepEqual(labPlain('reset', 'lab: exit 0'), { text: 'The lab is removed. Select Run to start a fresh one.', ok: true });
  assert.deepEqual(labPlain('reset', 'lab: timed out after 60 s'), { text: 'The lab was not removed (timed out after 60 s).', ok: false });
  assert.deepEqual(labPlain('verify', 'lab: verify pass'), { text: 'Your work passed the check.', ok: true });
  assert.deepEqual(labPlain('verify', 'lab: verify fail (timed out)'), { text: 'Your work did not pass the check (timed out).', ok: false });
  assert.deepEqual(labPlain('verify', 'lab: exit 0'), { text: 'Your work did not pass the check (exit 0).', ok: false });
  assert.deepEqual(labPlain('run', LAB_ENDED_EARLY), { text: LAB_ENDED_EARLY, ok: false });
});

// Stage C, P14.
test('the navigation bar shows the lesson\'s latest attempt from /progress.json, and nothing for a lesson with none', async (t) => {
  globalThis.document = fakeDocument();
  globalThis.location = { origin: 'http://127.0.0.1:8080', pathname: '/' };
  t.after(() => { delete globalThis.document; delete globalThis.location; });
  const previousFetch = globalThis.fetch;
  const lessons = [
    { id: '0001-one', latest: { date: '2026-12-01', score: 2, total: 3 } },
    { id: '0002-two', latest: null },
    { id: '0003-task', latest: null },
    { id: '0003-task', kind: 'task', latest: { date: '2026-12-02', summary: 'ok 1, fail 1' } },
  ];
  globalThis.fetch = async (url) => ({ ok: true, json: async () => ({ lessons: url === '/progress.json' ? lessons : [] }) });
  t.after(() => { if (previousFetch === undefined) delete globalThis.fetch; else globalThis.fetch = previousFetch; });
  const latest = async (id) => {
    location.pathname = `/lessons/${id}.html`;
    await renderNav();
    return document.body.children[0].children.filter((node) => node.className === 'lesson-nav-latest').map((node) => [node.tag, node.textContent]);
  };
  assert.deepEqual(await latest('0001-one'), [['span', 'Latest attempt: 2/3 on 2026-12-01']]);
  assert.deepEqual(await latest('0002-two'), []);
  assert.deepEqual(await latest('0003-task'), [['span', 'Latest attempt: ok 1, fail 1 on 2026-12-02']]);
});

// The smallest page renderCopy touches: one step <pre>, one marked task <code>, a clipboard and a selection.
function copyPage(t, { body = {}, origin = 'http://127.0.0.1:8080', writeText } = {}) {
  const doc = fakeDocument(body);
  const placed = [];
  const command = (tag, text) => {
    const node = doc.createElement(tag);
    node.textContent = text;
    node.before = (other) => placed.push([other, 'before', node]);
    node.after = (other) => placed.push([other, 'after', node]);
    return node;
  };
  const pre = command('pre', 'fxctl run 3\nfxctl show\n');
  const code = command('code', './check 7');
  const asked = [];
  const root = { querySelectorAll(selector) { asked.push(selector); return { '[data-block="step"] pre': [pre], '[data-block="task"] code[data-command]': [code] }[selector] ?? []; } };
  const copied = [], selected = [];
  doc.createRange = () => ({ selectNodeContents(node) { this.node = node; } });
  doc.getSelection = () => ({ removeAllRanges() { selected.length = 0; }, addRange(range) { selected.push(range.node); } });
  const navigatorWas = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: writeText ?? (async (text) => { copied.push(text); }) } } });
  globalThis.document = doc;
  globalThis.location = { pathname: '/lessons/0004-tool-fxctl.html', origin };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.location;
    if (navigatorWas) Object.defineProperty(globalThis, 'navigator', navigatorWas); else delete globalThis.navigator;
  });
  renderCopy(root);
  return { pre, code, placed, asked, copied, selected };
}

// Stage C, P17: complete and scaffold commands are never asked for, and a task command needs the data-command marker.
test('renderCopy puts one Copy button on each step command and each marked task command, and a press copies the command', { timeout: 5000 }, async (t) => {
  const { pre, code, placed, asked, copied } = copyPage(t);
  assert.deepEqual(asked, ['[data-block="step"] pre', '[data-block="task"] code[data-command]']);
  const [[box, where, before], [taskButton, taskWhere, after]] = placed;
  assert.deepEqual([box.tag, box.className, where, before], ['div', 'command-box', 'before', pre]);
  assert.deepEqual(box.children.map((node) => [node.tag, node.className, node.type, node.textContent]), [['pre', '', undefined, pre.textContent], ['button', 'command-copy', 'button', 'Copy']]);
  assert.deepEqual([taskButton.className, taskButton.textContent, taskWhere, after], ['command-copy', 'Copy', 'after', code]);
  assert.deepEqual([box.children[1].attrs['aria-label'], taskButton.attrs['aria-label']], ['Copy: fxctl run 3', 'Copy: ./check 7']);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await box.children[1].listeners.click();
  await taskButton.listeners.click();
  assert.deepEqual(copied, ['fxctl run 3\nfxctl show\n', './check 7']);
  assert.deepEqual([taskButton.textContent, taskButton.attrs['aria-label']], ['Copied', 'Copied']);
  t.mock.timers.tick(1500);
  assert.deepEqual([taskButton.textContent, taskButton.attrs['aria-label']], ['Copy', 'Copy: ./check 7']);
});

test('renderCopy on a refused clipboard says Copy refused and selects the command', { timeout: 5000 }, async (t) => {
  const { code, placed, selected } = copyPage(t, { writeText: async () => { throw new Error('NotAllowedError'); } });
  const button = placed[1][0];
  await button.listeners.click();
  assert.equal(button.textContent, 'Copy refused');
  assert.equal(Object.hasOwn(button.attrs, 'aria-label'), false);
  assert.deepEqual(selected, [code]);
});

test('renderCopy adds no button on an exported page or off the server\'s origin', { timeout: 5000 }, (t) => {
  for (const options of [{ body: { export: 'learn-ws' } }, { origin: 'null' }, { origin: 'http://localhost:8080' }]) {
    const { placed, asked } = copyPage(t, options);
    assert.deepEqual([placed, asked], [[], []], JSON.stringify(options));
  }
});

// A served page with a sessionStorage, and one render of a two-item quiz on it.
function servedQuiz(t) {
  globalThis.document = fakeDocument();
  globalThis.location = { pathname: '/lessons/0005-diagnose-fx.html', origin: 'http://127.0.0.1:8080' };
  const store = new Map();
  globalThis.sessionStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) };
  t.after(() => { for (const name of ['document', 'location', 'sessionStorage']) delete globalThis[name]; });
  const posts = [];
  const item = (q) => ({ q, options: ['a', 'b', 'c'], correct: 0, why: ['wa', 'wb', 'wc'] });
  const render = (rand) => {
    const box = document.createElement('div');
    renderQuiz([{ container: box, items: [item('q1'), item('q2')] }], { rand, submit: async (payload) => { posts.push(payload); return 'recorded a-1: 1/2'; } });
    return box.children[0].children.filter((node) => node.className === 'quiz-item').map((node) => ({ options: node.querySelectorAll('button'), why: node.children.at(-1) }));
  };
  return { store, posts, render };
}

// Stage C, P18. The second render shuffles differently (rand 0 shows b, c, a), as a reload does.
test('served mode: the answers of an unfinished quiz are kept in sessionStorage and shown again on a reload', { timeout: 5000 }, async (t) => {
  const { store, posts, render } = servedQuiz(t);
  const first = render(() => 0.999);
  await first[0].options[1].listeners.click();
  assert.deepEqual([...store], [['research-vault-quiz:0005-diagnose-fx', '[1,null]']]);
  const again = render(() => 0);
  assert.deepEqual(again[0].options.map((b) => [b.textContent, b.className, b.attrs['aria-disabled']]),
    [['Not this one: b', 'quiz-option wrong', 'true'], ['c', 'quiz-option', 'true'], ['a', 'quiz-option', 'true']]);
  assert.equal(again[0].why.textContent, 'wb');
  assert.deepEqual(again[1].options.map((b) => [b.textContent, b.attrs['aria-disabled']]), [['b', undefined], ['c', undefined], ['a', undefined]]);
  assert.deepEqual(posts, []);
  await again[1].options[2].listeners.click();
  assert.deepEqual(posts, [{ lesson: '0005-diagnose-fx', answers: [1, 0] }]);
});

// Stage C, P18.
test('served mode: a finished quiz leaves nothing in sessionStorage, so a reload shows it unanswered and posts nothing', { timeout: 5000 }, async (t) => {
  const { store, posts, render } = servedQuiz(t);
  const first = render(() => 0.999);
  await first[0].options[0].listeners.click();
  assert.equal(store.size, 1);
  await first[1].options[1].listeners.click();
  assert.equal(store.size, 0);
  assert.equal(posts.length, 1);
  const again = render(() => 0.999);
  assert.deepEqual(again.flatMap((part) => part.options.map((b) => b.textContent)), ['a', 'b', 'c', 'a', 'b', 'c']);
  assert.equal(posts.length, 1);
});

import * as stateWidget from '../skills/research-teach/assets/teach-2/quiz.js';
const resumeValue = () => ({ version: 2, course: 'course', lesson: '0001-one', revision: 0, contentRevision: 'content', position: { segment: 's-two' }, questions: { 'q-one': { revision: 'question', state: 'answered', answer: 1 } }, steps: { 'st-one': { revision: 'step', completed: true, by: 'learner' } }, questionRevisions: { 'q-one': 'question', 'q-two': 'question2' }, stepRevisions: { 'st-one': 'step' }, changedQuestions: [] });
test('format 2 workspace state loads before enabling operations and immediately queues each save', async () => {
  assert.equal(typeof stateWidget.workspaceLessonState, 'function');
  const requests = []; let resolveLoad;
  const state = stateWidget.workspaceLessonState('0001-one', async (url, options) => {
    requests.push([url, options && JSON.parse(options.body)]);
    if (!options) return new Promise(resolve => { resolveLoad = resolve; });
    return { ok: true, status: 200, json: async () => ({ ...resumeValue(), revision: requests.length - 1 }) };
  });
  assert.equal(state.loaded, false);
  state.change('questions', 'q-two', { state: 'skipped' });
  assert.equal(requests.length, 1);
  resolveLoad({ ok: true, json: async () => resumeValue() }); await state.ready;
  assert.equal(state.loaded, true); assert.equal(state.value.questions['q-one'].answer, 1);
  assert.equal(state.value.steps['st-one'].completed, true); assert.equal(state.value.position.segment, 's-two');
  state.change('questions', 'q-two', { state: 'skipped' });
  state.change('steps', 'st-one', { completed: false, by: 'learner' });
  await state.settled();
  assert.deepEqual(requests.slice(1).map(([, body]) => [body.revision, body.operation.kind]), [[0, 'questions'], [1, 'steps']]);
  assert.equal(state.value.questions['q-two'].state, 'skipped');
});
test('format 2 workspace save failure retains downloadable in-memory answers and says Not saved', async () => {
  assert.equal(typeof stateWidget.workspaceLessonState, 'function');
  const state = stateWidget.workspaceLessonState('0001-one', async (url, options) => options ? { ok: false, status: 500 } : { ok: true, json: async () => resumeValue() });
  await state.ready; state.change('questions', 'q-two', { state: 'answered', answer: 2 }); await state.settled();
  assert.equal(state.status, 'Not saved');
  const copy = JSON.parse(state.download());
  assert.equal(copy.questions['q-two'].answer, 2); assert.equal(copy.questions['q-one'].answer, 1);
});
test('format 2 conflict reloads current state and discards queued stale operations before another save', async () => {
  assert.equal(typeof stateWidget.workspaceLessonState, 'function');
  const requests = []; let loads = 0;
  const current = { ...resumeValue(), revision: 8, questions: { 'q-two': { revision: 'question2', state: 'answered', answer: 0 } } };
  const state = stateWidget.workspaceLessonState('0001-one', async (url, options) => {
    if (!options) { loads++; return { ok: true, json: async () => loads === 1 ? resumeValue() : current }; }
    requests.push(JSON.parse(options.body));
    return requests.length === 1 ? { ok: false, status: 409, json: async () => current } : { ok: true, json: async () => ({ ...current, revision: 9 }) };
  });
  await state.ready;
  state.change('questions', 'q-two', { state: 'skipped' }); state.change('steps', 'st-one', { completed: false, by: 'learner' });
  await state.settled();
  assert.equal(loads, 2); assert.equal(requests.length, 1); assert.deepEqual(state.value.questions, current.questions);
  state.change('steps', 'st-one', { completed: false, by: 'learner' }); await state.settled();
  assert.equal(requests[1].revision, 8);
});
function stableQuizPage(t) {
  const doc = fakeDocument();
  const create = doc.createElement;
  doc.createElement = tag => { const node = create(tag); node.dataset = {}; return node; };
  doc.querySelectorAll = () => [];
  globalThis.document = doc; globalThis.location = { pathname: '/lessons/0001-one.html', origin: 'http://127.0.0.1:12345' };
  t.after(() => { delete globalThis.document; delete globalThis.location; });
  const container = doc.createElement('div');
  const items = ['opening', 'retrieval', 'final'].map(role => ({ id: `q-${role}`, role, q: role, options: ['a', 'b', 'c'], why: ['yes', 'no', 'no'], correct: 0 }));
  const posts = [];
  const state = stateWidget.createLessonState({ questions: {}, steps: {}, position: {}, changedQuestions: ['q-final'] });
  stateWidget.renderQuiz([{ container, items }], { state, rand: () => 0.999, submit: async payload => { posts.push(payload); return { id: 'attempt' }; } });
  const control = name => container.children.find(node => node.className === name);
  const question = id => container.children[0].children.find(node => node.id === `q-${id}`);
  return { container, state, posts, control, question };
}
test('format 2 finalization submits a partial stable-id attempt and retry clears active answers only', async t => {
  const page = stableQuizPage(t);
  await page.question('opening').children[1].listeners.click();
  await page.question('retrieval').children[2].listeners.click();
  const finish = page.control('quiz-finish'); assert.ok(finish);
  await finish.listeners.click();
  assert.deepEqual(page.posts, [{ lesson: '0001-one', answers: { 'q-opening': { state: 'answered', answer: 0 }, 'q-retrieval': { state: 'answered', answer: 1 } } }]);
  const retry = page.control('quiz-retry'); assert.ok(retry); await retry.listeners.click();
  assert.deepEqual(page.state.value.questions, {});
  await page.question('retrieval').children[1].listeners.click(); await finish.listeners.click();
  assert.equal(page.posts[0].answers['q-retrieval'].answer, 1);
  assert.equal(page.posts[1].answers['q-retrieval'].answer, 0);
});
test('format 2 changed question notice is visible until the learner answers it', async t => {
  const page = stableQuizPage(t), box = page.question('final');
  assert.equal(box.children.at(-1).textContent, 'This question changed. Answer it again.');
  await box.children[1].listeners.click(); assert.equal(box.children.at(-1).textContent, 'yes');
});
test('format 2 content conflict keeps controls disabled until the changed page is reloaded', async () => {
  let loads = 0;
  const state = stateWidget.workspaceLessonState('0001-one', async (url, options) => options
    ? { ok: false, status: 409 }
    : { ok: true, json: async () => ({ ...resumeValue(), contentRevision: ++loads === 1 ? 'content' : 'changed-content' }) });
  await state.ready; state.change('questions', 'q-two', { state: 'skipped' }); await state.settled();
  assert.equal(state.loaded, false); assert.equal(state.status, 'Lesson changed. Reload this page.');
});


test('format 2 lab appends each action and its output without clearing earlier entries', { timeout: 5000 }, async t => {
  globalThis.document = fakeDocument();
  globalThis.location = { origin: 'http://127.0.0.1:8080' };
  const previousFetch = globalThis.fetch;
  t.after(() => { delete globalThis.document; delete globalThis.location; globalThis.fetch = previousFetch; });
  const section = document.createElement('section');
  section.dataset = { lab: 'demo', labLive: '', labVerify: '' };
  globalThis.fetch = async url => ({ ok: true, body: new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(`${url} result\nlab: done\n`)); controller.close();
  } }) });
  stateWidget.renderLab(section);
  const bar = section.children[0];
  for (const label of ['Run', 'Check my work', 'Reset']) await bar.children.find(node => node.textContent === label).listeners.click();
  const entries = section.children.filter(node => node.className === 'lab-entry');
  assert.deepEqual(entries.map(entry => entry.children[0].textContent), ['Run', 'Check my work', 'Reset']);
  for (const [index, action] of ['run', 'verify', 'reset'].entries()) {
    assert.equal(entries[index].children.find(node => node.tag === 'pre').textContent, `/lab/${action} result\nlab: done\n`);
    assert.ok(!entries[index].hidden);
  }
});

function pausedReplay(t, playerPresent = true) {
  globalThis.document = fakeDocument();
  t.after(() => { delete globalThis.document; });
  const replay = document.createElement('div');
  replay.dataset = { cast: '../assets/demo.cast', castPauses: JSON.stringify([
    { id: 'pause-save', at: 2.4, action: 'Save the example file' },
    { id: 'pause-check', at: 5.8, action: 'Check the example file' },
  ]) };
  const siblings = [];
  replay.after = (...nodes) => siblings.push(...nodes);
  const transcript = { textContent: 'The original transcript', hidden: false };
  const root = { querySelectorAll: () => [replay], transcript };
  const events = {}; const calls = []; let options;
  const instance = { play: async () => calls.push('play'), pause: async () => calls.push('pause'), addEventListener: (name, handler) => { events[name] = handler; } };
  const player = { create: (source, target, config) => { options = config; return instance; } };
  stateWidget.mountReplays(root, playerPresent ? player : undefined);
  return { siblings, transcript, events, calls, options, root, player };
}

test('format 2 replay starts paused again after mounting and Continue alone requests playback', async t => {
  const page = pausedReplay(t);
  assert.equal(page.options?.autoPlay, false);
  assert.deepEqual(page.calls, []);
  const button = page.siblings.find(node => node.tag === 'button');
  assert.equal(button.textContent, 'Continue');
  await button.listeners.click();
  assert.deepEqual(page.calls, ['play']);
  page.calls.length = 0;
  stateWidget.mountReplays(page.root, page.player);
  assert.equal(page.options.autoPlay, false);
  assert.deepEqual(page.calls, []);
});

test('format 2 replay delegates every stop to player markers independent of playback speed', t => {
  const page = pausedReplay(t);
  assert.deepEqual(page.options?.markers, [[2.4, 'Save the example file'], [5.8, 'Check the example file']]);
  assert.equal(page.options.pauseOnMarkers, true);
  assert.equal(page.options.loop, false);
  assert.equal(page.options.idleTimeLimit, Infinity);
});

test('format 2 replay pauses after a seek instead of resuming beyond a stop', async t => {
  const page = pausedReplay(t);
  assert.equal(typeof page.events.seeked, 'function');
  await page.events.seeked();
  assert.deepEqual(page.calls, ['pause']);
});

test('format 2 replay leaves transcript visible and renders action labels outside the printable player even without it', t => {
  const page = pausedReplay(t, false);
  assert.deepEqual(page.transcript, { textContent: 'The original transcript', hidden: false });
  const actions = page.siblings.find(node => node.tag === 'ol');
  assert.ok(actions);
  assert.deepEqual(actions.children.map(node => [node.id, node.textContent]), [
    ['pause-save', '2.4 s: Save the example file'], ['pause-check', '5.8 s: Check the example file'],
  ]);
});


test('format 2 lab failure shows a fixed message without exposing the server error body', { timeout: 5000 }, async t => {
  globalThis.document = fakeDocument(); globalThis.location = { origin: 'http://127.0.0.1:8080' };
  const previousFetch = globalThis.fetch;
  t.after(() => { delete globalThis.document; delete globalThis.location; globalThis.fetch = previousFetch; });
  const section = document.createElement('section'); section.dataset = { lab: 'demo', labLive: '' };
  globalThis.fetch = async () => ({ ok: false, body: new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('private server error details')); controller.close();
  } }) });
  stateWidget.renderLab(section); await section.children[0].children[0].listeners.click();
  const entry = section.children[1];
  assert.equal(entry.children[1].textContent, 'The lab request failed. Try again.');
  assert.equal(entry.children[2].textContent, '');
});

test('format 2 example skip moves focus and scroll without hiding content or completing it', t => {
  const prior = globalThis.addEventListener;
  globalThis.addEventListener = () => {};
  t.after(() => { globalThis.addEventListener = prior; });
  const calls = [];
  // The target has no segment of its own here, so the skip changes no saved position.
  const target = { id: 'st-run', closest: () => null, setAttribute: (...args) => calls.push(['attribute', ...args]), focus: () => calls.push(['focus']), scrollIntoView: () => calls.push(['scroll']) };
  const example = { hidden: false };
  const link = { getAttribute: () => '#st-run', addEventListener: (_, handler) => { link.click = handler; } };
  const root = { querySelectorAll: selector => selector === '[data-skip-example]' ? [link] : selector === '[id]' ? [target] : selector === '[data-block="example"]' ? [example] : [] };
  const state = { loaded: true, value: { position: {}, steps: {}, questions: {} }, subscribe() {}, change: (...args) => calls.push(['change', ...args]) };
  stateWidget.renderSegments(root, state);
  assert.equal(typeof link.click, 'function');
  link.click({ preventDefault() {} });
  assert.deepEqual(calls, [['attribute', 'tabindex', '-1'], ['focus'], ['scroll']]);
  assert.deepEqual(state.value.steps, {});
  assert.equal(example.hidden, false);
});

test('format 2 Copy uses runnable command text alone even offline and falls back to its selection', { timeout: 5000 }, async t => {
  const { code, copied, selected } = copyPage(t, { body: { lessonFormat: '2', export: 'yes' }, origin: 'null', writeText: async () => { throw new Error('refused'); } });
  const placed = [];
  code.textContent = 'cat <<EOF\n  a & b\nEOF';
  code.getAttribute = name => name === 'data-command' ? '' : null;
  code.before = box => placed.push(box);
  const incomplete = { getAttribute: () => 'incomplete', after() { assert.fail('incomplete command has no Copy'); } };
  const root = { querySelectorAll(selector) { return selector === 'code[data-command]' ? [code, incomplete] : []; } };
  stateWidget.renderCopy(root);
  assert.equal(placed.length, 1);
  await placed[0].children[1].listeners.click();
  assert.deepEqual(selected, [code]);
  navigator.clipboard.writeText = async text => copied.push(text);
  await placed[0].children[1].listeners.click();
  assert.deepEqual(copied, ['cat <<EOF\n  a & b\nEOF']);
});

test('format 2 Copy places its button outside the command pre so terminal controls can replace it', t => {
  const { code } = copyPage(t, { body: { lessonFormat: '2' }, origin: 'null' });
  const placements = [];
  const pre = { nodeName: 'PRE', before: box => placements.push(box) };
  code.parentElement = pre;
  code.getAttribute = () => '';
  stateWidget.renderCopy({ querySelectorAll: () => [code] });
  assert.equal(placements.length, 1);
  assert.equal(placements[0].className, 'command-box');
  assert.deepEqual(placements[0].children.map(node => node === pre ? 'pre' : node.tag), ['pre', 'button']);
  code.parentElement = null;
  code.before = box => placements.push(box);
  stateWidget.renderCopy({ querySelectorAll: () => [code] });
  assert.equal(placements[1].className, 'command-inline');
});

test('export state restores answers and marks without fetch under a course and export key', async () => {
  const { exportedLessonState } = await import('../skills/research-teach/assets/teach-2/quiz.js');
  const saved = new Map();
  const storage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
  const initial = { course: 'course-id', export: 'export-id', lesson: '0001-one', questions: {}, steps: {}, position: {}, questionRevisions: { 'q-one': 'a'.repeat(64) }, stepRevisions: { 'st-one': 'b'.repeat(64) } };
  const first = exportedLessonState(initial, storage);
  first.change('questions', 'q-one', { state: 'answered', answer: 1 });
  first.change('steps', 'st-one', { completed: true, by: 'learner' });
  assert.ok([...saved.keys()][0].includes('course-id:export-id'));
  assert.equal(exportedLessonState(initial, storage).value.questions['q-one'].answer, 1);
  assert.equal(exportedLessonState(initial, storage).value.steps['st-one'].completed, true);
  assert.deepEqual(exportedLessonState({ ...initial, export: 'new-copy' }, storage).value.questions, {});
});

test('export storage failure keeps a downloadable version 2 answer file and says it was not saved', async () => {
  const { exportedLessonState } = await import('../skills/research-teach/assets/teach-2/quiz.js');
  const state = exportedLessonState({ course: 'course-id', export: 'export-id', lesson: '0001-one', questions: {}, steps: {}, position: {}, questionRevisions: { 'q-one': 'a'.repeat(64) } }, { getItem() { throw Error('unavailable'); }, setItem() { throw Error('unavailable'); } });
  state.change('questions', 'q-one', { state: 'answered', answer: 1 });
  assert.equal(state.status, 'Not saved in this browser.');
  const result = JSON.parse(state.download());
  assert.equal(result.version, 2);
  assert.equal(result.course, 'course-id');
  assert.equal(result.export, 'export-id');
  assert.equal(result.attempts[0].answers['q-one'].revision, 'a'.repeat(64));
  assert.equal(result.attempts[0].answers['q-one'].answer, 1);
});

test('export finalization preserves retries as separate stable-id attempts', async () => {
  const { exportedLessonState } = await import('../skills/research-teach/assets/teach-2/quiz.js');
  const memory = new Map();
  const storage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  const state = exportedLessonState({ course: 'course', export: 'copy', lesson: '0001-one', questions: {}, steps: {}, position: {}, questionRevisions: { 'q-one': 'a'.repeat(64) } }, storage);
  state.change('questions', 'q-one', { state: 'answered', answer: 0 });
  state.finalize();
  state.change('questions', 'q-one', { state: 'answered', answer: 1 });
  state.finalize();
  assert.deepEqual(JSON.parse(state.download()).attempts.map(attempt => attempt.answers['q-one'].answer), [0, 1]);
});

test('export result transfer restores current answers and learner marks', async () => {
  const { exportedLessonState } = await import('../skills/research-teach/assets/teach-2/quiz.js');
  const memory = new Map();
  const storage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  const initial = { course: 'course', export: 'new-copy', lesson: '0001-one', questions: {}, steps: {}, position: { segment: 's-one' }, questionRevisions: { 'q-one': 'a'.repeat(64) }, questionOptions: { 'q-one': 3 }, stepRevisions: { 'st-one': 'b'.repeat(64) }, segments: ['s-one'] };
  const state = exportedLessonState(initial, storage);
  const file = { format: 'research-vault-attempts', version: 2, course: 'course', export: 'old-copy', attempts: [{ lesson: '0001-one', at: '2026-01-01T00:00:00.000Z', answers: { 'q-one': { revision: 'a'.repeat(64), state: 'answered', answer: 1 } }, skipped: [], checks: null, resume: { position: { segment: 's-one' }, steps: { 'st-one': { revision: 'b'.repeat(64), completed: true, by: 'check' } } } }] };
  assert.equal(state.importResults(JSON.stringify(file)), true);
  assert.equal(state.value.questions['q-one'].answer, 1);
  assert.deepEqual(state.value.steps['st-one'], { revision: 'b'.repeat(64), completed: true, by: 'learner' });
});

test('export result transfer refuses stale questions without storage writes', async () => {
  const { exportedLessonState } = await import('../skills/research-teach/assets/teach-2/quiz.js');
  const memory = new Map();
  const storage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  const initial = { course: 'course', export: 'new-copy', lesson: '0001-one', questions: {}, steps: {}, position: { segment: 's-one' }, questionRevisions: { 'q-one': 'a'.repeat(64) }, questionOptions: { 'q-one': 3 }, stepRevisions: { 'st-one': 'b'.repeat(64) }, segments: ['s-one'] };
  const state = exportedLessonState(initial, storage);
  const file = { format: 'research-vault-attempts', version: 2, course: 'course', export: 'old-copy', attempts: [{ lesson: '0001-one', at: '2026-01-01T00:00:00.000Z', answers: { 'q-one': { revision: 'a'.repeat(64), state: 'answered', answer: 1 } }, skipped: [], checks: null, resume: { position: { segment: 's-one' }, steps: { 'st-one': { revision: 'b'.repeat(64), completed: true, by: 'check' } } } }] };
  const before = [...memory];
  file.attempts[0].answers['q-one'].revision = '0'.repeat(64);
  assert.equal(state.importResults(JSON.stringify(file)), false);
  assert.deepEqual([...memory], before);
});

test('export state survives a browser that denies access to the storage object itself', async () => {
  const { exportedLessonState } = await import('../skills/research-teach/assets/teach-2/quiz.js');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('unavailable'); } });
  try {
    const state = exportedLessonState({ course: 'course', export: 'copy', lesson: '0001-one', questions: {}, steps: {}, position: {}, questionRevisions: { 'q-one': 'a'.repeat(64) } });
    state.change('questions', 'q-one', { state: 'answered', answer: 1 });
    assert.equal(state.status, 'Not saved in this browser.');
    assert.equal(JSON.parse(state.download()).attempts[0].answers['q-one'].answer, 1);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous); else delete globalThis.localStorage;
  }
});

test('export download retains unsaved active answers after a finalized attempt', async () => {
  const { exportedLessonState } = await import('../skills/research-teach/assets/teach-2/quiz.js');
  const state = exportedLessonState({ course: 'course', export: 'copy', lesson: '0001-one', questions: {}, steps: {}, position: {}, questionRevisions: { 'q-one': 'a'.repeat(64) } }, { getItem() { return null; }, setItem() { throw Error('unavailable'); } });
  state.change('questions', 'q-one', { state: 'answered', answer: 0 }); state.finalize();
  state.change('questions', 'q-one', { state: 'answered', answer: 1 });
  assert.equal(state.status, 'Not saved in this browser.');
  assert.deepEqual(JSON.parse(state.download()).attempts.map(attempt => attempt.answers['q-one'].answer), [0, 1]);
});
