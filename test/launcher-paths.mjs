// Files that stay JavaScript, with the source each launcher may import once converted.
export const javascriptFiles = new Map([
  ['bin/lib/node-floor.mjs', null],
  ['scripts/run-tests.mjs', null],
  ['scripts/coverage.mjs', null],
  ...[
    'bin/research-vault.mjs',
    'hooks/fit-prompt.mjs',
    'hooks/fit-reply.mjs',
    'hooks/post-tool-use.mjs',
    'hooks/session-start.mjs',
    'hooks/pre-web.mjs',
    'hooks/stop-gate.mjs',
    'hooks/codex.mjs',
    'mcp/desk.mjs',
    'scripts/deps.mjs',
    'scripts/check-encoding.mjs',
    'scripts/check-agentsmd-drift.mjs',
    'scripts/generated-blocks.mjs',
    'scripts/smoke-packed.mjs',
  ].map((file) => [file, file.replace(/\.mjs$/, '.ts')]),
]);
