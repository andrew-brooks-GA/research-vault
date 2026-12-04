#!/usr/bin/env node
import { launch } from '../bin/lib/node-floor.mjs';
launch(import.meta.url, false);
import('./desk.ts').then(({ main }) => { return main(); });
