import { startTrace } from '../bin/lib/trace.ts';
import { isFitReader, runFitHook, storeFitPrompt } from '../bin/lib/fit-store.ts';
import { isRecord } from '../bin/lib/unknowns.ts';

export function captureFitPrompt(event: unknown): void {
  if (!isRecord(event) || event.tool_name !== 'Agent') return;
  const { tool_input: input, tool_response: response } = event;
  if (isRecord(input) && isFitReader(input.subagent_type) && isRecord(response)) {
    storeFitPrompt(response.agentId, input.prompt);
  }
}

export const main = () => {
  startTrace('fit-prompt', 'hook');
  return runFitHook(captureFitPrompt);
};
