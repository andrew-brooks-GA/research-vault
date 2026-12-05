import { realpathSync } from 'node:fs';

// A root under both of its names: the one given and the resolved one. A host whose temporary folder is reached
// through a link (macOS) reads the vault under the resolved name.
function bothNames(root) {
  try { return [...new Set([root, realpathSync(root)])]; } catch { return [root]; }
}

// Keep the resolver's real dependency graph visible so top-level vault reads reach the tripwire.
export function resolverTripwire({ vault, home } = {}) {
  const resolver = JSON.stringify(new URL('../bin/lib/resolve.ts', import.meta.url).href);
  const replacement = `export * from ${resolver};
    import { resolveVault as realResolveVault } from ${resolver};
    import { writeFileSync } from 'node:fs';
    export function resolveVault(...args) {
      writeFileSync('resolved', '');
      return realResolveVault(...args);
    }`;
  const preload = `import fs from 'node:fs';
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    import { isAbsolute, relative, resolve, sep } from 'node:path';
    import { fileURLToPath } from 'node:url';
    const roots = ${JSON.stringify([vault, home].filter(Boolean).flatMap(bothNames))};
    if (roots.length) {
      const observe = read => function (path, ...args) {
        const file = path instanceof URL ? fileURLToPath(path) : Buffer.isBuffer(path) ? path.toString() : path;
        if (typeof file === 'string' && roots.some(root => {
          const rel = relative(root, resolve(file));
          return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
        })) fs.writeFileSync('path-accessed', '');
        return read.call(this, path, ...args);
      };
      const nativeRealpath = fs.realpath.native;
      const nativeRealpathSync = fs.realpathSync.native;
      for (const method of ['readFileSync', 'readdirSync', 'openSync', 'statSync', 'lstatSync', 'existsSync',
        'realpathSync', 'accessSync', 'opendirSync', 'readlinkSync', 'statfsSync',
        'readFile', 'stat', 'lstat', 'readdir', 'access', 'realpath', 'open']) {
        fs[method] = observe(fs[method]);
      }
      fs.realpath.native = observe(nativeRealpath);
      fs.realpathSync.native = observe(nativeRealpathSync);
      for (const method of ['readFile', 'readdir', 'stat', 'lstat', 'open', 'access', 'realpath', 'opendir', 'readlink']) {
        fs.promises[method] = observe(fs.promises[method]);
      }
      syncBuiltinESMExports();
    }
    registerHooks({ resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      if (resolved.url === ${resolver} && !context.parentURL?.startsWith('data:')) {
        return next(${JSON.stringify('data:text/javascript,' + encodeURIComponent(replacement))}, context);
      }
      return resolved;
    } });`;
  return ['--import', 'data:text/javascript,' + encodeURIComponent(preload)];
}
