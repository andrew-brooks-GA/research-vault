import { readFileSync } from "node:fs";
import { runGit } from "../bin/lib/git.ts";
import { EXIT_FAIL } from "../bin/lib/exit-codes.ts";

const UTF8_BOM_FIRST_BYTE = 0xEF;
const UTF8_BOM_SECOND_BYTE = 0xBB;
const UTF8_BOM_THIRD_BYTE = 0xBF;
const UTF8_BOM_THIRD_INDEX = 2;
const ASCII_CR = 0x0d;

const files = runGit(["ls-files", "--eol", "-z"], { timeout: 0, stderr: "inherit" }).split("\0").filter(Boolean).flatMap((record) => {
  const tab = record.indexOf("\t");
  const info = record.slice(0, tab);
  // Git's working-tree classification can call text with a lone CR binary.
  if (/attr\/-text\b/.test(info)) return [];
  return [record.slice(tab + 1)];
});
let bad = 0;
for (const trackedFile of files) {
  let bytes: Buffer;
  try { bytes = readFileSync(trackedFile); } catch { continue; }
  if (bytes.includes(0x00)) continue;
  if (bytes[0] === UTF8_BOM_FIRST_BYTE && bytes[1] === UTF8_BOM_SECOND_BYTE && bytes[UTF8_BOM_THIRD_INDEX] === UTF8_BOM_THIRD_BYTE) { console.error("BOM: " + trackedFile); bad++; }
  if (bytes.includes(ASCII_CR)) { console.error("CRLF: " + trackedFile); bad++; }
  if (/\u00C3\u00A2\u00E2\u201A\u00AC/.test(bytes.toString("utf8"))) { console.error("MOJIBAKE: " + trackedFile); bad++; }
}
if (bad) { console.error(`encoding gate: ${bad} issue(s)`); process.exit(EXIT_FAIL); }
console.log("encoding ok");
