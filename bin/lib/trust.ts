import { constants, fstatSync, readFileSync, readSync, realpathSync, lstatSync, mkdirSync, writeFileSync, renameSync, rmSync, openSync, closeSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { assertInsideWorkspaceFolder } from './containment.ts';
import { sha256Hex } from './hash.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';
import { JSON_INDENT } from './units.ts';

const TRUST_RECORD_MODE = 0o600;
const BINDING_NOT_REGULAR = 'binding must be a regular file';

type ConfigLocation = { platform: NodeJS.Platform; home: string; env: NodeJS.ProcessEnv };
type OptionalHomeConfigLocation = Omit<ConfigLocation, 'home'> & { home: string | undefined };
type LocationOptions = { [Key in keyof ConfigLocation]?: ConfigLocation[Key] | undefined };
type AcknowledgeOptions = LocationOptions & { now?: unknown; identity?: string | undefined; bytes?: Buffer | undefined };
type BindingRow = { path: string; sha256: string; date: string };
type BindingReadOptions = { notRegular?: string; limit?: { bytes: number; message: string } };

function userConfigPath<UnderHome extends string | null>(
  { platform, env }: Omit<ConfigLocation, 'home'>,
  fromHome: (platformPath: typeof path.posix, ...parts: string[]) => UnderHome,
): string | UnderHome {
  const platformPath = platform === 'win32' ? path.win32 : path.posix;
  const dir = platform === 'win32' ? env.APPDATA || fromHome(platformPath, 'AppData', 'Roaming')
    : platform === 'darwin' ? fromHome(platformPath, 'Library', 'Application Support')
      : env.XDG_CONFIG_HOME || fromHome(platformPath, '.config');
  return dir === null ? dir : platformPath.join(dir, 'research-vault', 'config.json');
}

export function configPath({ home, ...location }: ConfigLocation): string {
  return userConfigPath(location, (platformPath, ...parts) => platformPath.join(home, ...parts));
}

export function configPathIfAvailable({ home, ...location }: OptionalHomeConfigLocation): string | null {
  return userConfigPath(location, (platformPath, ...parts) => home === undefined ? null : platformPath.join(home, ...parts));
}

export function trustedBindingsPath({ platform = process.platform, home = homedir(), env = process.env }: LocationOptions = {}): string {
  const platformPath = platform === 'win32' ? path.win32 : path.posix;
  return platformPath.join(platformPath.dirname(configPath({ platform, home, env })), 'trusted-bindings.json');
}

function readRecord(options: LocationOptions): BindingRow[] {
  try {
    checkRecordLocation(options);
    const record = parseJson(readFileSync(trustedBindingsPath(options), 'utf8'));
    if (!isRecord(record) || record.version !== 1 || !Array.isArray(record.bindings)) return [];
    const bindings: unknown[] = record.bindings;
    const seen = new Set<string>();
    if (!bindings.every((row: unknown): row is BindingRow => {
      if (!isRecord(row) || typeof row.path !== 'string' || !path.isAbsolute(row.path)
          || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)
          || typeof row.date !== 'string' || !Number.isFinite(Date.parse(row.date)) || seen.has(row.path)) return false;
      seen.add(row.path);
      return true;
    })) return [];
    return bindings;
  } catch { return []; }
}

export function bindingIdentity(binding: string, notRegular = BINDING_NOT_REGULAR): string {
  if (!lstatSync(binding).isFile()) throw new Error(notRegular);
  return path.join(realpathSync.native(path.dirname(binding)), path.basename(binding));
}

export function bindingSnapshot(binding: string, { notRegular = BINDING_NOT_REGULAR, limit }: BindingReadOptions = {}): { path: string; bytes: Buffer } {
  const identity = bindingIdentity(binding, notRegular);
  let fd: number;
  try {
    fd = openSync(identity, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ELOOP' || code === 'EMLINK') throw new Error(notRegular);
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(notRegular);
    if (!limit) return { path: identity, bytes: readFileSync(fd) };
    if (stat.size > limit.bytes) throw new Error(limit.message);

    // Still enforce the limit if the file grows after fstat. The extra byte distinguishes EOF.
    const bytes = Buffer.allocUnsafe(limit.bytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > limit.bytes) throw new Error(limit.message);
    return { path: identity, bytes: bytes.subarray(0, length) };
  } finally { closeSync(fd); }
}

function bindingFingerprint(binding: string) {
  const snapshot = bindingSnapshot(binding);
  return { path: snapshot.path, sha256: sha256Hex(snapshot.bytes) };
}

function checkRecordLocation(options: LocationOptions) {
  const destination = trustedBindingsPath(options);
  const folder = path.dirname(destination);
  assertInsideWorkspaceFolder(path.dirname(folder), folder, destination, { regular: true });
}

export function isBindingAcknowledged(binding: string, options: LocationOptions = {}): boolean {
  try {
    const current = bindingFingerprint(binding);
    return readRecord(options).some((row: BindingRow) => row.path === current.path && row.sha256 === current.sha256);
  } catch { return false; }
}

function writeRecord(bindings: BindingRow[], options: LocationOptions) {
  const destination = trustedBindingsPath(options);
  const folder = path.dirname(destination);
  const check = () => assertInsideWorkspaceFolder(path.dirname(folder), folder, destination, { regular: true });
  check();
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  check();
  const temporary = path.join(folder, `.trusted-bindings-${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temporary, 'wx', TRUST_RECORD_MODE);
    created = true;
    try { writeFileSync(fd, JSON.stringify({ version: 1, bindings }, null, JSON_INDENT) + '\n'); }
    finally { closeSync(fd); }
    check();
    renameSync(temporary, destination);
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}

export function acknowledgeBinding(binding: string, options: AcknowledgeOptions = {}): void {
  const now = options?.now;
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('acknowledgeBinding: now must be a Date');
  const row = { ...bindingFingerprint(binding), date: now.toISOString() };
  // Do not acknowledge bytes changed while the command was displaying or confirming them.
  if ((options.identity !== undefined && row.path !== options.identity)
      || (options.bytes !== undefined && row.sha256 !== sha256Hex(options.bytes))) {
    throw new Error('binding changed; run research-vault trust again');
  }
  writeRecord([...readRecord(options).filter((old: BindingRow) => old.path !== row.path), row], options);
}

export function revokeBinding(binding: string, options: LocationOptions = {}): boolean {
  const resolved = bindingIdentity(binding);
  checkRecordLocation(options);
  const rows = readRecord(options);
  const remaining = rows.filter((row: BindingRow) => row.path !== resolved);
  if (remaining.length === rows.length) return false;
  writeRecord(remaining, options);
  return true;
}
