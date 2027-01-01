import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkReplyDirectory, partPromptCodes, partReplyName, readReplyText } from './gate-parts.ts';
import { REPLY_MAX_BYTES, replyRoundCode } from './gate-reply.ts';
import { ROUND_CODE_DIGITS } from './gate-round.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';

const TRANSCRIPT_MAX_BYTES = 33_554_432;
const ROUND_CODE_PATTERN = `r-[0-9a-f]{${ROUND_CODE_DIGITS}}`;
const ROUND_CODE = new RegExp(`^${ROUND_CODE_PATTERN}$`);
const HAND_BACK_PAIR = 2;
const UNDELIVERED = 'the transcript does not end in a delivered hand-back';
const UNREADABLE_ROUND = 'the reply has no readable round code; ask the reviewer for a corrected copy';

function blocks(row: Record<string, unknown> | undefined): unknown[] {
  const message = row?.message;
  return isRecord(message) && Array.isArray(message.content) ? message.content : [];
}

function deliveredMessage(transcript: string): string {
  let previous, last;
  const toolUses = new Map<string, number>();
  for (let start = 0; start < transcript.length;) {
    const newline = transcript.indexOf('\n', start);
    const end = newline === -1 ? transcript.length : newline;
    let row;
    try { row = parseJson(transcript.slice(start, end)); }
    catch { throw new Error('the transcript must contain one JSON object per line'); }
    if (!isRecord(row)) throw new Error('the transcript must contain one JSON object per line');
    start = end + 1;
    if (row.type !== 'assistant' && row.type !== 'user') continue;
    previous = last;
    last = row;
    for (const block of blocks(row)) {
      if (!isRecord(block)) continue;
      const id = block.type === 'tool_use' ? block.id : block.type === 'tool_result' ? block.tool_use_id : undefined;
      if (typeof id === 'string') toolUses.set(id, (toolUses.get(id) ?? 0) + 1);
    }
  }

  const [call, ...otherCalls] = blocks(previous);
  const [result, ...otherResults] = blocks(last);
  if (previous?.type !== 'assistant' || last?.type !== 'user' || otherCalls.length || otherResults.length ||
      !isRecord(call) || call.type !== 'tool_use' || call.name !== 'SubagentHandback' ||
      !isRecord(call.input) || typeof call.input.message !== 'string' ||
      typeof call.id !== 'string' || !call.id || !isRecord(result) ||
      result.type !== 'tool_result' || result.tool_use_id !== call.id ||
      toolUses.get(call.id) !== HAND_BACK_PAIR || (result.is_error !== undefined && result.is_error !== false) ||
      !Array.isArray(result.content) || result.content.length !== 1) throw new Error(UNDELIVERED);
  const receipt: unknown = result.content[0];
  if (!isRecord(receipt) || receipt.type !== 'text' || typeof receipt.text !== 'string') throw new Error(UNDELIVERED);
  let delivery;
  try { delivery = parseJson(receipt.text); }
  catch { throw new Error(UNDELIVERED); }
  if (!isRecord(delivery) || delivery.success !== true) throw new Error(UNDELIVERED);
  return call.input.message;
}

export function replyDestination(folder: string, code: string): string {
  const matches = [...partPromptCodes(folder)].filter(([, candidate]) => candidate === code).map(([number]) => number);
  const [number] = matches;
  if (number === undefined || matches.length !== 1) {
    throw new Error(`expected exactly one part prompt for ${code} in ${folder}`);
  }
  return join(folder, partReplyName(number));
}

type Destination = { out: string } | { replies: string };

export function saveTranscriptReply(path: string, destination: Destination) {
  checkReplyDirectory(dirname(path));
  const message = deliveredMessage(readReplyText(path, TRANSCRIPT_MAX_BYTES));
  if (!message.isWellFormed()) throw new Error('the reply cannot be written as UTF-8');
  const size = Buffer.byteLength(message);
  if (size > REPLY_MAX_BYTES) throw new Error(`the reply exceeds ${REPLY_MAX_BYTES} bytes`);
  let code;
  try { code = replyRoundCode(message); }
  catch { throw new Error(UNREADABLE_ROUND); }
  if (typeof code !== 'string' || !ROUND_CODE.test(code)) throw new Error(UNREADABLE_ROUND);
  const output = 'out' in destination ? destination.out : replyDestination(destination.replies, code);
  checkReplyDirectory(dirname(output));
  try { writeFileSync(output, message, { flag: 'wx' }); }
  catch (error) {
    if (errorCode(error) === 'EEXIST') throw new Error(`${output} exists; rename the unusable reply first`);
    throw error;
  }
  return { path: output, size };
}
