import { startTrace } from '../bin/lib/trace.ts';
import { isFitReader, runFitHook, storeFitReply } from '../bin/lib/fit-store.ts';
import { isRecord } from '../bin/lib/unknowns.ts';

export function captureFitReply(event: unknown): void {
  if (!isRecord(event) || !isFitReader(event.agent_type)) return;
  if (event.hook_event_name === 'SubagentStop') {
    storeFitReply(event.agent_id, event.last_assistant_message, 'SubagentStop');
  } else if (event.tool_name === 'SubagentHandback' && isRecord(event.tool_input)) {
    storeFitReply(event.agent_id, event.tool_input.message, 'SubagentHandback');
  }
}

export const main = () => {
  startTrace('fit-reply', 'hook');
  return runFitHook(captureFitReply);
};
