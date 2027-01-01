import { createHash } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, openSync,
  readSync, readdirSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { EvidenceFile } from './gate-contract.ts';
import { evidenceFileEntry } from './evidence-files.ts';
import { ENTRY_FOLDERS, TYPE_FOLDER, walkEntries } from './fsutil.ts';
import { readReplyFile } from './gate-reply.ts';
import { screenName, screenText } from './screen.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';

export const REVIEW_COPY = 'review-copy';
const REVIEW_COPY_LIST = 'review-copy.json';
const LIST_MAX_BYTES = 16_777_216;
const HASH_BUFFER_BYTES = 65_536;
const SHA256 = /^[a-f0-9]{64}$/;

function fileHash(path: string, buffer: Buffer): string {
  const before = lstatSync(path);
  if (!before.isFile()) throw new Error('must be a regular file');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) {
      throw new Error('changed while it was opened');
    }
    const hash = createHash('sha256');
    let remaining = stat.size;
    while (remaining > 0) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (!count) throw new Error('changed while it was read');
      hash.update(buffer.subarray(0, count));
      remaining -= count;
    }
    if (readSync(fd, buffer, 0, 1, null)) throw new Error('changed while it was read');
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

// The reviewer searches the whole vault for contradictions, so the copy holds every entry.
export function writeReviewCopy(vaultPath: string, folder: string, files: readonly EvidenceFile[], { list = false } = {}): void {
  for (const name of ENTRY_FOLDERS) mkdirSync(join(folder, name), { recursive: true });
  const paths = walkEntries(vaultPath).map(path => {
    const name = relative(vaultPath, path).split(sep).join('/');
    copyFileSync(path, join(folder, name), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    return name;
  });
  for (const file of files) {
    const name = `${TYPE_FOLDER[file.type]}/${file.id}.md`;
    writeFileSync(join(folder, name), evidenceFileEntry(file), { flag: 'wx' });
    paths.push(name);
  }
  if (list) {
    const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
    const hashes = Object.fromEntries(paths.map(name => [name, fileHash(join(folder, name), buffer)]));
    writeFileSync(join(dirname(folder), REVIEW_COPY_LIST), JSON.stringify(hashes) + '\n', { flag: 'wx' });
  }
}

function atPath<Result>(name: string, operation: () => Result): Result {
  try { return operation(); }
  catch (error) {
    const reason = errorCode(error) ?? (error instanceof Error ? screenText(error.message) : 'cannot access');
    throw new Error(`${screenName(name)}: ${reason}`);
  }
}

function readList(path: string): Record<string, unknown> {
  const bytes = readReplyFile(path, LIST_MAX_BYTES);
  let hashes;
  try { hashes = parseJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error('invalid list'); }
  if (!isRecord(hashes) || Object.values(hashes).some(hash => typeof hash !== 'string' || !SHA256.test(hash))) {
    throw new Error('invalid list');
  }
  return hashes;
}

function requireDirectory(path: string): void {
  if (!lstatSync(path).isDirectory()) throw new Error('must be a real directory');
}

function namesIn(path: string): string[] {
  return readdirSync(path, { encoding: 'buffer' }).map(bytes => {
    const name = bytes.toString('utf8');
    if (!Buffer.from(name).equals(bytes)) throw new Error('contains a name that is not UTF-8');
    return name;
  });
}

function checkedFiles(copy: string, hashes: Record<string, unknown>) {
  const folders = atPath(REVIEW_COPY, () => namesIn(copy));
  const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
  return folders.map(name => {
    const label = `${REVIEW_COPY}/${name}`;
    const folder = join(copy, name);
    const files = atPath(label, () => {
      if (!ENTRY_FOLDERS.includes(name)) throw new Error('is not an entry folder');
      requireDirectory(folder);
      return namesIn(folder);
    });
    for (const file of files) {
      const key = `${name}/${file}`;
      atPath(`${REVIEW_COPY}/${key}`, () => {
        if (!Object.hasOwn(hashes, key)) throw new Error('is not in the list');
        if (fileHash(join(folder, file), buffer) !== hashes[key]) throw new Error('differs from the listed SHA-256');
      });
    }
    return { name, files };
  });
}

export function removeReviewCopy(folder: string): string | undefined {
  const copy = join(folder, REVIEW_COPY);
  const list = join(folder, REVIEW_COPY_LIST);
  try {
    const parts = atPath(folder, () => lstatSync(folder, { throwIfNoEntry: false }));
    if (!parts) return undefined;
    if (!parts.isDirectory()) throw new Error(`${screenName(folder)}: must be a real directory`);
    const held = atPath(REVIEW_COPY, () => lstatSync(copy, { throwIfNoEntry: false }));
    if (!atPath(REVIEW_COPY_LIST, () => lstatSync(list, { throwIfNoEntry: false }))) {
      return held ? `${REVIEW_COPY} has no list` : undefined;
    }
    const hashes = atPath(REVIEW_COPY_LIST, () => readList(list));
    if (held) {
      if (!held.isDirectory()) throw new Error(`${REVIEW_COPY}: must be a real directory`);
      const entries = checkedFiles(copy, hashes);
      // Unlink only the names seen in the copy. rmdir leaves anything added since the check.
      for (const { name, files } of entries) {
        const path = join(copy, name);
        const label = `${REVIEW_COPY}/${name}`;
        atPath(REVIEW_COPY, () => requireDirectory(copy));
        atPath(label, () => requireDirectory(path));
        for (const file of files) atPath(`${label}/${file}`, () => unlinkSync(join(path, file)));
        atPath(label, () => rmdirSync(path));
      }
      atPath(REVIEW_COPY, () => rmdirSync(copy));
    }
    atPath(REVIEW_COPY_LIST, () => unlinkSync(list));
  } catch (error) {
    return error instanceof Error ? error.message : 'cannot remove the copy';
  }
  return undefined;
}
