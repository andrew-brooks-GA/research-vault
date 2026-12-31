import { lstatSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { partReplyName } from './gate-parts.ts';
import { REPLY_MAX_BYTES, readReplyFile, replyRoundCode } from './gate-reply.ts';
import { ROUND_CODE_DIGITS } from './gate-round.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';

const TRANSCRIPT_MAX_BYTES = 33_554_432;
const PART_PROMPT_NAME = /^part-([1-9]\d*)-prompt\.md$/;
const ROUND_CODE_PATTERN = `r-[0-9a-f]{${ROUND_CODE_DIGITS}}`;
const ROUND_CODE = new RegExp(`^${ROUND_CODE_PATTERN}$`);
const PROMPT_ROUND_LINE = new RegExp(`^  "round": "(${ROUND_CODE_PATTERN})",\r?$`, 'gm');
const HAND_BACK_PAIR = 2;
const UNDELIVERED = 'the transcript does not end in a delivered hand-back';
const UNREADABLE_ROUND = 'the reply has no readable round code; ask the reviewer for a corrected copy';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function reportLink(path: string): never {
  const target = resolve(dirname(path), readlinkSync(path));
  throw new Error(`${path} is a link; pass the file it points to: ${target}`);
}

function checkDirectory(path: string): void {
  const ancestors = [];
  for (let directory = path; ; directory = dirname(directory)) {
    ancestors.push(directory);
    if (dirname(directory) === directory) break;
  }
  for (const directory of ancestors.reverse()) {
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink()) reportLink(directory);
    if (!stat.isDirectory()) throw new Error(`${directory} must be a real directory`);
  }
}

function readText(path: string): string {
  const bytes = readReplyFile(path, TRANSCRIPT_MAX_BYTES, reportLink);
  try { return decoder.decode(bytes); }
  catch { throw new Error(`${path} is not valid UTF-8`); }
}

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
  checkDirectory(folder);
  const matches = [];
  for (const name of readdirSync(folder)) {
    const match = PART_PROMPT_NAME.exec(name);
    if (!match) continue;
    const number = Number(match[1]);
    if (!Number.isSafeInteger(number)) throw new Error(`${name} has an invalid part number`);
    const rounds = [...readText(join(folder, name)).matchAll(PROMPT_ROUND_LINE)];
    if (rounds.length !== 1) throw new Error(`${name} must name exactly one round`);
    if (rounds[0]?.[1] === code) matches.push(number);
  }
  const [number] = matches;
  if (number === undefined || matches.length !== 1) {
    throw new Error(`expected exactly one part prompt for ${code} in ${folder}`);
  }
  return join(folder, partReplyName(number));
}

type Destination = { out: string } | { replies: string };

export function saveTranscriptReply(path: string, destination: Destination) {
  checkDirectory(dirname(path));
  const message = deliveredMessage(readText(path));
  if (!message.isWellFormed()) throw new Error('the reply cannot be written as UTF-8');
  const size = Buffer.byteLength(message);
  if (size > REPLY_MAX_BYTES) throw new Error(`the reply exceeds ${REPLY_MAX_BYTES} bytes`);
  let code;
  try { code = replyRoundCode(message); }
  catch { throw new Error(UNREADABLE_ROUND); }
  if (typeof code !== 'string' || !ROUND_CODE.test(code)) throw new Error(UNREADABLE_ROUND);
  const output = 'out' in destination ? destination.out : replyDestination(destination.replies, code);
  checkDirectory(dirname(output));
  try { writeFileSync(output, message, { flag: 'wx' }); }
  catch (error) {
    if (errorCode(error) === 'EEXIST') throw new Error(`${output} exists; rename the unusable reply first`);
    throw error;
  }
  return { path: output, size };
}
