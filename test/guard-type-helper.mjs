import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../bin/lib/git.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const commentsAndStrings = /\/\*[^]*?\*\/|\/\/[^\n]*|'(?:\\[^]|[^'\\\n])*'|"(?:\\[^]|[^"\\\n])*"|`(?:\\[^]|[^`\\])*`/g;
const declaration = /(?:export\b|import\b(?!\s*\()|(?:type|interface|(?:async\s+)?function|const|let|var|class|enum|namespace)\s+[\w$])/;

export const typeQualifier = /(?:(?:import\s*\(\s*\)|[\w$]+)\s*\.\s*)*/;

export function listTrackedFiles(...paths) {
  return runGit(['ls-files', '-z', '--', ...paths], { processCwd: root }).split('\0');
}

export function readSource(file) {
  return readFileSync(join(root, file), 'utf8');
}

export function readCode(source) {
  return source.replace(commentsAndStrings, (text) => text.replace(/[^\n]/g, ' '));
}

function hasAlias(source, watchedTypes) {
  const aliases = /\btype\s+[\w$]+\s*([<=])/g;
  // A blank key can be a quoted property name masked by readCode.
  const property = /(?<=[{,;\n])[ \t]*(?:readonly\s+)?(?:[\w$]+|\[[\w$.]+\])?\s*\??\s*:/;
  const method = /(?<=[{,;\n])[ \t]*(?!import\b)[\w$]+\s*\??\s*(?=(?:<[^;{}()]*>\s*)?\()/;
  const tokens = new RegExp(String.raw`(${property.source})|(${method.source})|=>|[()[\]{}<>,;=]|(${watchedTypes.source})|^[ \t]*${declaration.source}`, 'gm');
  for (const alias of source.matchAll(aliases)) {
    let inRightSide = alias[1] === '=';
    let open = inRightSide ? '' : '<';
    tokens.lastIndex = alias.index + alias[0].length;
    // A colon on the stack marks an object brace whose current member is a property annotation.
    for (const [token, propertyHeader, methodHeader, watchedType] of source.matchAll(tokens)) {
      if (watchedType) {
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

export function hasTypeAlias(file, source, watchedTypes, allowedAliases = []) {
  const checked = source.split('\n')
    .filter(line => !allowedAliases.some(alias => alias.file === file && alias.line === line)).join('\n');
  return hasAlias(readCode(checked), watchedTypes);
}

export function guardType({
  ownerFile, ownerName, typeName, watchedTypes, watchedRenames = watchedTypes, brand,
  privatePredicate, predicateSignature, checkAsyncExport = true,
  assertionTarget = String.raw`${RegExp.escape(typeName)}\b`, checkOwnerAssertions = true,
  extraScan, allowedAliases = [],
}, fixtures) {
  const predicate = new RegExp(String.raw`(?::|=>)\s*(?:asserts\s+)?[\w$]+\s+is\b(?:(?!\n\s*${declaration.source})[^{};=])*?${watchedTypes.source}`, 'g');
  const rename = new RegExp(String.raw`\b(?:import|export)\s*(?:type\b\s*)?(?:[\w$]+\s*,\s*)?\{[^{}]*(${watchedRenames.source})\s+as\s+(?!\1(?![\w$]))[\w$]+`);
  const assertion = new RegExp(String.raw`\bas\s+${assertionTarget}`);
  const predicateName = RegExp.escape(privatePredicate);
  const asyncModifier = checkAsyncExport ? String.raw`(?:async\s+)?` : '';
  const exportedPredicate = new RegExp(String.raw`\bexport\s+(?:default\s+)?${asyncModifier}function\s+${predicateName}\b|\bexport\s*(?:\{[^}]*\b${predicateName}\b|default\s+${predicateName}\b)`);
  const countPredicates = (source) => [...readCode(source).matchAll(predicate)].length;

  const scans = {
    predicate: (source) => countPredicates(source) > 0,
    alias: (source, file) => hasTypeAlias(file, source, watchedTypes, allowedAliases),
    rename: (source) => rename.test(readCode(source)),
    assertion: (source) => assertion.test(readCode(source)),
    brand: (source) => source.includes(brand),
  };

  let trackedFiles;
  for (const [name, scan] of Object.entries(scans)) {
    const includeOwner = (name === 'assertion' && checkOwnerAssertions) || (name === 'alias' && allowedAliases.length > 0);
    const scope = includeOwner ? 'in tracked TypeScript' : `outside the ${ownerName}`;
    test(`source scan: no ${typeName} ${name} ${scope}`, { timeout: 10000 }, () => {
      trackedFiles ??= listTrackedFiles('*.ts').filter((file) => file.endsWith('.ts'));
      assert.ok(trackedFiles.includes(ownerFile), `The ${ownerName} is missing from the tracked TypeScript files`);
      const findings = trackedFiles.filter((file) => (includeOwner || file !== ownerFile) && scan(readSource(file), file));
      assert.deepEqual(findings, [], `${typeName} ${name} found ${scope}`);
    });
  }

  test(`source scan: the ${ownerName} has exactly one ${typeName} predicate`, { timeout: 10000 }, () => {
    assert.equal(countPredicates(readSource(ownerFile)), 1);
  });

  test(`source scan: the ${ownerName} keeps its ${typeName} predicate private`, { timeout: 10000 }, () => {
    const source = readCode(readSource(ownerFile));
    assert.match(source, predicateSignature);
    assert.doesNotMatch(source, exportedPredicate);
  });

  if (extraScan) test(extraScan.name, { timeout: 10000 }, extraScan.run);

  for (const [name, source, expected] of fixtures) {
    test(`${typeName} scan ${name}`, () => {
      const findings = Object.entries(scans).filter(([, scan]) => scan(source)).map(([name]) => name);
      assert.deepEqual(findings, expected === null ? [] : [expected]);
    });
  }
}
