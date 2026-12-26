import { launch } from '../bin/lib/node-floor.mjs';
launch(import.meta.url, false);
const { main } = await import('./smoke-packed.ts');
process.exitCode = await main(process.argv.slice(2));
