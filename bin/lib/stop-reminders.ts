import { lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { replaceFile } from './atomic-file.ts';
import { assertInsideWorkspaceFolder } from './containment.ts';
import { sha256Hex } from './hash.ts';
import { MS_PER_DAY } from './time.ts';
import { bindingSnapshot, trustedBindingsPath } from './trust.ts';
import { MIB } from './units.ts';

const SESSION_HASH_LENGTH = 32;
const SESSION_FILE_SUFFIX = '.txt';
const FINDING_KEY_LENGTH = 64;
const REMINDER_DAYS = 30;
const FOLDER_MODE = 0o700;
const FILE_MODE = 0o600;
const SIZE_ERROR = 'stop-reminders file is larger than 1 MiB';

function isHex(value: string, length: number): boolean {
  return value.length === length && !/[^a-f0-9]/.test(value);
}

function readKeys(path: string): Set<string> | undefined {
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const { bytes } = bindingSnapshot(path, { limit: { bytes: MIB, message: SIZE_ERROR } });
  const lines = bytes.toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (!lines.every(line => isHex(line, FINDING_KEY_LENGTH))) throw new Error('invalid stop-reminders key');
  return new Set(lines);
}

function pruneReminders(folder: string, current: string, now: Date, check: (path: string) => void): void {
  const cutoff = now.getTime() - REMINDER_DAYS * MS_PER_DAY;
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (path === current || !name.endsWith(SESSION_FILE_SUFFIX)
        || !isHex(name.slice(0, -SESSION_FILE_SUFFIX.length), SESSION_HASH_LENGTH)) continue;
    try {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry?.isFile() || entry.mtimeMs >= cutoff) continue;
      check(path);
      unlinkSync(path);
    } catch { /* Another stop can remove the same file. */ }
  }
}

export function stopReminders(session: unknown, now: Date) {
  if (typeof session !== 'string' || !session) return undefined;
  const config = dirname(trustedBindingsPath());
  const folder = join(config, 'stop-reminders');
  const path = join(folder, sha256Hex(session).slice(0, SESSION_HASH_LENGTH) + SESSION_FILE_SUFFIX);
  const check = (candidate: string) => {
    assertInsideWorkspaceFolder(dirname(config), config);
    assertInsideWorkspaceFolder(config, folder, candidate, { regular: true });
  };
  try {
    check(path);
    const keys = readKeys(path) ?? new Set<string>();
    return {
      keys,
      save(added: readonly string[]) {
        try {
          check(path);
          mkdirSync(folder, { recursive: true, mode: FOLDER_MODE });
          check(path);
          // Pick up keys another stop has saved since this stop read the file.
          const current = readKeys(path);
          const content = [...new Set([...(current ?? keys), ...added])].join('\n') + '\n';
          if (content.length > MIB) return;
          replaceFile(path, content, { check, mode: FILE_MODE });
          if (current === undefined) pruneReminders(folder, path, now, check);
        } catch { /* The block is already printed. A write failure leaves the reminder due. */ }
      },
    };
  } catch { return undefined; }
}
