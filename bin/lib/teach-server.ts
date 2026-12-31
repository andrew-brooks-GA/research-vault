// research-teach HTTP server: the pages of a course of short lessons, their assets and the glossary.

import { resolve } from 'node:path';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { serveFile } from './serve-file.ts';
import { HTTP } from './http-status.ts';
import { serveShort } from './short-checks.ts';
import { serveCourse, TERMS_FILE } from './short-course.ts';
import { hasShortCoursePage, SHORT_COURSE_PAGE, SHORT_DIR } from './short-lesson.ts';

const SHORT_URL = `/${SHORT_DIR}/`;

function send(req: IncomingMessage, res: ServerResponse, status: number, body: string | Buffer = '', type: string = 'text/plain; charset=utf-8', close: boolean = false) {
  if (close) {
    res.setHeader('Connection', 'close');
    res.on('finish', () => req.destroy()); // the body is never read, so drop the connection
  }
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' });
  res.end(body); // HEAD: node:http drops the body itself
}

function serverPort(server: Server) {
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('serverPort: expected a TCP listener address');
  return address.port;
}

// `teach serve`: Host before anything, then the method. No request writes or runs anything.
export function createServer(workspaceDir: string, { vaultPath }: { vaultPath?: string | undefined } = {}): Server {
  const ws = resolve(workspaceDir);
  const answer = (req: IncomingMessage, res: ServerResponse) => {
    const isBodyless = req.method === 'GET' || req.method === 'HEAD';
    if (req.headers.host !== `127.0.0.1:${serverPort(server)}`) return send(req, res, HTTP.forbidden, 'forbidden\n', undefined, !isBodyless);
    if (!isBodyless) return send(req, res, HTTP.methodNotAllowed, 'method not allowed\n', undefined, true);
    const url = req.url;
    if (url === undefined) throw new Error('createServer: expected the HTTP request URL');
    const queryStart = url.indexOf('?');
    const path = queryStart === -1 ? url : url.slice(0, queryStart);
    // A redirect, and not the page itself: its links and the browser's record of done lessons go by the folder it is in.
    if (path === '/') {
      if (!hasShortCoursePage(ws)) return send(req, res, HTTP.notFound, 'no course page; run teach course <workspace>\n');
      res.setHeader('Location', SHORT_URL + SHORT_COURSE_PAGE);
      return send(req, res, HTTP.seeOther);
    }
    // Regenerate the course on request. A lesson page is sent as it was checked.
    if (path.startsWith(SHORT_URL)) {
      const name = path.slice(SHORT_URL.length);
      const page = (name === SHORT_COURSE_PAGE || name === TERMS_FILE ? serveCourse(ws, name, vaultPath) : null) ?? serveShort(ws, name, vaultPath);
      return send(req, res, page.status, page.body, page.type);
    }
    const served = serveFile(ws, path);
    if (served.status !== HTTP.ok) return send(req, res, served.status, served.status === HTTP.badRequest ? 'bad request\n' : 'not found\n');
    if (served.type === undefined) throw new Error('createServer: expected the type of a served file');
    send(req, res, HTTP.ok, served.body, served.type);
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
  // Node dispatches CONNECT separately from ordinary HTTP requests.
  server.on('connect', (req, socket) => {
    if (!(socket instanceof Socket)) { socket.destroy(); return; }
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    answer(req, res);
  });
  return server;
}
