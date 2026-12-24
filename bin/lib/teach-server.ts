// research-teach HTTP server: workspace pages, attempt recording and labs.

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import http from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { serveFile } from './serve-file.ts';
import { HTTP } from './http-status.ts';
import { LESSON_ID_RE } from './lesson-format.ts';
import { labRunner, labCookie, LAB_ACTIONS, LAB_BODY_MAX, LAB_ID_RE } from './labs.ts';
import { readBrand, withBrand } from './brand.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';
import { ATTEMPT_BODY_MAX, writeAttempt, keysAre, progress } from './teach.ts';
import type { TeachSchema } from './teach.ts';
import { progressHtml, lessonIndex, withDividers, dividerHtml, indexHtml } from './teach-pages.ts';
import { lessonPosition } from './teach-export.ts';
import type { RunnerOptions, ServedBody } from './teach-export.ts';
import { serveShort } from './short-checks.ts';
import { isShortCourse } from './short-course.ts';
import { SHORT_COURSE_PAGE, SHORT_DIR } from './short-lesson.ts';

const SHORT_URL = `/${SHORT_DIR}/`;
const LAB_SESSION_BYTES = 32;

type Runner = ReturnType<typeof labRunner>;
type ServeOptions = {
  schema?: TeachSchema | undefined;
  now?: Date | (() => Date) | undefined;
  titles?: NonNullable<Parameters<typeof serveFile>[2]>['titles'];
  vaultPath?: string | undefined;
  labs?: boolean | undefined;
  openToken?: string | undefined;
  env?: RunnerOptions['env'];
  log?: RunnerOptions['log'] | undefined;
  limits?: RunnerOptions['limits'];
};
type ServeResult = {
  server: Server;
  stopLabs: Runner['stopAll'] | undefined;
  killLabs: Runner['killAll'] | undefined;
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
    if (!isRecord(body) || typeof body.lesson !== 'string' || !Array.isArray(body.answers)) {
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
      const message = isRecord(caught) ? caught.message : undefined;
      send(req, res, clientError ? HTTP.badRequest : HTTP.internalServerError, `${message}\n`);
    }
  });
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
export function createServer(workspaceDir: string, { schema, now = () => new Date(), titles = {}, vaultPath, labs = false, openToken, env = process.env, log = () => {}, limits }: ServeOptions = {}): ServeResult {
  const ws = resolve(workspaceDir);
  const workspaceRoot = realWorkspaceLocation(ws);
  const clock = typeof now === 'function' ? now : () => now;
  if (labs && !/^[0-9a-f]{64}$/.test(openToken ?? '')) throw new Error('teach serve --labs needs a lab address value of 64 hex characters');
  let session: string | null = null;
  const runner = labs ? labRunner(ws, { env, log, limits }) : null;
  const hasCookie = (req: IncomingMessage, port: number) => session !== null && String(req.headers.cookie ?? '').split(';').some((cookiePair) => {
    const i = cookiePair.indexOf('=');
    return i !== -1 && cookiePair.slice(0, i).trim() === labCookie(port) && same(cookiePair.slice(i + 1).trim(), session);
  });
  // A wrong or missing t is 403 and sets no cookie; next is used only when it is /lessons/<lesson id>.html.
  const openLabs = (req: IncomingMessage, res: ServerResponse, port: number) => {
    if (req.method !== 'GET') return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n');
    const url = req.url;
    if (url === undefined) throw new Error('openLabs: expected the HTTP request URL');
    const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
    const ts = query.getAll('t');
    if (ts.length !== 1 || !same(ts[0], openToken)) return send(req, res, HTTP.forbidden, 'forbidden\n');
    session ??= randomBytes(LAB_SESSION_BYTES).toString('hex');
    const next = query.get('next') ?? '';
    const lesson = /^\/lessons\/([^/]+)\.html$/.exec(next)?.[1];
    res.writeHead(HTTP.seeOther, {
      Location: lesson && LESSON_ID_RE.test(lesson) ? next : '/',
      'Set-Cookie': `${labCookie(port)}=${session}; HttpOnly; SameSite=Strict; Path=/`,
      'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
    });
    res.end();
  };
  // Checks 3 to 5 of a lab POST (1 and 2 are the caller's), 3 and 4 before a byte of the body is read; then the
  // runner's checks 6 to 13 and the action.
  const postLab = (runner: Runner, req: IncomingMessage, res: ServerResponse, action: Parameters<Runner['post']>[0], port: number) => {
    const type = req.headers['content-type'];
    const length = req.headers['content-length'];
    if (req.headers.origin !== `http://127.0.0.1:${port}` || !/^application\/json(;\s*charset=utf-8)?$/i.test(String(type ?? '')) ||
        (length !== undefined && !(Number(length) <= LAB_BODY_MAX))) {
      return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, true);
    }
    if (!hasCookie(req, port)) return send(req, res, HTTP.forbidden, 'no lab cookie; open the lab address teach serve printed\n', undefined, true);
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
  const answer = (req: IncomingMessage, res: ServerResponse) => {
    const port = serverPort(server);
    const base = `127.0.0.1:${port}`;
    if (labs) { // spec 49 D4: no page of a --labs server can be framed, so none can be clicked through a frame
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    }
    const isBodyless = req.method === 'GET' || req.method === 'HEAD';
    if (req.headers.host !== base) return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, !isBodyless);
    const url = req.url;
    if (url === undefined) throw new Error('createServer: expected the HTTP request URL');
    const queryStart = url.indexOf('?');
    const path = queryStart === -1 ? url : url.slice(0, queryStart);
    if (req.method === 'POST') {
      if (path === '/attempt') return postAttempt(req, res, ws, workspaceRoot, `http://${base}`, schema, clock);
      const name = /^\/lab\/([a-z]+)$/.exec(path)?.[1];
      const action = LAB_ACTIONS.find((labAction) => labAction === name);
      if (runner && action) return postLab(runner, req, res, action, port);
      return send(req, res, HTTP.notFound, 'not found\n', undefined, true);
    }
    if (!isBodyless) return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n', undefined, true);
    if (labs && path === '/labs/open') return openLabs(req, res, port);
    // Spec 50 D4: every HTML reply carries the brand, read on each request; with none, or an invalid one, the page as it is.
    const branded = (html: string) => {
      const { brand } = readBrand(ws);
      return withBrand(html, brand, { position: brand && lessonPosition(lessonIndex(ws), path), year: clock().getFullYear() });
    };
    // Spec 51 D4: with the brand's dividers, /lessons.json's lessons is the reading order, divider pages included.
    const divided = () => { const { brand } = readBrand(ws); return { brand, index: withDividers(lessonIndex(ws), brand) }; };
    // A redirect, and not the page itself: its links and the browser's record of done lessons go by the folder it is in.
    if (path === '/' && isShortCourse(ws)) {
      res.setHeader('Location', SHORT_URL + SHORT_COURSE_PAGE);
      return send(req, res, HTTP.seeOther);
    }
    if (path === '/') return send(req, res, HTTP.ok, branded(indexHtml(ws, { index: divided().index })), 'text/html; charset=utf-8');
    if (path === '/lessons.json') {
      const { pages, ...index } = divided().index;
      return send(req, res, HTTP.ok, JSON.stringify(pages ? { ...index, lessons: pages } : index), 'application/json');
    }
    if (path === '/progress') return send(req, res, HTTP.ok, branded(progressHtml(progress(ws))), 'text/html; charset=utf-8');
    if (path === '/progress.json') return send(req, res, HTTP.ok, JSON.stringify(progress(ws)), 'application/json');
    const dividerNumber = /^\/dividers\/([1-9]\d*)\.html$/.exec(path)?.[1];
    const brandedIndex = dividerNumber && divided();
    const divider = brandedIndex && dividerHtml(brandedIndex.index, Number(dividerNumber), brandedIndex.brand);
    if (divider) return send(req, res, HTTP.ok, branded(divider), 'text/html; charset=utf-8');
    // A short lesson page is sent as it was checked, without the brand or a bar, and only while its checks hold.
    if (path.startsWith(SHORT_URL)) {
      const page = serveShort(ws, path.slice(SHORT_URL.length), vaultPath);
      return send(req, res, page.status, page.body, page.type);
    }
    const served = serveFile(ws, path, { titles, lab: labs ? (hasCookie(req, port) ? 'live' : 'open') : undefined });
    if (served.status !== HTTP.ok) return send(req, res, served.status, served.status === HTTP.badRequest ? 'bad request\n' : 'not found\n');
    if (served.type === undefined) throw new Error('createServer: expected the type of a served file');
    const body = served.body;
    send(req, res, HTTP.ok, served.type.startsWith('text/html') ? branded(body.toString('utf8')) : body, served.type); // HEAD: node:http drops the body itself
  };
  // requireHostHeader off: a missing Host gets our 403, not node:http's own 400.
  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    // What answer throws, for example on a folder that cannot be read, ends one request and not the server. The reply does
    // not hold the error's text, which can name a path.
    try { answer(req, res); } catch {
      if (res.headersSent) res.destroy();
      else send(req, res, HTTP.internalServerError, 'the server could not answer; a file or folder of the workspace may be unreadable\n');
    }
  });
  return { server, stopLabs: runner?.stopAll, killLabs: runner?.killAll };
}
