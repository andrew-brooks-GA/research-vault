import { once } from 'node:events';
import { deskLines, handleDeskLine } from '../bin/lib/desk.ts';
import { EXIT_OK } from '../bin/lib/exit-codes.ts';

async function* stdinChunks(): AsyncGenerator<Buffer> {
  for await (const chunk of process.stdin) {
    if (Buffer.isBuffer(chunk)) yield chunk;
  }
}

export async function main(): Promise<void> {
  process.stdout.once('error', () => process.exit(EXIT_OK));
  process.stderr.on('error', () => {});
  const onLogError = () => { process.stderr.write('desk: could not append to the log\n'); };
  for await (const line of deskLines(stdinChunks())) {
    const response = await handleDeskLine(line, { onLogError });
    if (response !== undefined && !process.stdout.write(response + '\n')) {
      await once(process.stdout, 'drain');
    }
  }
}
