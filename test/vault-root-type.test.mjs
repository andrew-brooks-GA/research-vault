import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../bin/lib/git.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const resolver = 'bin/lib/resolve.ts';
const commentsAndStrings = /\/\*[^]*?\*\/|\/\/[^\n]*|'(?:\\[^]|[^'\\\n])*'|"(?:\\[^]|[^"\\\n])*"|`(?:\\[^]|[^`\\])*`/g;
const declaration = /(?:export\b|import\b(?!\s*\()|(?:type|interface|(?:async\s+)?function|const|let|var|class|enum|namespace)\s+[\w$])/;
const vaultNames = /(?<![\w$])(?:VaultRoot|VaultResolution|resolveVault)(?![\w$])/;
const predicate = new RegExp(String.raw`(?::|=>)\s*(?:asserts\s+)?[\w$]+\s+is\b(?:(?!\n\s*${declaration.source})[^{};=])*?${vaultNames.source}`, 'g');
const rename = new RegExp(String.raw`\b(?:import|export)\s*(?:type\b\s*)?(?:[\w$]+\s*,\s*)?\{[^{}]*(${vaultNames.source})\s+as\s+(?!\1(?![\w$]))[\w$]+`);
let trackedFiles;

function trackedTypeScriptFiles() {
  trackedFiles ??= runGit(['ls-files', '-z', '--', '*.ts'], { processCwd: root })
    .split('\0').filter((file) => file.endsWith('.ts'));
  assert.ok(trackedFiles.includes(resolver), 'The resolver is missing from the tracked TypeScript files');
  return trackedFiles;
}

function readSource(file) {
  return readFileSync(join(root, file), 'utf8');
}

function readCode(source) {
  return source.replace(commentsAndStrings, (text) => text.replace(/[^\n]/g, ' '));
}

function vaultRootPredicates(source) {
  return [...readCode(source).matchAll(predicate)];
}

function aliasesVaultRoot(source) {
  const aliases = /\btype\s+[\w$]+\s*([<=])/g;
  // A blank key can be a quoted property name masked by readCode.
  const property = /(?<=[{,;\n])[ \t]*(?:readonly\s+)?(?:[\w$]+|\[[\w$.]+\])?\s*\??\s*:/;
  const method = /(?<=[{,;\n])[ \t]*(?!import\b)[\w$]+\s*\??\s*(?=(?:<[^;{}()]*>\s*)?\()/;
  const tokens = new RegExp(String.raw`(${property.source})|(${method.source})|=>|[()[\]{}<>,;=]|(${vaultNames.source})|^[ \t]*${declaration.source}`, 'gm');
  for (const alias of source.matchAll(aliases)) {
    let inRightSide = alias[1] === '=';
    let open = inRightSide ? '' : '<';
    tokens.lastIndex = alias.index + alias[0].length;
    // A colon on the stack marks an object brace whose current member is a property annotation.
    for (const [token, propertyHeader, methodHeader, vaultName] of source.matchAll(tokens)) {
      if (vaultName) {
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
  predicate: (source) => vaultRootPredicates(source).length > 0,
  alias: (source) => aliasesVaultRoot(readCode(source)),
  rename: (source) => rename.test(readCode(source)),
  assertion: (source) => /\bas\s+VaultRoot\b/.test(readCode(source)),
  brand: (source) => source.includes('vaultRootBrand'),
};

// Source-scan guard: checks written predicates, aliases, renames, as assertions and brand text.
// npm run lint rejects angle-bracket assertions. The compiler still permits generic predicates
// instantiated with VaultRoot, overloads and array covariance. Review covers the remaining forms.
for (const [name, scan] of Object.entries(scans)) {
  const scope = name === 'assertion' ? 'in tracked TypeScript' : 'outside the resolver';
  test(`source scan: no VaultRoot ${name} ${scope}`, { timeout: 10000 }, () => {
    const findings = trackedTypeScriptFiles().filter((file) =>
      (name === 'assertion' || file !== resolver) && scan(readSource(file)));
    assert.deepEqual(findings, [], `VaultRoot ${name} found ${scope}`);
  });
}

test('source scan: the resolver has exactly one VaultRoot predicate', { timeout: 10000 }, () => {
  assert.equal(vaultRootPredicates(readSource(resolver)).length, 1);
});

test('source scan: the resolver keeps its VaultRoot predicate private', { timeout: 10000 }, () => {
  const source = readCode(readSource(resolver));
  assert.match(source, /\bfunction\s+isVaultPath\s*\([^)]*\)\s*:\s*value\s+is\s+VaultRoot\b/);
  assert.doesNotMatch(source, /\bexport\s+(?:default\s+)?function\s+isVaultPath\b|\bexport\s*(?:\{[^}]*\bisVaultPath\b|default\s+isVaultPath\b)/);
});

// Source-scan guard: fails when a code file under bin/, hooks/ or scripts/ other than manifest.ts and packet.ts writes the name writeFolderManifest; a string or computed key is not seen.
test('source scan: only manifest.ts and packet.ts name writeFolderManifest', { timeout: 10000 }, () => {
  const folderWriter = /(?<![\w$])writeFolderManifest(?![\w$])/;
  assert.match(readCode('import { writeFolderManifest } from "manifest";'), folderWriter);
  assert.match(readCode('manifest.writeFolderManifest(folder, contents);'), folderWriter);
  assert.doesNotMatch(readCode('// writeFolderManifest(folder, contents);'), folderWriter);
  assert.doesNotMatch(readCode('const name = "writeFolderManifest";'), folderWriter);

  const allowed = new Set(['bin/lib/manifest.ts', 'bin/lib/packet.ts']);
  const findings = runGit(['ls-files', '-z', '--', 'bin/', 'hooks/', 'scripts/'], { processCwd: root })
    .split('\0')
    .filter((file) => (/\.[cm]?[jt]s$/.test(file) || file === 'bin/research-vault')
      && !allowed.has(file) && folderWriter.test(readCode(readSource(file))));
  assert.deepEqual(findings, [], 'writeFolderManifest named outside the manifest and packet modules');
});

const fixtures = [
  ['rejects a direct predicate', 'function isRoot(x: unknown): x is VaultRoot { return true; }', 'predicate'],
  ['rejects a predicate with an inline import', 'function isRoot(x: unknown): x is import("resolver").VaultRoot { return true; }', 'predicate'],
  ['rejects a predicate qualified by a namespace', 'function isRoot(x: unknown): x is resolver.VaultRoot { return true; }', 'predicate'],
  ['rejects a predicate split over lines', 'function isRoot(x: unknown): x\n  is\n  VaultRoot { return true; }', 'predicate'],
  ['rejects an arrow function predicate', 'const isRoot = (x: unknown): x is VaultRoot => true;', 'predicate'],
  ['rejects a predicate using the resolution path type', "function isRoot(x: unknown): x is VaultResolution['path'] { return true; }", 'predicate'],
  ['rejects a predicate using the resolver return type', "function isRoot(x: unknown): x is ReturnType<typeof resolveVault>['path'] { return true; }", 'predicate'],
  ['rejects a predicate spelling out the brand', 'function isRoot(x: unknown): x is string & { readonly vaultRootBrand: never } { return true; }', 'brand'],
  ['rejects the brand name even in a string', 'const key = "vaultRootBrand";', 'brand'],
  ['rejects a direct alias', 'type V = VaultRoot;', 'alias'],
  ['rejects a union alias', 'type V = string | VaultRoot;', 'alias'],
  ['rejects an intersection alias', 'type V = { extra: string } & VaultRoot;', 'alias'],
  ['rejects an indexed access alias', "type V = VaultResolution['path'];", 'alias'],
  ['rejects a generic default on an alias', 'type V<T = VaultRoot> = T;', 'alias'],
  ['rejects an alias to the resolution type', 'type V = VaultResolution;', 'alias'],
  ['rejects an alias using the resolver return type', "type V = ReturnType<typeof resolveVault>['path'];", 'alias'],
  ['rejects a method return type after an object alias property', 'type V = { root: string\n  get(): VaultRoot };', 'alias'],
  ['rejects renaming VaultRoot on import', 'import type { VaultRoot as V } from "resolver";', 'rename'],
  ['rejects renaming VaultResolution on import', 'import { type VaultResolution as V } from "resolver";', 'rename'],
  ['rejects renaming resolveVault on export', 'export { resolveVault as getRoot } from "resolver";', 'rename'],
  ['rejects an as assertion', 'const root = value as VaultRoot;', 'assertion'],
  ['allows a parameter type', 'function use(root: VaultRoot): void {}', null],
  ['allows a return type', 'function getRoot(): VaultRoot { return root; }', null],
  ['allows an array type argument', 'function use(roots: Array<VaultRoot>): void {}', null],
  ['allows a promise return type', 'function getRoot(): Promise<VaultRoot> { return promise; }', null],
  ['allows a map value type', 'function use(roots: Map<string, VaultRoot>): void {}', null],
  ['allows an interface property type', 'interface Box { root: VaultRoot }', null],
  ['allows an object alias property type', 'type Box = { root: VaultRoot };', null],
  ['ignores predicates and assertions in comments', '// : x is VaultRoot; value as VaultRoot', null],
  ['ignores predicates and assertions in strings', 'const text = ": x is VaultRoot; value as VaultRoot";', null],
];

for (const [name, source, expected] of fixtures) {
  test(`VaultRoot scan ${name}`, () => {
    const findings = Object.entries(scans).filter(([, scan]) => scan(source)).map(([name]) => name);
    assert.deepEqual(findings, expected === null ? [] : [expected]);
  });
}
