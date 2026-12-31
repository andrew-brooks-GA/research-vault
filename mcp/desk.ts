import { handleDeskLine } from '../bin/lib/desk.ts';
import { runMcpStdio } from '../bin/lib/mcp-stdio.ts';

export async function main(): Promise<void> {
  const onLogError = () => { process.stderr.write('desk: could not append to the log\n'); };
  await runMcpStdio(line => handleDeskLine(line, { onLogError }));
}
