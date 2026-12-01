#!/usr/bin/env node
import { launch } from './lib/node-floor.mjs';
launch(import.meta.url, true);
const { main } = await import('./research-vault.ts');
await main();
