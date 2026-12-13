import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as widget from '../skills/research-teach/assets/teach-2/quiz.js';

// DOM stub in the style of quiz.test.mjs. It models event capture, focus and tree queries,
// not layout, native keyboard activation or the browser's print engine.
function lessonDocument(t, { bodyBundle = 'teach-2', cssBundle = 'teach-2' } = {}) {
  const matches = (node, selector) => selector.split(',').some((part) => {
    const bits = part.trim().split(/\s+/);
    const own = bits.pop();
    const tag = /^[a-z][a-z0-9]*/.exec(own)?.[0];
    const cls = /\.([\w-]+)/.exec(own)?.[1];
    const attr = /\[([^=\]]+)(?:="([^"]*)")?\]/.exec(own);
    if (tag && node.tag !== tag) return false;
    if (cls && !node.className.split(' ').includes(cls)) return false;
    if (attr && (node.getAttribute(attr[1]) === null || (attr[2] !== undefined && node.getAttribute(attr[1]) !== attr[2]))) return false;
    return !bits.length || !!node.parentElement?.closest(bits.join(' '));
  });
  const listeners = {};
  const make = (tag) => {
    const node = {
      tag, children: [], attrs: {}, dataset: {}, listeners: {}, className: '', id: '', checked: false, disabled: false, hidden: false,
      get nodeName() { return this.tag.toUpperCase(); },
      get childNodes() { return this.children; },
      cloneNode(deep) {
        const copy = make(this.tag);
        Object.assign(copy, { attrs: { ...this.attrs }, dataset: { ...this.dataset }, className: this.className, id: this.id, text: this.text });
        if (deep) copy.append(...this.children.map((child) => child.cloneNode(true)));
        return copy;
      },
      get textContent() { return (this.text ?? '') + this.children.map((child) => child.textContent).join(''); },
      set textContent(value) { this.text = value; this.children = []; },
      setAttribute(key, value) { this.attrs[key] = String(value); if (key === 'id') this.id = value; },
      getAttribute(key) {
        if (key === 'id') return this.id || null;
        if (key.startsWith('data-')) return this.dataset[key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] ?? null;
        return this.attrs[key] ?? null;
      },
      removeAttribute(key) { delete this.attrs[key]; },
      append(...children) { for (const child of children) {
        const previous = child.parentElement;
        if (previous) previous.children.splice(previous.children.indexOf(child), 1);
        child.parentElement = this; this.children.push(child);
      } },
      before(child) { const parent = this.parentElement; child.parentElement = parent; parent.children.splice(parent.children.indexOf(this), 0, child); },
      prepend(...children) { for (const child of children.reverse()) { child.parentElement = this; this.children.unshift(child); } },
      after(child) { const parent = this.parentElement; child.parentElement = parent; parent.children.splice(parent.children.indexOf(this) + 1, 0, child); },
      addEventListener(type, callback) { this.listeners[type] = callback; },
      closest(selector) { return matches(this, selector) ? this : this.parentElement?.closest(selector) ?? null; },
      querySelectorAll(selector) { return this.children.flatMap((child) => [...(matches(child, selector) ? [child] : []), ...child.querySelectorAll(selector)]); },
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
      focus() { doc.activeElement = this; }, scrollIntoView() { this.scrolled = true; },
      getBoundingClientRect() { return { top: this.top ?? 0 }; },
      async fire(type) {
        const event = { target: this, preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
        for (const callback of listeners[type] ?? []) callback(event);
        if (!event.stopped && !this.disabled) await this.listeners[type]?.(event);
        return event;
      },
    };
    node.classList = { add(value) { node.className += ` ${value}`; } };
    return node;
  };
  const body = make('body');
  body.dataset = { lessonFormat: '2', assetBundle: bodyBundle, lesson: '0001-factor' };
  const doc = {
    body, documentElement: make('html'), createElement: make,
    querySelectorAll: (selector) => body.querySelectorAll(selector), querySelector: (selector) => body.querySelector(selector),
    getElementById: (id) => [body, ...body.querySelectorAll('*')].find((node) => node.id === id),
    addEventListener(type, callback) { (listeners[type] ??= []).push(callback); },
  };
  const windowListeners = {};
  const previous = new Map(['document', 'location', 'getComputedStyle', 'addEventListener', 'fetch'].map((key) => [key, globalThis[key]]));
  Object.assign(globalThis, {
    document: doc, location: { pathname: '/lessons/0001-factor.html', origin: 'http://127.0.0.1:8123' },
    getComputedStyle: () => ({ getPropertyValue: () => cssBundle }),
    addEventListener: (type, callback) => { windowListeners[type] = callback; },
  });
  const restore = () => { for (const [key, value] of previous) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } };
  t.after(restore);
  const add = (parent, tag, dataset = {}, text = '') => { const node = make(tag); node.dataset = dataset; node.textContent = text; parent.append(node); return node; };
  const map = add(body, 'nav', { stepMap: '' });
  const parts = [];
  const segments = ['s-rule', 's-recall'].map((id, index) => {
    const link = add(map, 'a', {}, id); link.setAttribute('href', `#${id}`);
    const segment = add(body, 'section', { segment: '' }); segment.id = id; segment.top = index * 1000;
    add(segment, 'h2', {}, id);
    for (const role of index ? ['final'] : ['opening', 'retrieval']) {
      const container = add(segment, 'div', { block: role === 'opening' ? 'predict' : 'quiz' });
      const item = { id: `q-${role}`, role, q: `${role} question`, options: ['Multiply', 'Subtract', 'Addition'], correct: 0, why: ['Uses a factor.', 'Changes the rule.', 'Uses a sum.'] };
      const script = add(container, 'script', { quiz: '' }, JSON.stringify({ items: [item] }));
      parts.push({ container, items: [item], predict: role === 'opening', script });
    }
    return segment;
  });
  const step = add(segments[0], 'li', { step: '' }); step.id = 'st-run';
  const command = add(step, 'code', { command: '' }, 'fxctl run 7'); command.id = 'c-run'; command.setAttribute('aria-describedby', 'e-run');
  add(step, 'pre', { expect: 'c-run' }, '42').id = 'e-run';
  const mark = add(step, 'input', { completed: '' }); mark.type = 'checkbox';
  const next = add(segments[0], 'a', { nextSegment: '' }, 'Continue'); next.setAttribute('href', '#s-recall');
  const details = add(step, 'details', { solution: '' }); details.open = false;
  add(details, 'summary', {}, 'Solution'); add(details, 'p', {}, 'Seven times six.');
  add(body, 'div', { block: 'followup' }, 'Ask a follow-up question.');
  const posts = [];
  const render = () => widget.renderQuiz(parts, { rand: () => 0.999, submit: async (payload) => { posts.push(payload); return 'recorded a-1: 3/3'; } });
  const box = (id) => doc.getElementById(`q-${id}`) ?? parts.find((part) => part.items[0].role === id)?.container.querySelector('.quiz-item');
  const choose = (id, index = 0) => box(id).querySelectorAll('.quiz-option')[index].fire('click');
  const skip = (id) => box(id).querySelector('.quiz-skip').fire('click');
  return { doc, parts, segments, map, mark, next, details, posts, render, box, choose, skip, windowListeners, add, restore };
}

test('format 2 renders each question in its segment by stable id and role with immediate retained feedback', async (t) => {
  const page = lessonDocument(t); page.render();
  for (const [index, role] of ['opening', 'retrieval', 'final'].entries()) {
    const box = page.box(role);
    assert.equal(box.id, `q-${role}`);
    assert.equal(box.dataset.questionRole, role);
    assert.equal(box.closest('[data-block]'), page.parts[index].container);
    assert.equal(box.attrs.role, 'group');
  }
  await page.choose('opening'); await page.choose('retrieval', 1);
  assert.match(page.box('opening').textContent, /Correct: Multiply.*Uses a factor\./);
  assert.match(page.box('retrieval').textContent, /Not this one: Subtract.*Changes the rule\./);
  await page.choose('retrieval', 0);
  assert.equal(page.box('retrieval').querySelector('.quiz-option').textContent, 'Multiply');
  assert.deepEqual(page.posts, []);
});

test('format 2 summary grades only answered retrieval and final questions', async (t) => {
  const page = lessonDocument(t); page.render();
  const result = () => page.doc.querySelector('.quiz-result').textContent;
  assert.equal(result(), 'No graded answers.');
  await page.choose('opening'); assert.equal(result(), 'No graded answers.');
  await page.choose('retrieval', 1);
  assert.equal(result(), 'Answered: 1 of 2. Correct: 0 of 1 answered. Skipped: 0');
  await page.choose('final');
  assert.equal(result(), 'Answered: 2 of 2. Correct: 1 of 2 answered. Skipped: 0');
});

test('format 2 skip holds no answer or correctness and preserves other answers without submitting a partial attempt', async (t) => {
  const page = lessonDocument(t); const state = page.render();
  assert.ok(page.box('opening').querySelector('.quiz-skip'), 'each question offers Skip');
  await page.skip('opening'); await page.choose('retrieval'); await page.skip('final');
  assert.deepEqual(state.value.questions, {
    'q-opening': { state: 'skipped' }, 'q-retrieval': { state: 'answered', answer: 0 }, 'q-final': { state: 'skipped' },
  });
  assert.equal(page.doc.querySelector('.quiz-result').textContent, 'Answered: 1 of 2. Correct: 1 of 1 answered. Skipped: 1');
  assert.equal(page.box('final').querySelector('.quiz-why').textContent, 'Skipped');
  assert.deepEqual(page.posts, []);
});

test('format 2 finalization sends stable ids with authored option indexes without showing a legacy server grade', async (t) => {
  const page = lessonDocument(t);
  // With rand zero, the displayed order is authored options one, two, zero.
  globalThis.fetch = async (url, options) => {
    assert.equal(url, '/attempt');
    assert.equal(options.method, 'POST');
    page.posts.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ id: 'a-1', score: 0, total: 3 }) };
  };
  widget.renderQuiz(page.parts, { rand: () => 0 });
  await page.choose('final'); await page.choose('opening'); await page.choose('retrieval');
  await page.choose('final');
  await page.doc.querySelector('.quiz-finish').fire('click');
  assert.deepEqual(page.posts, [{ lesson: '0001-factor', answers: { 'q-final': { state: 'answered', answer: 1 }, 'q-opening': { state: 'answered', answer: 1 }, 'q-retrieval': { state: 'answered', answer: 1 } } }]);
  assert.equal(page.doc.querySelector('.quiz-save').textContent, 'Attempt recorded.');
  assert.doesNotMatch(page.doc.querySelector('.quiz-result').textContent, /0\/3/);
});

test('format 2 map derives completion from every question and step and clears completion when a mark is cleared', async (t) => {
  const page = lessonDocument(t); const state = page.render();
  assert.equal(typeof widget.renderSegments, 'function', 'segment renderer exists');
  widget.renderSegments(page.doc, state);
  const status = () => page.map.querySelectorAll('.segment-status').map((node) => node.textContent);
  // Exercise the real widget's Copy and Run handlers with clipboard and transport stubs.
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async () => {} } } });
  t.after(() => { if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor); else delete globalThis.navigator; });
  const command = page.segments[0].querySelector('code');
  widget.renderCopy({ querySelectorAll: (selector) => selector === 'code[data-command]' ? [command] : [] });
  await page.segments[0].querySelector('.command-copy').fire('click');
  const lab = page.add(page.segments[0], 'section', { lab: 'fixture', labLive: '' });
  globalThis.fetch = async () => ({ ok: true, body: new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('lab: exit 0\n')); controller.close();
  } }) });
  widget.renderLab(lab);
  await lab.querySelector('.lab-run').fire('click');
  assert.equal(page.mark.checked, false);
  assert.deepEqual(state.value.steps, {});
  await page.choose('opening'); await page.choose('retrieval', 1);
  assert.deepEqual(status(), ['Partly completed', 'Not completed']);
  page.mark.checked = true; await page.mark.fire('change');
  assert.deepEqual(status(), ['Completed', 'Not completed']);
  page.mark.checked = false; await page.mark.fire('change');
  await page.skip('final');
  assert.deepEqual(status(), ['Partly completed', 'Skipped']);
  assert.deepEqual(state.value.steps, { 'st-run': { completed: false, by: 'learner' } });
  assert.equal(Object.hasOwn(state.value, 'segments'), false);
});

test('format 2 Continue moves focus and scroll and the current map mark without hiding text or completing steps', async (t) => {
  const page = lessonDocument(t); const state = page.render();
  assert.equal(typeof widget.renderSegments, 'function', 'segment renderer exists');
  widget.renderSegments(page.doc, state);
  assert.equal(page.map.querySelectorAll('a')[0].attrs['aria-current'], 'step');
  await page.next.fire('click');
  assert.equal(page.doc.activeElement, page.segments[1]);
  assert.equal(page.segments[1].scrolled, true);
  assert.deepEqual(page.map.querySelectorAll('a').map((node) => node.attrs['aria-current']), [undefined, 'step']);
  assert.equal(page.mark.checked, false);
  assert.ok(page.segments.every((node) => !node.hidden));
  assert.deepEqual(state.value.steps, {});
  page.segments[0].top = -100; page.segments[1].top = 900;
  page.windowListeners.scroll();
  assert.equal(page.map.querySelectorAll('a')[0].attrs['aria-current'], 'step');
  assert.deepEqual(state.value.steps, {});
});

test('format 2 mismatched body or CSS leaves text visible and blocks answers, completed marks and injected Run controls', async (t) => {
  assert.equal(typeof widget.initializeLesson, 'function', 'initialization checks bundle identity');
  for (const mismatch of [{ bodyBundle: 'teach-other' }, { cssBundle: 'teach-other' }, { cssBundle: '' }]) {
    const page = lessonDocument(t, mismatch);
    const sent = []; globalThis.fetch = async (...args) => { sent.push(args); return { ok: false }; };
    const before = page.parts.map((part) => part.script.textContent);
    widget.initializeLesson();
    assert.equal(page.doc.querySelector('.asset-mismatch').textContent, 'The lesson assets do not match. Answers and completed marks are not being saved.');
    assert.ok(page.segments.every((node) => !node.hidden));
    assert.deepEqual(page.parts.map((part) => part.script.textContent), before);
    const run = page.add(page.segments[0], 'button', {}, 'Run');
    run.addEventListener('click', () => sent.push('command'));
    await run.fire('click');
    for (const button of page.doc.querySelectorAll('.quiz-option')) await button.fire('click');
    assert.equal(page.mark.disabled, true);
    assert.equal(page.mark.checked, false);
    assert.deepEqual(sent, []);
    page.restore();
  }
});

test('format 2 matching initialization renders all scripts in place and enables completed controls after loading', async (t) => {
  const page = lessonDocument(t);
  assert.equal(typeof widget.initializeLesson, 'function', 'format 2 initialization exists');
  globalThis.fetch = async () => ({ ok: false });
  const state = widget.initializeLesson();
  assert.equal(page.mark.disabled, true);
  await state.ready;
  assert.deepEqual(page.doc.querySelectorAll('.quiz-item').map((node) => node.id), ['q-opening', 'q-retrieval', 'q-final']);
  assert.equal(page.mark.disabled, false);
  assert.equal(page.doc.querySelector('.asset-mismatch'), null);
});

test('format 2 printable questions keep unmarked options while the answer appendix follows all lesson text', async (t) => {
  const page = lessonDocument(t); page.render();
  const views = page.doc.querySelectorAll('.quiz-print');
  assert.equal(views.length, 3, 'each question has a printable view');
  await page.choose('retrieval', 1);
  assert.equal(views[1].textContent, 'retrieval questionMultiplySubtractAddition');
  const appendix = page.doc.body.children.at(-1);
  assert.equal(appendix.className, 'quiz-appendix');
  assert.match(appendix.textContent, /retrieval question.*Multiply.*Uses a factor\./);
  assert.ok(page.doc.querySelector('[data-expect]'));
  assert.ok(page.doc.querySelector('[data-block="followup"]'));
});

test('format 2 print opens only other disclosures and restores their previous state', async (t) => {
  const page = lessonDocument(t);
  assert.equal(typeof widget.initializeLesson, 'function', 'print preparation is installed');
  globalThis.fetch = async () => ({ ok: false });
  await widget.initializeLesson().ready;
  assert.equal(page.details.open, false);
  const other = page.add(page.segments[0], 'details'); other.open = false;
  const opened = page.add(page.segments[0], 'details'); opened.open = true;
  const hint = page.add(page.segments[0], 'details', { hint: 'st-run' }); hint.open = false;
  const model = page.add(page.segments[0], 'details', { answer: '' }); model.open = true;
  const snapshot = () => [page.details, other, opened, hint, model].map((node) => node.open);
  page.windowListeners.beforeprint();
  assert.deepEqual(snapshot(), [false, true, true, false, true]);
  page.windowListeners.beforeprint(); // Repeated events must not replace the original state.
  page.windowListeners.afterprint();
  assert.deepEqual(snapshot(), [false, false, true, false, true]);
  page.windowListeners.beforeprint(); page.windowListeners.afterprint();
  assert.deepEqual(snapshot(), [false, false, true, false, true]);
});

test('format 2 navigation does not display a legacy grade that includes openings', async (t) => {
  const page = lessonDocument(t);
  globalThis.fetch = async (url) => ({ ok: true, json: async () => url === '/lessons.json'
    ? { lessons: [{ id: '0001-factor', title: 'Factor', path: '/lessons/0001-factor.html' }] }
    : { lessons: [{ id: '0001-factor', latest: { score: 0, total: 0, date: '2026-12-12' } }] } });
  await widget.renderNav();
  const nav = page.doc.querySelector('.lesson-nav');
  assert.equal(nav.querySelector('.lesson-nav-reading').href, '/assets/teach-2/reading.html');
  assert.equal(nav.querySelector('.lesson-nav-latest').textContent, 'Latest attempt recorded on 2026-12-12');
});


test('format 2 appendix lists labelled activity disclosures after question answers with commands and expected results', (t) => {
  const page = lessonDocument(t);
  page.details.dataset.for = 'st-run';
  const task = page.add(page.segments[0], 'div', { block: 'task' });
  const solution = page.add(task, 'details', { solution: '' });
  page.add(solution, 'summary', {}, 'Show solution');
  page.add(solution, 'p', {}, 'Full task solution.');
  for (const target of ['req-output', 'q-retrieval', 'st-run']) {
    const hint = page.add(task, 'details', { hint: target });
    page.add(hint, 'summary', {}, 'Show hint');
    page.add(hint, 'p', {}, `Help for ${target}.`);
  }
  const connect = page.add(page.segments[1], 'div', { block: 'connect' });
  const model = page.add(connect, 'details', { answer: '' });
  page.add(model, 'summary', {}, 'Show model');
  const pre = page.add(model, 'pre');
  const command = page.add(pre, 'code', { command: '' }, 'fxctl run 9'); command.id = 'c-model'; command.setAttribute('aria-describedby', 'e-model');
  page.add(model, 'pre', { expect: 'c-model' }, '54').id = 'e-model';
  page.render();
  const appendix = page.doc.body.children.at(-1);
  assert.equal(appendix.className, 'quiz-appendix');
  assert.deepEqual(appendix.querySelectorAll('h3').map((node) => node.textContent), [
    'opening question', 'retrieval question', 'final question',
    'Solution — st-run', 'Solution — s-rule', 'Hint — req-output',
    'Hint — q-retrieval', 'Hint — st-run', 'Model answer — s-recall',
  ]);
  assert.match(appendix.textContent, /Seven times six\./);
  assert.match(appendix.textContent, /Full task solution\./);
  for (const target of ['req-output', 'q-retrieval', 'st-run']) assert.ok(appendix.textContent.includes(`Help for ${target}.`));
  assert.equal(appendix.querySelector('code').textContent, 'fxctl run 9');
  assert.equal(appendix.querySelector('[data-expect]').textContent, '54');
  assert.equal(appendix.querySelector('summary'), null);
  assert.equal(model.querySelector('code').textContent, 'fxctl run 9', 'authored content remains in place');
});

test('format 2 print CSS source-scan guard hides activity disclosures in print and the appendix on screen', () => {
  // Guard the media rules the DOM stub cannot evaluate: answers only in the printed appendix.
  const css = readFileSync(new URL('../skills/research-teach/assets/teach-2/lesson.css', import.meta.url), 'utf8');
  const [screen, print] = css.split('@media print {');
  assert.match(screen, /\.quiz-print, \.quiz-appendix\s*\{\s*display: none;/);
  assert.match(print, /\.quiz-print, \.quiz-appendix\s*\{\s*display: block;/);
  for (const attribute of ['hint', 'solution', 'answer']) {
    assert.match(print, new RegExp(`details\\[data-${attribute}\\][^{]*\\{\\s*display: none !important;`));
  }
});

test('key-point CSS source-scan guard pins one static visible style in both screen themes', () => {
  // Guard the mark palette and static emphasis that the DOM stub cannot render.
  const screen = readFileSync(new URL('../skills/research-teach/assets/teach-2/lesson.css', import.meta.url), 'utf8').split('@media print {')[0];
  assert.match(screen, /\[data-key-point\]\s*\{[^}]*--muted: var\(--ink\);/);
  assert.match(screen, /\[data-key-point\]\s*\{[^}]*color: var\(--ink\);[^}]*background: var\(--mark\);[^}]*font-weight: 600;[^}]*animation: none;[^}]*transition: none;/);
});

test('print CSS source-scan guard supplies its own palette under OS and explicit dark themes', () => {
  // Guard print token overrides, including late brand rules; browser contrast remains a manual check.
  const print = readFileSync(new URL('../skills/research-teach/assets/teach-2/lesson.css', import.meta.url), 'utf8').split('@media print {')[1];
  for (const token of ['ink', 'muted', 'code-ink', 'link']) assert.match(print, new RegExp(`--${token}: #(?:000|333) !important;`));
  for (const token of ['bg', 'card', 'code-bg', 'chip', 'ok-bg', 'bad-bg', 'mark']) assert.match(print, new RegExp(`--${token}: #fff !important;`));
  assert.match(print, /:root, :root\[data-theme\]/);
});

test('print CSS source-scan guard reserves following-text room inside unsplittable headings without added space', () => {
  // Pin the Firefox fallback: print-only unsplittable headings with an empty block
  // reserving 4em, reclaimed by its negative margin; actual pagination needs a print engine.
  const [screen, print] = readFileSync(new URL('../skills/research-teach/assets/teach-2/lesson.css', import.meta.url), 'utf8').split('@media print {');
  assert.match(print, /h1, h2, h3, h4, h5, h6\s*\{[^}]*break-after: avoid;[^}]*page-break-after: avoid;/);
  assert.match(print, /h1, h2, h3, h4, h5, h6\s*\{[^}]*break-inside: avoid;/);
  assert.match(print, /h1::after, h2::after, h3::after, h4::after, h5::after, h6::after\s*\{\s*content: '';\s*display: block;\s*height: 4em;\s*margin-bottom: -4em;\s*\}/);
  assert.doesNotMatch(screen, /h[1-6]::after/);
});

test('print CSS source-scan guard clears the page canvas as well as the body', () => {
  // Guard the canvas background responsible for the grey tail on the last printed page.
  const print = readFileSync(new URL('../skills/research-teach/assets/teach-2/lesson.css', import.meta.url), 'utf8').split('@media print {')[1];
  assert.match(print, /html, body\s*\{[^}]*background: #fff !important;/);
  assert.match(print, /@page\s*\{[^}]*background: #fff;/);
});

test('segment links save their destination through the scroll-margin scroll event', async t => {
  const page = lessonDocument(t), saved = [];
  const state = widget.createLessonState({ questions: {}, steps: {}, position: { segment: 's-rule' } }, operation => saved.push(operation));
  const skip = page.add(page.segments[0], 'a', { skipExample: '' }, 'Skip example');
  const target = page.add(page.segments[1], 'div'); target.id = 'destination';
  skip.setAttribute('href', '#destination');
  globalThis.getComputedStyle = () => ({ scrollMarginTop: '16px' });
  widget.renderSegments(page.doc, state);
  // Native Enter activation dispatches click too; the stub tests that shared handler.
  for (const link of [page.map.querySelectorAll('a')[1], page.next, skip]) {
    state.change('position', null, { segment: 's-rule' });
    await link.fire('click');
    assert.deepEqual(state.value.position, { segment: 's-recall' });
    page.segments[0].top = -984; page.segments[1].top = 16;
    page.windowListeners.scroll();
    assert.deepEqual(state.value.position, { segment: 's-recall' });
    assert.deepEqual(saved.at(-1), { kind: 'position', id: null, entry: { segment: 's-recall' } });
    assert.deepEqual(page.map.querySelectorAll('a').map(node => node.attrs['aria-current']), [undefined, 'step']);
    // A short final segment cannot reach the scroll margin at the end of the page.
    page.doc.scrollingElement = { scrollTop: 1200, clientHeight: 900, scrollHeight: 2100 };
    page.segments[1].top = 250;
    page.windowListeners.scroll();
    assert.deepEqual(state.value.position, { segment: 's-recall' });
    delete page.doc.scrollingElement;
  }
});

test('reload restores the saved segment through scrolling and only focuses an otherwise unfocused page', async t => {
  for (const focus of ['body', 'control', 'fragment']) {
    const page = lessonDocument(t), sent = [];
    const existing = focus === 'control' ? page.next : page.doc.body;
    page.doc.activeElement = existing;
    if (focus === 'fragment') globalThis.location.hash = '#q-opening';
    globalThis.getComputedStyle = () => ({ getPropertyValue: () => 'teach-2', scrollMarginTop: '16px' });
    globalThis.fetch = async (url, options) => {
      if (options) sent.push(JSON.parse(options.body));
      return { ok: url.startsWith('/lesson-state'), json: async () => ({ questions: {}, steps: {}, position: { segment: 's-recall' }, revision: 0 }) };
    };
    const state = widget.initializeLesson();
    await state.ready;
    assert.equal(page.segments[1].scrolled, true);
    page.segments[0].top = -984; page.segments[1].top = 16;
    page.windowListeners.scroll();
    await state.settled();
    assert.deepEqual(state.value.position, { segment: 's-recall' });
    assert.equal(page.map.querySelectorAll('a')[1].attrs['aria-current'], 'step');
    assert.equal(page.doc.activeElement, focus === 'body' ? page.segments[1] : existing);
    assert.deepEqual(sent, []);
    page.restore();
  }
});

test('widget button CSS source-scan guard supplies theme ink and surfaces for unstyled controls', () => {
  // Guard the shared button palette that DOM stubs cannot render under OS dark mode.
  const screen = readFileSync(new URL('../skills/research-teach/assets/teach-2/lesson.css', import.meta.url), 'utf8').split('@media print {')[0];
  assert.match(screen, /(?:^|\n)button\s*\{[^}]*color: var\(--ink\);[^}]*background: var\(--card\);[^}]*border: 1px solid var\(--rule\);/);
});
