import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, readFileSync, readdirSync, lstatSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import * as render from '../bin/lib/teach-render.ts';
import { designSnapshot } from '../bin/lib/design-inputs.ts';

export function fixture(t) {
  const ws = mkdtempSync(join(tmpdir(), 'teach-render-test-'));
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
const names = ['questions', 'skip', 'keyboard', 'copy', 'map', 'reload', 'narrow', 'contrast-light', 'contrast-dark', 'contrast-os-dark', 'animation', 'print', 'replay'];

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
  });
  const observations = await render.runRenderChecks(driver);
  assert.deepEqual(called, names.flatMap(name => name === 'animation' ? ['animation', 'animation', 'animation'] : [name]));
  assert.deepEqual(phases, ['networkidle', 'reload', 360, 1200, { media: 'screen', colorScheme: 'light' }, 1200, { media: 'screen', colorScheme: 'light' }, 1200, { media: 'screen', colorScheme: 'dark' }, { media: 'screen', colorScheme: 'light' }, { media: 'screen', colorScheme: 'light' }, { media: 'screen', colorScheme: 'dark' }, { media: 'print' }, { media: 'screen' }]);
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
  const record = { version: 1, engine: 'playwright-chromium', inputs: Object.fromEntries(['drafts/0001-factor.html', 'assets/teach-2/lesson.css', 'assets/teach-2/quiz.js', 'assets/teach-2/bundle.json'].map(name => [name, createHash('sha256').update(readFileSync(join(ws, name))).digest('hex')])), observations: names.map(id => ({ id, status: 'observed', action: 'Synthetic fixture action', seen: 'Synthetic fixture observation', passed: true })), artifacts: [] };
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
  });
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
