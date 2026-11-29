import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../bin/lib/git.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const idsModule = 'bin/lib/ids.ts';
const commentsAndStrings = /\/\*[^]*?\*\/|\/\/[^\n]*|'(?:\\[^]|[^'\\\n])*'|"(?:\\[^]|[^"\\\n])*"|`(?:\\[^]|[^`\\])*`/g;
const declaration = /(?:export\b|import\b(?!\s*\()|(?:type|interface|(?:async\s+)?function|const|let|var|class|enum|namespace)\s+[\w$])/;
const qualifier = /(?:(?:import\s*\(\s*\)|[\w$]+)\s*\.\s*)*/;
const entryIdTypes = String.raw`(?<![\w$])(?:EntryId|typeof\s+${qualifier.source}entryIdOrNull)(?![\w$])`;
const predicate = new RegExp(String.raw`(?::|=>)\s*(?:asserts\s+)?[\w$]+\s+is\b(?:(?!\n\s*${declaration.source})[^{};=])*?${entryIdTypes}`, 'g');
const rename = /\b(?:import|export)\s*(?:type\b\s*)?(?:[\w$]+\s*,\s*)?\{[^{}]*(?<![\w$])(EntryId|entryIdOrNull)\s+as\s+(?!\1(?![\w$]))[\w$]+/;
const assertion = new RegExp(String.raw`\bas\s+${qualifier.source}EntryId(?![\w$])`);
let trackedFiles;

function trackedTypeScriptFiles() {
  trackedFiles ??= runGit(['ls-files', '-z', '--', '*.ts'], { processCwd: root })
    .split('\0').filter((file) => file.endsWith('.ts'));
  assert.ok(trackedFiles.includes(idsModule), 'The ids module is missing from the tracked TypeScript files');
  return trackedFiles;
}

function readSource(file) {
  return readFileSync(join(root, file), 'utf8');
}

function readCode(source) {
  return source.replace(commentsAndStrings, (text) => text.replace(/[^\n]/g, ' '));
}

function entryIdPredicates(source) {
  return [...readCode(source).matchAll(predicate)];
}

function aliasesEntryId(source) {
  const aliases = /\btype\s+[\w$]+\s*([<=])/g;
  // A blank key can be a quoted property name masked by readCode.
  const property = /(?<=[{,;\n])[ \t]*(?:readonly\s+)?(?:[\w$]+|\[[\w$.]+\])?\s*\??\s*:/;
  const method = /(?<=[{,;\n])[ \t]*(?!import\b)[\w$]+\s*\??\s*(?=(?:<[^;{}()]*>\s*)?\()/;
  const tokens = new RegExp(String.raw`(${property.source})|(${method.source})|=>|[()[\]{}<>,;=]|(${entryIdTypes})|^[ \t]*${declaration.source}`, 'gm');
  for (const alias of source.matchAll(aliases)) {
    let inRightSide = alias[1] === '=';
    let open = inRightSide ? '' : '<';
    tokens.lastIndex = alias.index + alias[0].length;
    // A colon on the stack marks an object brace whose current member is a property annotation.
    for (const [token, propertyHeader, methodHeader, entryIdType] of source.matchAll(tokens)) {
      if (entryIdType) {
        if (!inRightSide || !open.includes(':')) return true;
      } else if (propertyHeader && open.endsWith('{')) open = open.slice(0, -1) + ':';
      else if ('([{<'.includes(token)) open += token;
      else if (open && ')]}>'.includes(token)) open = open.slice(0, -1);
      else if (open.endsWith(':') && (methodHeader || ',;'.includes(token))) open = open.slice(0, -1) + '{';
      else if (!open && token === '=' && !inRightSide) inRightSide = true;
      else if (!open && token !== '=>') break;
    }
  }
  return false;
}

const scans = {
  predicate: (source) => entryIdPredicates(source).length > 0,
  alias: (source) => aliasesEntryId(readCode(source)),
  rename: (source) => rename.test(readCode(source)),
  assertion: (source) => assertion.test(readCode(source)),
  brand: (source) => source.includes('entryIdBrand'),
};

// Source-scan guard: confines written EntryId predicates, aliases, renames, as assertions
// and brand text to ids.ts and checks for one private predicate. It also checks renames of
// entryIdOrNull. The scan follows names, not types. Review covers forms it does not see,
// such as generic predicates, overloads and indexed access through the result of prepareEntry.
// npm run lint rejects angle-bracket assertions.
for (const [name, scan] of Object.entries(scans)) {
  test(`source scan: no EntryId ${name} outside the ids module`, { timeout: 10000 }, () => {
    const findings = trackedTypeScriptFiles().filter((file) => file !== idsModule && scan(readSource(file)));
    assert.deepEqual(findings, [], `EntryId ${name} found outside the ids module`);
  });
}

test('source scan: the ids module has exactly one EntryId predicate', { timeout: 10000 }, () => {
  assert.equal(entryIdPredicates(readSource(idsModule)).length, 1);
});

test('source scan: the ids module keeps its EntryId predicate private', { timeout: 10000 }, () => {
  const source = readCode(readSource(idsModule));
  assert.match(source, /\bfunction\s+isValidatedEntryId\s*\([^)]*\)\s*:\s*id\s+is\s+EntryId\b/);
  assert.doesNotMatch(source, /\bexport\s+(?:default\s+)?(?:async\s+)?function\s+isValidatedEntryId\b|\bexport\s*(?:\{[^}]*\bisValidatedEntryId\b|default\s+isValidatedEntryId\b)/);
});

const fixtures = [
  ['rejects a direct predicate', 'function isId(x: unknown): x is EntryId { return true; }', 'predicate'],
  ['rejects a predicate with an inline import', 'function isId(x: unknown): x is import("ids").EntryId { return true; }', 'predicate'],
  ['rejects a predicate qualified by a namespace', 'function isId(x: unknown): x is ids.EntryId { return true; }', 'predicate'],
  ['rejects a predicate split over lines', 'function isId(x: unknown): x\n  is\n  EntryId { return true; }', 'predicate'],
  ['rejects an arrow function predicate', 'const isId = (x: unknown): x is EntryId => true;', 'predicate'],
  ['rejects a predicate using the validator return type', 'function isId(x: unknown): x is NonNullable<ReturnType<typeof entryIdOrNull>> { return true; }', 'predicate'],
  ['rejects a predicate spelling out the brand', 'function isId(x: unknown): x is string & { readonly entryIdBrand: never } { return true; }', 'brand'],
  ['rejects the brand name even in a string', 'const key = "entryIdBrand";', 'brand'],
  ['rejects a direct alias', 'type I = EntryId;', 'alias'],
  ['rejects a union alias', 'type I = EntryId | null;', 'alias'],
  ['rejects an intersection alias', 'type I = { extra: string } & EntryId;', 'alias'],
  ['rejects a generic default on an alias', 'type I<T = EntryId> = T;', 'alias'],
  ['rejects an alias using the validator return type', 'type I = NonNullable<ReturnType<typeof entryIdOrNull>>;', 'alias'],
  ['rejects a method return type after an object alias property', 'type I = { input: string\n  get(): EntryId };', 'alias'],
  ['rejects renaming EntryId on import', 'import type { EntryId as I } from "ids";', 'rename'],
  ['rejects renaming an inline type import', 'import { type EntryId as I } from "ids";', 'rename'],
  ['rejects renaming entryIdOrNull on import', 'import { entryIdOrNull as validate } from "ids";', 'rename'],
  ['rejects renaming entryIdOrNull on export', 'export { entryIdOrNull as validate } from "ids";', 'rename'],
  ['rejects an as assertion', 'const id = value as EntryId;', 'assertion'],
  ['rejects an as assertion qualified by a namespace', 'const id = value as ids.EntryId;', 'assertion'],
  ['allows importing the type', 'import type { EntryId } from "ids";', null],
  ['allows a parameter type', 'function use(id: EntryId): void {}', null],
  ['allows an object alias property type', 'type Box = { id: EntryId };', null],
  ['allows an array type argument', 'function use(ids: Array<EntryId>): void {}', null],
  ['allows a nullable return type', 'function pick(): EntryId | null { return null; }', null],
  ['ignores predicates and assertions in comments', '// : x is EntryId; value as EntryId', null],
  ['ignores predicates and assertions in strings', 'const text = ": x is EntryId; value as EntryId";', null],
];

for (const [name, source, expected] of fixtures) {
  test(`EntryId scan ${name}`, () => {
    const findings = Object.entries(scans).filter(([, scan]) => scan(source)).map(([name]) => name);
    assert.deepEqual(findings, expected === null ? [] : [expected]);
  });
}
