import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, readdirSync, lstatSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import * as render from '../bin/lib/teach-render.ts';
import { designSnapshot } from '../bin/lib/design-inputs.ts';
import { browserProbe } from '../bin/lib/render-probe.mjs';

// Model the print probe's DOM inputs only; layout and widget initialization need Chromium.
function printDocument(t, appendixText) {
  const make = (tag, text = '', children = [], className = '') => ({
    tag, text, children, className,
    get textContent() { return this.text + this.children.map(child => child.textContent).join(''); },
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(selector.split(',').some(part => part.trim() === child.tag || part.trim() === `${child.tag}.${child.className}`) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0]; },
    cloneNode() {
      const copy = make(this.tag, this.text, this.children.map(child => child.cloneNode()), this.className);
      for (const child of copy.children) child.remove = () => { copy.children.splice(copy.children.indexOf(child), 1); };
      return copy;
    },
    getClientRects: () => [{}],
  });
  const button = make('button', 'Copy', [], 'command-copy');
  const solution = make('details', '', [make('summary', 'Solution'), make('div', '', [make('pre', '', [make('code', './odin run teach-0001')]), button]), make('pre', '42')]);
  solution.open = false;
  const appendix = make('section', appendixText);
  const document = {
    body: { dataset: { lessonFormat: '2' } },
    querySelector: selector => selector === '.quiz-appendix' ? appendix : null,
    querySelectorAll: selector => selector.includes('details[data-solution]') ? [solution] : selector === '[data-segment]' ? [{ compareDocumentPosition: () => 4 }] : [],
  };
  const globals = { document, Node: { DOCUMENT_POSITION_FOLLOWING: 4 }, dispatchEvent: () => {}, getComputedStyle: node => ({ display: node === solution ? 'none' : 'block', backgroundColor: 'rgb(255, 255, 255)' }) };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else delete globalThis[key]; });
  }
  return { solution, button };
}

test('print probe ignores generated Copy feedback in a closed runnable solution', async t => {
  const { solution, button } = printDocument(t, 'Solution — Run./odin run teach-000142');
  for (const label of ['Copy', 'Copied']) {
    button.text = label;
    const before = solution.textContent;
    const result = await browserProbe('print');
    assert.equal(JSON.parse(result.seen).taskAnswersCopied, true);
    assert.equal(result.passed, true);
    assert.equal(solution.textContent, before);
    assert.equal(solution.open, false);
  }
});

test('print probe fails when the appendix omits solution text', async t => {
  const { solution } = printDocument(t, 'Solution — Run./odin run teach-0001');
  const before = solution.textContent;
  const result = await browserProbe('print');
  assert.equal(JSON.parse(result.seen).taskAnswersCopied, false);
  assert.equal(result.passed, false);
  assert.equal(solution.textContent, before);
  assert.equal(solution.open, false);
});

export function fixture(t) {
  const ws = mkdtempSync(join(process.cwd(), '.teach-render-test-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const put = (file, bytes) => { mkdirSync(dirname(join(ws, file)), { recursive: true }); writeFileSync(join(ws, file), bytes); };
  cpSync(new URL('../skills/research-teach/assets/teach-2/', import.meta.url), join(ws, 'assets/teach-2'), { recursive: true });
  const base = new URL('./fixtures/teach/design/V01/', import.meta.url);
  put('drafts/0001-factor.html', readFileSync(new URL('met.html', base), 'utf8').replaceAll('../../../../../skills/research-teach/assets/', '../assets/'));
  put('PATH.md', readFileSync(new URL('PATH.md', base)));
  put('evidence/0001/PLAN.md', readFileSync(new URL('PLAN.md', base)));
  return ws;
}
export function tree(ws) {
  return readdirSync(ws, { recursive: true }).sort().map(name => [name, lstatSync(join(ws, name)).isFile() ? readFileSync(join(ws, name)).toString('base64') : 'directory']);
}
const names = ['questions', 'skip', 'keyboard', 'copy', 'lab', 'map', 'reload', 'narrow', 'contrast-light', 'contrast-dark', 'contrast-os-dark', 'animation', 'print', 'replay'];

function reloadDriver(context, calls) {
  return render.browserDriver({
    waitForLoadState: async () => {},
    reload: async () => calls.push('reload'),
    evaluate: async expression => {
      if (expression.endsWith('("before-reload")')) calls.push('before-reload');
      return { status: 'observed', action: 'Compare saved state', seen: 'Same answers, marks and position', passed: true };
    },
  }, context);
}

test('reload waits for queued lesson-state requests and a fresh quiet period before snapshotting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const context = new EventEmitter(), calls = [];
  const driver = await reloadDriver(context, calls);
  const first = { url: () => 'http://localhost/lesson-state' };
  const second = { url: () => 'http://localhost/lesson-state?lesson=1' };
  const unrelated = { url: () => 'http://localhost/other' };
  context.emit('request', first);
  const checking = driver.check('reload');
  await Promise.resolve();
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.deepEqual(calls, []);
  context.emit('requestfinished', first);
  t.mock.timers.tick(499);
  context.emit('request', second);
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(calls, []);
  context.emit('request', unrelated);
  context.emit('requestfailed', second);
  t.mock.timers.tick(499);
  await Promise.resolve();
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  assert.equal((await checking).passed, true);
  assert.deepEqual(calls, ['before-reload', 'reload']);
});

test('reload fails without snapshotting or navigating when saves remain running at the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const context = new EventEmitter(), calls = [];
  const driver = await reloadDriver(context, calls);
  context.emit('request', { url: () => 'http://localhost/lesson-state' });
  const checking = driver.check('reload');
  t.mock.timers.tick(15000);
  const observation = await checking;
  assert.equal(observation.passed, false);
  assert.match(observation.seen, /saves.*still running/i);
  assert.deepEqual(calls, []);
});

test('render checks call the injected driver in fixed order and preserve observations without claiming browser evidence', async () => {
  const called = [], phases = [];
  const driver = await render.browserDriver({
    locator: () => ({ count: async () => 0 }),
    waitForLoadState: async state => phases.push(state),
    reload: async () => phases.push('reload'),
    setViewportSize: async size => phases.push(size.width),
    emulateMedia: async media => phases.push(media),
    evaluate: async expression => {
      const name = /\)\("([^"\n]+)"\)$/.exec(expression)?.[1];
      if (!name) return null;
      if (name === 'before-reload') return { syntheticState: true };
      called.push(name);
      return { status: 'observed', action: `Injected ${name}`, seen: 'Synthetic driver result', passed: true };
    },
  }, new EventEmitter());
  const observations = await render.runRenderChecks(driver);
  assert.deepEqual(called, names.flatMap(name => name === 'animation' ? ['animation', 'animation', 'animation'] : [name]));
  assert.deepEqual(phases, ['reload', 360, 1200, { media: 'screen', colorScheme: 'light' }, 1200, { media: 'screen', colorScheme: 'light' }, 1200, { media: 'screen', colorScheme: 'dark' }, { media: 'screen', colorScheme: 'light' }, { media: 'screen', colorScheme: 'light' }, { media: 'screen', colorScheme: 'dark' }, { media: 'print' }, { media: 'screen' }]);
  assert.deepEqual(observations.map(row => row.id), names);
  assert.equal(observations[0].seen, 'Synthetic driver result');
});

test('render checks record a driver failure as unrun instead of inventing a pass', async () => {
  const observations = await render.runRenderChecks({ check: async () => { throw new Error('/private/path raw system failure'); } });
  assert.ok(observations.every(row => row.status === 'unrun' && row.passed === false));
  assert.ok(!JSON.stringify(observations).includes('/private'));
});

test('render checks preserve a not applicable reason', async () => {
  const observations = await render.runRenderChecks({ check: async () => ({ status: 'not applicable', action: 'Inspect replay containers', seen: 'No replay on this page' }) });
  assert.equal(observations.at(-1).status, 'not applicable');
  assert.equal(observations.at(-1).seen, 'No replay on this page');
});

test('missing Playwright refuses before changing any workspace file', async t => {
  const ws = fixture(t), before = tree(ws);
  await assert.rejects(render.renderLesson(ws, '1', { load: async () => { throw new Error('/private missing module'); } }), /npm install playwright.*npx playwright install chromium.*RESEARCH_VAULT_PLAYWRIGHT/s);
  assert.deepEqual(tree(ws), before);
});

test('missing Chromium refuses before changing any workspace file', async t => {
  const ws = fixture(t), before = tree(ws);
  await assert.rejects(render.renderLesson(ws, '1', { load: async () => ({ chromium: { launch: async () => { throw new Error('/private missing browser'); } } }) }), /npm install playwright.*npx playwright install chromium.*RESEARCH_VAULT_PLAYWRIGHT/s);
  assert.deepEqual(tree(ws), before);
});

test('design lists a current render record and marks changed loaded assets stale', t => {
  const ws = fixture(t);
  const record = { version: 2, engine: 'playwright-chromium', inputs: Object.fromEntries(['drafts/0001-factor.html', 'assets/teach-2/lesson.css', 'assets/teach-2/quiz.js', 'assets/teach-2/bundle.json'].map(name => [name, createHash('sha256').update(readFileSync(join(ws, name))).digest('hex')])), observations: names.map(id => ({ id, status: 'observed', action: 'Synthetic fixture action', seen: 'Synthetic fixture observation', passed: true })), artifacts: [] };
  writeFileSync(join(ws, 'evidence/0001/rendering.json'), JSON.stringify(record));
  const current = designSnapshot(ws, '1');
  assert.equal(current.rendering, true);
  assert.ok(current.read.includes('workspace/evidence/0001/rendering.json'));
  writeFileSync(join(ws, 'assets/teach-2/quiz.js'), '// changed');
  const stale = designSnapshot(ws, '1');
  assert.equal(stale.rendering, false);
  assert.match(stale.prompt, /Rendering: stale/);
  assert.ok(!stale.read.includes('workspace/evidence/0001/rendering.json'));
});

test('design describes a missing render record in plain words', t => {
  assert.match(designSnapshot(fixture(t), '1').prompt, /Rendering: missing; run teach render/);
});

test('Playwright resolution tries the environment folder then workspace then plugin', async () => {
  const seen = [];
  const loaded = await render.loadPlaywright('/course', { RESEARCH_VAULT_PLAYWRIGHT: '/author-tools' }, async base => {
    seen.push(base);
    if (seen.length < 3) throw new Error('missing');
    return { chromium: { launch() {} } };
  });
  assert.equal(seen[0], '/author-tools'); assert.equal(seen[1], '/course');
  assert.match(seen[2], /research-vault/);
  assert.equal(typeof loaded.chromium.launch, 'function');
});

test('browser driver uses keyboard Space for completed controls before reading their rendered state', async () => {
  const calls = [];
  const driver = await render.browserDriver({
    locator: selector => ({ count: async () => 1, nth: () => ({ press: async key => calls.push([selector, key]) }) }),
    evaluate: async expression => { calls.push(expression.includes('keyboard')); return { status: 'observed', action: 'Keyboard Space', seen: 'checked', passed: true }; },
  }, new EventEmitter());
  await driver.check('keyboard');
  assert.deepEqual(calls[0], ['input[data-completed]', 'Space']);
  assert.equal(calls.at(-1), true);
});

test('replay observer preserves player options and records actual play and pause events', async t => {
  const module = await import('../bin/lib/render-probe.mjs');
  assert.equal(typeof module.installReplayObserver, 'function');
  t.after(() => { delete globalThis.AsciinemaPlayer; delete globalThis.renderReplays; });
  module.installReplayObserver();
  const events = {}, options = { autoPlay: false, pauseOnMarkers: true };
  let received;
  const player = { addEventListener: (name, handler) => { events[name] = handler; }, getCurrentTime: () => 2 };
  globalThis.AsciinemaPlayer = { create: (...args) => { received = args; return player; } };
  assert.equal(globalThis.AsciinemaPlayer.create('demo.cast', { id: 'replay' }, options), player);
  assert.equal(received[2], options);
  events.playing(); events.pause();
  assert.deepEqual(globalThis.renderReplays[0].events, [{ event: 'playing', time: 2 }, { event: 'pause', time: 2 }]);
});

test('Playwright loader accepts CommonJS exports under default', async () => {
  const chromium = { launch() {} };
  const loaded = await render.loadPlaywright('/course', {}, async () => ({ default: { chromium } }));
  assert.equal(typeof loaded.chromium.launch, 'function');
});

test('render refuses a folder without MISSION in plain words without changing files', async t => {
  const ws = fixture(t), before = tree(ws), errors = [];
  const { run } = await import('../bin/commands/teach.ts');
  const { parseArgs } = await import('../bin/lib/args.ts');
  t.mock.method(process.stderr, 'write', text => { errors.push(text); return true; });
  assert.equal(await run(parseArgs(['teach', 'render', ws, '1'])), 2);
  assert.match(errors.join(''), /not a course.*MISSION\.md/);
  assert.deepEqual(tree(ws), before);
});


test('lab check reports why a page without a lab is not applicable', async t => {
  const previous = globalThis.document;
  globalThis.document = { querySelectorAll: () => [] };
  t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
  const probe = await import('../bin/lib/render-probe.mjs');
  const result = await probe.checkLab({ evaluate: async source => eval(source) }, {});
  assert.equal(result.status, 'not applicable');
  assert.match(result.seen, /No lab section/);
});

test('lab stand-ins intercept requests without forwarding them to the lesson server', async () => {
  const replies = [], forwarded = [];
  const standIns = render.labStandIns();
  const route = { request: () => ({ url: () => 'http://127.0.0.1:1234/lab/run', method: () => 'POST', postData: () => '{"lab":"fixture"}' }),
    fulfill: async reply => replies.push(reply), continue: async () => forwarded.push('server') };
  const handled = standIns.route(route);
  const request = await standIns.take();
  assert.deepEqual(request.sent, { path: '/lab/run', method: 'POST', body: '{"lab":"fixture"}' });
  assert.deepEqual(replies, []);
  await request.reply('lab: exit 0\n');
  await handled;
  assert.equal(replies[0].body, 'lab: exit 0\n');
  assert.deepEqual(forwarded, []);
});

// Minimal DOM for the real format 2 lab widget; no layout or browser evidence is claimed.
async function labDocument(t, verify = true) {
  const { renderLab } = await import('../skills/research-teach/assets/teach-2/quiz.js');
  const make = () => ({
    children: [], dataset: {}, className: '', textContent: '', disabled: false,
    append(...nodes) { this.children.push(...nodes); },
    setAttribute() {}, getClientRects: () => [{}],
    addEventListener(name, handler) { this[name] = () => { if (!this.disabled) void handler(); }; },
    querySelectorAll(selector) { return this.children.flatMap(child => [...(selector === `.${child.className}` ? [child] : []), ...child.querySelectorAll(selector)]); },
    querySelector(selector) { return this.querySelectorAll(selector)[0]; },
  });
  const section = make(); section.dataset = { lab: 'fixture', labLive: '', ...(verify ? { labVerify: '' } : {}) };
  const standIns = render.labStandIns();
  const globals = {
    document: { body: { dataset: {} }, createElement: make, querySelectorAll: () => [section] },
    location: { origin: 'http://127.0.0.1:1234' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    fetch: (path, options) => new Promise(resolve => {
      void standIns.route({ request: () => ({ url: () => `http://127.0.0.1:1234${path}`, method: () => options.method, postData: () => options.body }),
        fulfill: async ({ body }) => resolve(new Response(body)) });
    }),
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else delete globalThis[key]; });
  }
  renderLab(section);
  return { standIns, page: { evaluate: async expression => eval(expression) } };
}

test('lab probe checks real widget requests, pending controls, Stop and success and failure lines with stand-ins', { timeout: 5000 }, async t => {
  const { page, standIns } = await labDocument(t);
  const { checkLab } = await import('../bin/lib/render-probe.mjs');
  const result = await checkLab(page, standIns);
  assert.equal(result.passed, true, result.seen);
  assert.match(result.action, /stand-in/);
  const rows = JSON.parse(result.seen);
  assert.deepEqual(rows.map(row => row.action), ['run', 'run', 'reset', 'verify', 'verify']);
  assert.equal(rows[0].stop.final.status, 'Stop requested.');
  assert.equal(rows[1].final.status, 'The lab did not start (exit 1).');
  assert.equal(rows[4].final.status, 'Your work did not pass the check (stand-in failure).');
});

test('lab probe rejects wrong rendered status even when all requests succeed', { timeout: 5000 }, async t => {
  const { page, standIns } = await labDocument(t);
  const evaluate = page.evaluate;
  page.evaluate = async expression => {
    const value = await evaluate(expression);
    if (value && value.status === 'Starting the lab.') value.status = 'Wrong status';
    return value;
  };
  const { checkLab } = await import('../bin/lib/render-probe.mjs');
  assert.equal((await checkLab(page, standIns)).passed, false);
});

test('lab preview exposes verification from the manifest before widget initialization', async t => {
  const sections = [{ dataset: { lab: 'checked' } }, { dataset: { lab: 'unchecked' } }];
  const previous = { document: globalThis.document, MutationObserver: globalThis.MutationObserver };
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value) globalThis[key] = value; else delete globalThis[key]; } });
  globalThis.document = { querySelectorAll: () => sections };
  globalThis.MutationObserver = function () { return { observe() {} }; };
  const { installLabPreview } = await import('../bin/lib/render-probe.mjs');
  installLabPreview(['checked']);
  assert.deepEqual(sections.map(section => section.dataset), [{ lab: 'checked', labLive: '', labVerify: '' }, { lab: 'unchecked', labLive: '' }]);
});

test('render record tracks the selected lab manifest and becomes stale when verification changes', t => {
  const ws = fixture(t), page = join(ws, 'drafts/0001-factor.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('</body>', '<section data-block="lab" data-lab="demo"></section></body>'));
  mkdirSync(join(ws, 'labs'));
  writeFileSync(join(ws, 'labs/run.sh'), '#!/bin/sh\nexit 0\n');
  const command = { script: 'labs/run.sh', sha256: '0'.repeat(64) };
  const manifest = { version: 1, labs: { demo: { cost: 'none', timeout: 60, up: command, down: command } } };
  const manifestPath = join(ws, 'labs/labs.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  const snapshot = designSnapshot(ws, '1');
  writeFileSync(join(ws, 'evidence/0001/rendering.json'), JSON.stringify({ version: 2, engine: 'playwright-chromium', inputs: snapshot.renderInputs, observations: names.map(id => ({ id, status: 'observed', action: 'Synthetic action', seen: 'Synthetic observation', passed: true })), artifacts: [] }));
  assert.equal(designSnapshot(ws, '1').rendering, true);
  manifest.labs.demo.verify = command;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.equal(designSnapshot(ws, '1').rendering, false);
});
