import { parseArgs } from 'node:util';
import { EXIT_ERROR } from '../bin/lib/exit-codes.ts';
import { handleMcpLine, runMcpStdio } from '../bin/lib/mcp-stdio.ts';
import type { McpServer } from '../bin/lib/mcp-stdio.ts';
import { runVaultOperation, VAULT_INTERFACE_VERSION, vaultOperationDefinitions } from '../bin/lib/vault-interface.ts';

type Options = { version: string; flag: string | undefined };

const server: McpServer<Options> = {
  name: 'vault',
  tools: vaultOperationDefinitions(),
  async callTool(name, args, { version, flag }) {
    const operation = typeof name === 'string' ? name : '';
    const answer = await runVaultOperation(version, operation, args === undefined ? {} : args, { flag });
    return { content: [{ type: 'text', text: JSON.stringify(answer) }], ...('error' in answer && { isError: true }) };
  },
};

export async function main(): Promise<void> {
  let options: Options;
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { vault: { type: 'string' } } });
    const [version, extra] = positionals;
    if (version !== VAULT_INTERFACE_VERSION || extra !== undefined) throw new Error(`expected interface ${VAULT_INTERFACE_VERSION}`);
    options = { version, flag: values.vault };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    process.stderr.write(error.message + '\n');
    process.exitCode = EXIT_ERROR;
    return;
  }
  await runMcpStdio(line => handleMcpLine(line, server, options));
}
