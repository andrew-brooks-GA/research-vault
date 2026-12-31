import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { EXIT_OK } from './exit-codes.ts';
import { isRecord, parseJson } from './unknowns.ts';

const LINE_BYTES_MAX = 1048576;
const LINE_FEED = 0x0a;
const ID_LENGTH_MAX = 128;
const DEFAULT_PROTOCOL = '2025-06-18';
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export type McpToolResult = { content: [{ type: 'text'; text: string }]; isError?: true };
export type McpServer<Options> = {
  name: string;
  tools: readonly { name: string; description?: string; inputSchema: object }[];
  callTool: (name: unknown, args: unknown, options: Options) => McpToolResult | Promise<McpToolResult>;
  // The returned callback runs once, after encoding or on failure.
  beginToolCall?: (params: Record<string, unknown>, options: Options) => ((accepted: boolean) => void) | undefined;
};

async function answerMcpMessage<Options, Result>(message: unknown, server: McpServer<Options>, options: Options, encode: (answer: unknown) => Result): Promise<Result | undefined> {
  let id: string | number | undefined;
  try {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return;
    const { id: candidate, method } = message;
    if (!Object.hasOwn(message, 'id') || !(typeof candidate === 'string' && [...candidate].length <= ID_LENGTH_MAX
        || typeof candidate === 'number' && Number.isFinite(candidate))) return;
    id = candidate;
    const params = isRecord(message.params) ? message.params : {};
    let result: unknown;
    switch (method) {
      case 'notifications/initialized': return;
      case 'tools/call': {
        const finishToolCall = server.beginToolCall?.(params, options);
        let acceptedCall = false;
        try {
          const call = await server.callTool(params.name, params.arguments, options);
          const answer = encode({ jsonrpc: '2.0', id, result: call });
          acceptedCall = !call.isError;
          return answer;
        } finally {
          finishToolCall?.(acceptedCall);
        }
      }
      case 'tools/list': result = { tools: server.tools }; break;
      case 'ping': result = {}; break;
      case 'initialize': {
        const pkg = parseJson(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
        result = {
          protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: server.name, version: isRecord(pkg) && typeof pkg.version === 'string' ? pkg.version : undefined },
        };
        break;
      }
      default: return encode({ jsonrpc: '2.0', id, error: { code: METHOD_NOT_FOUND, message: 'Method not found' } });
    }
    return encode({ jsonrpc: '2.0', id, result });
  } catch {
    if (id === undefined) return;
    try { return encode({ jsonrpc: '2.0', id, error: { code: INTERNAL_ERROR, message: 'internal error' } }); }
    catch { return undefined; }
  }
}

export async function handleMcpMessage<Options>(message: unknown, server: McpServer<Options>, options: Options): Promise<unknown> {
  return answerMcpMessage(message, server, options, answer => answer);
}

export async function handleMcpLine<Options>(line: string, server: McpServer<Options>, options: Options): Promise<string | undefined> {
  let message: unknown;
  try { message = parseJson(line); } catch { return; }
  return answerMcpMessage(message, server, options, JSON.stringify);
}

export async function* mcpLines(chunks: AsyncIterable<Buffer>, observeRetainedBytes?: (bytes: number) => void): AsyncGenerator<string> {
  const line = Buffer.alloc(LINE_BYTES_MAX);
  let size = 0;
  let dropping = false;
  // Let tests inspect the retained line bytes before each pull from the source.
  observeRetainedBytes?.(size);
  for await (const chunk of chunks) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(LINE_FEED, start);
      const stop = end === -1 ? chunk.length : end;
      const length = stop - start;
      if (!dropping && size + length <= line.length) {
        chunk.copy(line, size, start, stop);
        size += length;
      } else {
        size = 0;
        dropping = true;
      }
      if (end === -1) break;
      if (!dropping) yield line.toString('utf8', 0, size);
      size = 0;
      dropping = false;
      start = end + 1;
    }
    observeRetainedBytes?.(size);
  }
  if (!dropping && size) yield line.toString('utf8', 0, size);
}

async function* stdinChunks(): AsyncGenerator<Buffer> {
  for await (const chunk of process.stdin) {
    if (Buffer.isBuffer(chunk)) yield chunk;
  }
}

export async function runMcpStdio(handleLine: (line: string) => Promise<string | undefined>): Promise<void> {
  process.stdout.once('error', () => process.exit(EXIT_OK));
  process.stderr.on('error', () => {});
  for await (const line of mcpLines(stdinChunks())) {
    const response = await handleLine(line);
    if (response !== undefined && !process.stdout.write(response + '\n')) {
      await once(process.stdout, 'drain');
    }
  }
}
