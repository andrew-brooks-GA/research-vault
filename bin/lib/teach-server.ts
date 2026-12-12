// research-teach HTTP server: workspace pages, attempt recording, labs and the browser terminal.

import { readFileSync, statSync, realpathSync, openSync, closeSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import http from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CONTENT_TYPES, serveFile } from './serve-file.ts';
import { HTTP } from './http-status.ts';
import { LESSON_ID_RE } from './lesson-format.ts';
import { labRunner } from './lab-runner.ts';
import { labCookie, labShell, lessonLab, manifestLab, readLabs, LAB_ACTIONS, LAB_BODY_MAX, LAB_ID_RE } from './labs.ts';
import { readBrand, withBrand } from './brand.ts';
import { shellTerminal } from './terminal.ts';
import { escapeHtml } from './escape.ts';
import { errorCode, isIntegerInRange, isRecord, parseJson } from './unknowns.ts';
import { ATTEMPT_BODY_MAX, lessonFile, writeAttempt, readLessonState, writeLessonState, keysAre, progress } from './teach.ts';
import type { TeachSchema } from './teach.ts';
import { progressHtml, lessonIndex, withDividers, dividerHtml, indexHtml } from './teach-pages.ts';
import { lessonPosition } from './teach-export.ts';
import type { RunnerOptions, ServedBody } from './teach-export.ts';

const LAB_SESSION_BYTES = 32;
const TERMINAL_ROWS_MAX = 500;
const TERMINAL_COLS_MAX = 1000;

type Runner = ReturnType<typeof labRunner>;
type Terminal = ReturnType<typeof shellTerminal>;
type ShellOptions = Parameters<typeof shellTerminal>[1];
type ServeOptions = {
  schema?: TeachSchema | undefined;
  now?: Date | (() => Date) | undefined;
  titles?: NonNullable<Parameters<typeof serveFile>[2]>['titles'];
  labs?: boolean | undefined;
  terminal?: boolean | undefined;
  openToken?: string | undefined;
  env?: ShellOptions['env'];
  log?: RunnerOptions['log'] | undefined;
  limits?: RunnerOptions['limits'];
  shell?: readonly string[] | undefined;
  python?: ShellOptions['python'];
};
type ServeResult = {
  server: Server;
  stopLabs: Runner['stopAll'] | undefined;
  killLabs: Runner['killAll'] | undefined;
  stopShell: Terminal['stopShell'] | undefined;
  killShell: Terminal['killShell'] | undefined;
};

function send(req: IncomingMessage, res: ServerResponse, status: number, body: ServedBody = '', type: string = 'text/plain; charset=utf-8', close: boolean = false) {
  const headers: OutgoingHttpHeaders = { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' };
  if (close) {
    headers.Connection = 'close';
    res.on('finish', () => req.destroy()); // the body is never read, so drop the connection
  }
  res.writeHead(status, headers);
  res.end(body);
}

// The body as text once it has all arrived; past `max` bytes, counted as they arrive, 403 and the connection dropped.
function readBody(req: IncomingMessage, res: ServerResponse, max: number, done: (text: string) => void) {
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > max) {
      req.removeAllListeners('data').removeAllListeners('end').pause();
      return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, true);
    }
    chunks.push(chunk);
  });
  req.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
}

function realWorkspaceLocation(workspaceDir: string) {
  try { return realpathSync.native(workspaceDir); } catch { return null; }
}

function postAttempt(req: IncomingMessage, res: ServerResponse, workspaceDir: string, workspaceRoot: string | null, origin: string, schema: TeachSchema | undefined, now: () => Date) {
  const type = req.headers['content-type'];
  const length = req.headers['content-length'];
  if (req.headers.origin !== origin || !/^application\/json(;\s*charset=utf-8)?$/i.test(String(type ?? '')) ||
      (length !== undefined && !(Number(length) <= ATTEMPT_BODY_MAX))) {
    return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, true);
  }
  readBody(req, res, ATTEMPT_BODY_MAX, (text) => {
    let body;
    try { body = parseJson(text); } catch { return send(req, res, HTTP.badRequest, 'malformed JSON\n'); }
    if (!isRecord(body) || typeof body.lesson !== 'string' || (!Array.isArray(body.answers) && !isRecord(body.answers))) {
      return send(req, res, HTTP.badRequest, 'body must be {"lesson": "<id>", "answers": [integers]}\n');
    }
    try {
      const at = now();
      if (!workspaceRoot || realWorkspaceLocation(workspaceDir) !== workspaceRoot) {
        return send(req, res, HTTP.internalServerError, '.: workspace location changed or cannot be resolved\n');
      }
      if (schema === undefined) throw new Error('postAttempt: expected a teach schema');
      const { id, score, total, wrong } = writeAttempt(workspaceDir, { lesson: body.lesson, answers: body.answers, now: at }, schema);
      send(req, res, HTTP.ok, JSON.stringify({ id, score, total, wrong }), 'application/json');
    } catch (caught) {
      // A malformed quiz or a failed write is the server's problem; nothing was written on a 400.
      const code = errorCode(caught);
      const clientError = code === 'INVALID_LESSON_ID' || code === 'LESSON_NOT_FOUND' || code === 'INVALID_ANSWERS';
      // A system error's text holds an absolute path: only the plugin's own messages go to the page.
      const systemError = isRecord(caught) && typeof caught.syscall === 'string';
      const message = isRecord(caught) && !systemError ? caught.message : 'attempts/: cannot read lesson or write attempt';
      send(req, res, clientError ? HTTP.badRequest : HTTP.internalServerError, `${message}\n`);
    }
  });
}

// State mutations are synchronous under the shared writer lock: no request can interleave
// its revision check and replacement with another request in this process.
function lessonStateRequest(req: IncomingMessage, res: ServerResponse, ws: string, root: string | null, origin: string, query: string) {
  res.setHeader('Cache-Control', 'no-store');
  const reply = (operation: () => unknown) => {
    try {
      if (!root || realWorkspaceLocation(ws) !== root) throw new Error('workspace location changed');
      send(req, res, HTTP.ok, JSON.stringify(operation()), 'application/json');
    } catch (caught) {
      const code = errorCode(caught);
      if (code === 'STATE_CONFLICT' && isRecord(caught)) return send(req, res, HTTP.conflict, JSON.stringify(caught.state), 'application/json');
      const clientError = code === 'INVALID_STATE' || code === 'INVALID_LESSON_ID' || code === 'LESSON_NOT_FOUND';
      send(req, res, clientError ? HTTP.badRequest : HTTP.internalServerError, clientError ? 'invalid lesson state request\n' : '.teach-state/: cannot read or write lesson state\n');
    }
  };
  if (req.method === 'GET') {
    const lessons = new URLSearchParams(query).getAll('lesson');
    if (lessons.length !== 1 || lessons[0] === undefined) return send(req, res, HTTP.badRequest, 'one lesson is required\n');
    const lesson = lessons[0];
    return reply(() => readLessonState(ws, lesson));
  }
  if (req.method !== 'POST') return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n');
  const length = req.headers['content-length'];
  if (req.headers.origin !== origin || !/^application\/json(;\s*charset=utf-8)?$/i.test(String(req.headers['content-type'] ?? '')) ||
      (length !== undefined && !(Number(length) <= ATTEMPT_BODY_MAX))) return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, true);
  readBody(req, res, ATTEMPT_BODY_MAX, text => {
    let body;
    try { body = parseJson(text); } catch { return send(req, res, HTTP.badRequest, 'malformed JSON\n'); }
    reply(() => writeLessonState(ws, body));
  });
}

// Plan 2026-11-18 browser terminal D3: the largest /term/ POST body, and the refusal without the cookie.
const TERM_BODY_MAX = 65536;
const NO_TERM_COOKIE = 'no terminal cookie; open the address teach serve printed\n';
const TERM_TARGET_HEADER = 'x-terminal-target';
// D5: GET /terminal/<file> sends these files of the plugin's terminal folder, with their types, and nothing else.
const TERMINAL_DIR = fileURLToPath(new URL('../../skills/research-teach/terminal/', import.meta.url));
const TERMINAL_FILES: Record<string, string | undefined> = {
  'terminal.mjs': CONTENT_TYPES['.js'], 'xterm.mjs': CONTENT_TYPES['.js'], 'addon-fit.mjs': CONTENT_TYPES['.js'],
  'terminal.css': CONTENT_TYPES['.css'], 'xterm.css': CONTENT_TYPES['.css'],
  'LICENSE-xterm': 'text/plain; charset=utf-8', 'LICENSE-addon-fit': 'text/plain; charset=utf-8',
};
// D4: the terminal page: the lesson in a frame on the left, the terminal on the right under the workspace folder's name.
const termPage = (ws: string, id: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${id}: terminal</title>
<link rel="stylesheet" href="/terminal/xterm.css">
<link rel="stylesheet" href="/terminal/terminal.css">
<script type="module" src="/terminal/terminal.mjs"></script>
</head><body>
<div class="term-lesson"><iframe src="/lessons/${id}.html" title="Lesson ${id}" data-lesson-pattern="${escapeHtml(LESSON_ID_RE.source)}"></iframe></div>
<section class="term-pane" aria-label="Terminal"><p class="term-folder">${escapeHtml(basename(ws))}</p><div class="term-screen"></div></section>
</body></html>
`;

function terminalLessonFile(ws: string, id: string | undefined): string | null {
  if (!id || !LESSON_ID_RE.test(id)) return null;
  try {
    const file = lessonFile(ws, id);
    return file && statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
  } catch { return null; }
}

export function terminalLessonPage(ws: string, id: string | undefined): string | null {
  const file = terminalLessonFile(ws, id);
  if (!file || id === undefined) return null;
  try {
    closeSync(openSync(file, 'r'));
    return termPage(ws, id);
  } catch { return null; }
}

type TerminalTarget = { kind: 'own' } | { kind: 'lab'; id: string };

function terminalLessonTarget(ws: string, id: string | undefined): TerminalTarget | null {
  const file = terminalLessonFile(ws, id);
  if (!file) return null;
  let block;
  try { block = lessonLab(readFileSync(file, 'utf8')); } catch { return null; }
  if (!block) return { kind: 'own' };
  const labId = block.id ?? '';
  try {
    const lab = manifestLab(readLabs(ws).labs, labId);
    if (lab && !lab.shell) return { kind: 'own' };
  } catch { /* the start check gives the manifest refusal */ }
  return { kind: 'lab', id: labId };
}

// Spec 49 D4: equal strings, compared in constant time once their byte lengths match.
const same = (left: unknown, right: unknown) => {
  const leftBytes = Buffer.from(String(left)), rightBytes = Buffer.from(String(right));
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
};

function serverPort(server: Server) {
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('serverPort: expected a TCP listener address');
  return address.port;
}

// `teach serve` (spec 12 "Serving and recording"). Order matters: Host before anything;
// for POST, Origin, Content-Type and Content-Length before a byte of the body is read.
// Spec 49 D4, under teach serve --labs only (`labs`). `openToken` is the lab address value, 64 hex characters, which the
// caller prints; every GET /labs/open?t=<openToken> for the life of the server sets the lab cookie to one session value, made at
// the first. Under labs every response forbids framing. `env` is the
// environment check 11 reads, the scripts' environment comes from and redaction takes its values from; `log` gets one
// line per lab request that passes check 5; `limits` replaces labs.ts's STOP_GRACE, KILL_WAIT, CHECK_TIMEOUT,
// LAB_OUTPUT_MAX or LAB_QUIET. openToken and the session value are never written to a page, a response body or a log line. Under labs
// the result includes stopLabs (the Stop sequence on every running group) and killLabs (SIGKILL to each) for the
// caller's signal and exit handlers.
// Plan 2026-11-18 browser terminal D1 to D3, under teach serve --terminal only (`terminal`): openToken, the lab address and the
// cookie as under labs; the three /term/ routes select a shell by lesson, with one shell per target. Framing only by
// a page of this server. The result includes stopShell and killShell for every target.
export function createServer(workspaceDir: string, { schema, now = () => new Date(), titles = {}, labs = false, terminal = false, openToken, env = process.env, log = () => {}, limits,
  shell = env.SHELL ? [env.SHELL, '-l'] : ['/bin/bash', '-l'], python = 'python3' }: ServeOptions = {}): ServeResult {
  const ws = resolve(workspaceDir);
  const workspaceRoot = realWorkspaceLocation(ws);
  const clock = typeof now === 'function' ? now : () => now;
  if ((labs || terminal) && !/^[0-9a-f]{64}$/.test(openToken ?? '')) throw new Error('teach serve --labs or --terminal needs a lab address value of 64 hex characters');
  let session: string | null = null;
  const runner = labs ? labRunner(ws, { env, log, limits }) : null;
  const terminals = new Map<string, Terminal>();
  const termForLesson = (query: string) => {
    const lessons = new URLSearchParams(query).getAll('lesson');
    if (lessons.length !== 1) return null;
    const target = terminalLessonTarget(ws, lessons[0]);
    if (!target) return null;
    const name = target.kind === 'own' ? 'own' : `lab:${encodeURIComponent(target.id)}`;
    let term = terminals.get(name);
    if (!term) {
      term = shellTerminal(ws, { shell: target.kind === 'own' ? shell : () => labShell(ws, target.id, env), python, env });
      terminals.set(name, term);
    }
    return { term, name };
  };
  const endShells = (method: 'stopShell' | 'killShell') => () => {
    for (const term of terminals.values()) term[method]();
  };
  const hasCookie = (req: IncomingMessage, port: number) => session !== null && String(req.headers.cookie ?? '').split(';').some((cookiePair) => {
    const i = cookiePair.indexOf('=');
    return i !== -1 && cookiePair.slice(0, i).trim() === labCookie(port) && same(cookiePair.slice(i + 1).trim(), session);
  });
  // A wrong or missing t is 403 and sets no cookie; next is used only when it is /lessons/<lesson id>.html, or under
  // terminal /term/lessons/<lesson id>.html.
  const openLabs = (req: IncomingMessage, res: ServerResponse, port: number) => {
    if (req.method !== 'GET') return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n');
    const url = req.url;
    if (url === undefined) throw new Error('openLabs: expected the HTTP request URL');
    const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
    const ts = query.getAll('t');
    if (ts.length !== 1 || !same(ts[0], openToken)) return send(req, res, HTTP.forbidden, 'forbidden\n');
    session ??= randomBytes(LAB_SESSION_BYTES).toString('hex');
    const next = query.get('next') ?? '';
    const [, termPage, lesson] = /^(\/term)?\/lessons\/([^/]+)\.html$/.exec(next) ?? [];
    res.writeHead(HTTP.seeOther, {
      Location: lesson && LESSON_ID_RE.test(lesson) && (terminal || !termPage) ? next : '/',
      'Set-Cookie': `${labCookie(port)}=${session}; HttpOnly; SameSite=Strict; Path=/`,
      'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
    });
    res.end();
  };
  // Checks 3 and 4 of a lab POST, in order, before a byte of the body is read: true when it was refused.
  const refusePost = (req: IncomingMessage, res: ServerResponse, port: number, max: number, noCookie: string) => {
    const type = req.headers['content-type'];
    const length = req.headers['content-length'];
    if (req.headers.origin !== `http://127.0.0.1:${port}` || !/^application\/json(;\s*charset=utf-8)?$/i.test(String(type ?? '')) ||
        (length !== undefined && !(Number(length) <= max))) {
      send(req, res, HTTP.forbidden, 'forbidden\n', undefined, true);
      return true;
    }
    if (!hasCookie(req, port)) {
      send(req, res, HTTP.forbidden, noCookie, undefined, true);
      return true;
    }
    return false;
  };
  // Checks 3 to 5 of a lab POST (1 and 2 are the caller's); then the runner's checks 6 to 13 and the action.
  const postLab = (runner: Runner, req: IncomingMessage, res: ServerResponse, action: Parameters<Runner['post']>[0], port: number) => {
    if (refusePost(req, res, port, LAB_BODY_MAX, 'no lab cookie; open the lab address teach serve printed\n')) return;
    readBody(req, res, LAB_BODY_MAX, (text) => {
      let body = null;
      try { body = parseJson(text); } catch { /* the 400 below */ }
      if (!keysAre(body, ['lab']) || typeof body.lab !== 'string' || !LAB_ID_RE.test(body.lab)) return send(req, res, HTTP.badRequest, 'body must be {"lab": "<id>"}\n');
      const refused = runner.post(action, body.lab, res);
      if (!refused) return;
      log(`lab ${body.lab} ${action}: ${refused[0]} ${refused[1]}`);
      send(req, res, refused[0], `${refused[1]}\n`);
    });
  };
  // D3: POST /term/input and /term/resize, with the lab POST checks, then their body.
  const postTerm = (req: IncomingMessage, res: ServerResponse, route: unknown, port: number, query: string) => {
    if (refusePost(req, res, port, TERM_BODY_MAX, NO_TERM_COOKIE)) return;
    readBody(req, res, TERM_BODY_MAX, (text) => {
      const target = termForLesson(query);
      if (!target) return send(req, res, HTTP.notFound, 'not found\n');
      const { term, name } = target;
      let body = null;
      try { body = parseJson(text); } catch { /* the 400 below */ }
      if (route === 'input') {
        if (!keysAre(body, ['data']) || typeof body.data !== 'string') return send(req, res, HTTP.badRequest, 'body must be {"data": "<text>"}\n');
        // A command in the page can outlast a manifest edit that changes the lesson's target.
        const expected = req.headers[TERM_TARGET_HEADER];
        if (expected !== undefined && expected !== name) return send(req, res, HTTP.conflict, 'terminal target changed\n');
        const accepted = term.input(body.data);
        if (accepted === 'full') return send(req, res, HTTP.serviceUnavailable, 'terminal input not accepted: the shell is not reading\n');
        return accepted ? send(req, res, HTTP.ok, 'ok\n') : send(req, res, HTTP.conflict, 'terminal not running\n');
      }
      if (!keysAre(body, ['rows', 'cols']) || !isIntegerInRange(body.rows, 1, TERMINAL_ROWS_MAX) || !isIntegerInRange(body.cols, 1, TERMINAL_COLS_MAX)) {
        return send(req, res, HTTP.badRequest, `body must be {"rows": <1 to ${TERMINAL_ROWS_MAX}>, "cols": <1 to ${TERMINAL_COLS_MAX}>}\n`);
      }
      term.resize(body.rows, body.cols);
      send(req, res, HTTP.ok, 'ok\n');
    });
  };
  // requireHostHeader off: a missing Host gets our 403, not node:http's own 400.
  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    const port = serverPort(server);
    const base = `127.0.0.1:${port}`;
    if (terminal) { // plan 2026-11-18 D1: only a page of this server may frame one, for the terminal page
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
    } else if (labs) { // spec 49 D4: no page of a --labs server can be framed, so none can be clicked through a frame
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    }
    const isBodyless = req.method === 'GET' || req.method === 'HEAD';
    if (req.headers.host !== base) return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, !isBodyless);
    const url = req.url;
    if (url === undefined) throw new Error('createServer: expected the HTTP request URL');
    const queryStart = url.indexOf('?');
    const path = queryStart === -1 ? url : url.slice(0, queryStart);
    const query = queryStart === -1 ? '' : url.slice(queryStart + 1);
    if (path === '/lesson-state') return lessonStateRequest(req, res, ws, workspaceRoot, `http://${base}`, query);
    if (req.method === 'POST') {
      if (path === '/attempt') return postAttempt(req, res, ws, workspaceRoot, `http://${base}`, schema, clock);
      const name = /^\/lab\/([a-z]+)$/.exec(path)?.[1];
      const action = LAB_ACTIONS.find((labAction) => labAction === name);
      if (runner && action) return postLab(runner, req, res, action, port);
      const routes: Record<string, unknown> = { '/term/input': 'input', '/term/resize': 'resize' };
      const route = routes[path];
      if (terminal && route) return postTerm(req, res, route, port, query);
      return send(req, res, HTTP.notFound, 'not found\n', undefined, true);
    }
    if (!isBodyless) return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n', undefined, true);
    if ((labs || terminal) && path === '/labs/open') return openLabs(req, res, port);
    if (terminal && path === '/term/stream') {
      if (req.method !== 'GET') return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n');
      if (!hasCookie(req, port)) return send(req, res, HTTP.forbidden, NO_TERM_COOKIE);
      const target = termForLesson(query);
      if (!target) return send(req, res, HTTP.notFound, 'not found\n');
      res.setHeader(TERM_TARGET_HEADER, target.name);
      return target.term.stream(res);
    }
    if (terminal && path.startsWith('/term/lessons/')) {
      if (!hasCookie(req, port)) return send(req, res, HTTP.forbidden, NO_TERM_COOKIE);
      const id = /^\/term\/lessons\/([^/]+)\.html$/.exec(path)?.[1];
      const page = terminalLessonPage(ws, id);
      return page === null ? send(req, res, HTTP.notFound, 'not found\n') : send(req, res, HTTP.ok, page, 'text/html; charset=utf-8');
    }
    // Under --terminal a lesson opened as a page of its own goes to the terminal view. That view frames the lesson, so a
    // request from a frame gets the lesson itself; browsers say which with Sec-Fetch-Dest.
    if (terminal && req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document' && hasCookie(req, port)) {
      const id = /^\/lessons\/([^/]+)\.html$/.exec(path)?.[1];
      if (id !== undefined && terminalLessonPage(ws, id) !== null) {
        res.writeHead(HTTP.seeOther, { Location: `/term/lessons/${id}.html` });
        return res.end();
      }
    }
    if (terminal && path.startsWith('/terminal/')) {
      const name = path.slice('/terminal/'.length);
      return Object.hasOwn(TERMINAL_FILES, name) ? send(req, res, HTTP.ok, readFileSync(join(TERMINAL_DIR, name)), TERMINAL_FILES[name]) : send(req, res, HTTP.notFound, 'not found\n');
    }
    // Spec 50 D4: every HTML reply carries the brand, read on each request; with none, or an invalid one, the page as it is.
    const branded = (html: string) => {
      const { brand } = readBrand(ws);
      return withBrand(html, brand, { position: brand && lessonPosition(lessonIndex(ws), path), year: clock().getFullYear() });
    };
    // Spec 51 D4: with the brand's dividers, /lessons.json's lessons is the reading order, divider pages included.
    const divided = () => { const { brand } = readBrand(ws); return { brand, index: withDividers(lessonIndex(ws), brand) }; };
    if (path === '/') return send(req, res, HTTP.ok, branded(indexHtml(ws, { index: divided().index, progress: progress(ws, { now: clock() }) })), 'text/html; charset=utf-8');
    if (path === '/lessons.json') {
      const { pages, ...index } = divided().index;
      return send(req, res, HTTP.ok, JSON.stringify(pages ? { ...index, lessons: pages } : index), 'application/json');
    }
    if (path === '/progress') return send(req, res, HTTP.ok, branded(progressHtml(progress(ws, { now: clock() }))), 'text/html; charset=utf-8');
    if (path === '/progress.json') return send(req, res, HTTP.ok, JSON.stringify(progress(ws, { now: clock() })), 'application/json');
    const dividerNumber = /^\/dividers\/([1-9]\d*)\.html$/.exec(path)?.[1];
    const brandedIndex = dividerNumber && divided();
    const divider = brandedIndex && dividerHtml(brandedIndex.index, Number(dividerNumber), brandedIndex.brand);
    if (divider) return send(req, res, HTTP.ok, branded(divider), 'text/html; charset=utf-8');
    const served = serveFile(ws, path, { titles, lab: labs ? (hasCookie(req, port) ? 'live' : 'open') : undefined });
    if (served.status !== HTTP.ok) return send(req, res, served.status, served.status === HTTP.badRequest ? 'bad request\n' : 'not found\n');
    if (served.type === undefined) throw new Error('createServer: expected the type of a served file');
    const body = served.body;
    send(req, res, HTTP.ok, served.type.startsWith('text/html') ? branded(body.toString('utf8')) : body, served.type); // HEAD: node:http drops the body itself
  });
  return { server, stopLabs: runner?.stopAll, killLabs: runner?.killAll,
    stopShell: terminal ? endShells('stopShell') : undefined, killShell: terminal ? endShells('killShell') : undefined };
}
