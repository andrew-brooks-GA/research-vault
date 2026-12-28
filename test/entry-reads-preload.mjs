import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const entryFiles = process.env.RV_TEST_ENTRY_FILES;
if (entryFiles !== undefined) {
  // Counts readFileSync calls only, for the exact entry filenames supplied by the fixture.
  const counts = new Map(JSON.parse(entryFiles).map((file) => [file, 0]));
  const failFirst = process.env.RV_TEST_ENTRY_FAIL_FIRST;
  const failures = Number(process.env.RV_TEST_ENTRY_FAILURES ?? 1);
  const readFileSync = fs.readFileSync;
  fs.readFileSync = function (file, ...args) {
    const count = counts.get(file);
    if (count !== undefined) {
      counts.set(file, count + 1);
      if (file === failFirst && count < failures) throw Object.assign(new Error(`injected EIO reading ${file}`), { code: 'EIO' });
    }
    return readFileSync(file, ...args);
  };
  syncBuiltinESMExports();
  process.on('exit', () => fs.writeFileSync(process.env.RV_TEST_ENTRY_COUNTS, JSON.stringify([...counts.values()])));
}
