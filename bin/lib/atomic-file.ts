import { randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, linkSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { errorCode } from './unknowns.ts';

const FILE_PERMISSIONS_MASK = 0o7777;
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS']);
const ATOMIC_PREFIX = '.rv-atomic-';
const UUID_TEMPORARY_SUFFIX = String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$`;
const ATOMIC_TEMPORARY = new RegExp(`^\\${ATOMIC_PREFIX}${UUID_TEMPORARY_SUFFIX}`);
const OPERATION_TEMPORARY = new RegExp(String.raw`\.md\.${UUID_TEMPORARY_SUFFIX}`);

type Content = string | Uint8Array;
export type AtomicOptions = {
  check?: (path: string) => void;
  mode?: number | undefined;
  temporary?: string;
  write?: (descriptor: number, content: Content) => void;
};
type CreateOptions = AtomicOptions & {
  // Compatibility copy: readers can see an incomplete file. A failed copy can leave that
  // file at the destination, causing EEXIST on the next attempt while the file remains.
  copyWithoutLinks?: boolean;
};

function withTemporary(
  path: string, content: Content, { check, mode, temporary = join(dirname(path), `${ATOMIC_PREFIX}${randomUUID()}.tmp`), write = writeFileSync }: AtomicOptions,
  publish: (temporary: string, path: string) => void,
): void {
  check?.(temporary);
  const descriptor = openSync(temporary, 'wx', mode);
  try {
    try { write(descriptor, content); } finally { closeSync(descriptor); }
    check?.(temporary);
    check?.(path);
    publish(temporary, path);
  } finally {
    try { check?.(temporary); unlinkSync(temporary); }
    catch { /* Cleanup cannot change the publication result. */ }
  }
}

export function replaceFile(path: string, content: Content, options: AtomicOptions = {}): void {
  let { mode } = options;
  if (mode === undefined) {
    const destination = lstatSync(path, { throwIfNoEntry: false });
    if (destination?.isFile()) mode = destination.mode & FILE_PERMISSIONS_MASK;
  }
  withTemporary(path, content, { ...options, mode }, renameSync);
}

function linkFile(temporary: string, destination: string, copyWithoutLinks = false): void {
  try { linkSync(temporary, destination); }
  catch (error) {
    if (!copyWithoutLinks || !LINK_UNSUPPORTED.has(errorCode(error) ?? '')) throw error;
    copyFileSync(temporary, destination, constants.COPYFILE_EXCL);
  }
}

export function createFile(path: string, content: Content, options: CreateOptions = {}): void {
  withTemporary(path, content, options, (temporary, destination) => linkFile(temporary, destination, options.copyWithoutLinks));
}

export function publishRecoverably(path: string, content: Content, check: (path: string) => void, published: () => void): void {
  withTemporary(path, content, { check, temporary: `${path}.${randomUUID()}.tmp` }, (temporary, destination) => {
    linkFile(temporary, destination);
    published();
  });
}

export function atomicTemporaryKind(name: string): 'atomic' | 'operation' | null {
  if (ATOMIC_TEMPORARY.test(name)) return 'atomic';
  if (OPERATION_TEMPORARY.test(name)) return 'operation';
  return null;
}
