// Author-installed Playwright is loaded only for this command (owner decision D13).
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { designFile, designSnapshot, RENDER_CHECKS, RENDER_VERSION } from './design-inputs.ts';
import { createServer } from './teach-server.ts';
import { sha256Hex } from './hash.ts';
import { isRecord, parseJson } from './unknowns.ts';

const PLUGIN_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HTTP_ERROR = 400, JSON_INDENT = 2;
const SAVE_QUIET = 500, SAVE_TIMEOUT = 15000;
const WIDTH = 1200, HEIGHT = 900, NARROW = 360, TIMEOUT = 10000;
export const PLAYWRIGHT_INSTALL = 'Install the author tool with npm install playwright and npx playwright install chromium. Set RESEARCH_VAULT_PLAYWRIGHT to the folder holding that installation.';
type Observation = { id?: string; status: string; action: string; seen: string; passed?: boolean };
type Driver = { check: (name: string) => Promise<unknown> };
type Locator = { count: () => Promise<number>; nth: (index: number) => { press: (key: string) => Promise<void> } };
type Page = {
  addInitScript: (expression: string) => Promise<void>;
  evaluate: (expression: string) => Promise<unknown>;
  locator: (selector: string) => Locator;
  emulateMedia: (options: { media?: string; colorScheme?: string }) => Promise<void>;
  setViewportSize: (size: { width: number; height: number }) => Promise<void>;
  waitForLoadState: (state: string) => Promise<void>;
  reload: (options: { waitUntil: string }) => Promise<unknown>;
  goto: (url: string, options: { waitUntil: string }) => Promise<unknown>;
  setDefaultTimeout: (milliseconds: number) => void;
};
type Response = { url: () => string; status: () => number };
type Route = { request: () => { url: () => string; method: () => string; postData: () => string | null }; fulfill: (reply: { contentType: string; body: string }) => Promise<void>; abort: () => Promise<void>; continue: () => Promise<void> };
type Request = { url: () => string };
type RequestEvents = {
  on: (event: 'request' | 'requestfinished' | 'requestfailed', handler: (request: Request) => void) => void;
};
type Context = RequestEvents & {
  newPage: () => Promise<Page>;
  route: (pattern: string, handler: (route: Route) => Promise<void>) => Promise<void>;
  on: (event: 'response', handler: (response: Response) => void) => void;
};
type Browser = { newContext: (options: { permissions: string[]; serviceWorkers: string }) => Promise<Context>; close: () => Promise<void> };
type Playwright = { chromium: { launch: (options: { headless: boolean }) => Promise<Browser> } };

export async function loadPlaywright(ws: string, env: NodeJS.ProcessEnv = process.env, importer: (base: string) => Promise<unknown> = async base => {
  const name = createRequire(join(resolve(base), 'package.json')).resolve('playwright');
  return import(pathToFileURL(name).href);
}): Promise<Playwright> {
  for (const base of [env.RESEARCH_VAULT_PLAYWRIGHT, ws, PLUGIN_ROOT]) {
    if (!base) continue;
    try {
      // Playwright is a CommonJS package: an import gives its exports under `default`.
      const imported = await importer(base);
      const loaded = isRecord(imported) && isRecord(imported.default) ? imported.default : imported;
      if (isRecord(loaded) && isRecord(loaded.chromium) && typeof loaded.chromium.launch === 'function') {
        const launch = method(loaded.chromium, 'launch');
        return { chromium: { launch: async options => {
          const browser: unknown = await launch(options);
          if (!isRecord(browser) || typeof browser.newContext !== 'function' || typeof browser.close !== 'function') throw new Error(PLAYWRIGHT_INSTALL);
          // The boundary is checked structurally; browser calls remain confined to this command.
          return browserBoundary(browser);
        } } };
      }
    } catch { /* Try the next author-tool location. */ }
  }
  throw new Error(PLAYWRIGHT_INSTALL);
}

// Validate the outside package once through its public callable surface.
function browserBoundary(browser: Record<string, unknown>): Browser {
  const newContext = browser.newContext, close = browser.close;
  if (typeof newContext !== 'function' || typeof close !== 'function') throw new Error(PLAYWRIGHT_INSTALL);
  return {
    close: async () => { await close.call(browser); },
    newContext: async options => {
      const context: unknown = await newContext.call(browser, options);
      if (!isRecord(context)) throw new Error('invalid browser context');
      return contextBoundary(context);
    },
  };
}
function method(object: Record<string, unknown>, name: string) {
  const value = object[name];
  if (typeof value !== 'function') throw new Error('invalid browser interface');
  return async (...args: unknown[]): Promise<unknown> => value.apply(object, args);
}
function contextBoundary(context: Record<string, unknown>): Context {
  return {
    newPage: async () => {
      const page = await method(context, 'newPage')();
      if (!isRecord(page)) throw new Error('invalid browser page');
      const call = (name: string, ...args: unknown[]) => method(page, name)(...args);
      return {
        addInitScript: async expression => { await call('addInitScript', expression); },
        evaluate: expression => call('evaluate', expression),
        goto: (url, options) => call('goto', url, options),
        waitForLoadState: async state => { await call('waitForLoadState', state); },
        reload: options => call('reload', options),
        emulateMedia: async options => { await call('emulateMedia', options); },
        setViewportSize: async size => { await call('setViewportSize', size); },
        setDefaultTimeout: milliseconds => { void call('setDefaultTimeout', milliseconds); },
        locator: selector => ({
          count: async () => {
            const locator = await call('locator', selector);
            if (!isRecord(locator)) throw new Error('invalid locator');
            const count = await method(locator, 'count')();
            if (typeof count !== 'number') throw new Error('invalid count');
            return count;
          },
          nth: index => ({ press: async key => {
            const locator = await call('locator', selector);
            if (!isRecord(locator)) throw new Error('invalid locator');
            const item = await method(locator, 'nth')(index);
            if (!isRecord(item)) throw new Error('invalid locator');
            await method(item, 'press')(key);
          } }),
        }),
      };
    },
    route: async (pattern, handler) => { await method(context, 'route')(pattern, handler); },
    on: (event, handler) => { void method(context, 'on')(event, handler); },
  };
}

export async function runRenderChecks(driver: Driver): Promise<Observation[]> {
  const observations: Observation[] = [];
  for (const id of RENDER_CHECKS) {
    try {
      const row = await driver.check(id);
      if (!isRecord(row) || !['observed', 'not applicable'].includes(String(row.status)) || typeof row.action !== 'string' || !row.action || typeof row.seen !== 'string' || !row.seen || row.status === 'observed' && typeof row.passed !== 'boolean') throw new Error('invalid observation');
      observations.push({ id, status: String(row.status), action: row.action, seen: row.seen, ...(typeof row.passed === 'boolean' ? { passed: row.passed } : {}) });
    } catch {
      observations.push({ id, status: 'unrun', action: `Attempt ${id}`, seen: 'The browser check could not finish; no result claimed.', passed: false });
    }
  }
  return observations;
}

// A load-state milestone can already have fired while the page still queues saves.
// Track from before navigation, including requests that predate the reload check.
function lessonStateQuiet(context: RequestEvents) {
  const pending = new Set<Request>();
  let changed = () => {};
  context.on('request', request => {
    if (new URL(request.url()).pathname !== '/lesson-state') return;
    pending.add(request);
    changed();
  });
  const finished = (request: Request) => { if (pending.delete(request)) changed(); };
  context.on('requestfinished', finished);
  context.on('requestfailed', finished);
  return () => new Promise<boolean>(resolve => {
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const finish = (settled: boolean) => {
      clearTimeout(quiet);
      clearTimeout(deadline);
      changed = () => {};
      resolve(settled);
    };
    const deadline = setTimeout(() => finish(false), SAVE_TIMEOUT);
    changed = () => {
      clearTimeout(quiet);
      if (pending.size === 0) quiet = setTimeout(() => finish(true), SAVE_QUIET);
    };
    changed();
  });
}

// Replies are held until the probe has inspected pending status and controls. No lab
// request is continued to the lesson server, including unexpected actions/methods.
export function labStandIns() {
  type Pending = { sent: { path: string; method: string; body: string | null }; reply: (body: string) => Promise<void> };
  const pending: Pending[] = [];
  return {
    route: async (route: Route) => {
      const request = route.request();
      await new Promise<void>(resolve => {
        pending.push({ sent: { path: new URL(request.url()).pathname, method: request.method(), body: request.postData() },
          reply: async body => { try { await route.fulfill({ contentType: 'text/plain', body }); } finally { resolve(); } } });
      });
    },
    take: async () => {
      const deadline = Date.now() + TIMEOUT, poll = 10;
      while (!pending.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, poll));
      const request = pending.shift();
      if (!request) throw new Error('lab control sent no request');
      return request;
    },
  };
}

export async function browserDriver(page: Page, context: RequestEvents, labs?: ReturnType<typeof labStandIns>): Promise<Driver> {
  const waitForSaves = lessonStateQuiet(context);
  const module: unknown = await import(new URL('./render-probe.mjs', import.meta.url).href);
  if (!isRecord(module) || typeof module.browserProbe !== 'function') throw new Error('missing browser probe');
  const source = module.browserProbe.toString();
  const probe = (name: string) => page.evaluate(`(${source})(${JSON.stringify(name)})`);
  const theme = async (mode: string) => {
    await page.emulateMedia({ media: 'screen', colorScheme: mode === 'os-dark' ? 'dark' : 'light' });
    await page.evaluate(mode === 'os-dark' ? 'document.documentElement.removeAttribute("data-theme")' : `document.documentElement.setAttribute('data-theme', '${mode === 'dark' ? 'dark' : 'light'}')`);
  };
  return { check: async name => {
    if (name === 'lab' && labs) {
      if (typeof module.checkLab !== 'function') throw new Error('missing lab probe');
      return method(module, 'checkLab')(page, labs);
    }
    if (name === 'keyboard') {
      const marks = page.locator('input[data-completed]');
      const count = await marks.count();
      for (let i = 0; i < count; i++) await marks.nth(i).press('Space');
    }
    if (name === 'reload') {
      if (!await waitForSaves()) return { status: 'observed', action: 'Wait for saves before comparing reloaded state', seen: 'Lesson-state saves were still running after 15 seconds; reload was not attempted.', passed: false };
      const before = await probe('before-reload');
      await page.reload({ waitUntil: 'networkidle' });
      await page.evaluate(`globalThis.renderBefore = ${JSON.stringify(before)}`);
    }
    if (name === 'narrow') await page.setViewportSize({ width: NARROW, height: HEIGHT });
    if (name.startsWith('contrast-')) {
      await page.setViewportSize({ width: WIDTH, height: HEIGHT });
      await theme(name.slice('contrast-'.length));
    }
    if (name === 'animation') {
      const rows = [];
      for (const mode of ['light', 'dark', 'os-dark']) {
        await theme(mode);
        rows.push({ mode, observation: await probe(name) });
      }
      if (rows.every(row => isRecord(row.observation) && row.observation.status === 'not applicable')) return { status: 'not applicable', action: 'Inspect key-point animations in each theme', seen: 'No key-point marks in any theme.' };
      return { status: 'observed', action: 'Inspect key-point animations in light, explicit dark and OS-dark themes', seen: JSON.stringify(rows), passed: rows.every(row => isRecord(row.observation) && row.observation.passed === true) };
    }
    if (name === 'print') await page.emulateMedia({ media: 'print' });
    if (name === 'replay') await page.emulateMedia({ media: 'screen' });
    return probe(name);
  } };
}

export async function renderLesson(ws: string, selector: string, options: { load?: () => Promise<Playwright> } = {}) {
  const snapshot = designSnapshot(ws, selector);
  let browser: Browser;
  try { browser = await (await (options.load?.() ?? loadPlaywright(ws))).chromium.launch({ headless: true }); }
  catch { throw new Error(PLAYWRIGHT_INSTALL); }
  let scratch: string | undefined;
  let server: ReturnType<typeof createServer>['server'] | undefined;
  try {
    scratch = mkdtempSync(join(tmpdir(), 'teach-render-'));
    const servedNames = new Map<string, string>();
    for (const [name, bytes] of snapshot.renderFiles) {
      const servedName = snapshot.page.startsWith('drafts/') ? name.replace(/^drafts\//, 'lessons/') : name;
      if (servedNames.has(servedName)) throw new Error('ambiguous rendering asset location');
      servedNames.set(servedName, name);
      mkdirSync(dirname(join(scratch, servedName)), { recursive: true });
      writeFileSync(join(scratch, servedName), bytes);
    }
    const servedPage = snapshot.page.replace(/^drafts\//, 'lessons/');
    // No original state is copied. The same server persists interactions only in scratch.
    server = createServer(scratch, { labs: false, terminal: false }).server;
    const listener = server;
    await new Promise<void>((ok, fail) => { listener.once('error', fail); listener.listen(0, '127.0.0.1', ok); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('cannot open rendering server');
    const origin = `http://127.0.0.1:${address.port}`;
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], serviceWorkers: 'block' });
    const loaded = new Set<string>();
    let unresolved = false;
    const labs = labStandIns();
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) { unresolved = true; await route.abort(); } else if (url.pathname.startsWith('/lab/')) await labs.route(route);
      else await route.continue();
    });
    context.on('response', response => {
      try {
        const url = new URL(response.url());
        if (url.pathname.startsWith('/lab/')) return;
        const decoded = decodeURIComponent(url.pathname.slice(1));
        const name = servedNames.get(decoded) ?? decoded;
        if (['lesson-state', 'lessons.json', 'progress.json'].includes(name)) return;
        // Chromium can ask for an unauthored favicon. It is not a page dependency.
        if (name === 'favicon.ico' && !Object.hasOwn(snapshot.renderInputs, name)) return;
        if (response.status() >= HTTP_ERROR) unresolved = true;
        loaded.add(name);
      } catch { unresolved = true; }
    });
    const page = await context.newPage();
    page.setDefaultTimeout(TIMEOUT);
    await page.setViewportSize({ width: WIDTH, height: HEIGHT });
    const probeModule: unknown = await import(new URL('./render-probe.mjs', import.meta.url).href);
    if (!isRecord(probeModule) || typeof probeModule.installReplayObserver !== 'function') throw new Error('missing replay observer');
    await page.addInitScript(`(${probeModule.installReplayObserver.toString()})()`);
    if (typeof probeModule.installLabPreview !== 'function') throw new Error('missing lab preview');
    const manifest = parseJson(snapshot.renderFiles.get('labs/labs.json')?.toString('utf8') ?? '{}');
    const verified = isRecord(manifest) && isRecord(manifest.labs) ? Object.entries(manifest.labs).filter(([, lab]) => isRecord(lab) && lab.verify).map(([id]) => id) : [];
    await page.addInitScript(`(${probeModule.installLabPreview.toString()})(${JSON.stringify(verified)})`);
    const driver = await browserDriver(page, context, labs);
    await page.goto(`${origin}/${servedPage}`, { waitUntil: 'networkidle' });
    const observations = await runRenderChecks(driver);
    await page.waitForLoadState('networkidle');
    if (unresolved) throw new Error('rendering assets could not be loaded');
    const inputs = { ...snapshot.renderInputs };
    for (const name of loaded) {
      const bytes = designFile(ws, name);
      if (!bytes) throw new Error('missing loaded asset');
      inputs[name] = sha256Hex(bytes);
    }
    const current = designSnapshot(ws, selector);
    if (current.repairHash !== snapshot.repairHash) throw new Error('rendering inputs changed');
    const record = { version: RENDER_VERSION, engine: 'playwright-chromium', state: 'Fresh scratch workspace; course learner state is neither read nor changed.', inputs, observations, artifacts: [] };
    const target = snapshot.renderingName;
    designFile(ws, target, true);
    const temporary = `${target}.tmp`;
    designFile(ws, temporary, true);
    mkdirSync(dirname(join(ws, target)), { recursive: true });
    writeFileSync(join(ws, temporary), JSON.stringify(record, null, JSON_INDENT) + '\n', { flag: 'wx' });
    try { renameSync(join(ws, temporary), join(ws, target)); }
    finally { rmSync(join(ws, temporary), { force: true }); }
    return { file: target, passed: observations.every(row => row.status === 'not applicable' || row.passed === true) };
  } finally {
    try { await browser.close(); }
    finally {
      if (server?.listening) { server.closeAllConnections(); await new Promise<void>(ok => server?.close(() => ok())); }
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  }
}
