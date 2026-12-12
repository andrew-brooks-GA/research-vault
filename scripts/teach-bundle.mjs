// Regenerate the unreleased teach-2 bundle after deliberately editing its assets.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function bundleManifest(directory) {
  return { format: 2, bundle: 'teach-2', files: Object.fromEntries(
    ['lesson.css', 'quiz.js', 'reading.html'].map(name => [name, createHash('sha256').update(readFileSync(join(directory, name))).digest('hex')]),
  ) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = join(dirname(fileURLToPath(import.meta.url)), '../skills/research-teach/assets/teach-2');
  writeFileSync(join(directory, 'bundle.json'), JSON.stringify(bundleManifest(directory), null, 2) + '\n');
}
