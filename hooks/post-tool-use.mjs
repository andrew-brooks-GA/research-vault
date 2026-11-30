#!/usr/bin/env node
import { launch } from '../bin/lib/node-floor.mjs';
launch(import.meta.url, true);
import('./post-tool-use.ts').then(({ main }) => { main(); });
