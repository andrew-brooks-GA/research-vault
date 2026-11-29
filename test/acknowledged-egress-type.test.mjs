import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../bin/lib/git.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const embeddingModule = 'bin/lib/embed.ts';
const commentsAndStrings = /\/\*[^]*?\*\/|\/\/[^\n]*|'(?:\\[^]|[^'\\\n])*'|"(?:\\[^]|[^"\\\n])*"|`(?:\\[^]|[^`\\])*`/g;
const declaration = /(?:export\b|import\b(?!\s*\()|(?:type|interface|(?:async\s+)?function|const|let|var|class|enum|namespace)\s+[\w$])/;
const egressNames = /(?<![\w$])(?:AcknowledgedEgress|GateResult|embeddingGate)(?![\w$])/;
const embedTextsType = /(?<![\w$])typeof\s+(?:(?:import\s*\(\s*\)|[\w$]+)\s*\.\s*)*embedTexts(?![\w$])/;
const egressTypes = `(?:${egressNames.source}|${embedTextsType.source})`;
const predicate = new RegExp(String.raw`(?::|=>)\s*(?:asserts\s+)?[\w$]+\s+is\b(?:(?!\n\s*${declaration.source})[^{};=])*?${egressTypes}`, 'g');
const rename = new RegExp(String.raw`\b(?:import|export)\s*(?:type\b\s*)?(?:[\w$]+\s*,\s*)?\{[^{}]*(${egressNames.source}|(?<![\w$])embedTexts)\s+as\s+(?!\1(?![\w$]))[\w$]+`);
let trackedFiles;

function trackedTypeScriptFiles() {
  trackedFiles ??= runGit(['ls-files', '-z', '--', '*.ts'], { processCwd: root })
    .split('\0').filter((file) => file.endsWith('.ts'));
  assert.ok(trackedFiles.includes(embeddingModule), 'The embedding module is missing from the tracked TypeScript files');
  return trackedFiles;
}

function readSource(file) {
  return readFileSync(join(root, file), 'utf8');
}

function readCode(source) {
  return source.replace(commentsAndStrings, (text) => text.replace(/[^\n]/g, ' '));
}

function acknowledgedEgressPredicates(source) {
  return [...readCode(source).matchAll(predicate)];
}

function aliasesAcknowledgedEgress(source) {
  const aliases = /\btype\s+[\w$]+\s*([<=])/g;
  // A blank key can be a quoted property name masked by readCode.
  const property = /(?<=[{,;\n])[ \t]*(?:readonly\s+)?(?:[\w$]+|\[[\w$.]+\])?\s*\??\s*:/;
  const method = /(?<=[{,;\n])[ \t]*(?!import\b)[\w$]+\s*\??\s*(?=(?:<[^;{}()]*>\s*)?\()/;
  const tokens = new RegExp(String.raw`(${property.source})|(${method.source})|=>|[()[\]{}<>,;=]|(${egressTypes})|^[ \t]*${declaration.source}`, 'gm');
  for (const alias of source.matchAll(aliases)) {
    let inRightSide = alias[1] === '=';
    let open = inRightSide ? '' : '<';
    tokens.lastIndex = alias.index + alias[0].length;
    // A colon on the stack marks an object brace whose current member is a property annotation.
    for (const [token, propertyHeader, methodHeader, egressType] of source.matchAll(tokens)) {
      if (egressType) {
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
  predicate: (source) => acknowledgedEgressPredicates(source).length > 0,
  alias: (source) => aliasesAcknowledgedEgress(readCode(source)),
  rename: (source) => rename.test(readCode(source)),
  assertion: (source) => /\bas\s+AcknowledgedEgress\b/.test(readCode(source)),
  brand: (source) => source.includes('acknowledgedEgressBrand'),
};

// Source-scan guard: confines written AcknowledgedEgress predicates, aliases, renames,
// as assertions and brand text in tracked TypeScript. npm run lint rejects angle-bracket
// assertions. The scan follows names. Generic predicates, overloads, array covariance, and
// indexed access or `typeof` through any value, function or container carrying the type
// escape it. Review covers the remaining forms, including spread copies that retain the
// object brand after changing the url.
for (const [name, scan] of Object.entries(scans)) {
  const scope = name === 'assertion' ? 'in tracked TypeScript' : 'outside the embedding module';
  test(`source scan: no AcknowledgedEgress ${name} ${scope}`, { timeout: 10000 }, () => {
    const findings = trackedTypeScriptFiles().filter((file) =>
      (name === 'assertion' || file !== embeddingModule) && scan(readSource(file)));
    assert.deepEqual(findings, [], `AcknowledgedEgress ${name} found ${scope}`);
  });
}

test('source scan: the embedding module has exactly one AcknowledgedEgress predicate', { timeout: 10000 }, () => {
  assert.equal(acknowledgedEgressPredicates(readSource(embeddingModule)).length, 1);
});

test('source scan: the embedding module keeps its AcknowledgedEgress predicate private', { timeout: 10000 }, () => {
  const source = readCode(readSource(embeddingModule));
  assert.match(source, /\bfunction\s+isAcknowledged\s*\([^)]*\)\s*:\s*cfg\s+is\s+AcknowledgedEgress\b/);
  assert.doesNotMatch(source, /\bexport\s+(?:default\s+)?(?:async\s+)?function\s+isAcknowledged\b|\bexport\s*(?:\{[^}]*\bisAcknowledged\b|default\s+isAcknowledged\b)/);
});

// Split fixture imports so the dependency scan does not count them as test-file imports.
const embedTextsImport = 'import { embedTexts } from ' + '"./embed.ts";';
const fixtures = [
  ['rejects a direct predicate', 'function isEgress(x: unknown): x is AcknowledgedEgress { return true; }', 'predicate'],
  ['rejects a predicate with an inline import', 'function isEgress(x: unknown): x is import("embed").AcknowledgedEgress { return true; }', 'predicate'],
  ['rejects a predicate qualified by a namespace', 'function isEgress(x: unknown): x is embeddingModule.AcknowledgedEgress { return true; }', 'predicate'],
  ['rejects a predicate split over lines', 'function isEgress(x: unknown): x\n  is\n  AcknowledgedEgress { return true; }', 'predicate'],
  ['rejects an arrow function predicate', 'const isEgress = (x: unknown): x is AcknowledgedEgress => true;', 'predicate'],
  ['rejects a predicate using the gate result cfg type', "function isEgress(x: unknown): x is GateResult['cfg'] { return true; }", 'predicate'],
  ['rejects a predicate using the gate return type', "function isEgress(x: unknown): x is ReturnType<typeof embeddingGate>['cfg'] { return true; }", 'predicate'],
  ['rejects a predicate using the embedTexts parameter type', `${embedTextsImport}\nexport function f(x: { url: string }): x is Parameters<typeof embedTexts>[0] { return true; }`, 'predicate'],
  ['rejects a predicate spelling out the brand', 'function isEgress(x: unknown): x is { url: string } & { readonly acknowledgedEgressBrand: never } { return true; }', 'brand'],
  ['rejects the brand name even in a string', 'const key = "acknowledgedEgressBrand";', 'brand'],
  ['rejects a direct alias', 'type E = AcknowledgedEgress;', 'alias'],
  ['rejects a union alias', 'type E = string | AcknowledgedEgress;', 'alias'],
  ['rejects an intersection alias', 'type E = { extra: string } & AcknowledgedEgress;', 'alias'],
  ['rejects an indexed access alias', "type E = GateResult['cfg'];", 'alias'],
  ['rejects a generic default on an alias', 'type E<T = AcknowledgedEgress> = T;', 'alias'],
  ['rejects an alias to the gate result type', 'type E = GateResult;', 'alias'],
  ['rejects an alias using the gate return type', "type E = ReturnType<typeof embeddingGate>['cfg'];", 'alias'],
  ['rejects an alias using the embedTexts parameter type', 'type V = Parameters<typeof embedTexts>[0];', 'alias'],
  ['rejects a method return type after an object alias property', 'type E = { url: string\n  get(): AcknowledgedEgress };', 'alias'],
  ['rejects renaming AcknowledgedEgress on import', 'import type { AcknowledgedEgress as E } from "embed";', 'rename'],
  ['rejects renaming an inline type import', 'import { type AcknowledgedEgress as E } from "embed";', 'rename'],
  ['rejects renaming embeddingGate on export', 'export { embeddingGate as getEgress } from "embed";', 'rename'],
  ['rejects renaming embedTexts on import', 'import { embedTexts as e } from ' + '"./embed.ts";', 'rename'],
  ['rejects an as assertion', 'const cfg = value as AcknowledgedEgress;', 'assertion'],
  ['allows a parameter type', 'function use(cfg: AcknowledgedEgress): void {}', null],
  ['allows a return type', 'function getEgress(): AcknowledgedEgress { return cfg; }', null],
  ['allows an array type argument', 'function use(settings: Array<AcknowledgedEgress>): void {}', null],
  ['allows a promise return type', 'function getEgress(): Promise<AcknowledgedEgress> { return promise; }', null],
  ['allows a map value type', 'function use(settings: Map<string, AcknowledgedEgress>): void {}', null],
  ['allows an interface property type', 'interface Box { cfg: AcknowledgedEgress }', null],
  ['allows an object alias property type', 'type Box = { cfg: AcknowledgedEgress };', null],
  ['allows exporting embedTexts through a value binding', `${embedTextsImport} export const g = embedTexts;`, null],
  ['allows calling embedTexts after a semicolon-free type alias', `${embedTextsImport}\ntype V = string\nawait embedTexts(cfg, ["text"]);`, null],
  ['ignores predicates and assertions in comments', '// : x is AcknowledgedEgress; value as AcknowledgedEgress', null],
  ['ignores predicates and assertions in strings', 'const text = ": x is AcknowledgedEgress; value as AcknowledgedEgress";', null],
];

for (const [name, source, expected] of fixtures) {
  test(`AcknowledgedEgress scan ${name}`, () => {
    const findings = Object.entries(scans).filter(([, scan]) => scan(source)).map(([name]) => name);
    assert.deepEqual(findings, expected === null ? [] : [expected]);
  });
}
