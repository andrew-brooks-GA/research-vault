import { readFileSync } from "node:fs";
import { runGit } from "../bin/lib/git.ts";
import { EXIT_FAIL } from "../bin/lib/exit-codes.ts";

const files = runGit(["ls-files", "--eol", "-z"], { timeout: 0, stderr: "inherit" }).split("\0").filter(Boolean).flatMap((record) => {
  const tab = record.indexOf("\t");
  const info = record.slice(0, tab);
  // Git's working-tree classification can call text with a lone CR binary.
  if (/attr\/-text\b/.test(info)) return [];
  return [record.slice(tab + 1)];
});
let bad = 0;
for (const f of files) {
  let bytes: Buffer;
  try { bytes = readFileSync(f); } catch { continue; }
  if (bytes.includes(0x00)) continue;
  if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) { console.error("BOM: " + f); bad++; }
  if (bytes.includes(0x0d)) { console.error("CRLF: " + f); bad++; }
  if (/\u00C3\u00A2\u00E2\u201A\u00AC/.test(bytes.toString("utf8"))) { console.error("MOJIBAKE: " + f); bad++; }
}
if (bad) { console.error(`encoding gate: ${bad} issue(s)`); process.exit(EXIT_FAIL); }
console.log("encoding ok");
