import { resolve, dirname } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { findProjectConfig, parseProjectConfig } from '../lib/projectconfig.ts';
import { loadSchema } from '../lib/schema.ts';
import { bindingIdentity, bindingSnapshot, acknowledgeBinding, isBindingAcknowledged, revokeBinding } from '../lib/trust.ts';
import { errorCode, parseJson } from '../lib/unknowns.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import { HEX_RADIX, UNICODE_ESCAPE_DIGITS } from '../lib/units.ts';

type TrustOptions = NonNullable<Parameters<typeof acknowledgeBinding>[1]> & {
  stdin?: (NodeJS.ReadableStream & { isTTY?: boolean }) | undefined;
  stdout?: NodeJS.WritableStream | undefined;
  stderr?: NodeJS.WritableStream | undefined;
  ask?: ((prompt: string) => string | undefined | PromiseLike<string | undefined>) | undefined;
};

const PLUGIN_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WIDTH = 76;
const safe = (value: unknown) => String(value).replace(/\\|[^\x20-\x7e]/g, (character: string) => character === '\\' ? '\\\\' : `\\u${character.charCodeAt(0).toString(HEX_RADIX).padStart(UNICODE_ESCAPE_DIGITS, '0')}`);

export async function run(args: ReturnType<typeof parseArgs>, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, ask, ...options }: TrustOptions = {}): Promise<number> {
  const now = new Date();
  const line = (value: string) => stdout.write(value + '\n');
  const valueLine = (prefix: string, value: unknown, output: NodeJS.WritableStream = stdout) => {
    const escaped = safe(value);
    for (let i = 0; i < escaped.length || i === 0;) {
      const label = i ? '  + ' : prefix;
      const size = WIDTH - label.length;
      output.write(label + escaped.slice(i, i + size) + '\n');
      i += size;
    }
  };
  try {
    // Locate without reading: the snapshot below is the only initial byte read.
    const hit = findProjectConfig(resolve(args._[1] ?? process.cwd()), {
      existsSync: (name: string) => !!lstatSync(name, { throwIfNoEntry: false }), readFileSync: () => '',
    });
    if (!hit) { line('No binding found.'); return EXIT_FAIL; }
    if (args.revoke && !args.show) {
      valueLine('Binding: ', bindingIdentity(hit.path));
      line(revokeBinding(hit.path, options) ? 'Acknowledgement revoked.' : 'No acknowledgement to revoke.');
      return EXIT_OK;
    }
    const snapshot = bindingSnapshot(hit.path);
    let raw;
    try { raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.bytes); }
    catch { throw new Error('binding must be valid UTF-8'); }
    let data: unknown;
    try { data = parseJson(raw); } catch (error) {
      if (!(error instanceof Error)) throw new Error('run: expected JSON parsing to throw an Error');
      throw new Error(`invalid binding JSON: ${error.message}`);
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('binding JSON must be an object');
    const config = parseProjectConfig(raw, loadSchema(PLUGIN_ROOT));
    valueLine('Binding: ', snapshot.path);
    const lines = raw.split('\n');
    line(`Content: ${snapshot.bytes.length} bytes, ${lines.length} lines`);
    for (let i = 0; i < lines.length; i++) valueLine('  | ', lines[i] + (i < lines.length - 1 ? '\n' : ''));
    valueLine('Vault: ', config.vault ?? '(none)');
    if (config.vault !== undefined) {
      const vault = config.vault;
      const displayVault = (prefix: string, realPrefix: string, lexical: string) => {
        valueLine(prefix, lexical);
        if (/^[\\/]{2}/.test(vault)) {
          line('Vault location was not looked up.');
        } else try {
          const real = realpathSync.native(lexical);
          if (real !== lexical) valueLine(realPrefix, real);
        } catch (error) {
          const code = errorCode(error);
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
          line('Vault location does not exist.');
        }
      };
      const lexical = resolve(dirname(hit.path), config.vault);
      displayVault('Resolved vault: ', 'Real vault: ', lexical);
      const alternate = resolve(dirname(snapshot.path), config.vault);
      if (alternate !== lexical) {
        displayVault('Binding-folder vault: ', 'Real binding-folder vault: ', alternate);
        line('Linked folder: vault locations differ depending on the path.');
      }
    }
    if (config.gates.globs) valueLine('Gate globs: ', JSON.stringify(config.gates.globs));
    if (config.gates.exclude) valueLine('Gate exclude: ', JSON.stringify(config.gates.exclude));
    if (args.show) {
      line(`Acknowledged: ${isBindingAcknowledged(hit.path, options) ? 'yes' : 'no'}`);
      return EXIT_OK;
    }
    if (!args.yes) {
      if (!stdin.isTTY) { line('Use research-vault trust --yes to acknowledge without a terminal.'); return EXIT_ERROR; }
      let answer: string | undefined;
      if (ask) answer = await ask('Acknowledge this binding? [y/N] ');
      else {
        const rl = createInterface({ input: stdin, output: stdout, terminal: false });
        try { answer = await Promise.race([rl.question('Acknowledge this binding? [y/N] '), new Promise<undefined>((resolveClose: (value: undefined) => void) => rl.once('close', () => resolveClose(undefined)))]); }
        finally { rl.close(); }
      }
      if (!/^(y|yes)$/i.test(answer ?? '')) return EXIT_FAIL;
    }
    acknowledgeBinding(hit.path, { ...options, bytes: snapshot.bytes, identity: snapshot.path, now });
    line('Binding acknowledged.');
    return EXIT_OK;
  } catch (error) {
    valueLine('trust: ', error instanceof Error ? error.message : String(error), stderr);
    return EXIT_ERROR;
  }
}
