#!/usr/bin/env node
import { launch } from '../bin/lib/node-floor.mjs';
launch(import.meta.url, true);
import('./pre-web.ts').then(({ main }) => { main(); });
