import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { handleMcpLine, handleMcpMessage } from './mcp-stdio.ts';
import type { McpServer, McpToolResult } from './mcp-stdio.ts';
import { DRAFT_KINDS } from './research-contract.ts';
import type { Refusal } from './research-contract.ts';
import type { EvidenceOptions } from './research-evidence.ts';
import { checkHandInTicket, checkResult, handInUnderLock, isPlainObject, isReviewFirst, PRIVATE_MODE, RUN_FOLDER, SLOTS_MAX, storeHandIn } from './research-run.ts';
import type { StepOptions } from './research-step.ts';
import { isoDay } from './time.ts';
import { isRecord } from './unknowns.ts';

export { mcpLines as deskLines } from './mcp-stdio.ts';

const TICKET_PROPERTIES = { ticket: { type: 'string' } };
const TOOL_SCHEMAS = {
  hand_in: { properties: { ...TICKET_PROPERTIES, result: { type: 'object' } }, required: ['ticket', 'result'] },
  read_evidence: {
    properties: { ...TICKET_PROPERTIES, view: { type: 'string', enum: ['list', 'page', 'text', 'search', 'draft', 'vault', 'entry', 'correction'] },
      page: { type: 'integer' }, from: { type: 'integer' }, lines: { type: 'integer' },
      words: { type: 'array', items: { type: 'string' } },
      kind: { type: 'string', enum: DRAFT_KINDS }, index: { type: 'integer' }, handle: { type: 'string' } },
    required: ['ticket', 'view'],
  },
  run_step: {
    properties: { ...TICKET_PROPERTIES, giveUp: {
      type: 'array', minItems: 0, maxItems: SLOTS_MAX, uniqueItems: true, items: { type: 'integer', minimum: 1, maximum: SLOTS_MAX },
    } },
    required: ['ticket'],
  },
};
const TOOLS = Object.entries(TOOL_SCHEMAS).map(([name, schema]) => ({
  name, inputSchema: { type: 'object', ...schema, additionalProperties: false },
}));

type DeskOptions = StepOptions & EvidenceOptions & { onLogError?: () => void };

function isTool(name: unknown): name is keyof typeof TOOL_SCHEMAS {
  return typeof name === 'string' && Object.hasOwn(TOOL_SCHEMAS, name);
}

function refused(reason: Refusal): McpToolResult {
  return { content: [{ type: 'text', text: 'refused: ' + reason }], isError: true };
}

function handInAnswer(stored: 'accepted' | Refusal): McpToolResult {
  return stored === 'accepted' ? { content: [{ type: 'text', text: 'accepted: hand_in' }] } : refused(stored);
}

async function callTool(name: unknown, args: unknown, options: DeskOptions): Promise<McpToolResult> {
  if (!isTool(name)) return refused('unknown-tool');
  if (!isRecord(args) || !Object.hasOwn(args, 'ticket') || typeof args.ticket !== 'string'
      || Object.keys(args).some(key => !Object.hasOwn(TOOL_SCHEMAS[name].properties, key))
      || (name === 'hand_in' && (!Object.hasOwn(args, 'result') || !isPlainObject(args.result)))) return refused('bad-arguments');
  if (name === 'read_evidence') {
    const { readEvidence } = await import('./research-evidence.ts');
    const answer = readEvidence(args.ticket, args, options);
    if (answer.refusal !== undefined) return refused(answer.refusal);
    return { content: [{ type: 'text', text: answer.text }] };
  }
  if (name === 'run_step') {
    const { workflowStep } = await import('./research-workflow-step.ts');
    const answer = await workflowStep(args.ticket, args.giveUp, options);
    if ('refusal' in answer) return refused(answer.refusal);
    return { content: [{ type: 'text', text: JSON.stringify(answer) }] };
  }
  const ticket = checkHandInTicket(args.ticket, options);
  if (ticket.reason !== undefined) return refused(ticket.reason);
  if (ticket.kind === 'v2') {
    const { handInSecondVerdict } = await import('./research-correction.ts');
    return handInAnswer(await handInSecondVerdict(args.ticket, ticket, args.result, options));
  }
  if (ticket.kind === 'j2') {
    const { handInCorrection } = await import('./research-correction.ts');
    return handInAnswer(await handInCorrection(args.ticket, ticket, args.result, options));
  }
  if (ticket.judge) {
    const { prepareProposalHandIn, noPreflight } = await import('./research-proposal.ts');
    const preflight = isReviewFirst(ticket.record.schemaVersion)
      ? (await import('./research-preflight.ts')).proposalPreflight({ ...ticket, now: isoDay(new Date(ticket.record.created)) })
      : noPreflight;
    const prepared = prepareProposalHandIn(ticket, args.result, preflight);
    if (typeof prepared === 'string') return refused(prepared);
    return handInAnswer(await handInUnderLock(args.ticket, ticket, 'proposal', options, prepared));
  }
  if (ticket.kind === 'v') {
    // The verdict of a run of version 2 or more decides each entry of a candidate (spec 58 part one); version 1's is for the whole run.
    if (isReviewFirst(ticket.record.schemaVersion)) {
      const { handInCandidateVerdict } = await import('./research-verdict.ts');
      return handInAnswer(await handInCandidateVerdict(args.ticket, ticket, args.result, options));
    }
    const { handInVerdict } = await import('./research-review.ts');
    return handInAnswer(await handInUnderLock(args.ticket, ticket, 'verdict', options, current => handInVerdict(current, args.result)));
  }
  const checked = checkResult(args.result, ticket.runKey);
  if (checked.reason !== undefined) return refused(checked.reason);
  const { result } = checked;
  return handInAnswer(await handInUnderLock(args.ticket, ticket, 'reader', options, current => storeHandIn(current.run, current.slot, result)));
}

function logCall(path: string, tool: string, acceptedCall: boolean): void {
  const parent = dirname(path);
  if (resolve(parent).split(sep).includes(RUN_FOLDER) || realpathSync.native(parent).split(sep).includes(RUN_FOLDER)) {
    throw new Error('desk log must be outside run state');
  }
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error('desk log must be a regular file');
  const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY
    | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags, PRIVATE_MODE);
  try {
    const log = fstatSync(fd, { bigint: true });
    if (!log.isFile()) throw new Error('desk log must be a regular file');
    const stdout = fstatSync(1, { bigint: true });
    if (log.dev === stdout.dev && log.ino === stdout.ino) return;
    writeFileSync(fd, JSON.stringify({ tool, accepted: acceptedCall }) + '\n');
  } finally {
    closeSync(fd);
  }
}

const DESK: McpServer<DeskOptions> = {
  name: 'desk',
  tools: TOOLS,
  callTool,
  beginToolCall(params, options) {
    const logPath = (options.env ?? process.env).RESEARCH_VAULT_DESK_LOG;
    const tool = isTool(params.name) ? params.name : 'unknown';
    if (!logPath) return;
    return acceptedCall => {
      try { logCall(logPath, tool, acceptedCall); }
      catch { options.onLogError?.(); }
    };
  },
};

export async function handleDeskMessage(message: unknown, options: DeskOptions = {}): Promise<unknown> {
  return handleMcpMessage(message, DESK, options);
}

export async function handleDeskLine(line: string, options: DeskOptions = {}): Promise<string | undefined> {
  return handleMcpLine(line, DESK, options);
}
