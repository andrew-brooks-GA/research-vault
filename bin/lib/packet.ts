import { dirname, join, resolve } from 'node:path';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { walkEntries, readEntry, writeEntry, TYPE_FOLDER } from './fsutil.ts';
import { loadSchema, fieldOrder } from './schema.ts';
import { buildManifest, writeFolderManifest } from './manifest.ts';
import { assertInsideVault, mayBeInside } from './containment.ts';
import { textValue } from './escape.ts';
import { screenText } from './screen.ts';
import { sha256Hex } from './hash.ts';
import type { ShapedFields } from './validate.ts';

type PacketItem = {
  abs: string;
  e: { id: string; data: ShapedFields; body: string };
  typeFolder: string;
  lines: number[] | null;
};
type Remove = (path: string) => void;

export const RUN_KEY: RegExp = /^run-[A-Za-z0-9]{6,}$/;
// As in the prototype measured in spec 54 (T9): a source of 8,000 bytes or less is copied whole.
export const PACKET_SMALL_BYTES = 8000;
const AROUND = 3;
// A `quote-matched` row for a quote found in a stored body: `<quote hash 8> L<line>@<body hash 8>[ <run key>]: <quote>`.
const LINE_ROW = /^[0-9a-f]{8} L(\d+)@([0-9a-f]{8})(?: (run-[A-Za-z0-9]+))?: /;
export const BODY_HASH_HEX_DIGITS = 8;
const QUOTE_BODY_HASH_GROUP = 2;
const QUOTE_RUN_KEY_GROUP = 3;
const hasTypeFolder = (type: string): type is keyof typeof TYPE_FOLDER => Object.hasOwn(TYPE_FOLDER, type);

// Recursive mkdir can create some parents before failing.
function makePacketFolder(folder: string, remember: (path: string, remove: Remove) => void): void {
  const missing = [];
  for (let path = folder; !existsSync(path); path = dirname(path)) {
    missing.push(path);
    if (dirname(path) === path) break;
  }
  try { mkdirSync(folder, { recursive: true }); }
  finally {
    for (const path of missing.reverse()) {
      if (!existsSync(path)) break;
      remember(path, rmdirSync);
    }
  }
}

// An evidence packet (spec 54 item 5): a copy of the listed entries in which a source's stored text
// is cut to the lines within three of a quote its run checked. Three rules. It is built only when
// every line row on every listed source carries this run's key and the hash of the body as it
// stands, so no excerpt is cut around another draft's quotes or an older text. A round on a packet
// can fail a draft and cannot pass one: an excerpt cannot show that a page lacks something. The
// reviewer's file is not touched: the packet is a vault-shaped directory given to it as the vault.
export function buildPacket(vaultPath: string, entries: readonly { id: string }[], dir: string, runKey: unknown, pluginRoot: string, now?: unknown, beforePublish: () => void = () => {}): { dir: string; entries: number; excerpted: number } {
  if (!RUN_KEY.test(String(runKey))) throw new Error('--packet needs --run <key>: run- and six or more letters or digits');
  const out = resolve(dir);
  if (mayBeInside(vaultPath, out)) throw new Error('--packet: the directory must be outside the vault');
  if (existsSync(out) && readdirSync(out).length) throw new Error(`--packet: ${dir} is not empty`);
  const want = new Set(entries.map((requested: { id: string }) => requested.id));
  const plan: PacketItem[] = [];
  for (const abs of walkEntries(vaultPath)) {
    const entry = readEntry(abs);
    if (!want.has(entry.id)) continue;
    // The packet keeps the vault's layout, so a type with no entry folder (`constructor` too, S-13) refuses it before any write.
    if (entry.data.excerpt_of) throw new Error(`no packet: ${entry.id} is an excerpt, which is for a round on the whole vault`);
    const type = String(entry.data.type);
    if (!hasTypeFolder(type)) throw new Error(`no packet: ${entry.id} has type ${screenText(entry.data.type)}, which is no entry type`);
    const item: PacketItem = { abs, e: entry, typeFolder: TYPE_FOLDER[type], lines: null };
    if (entry.data.type === 'source') {
      const rows = (entry.data.verifications || []).filter((verification: Record<string, unknown>) => verification.method === 'quote-matched').map((verification: Record<string, unknown>) => LINE_ROW.exec(`${verification.notes || ''}`)).filter((match: RegExpExecArray | null) => match !== null);
      const bodyHash = sha256Hex(entry.body).slice(0, BODY_HASH_HEX_DIGITS);
      const other = rows.find((match: RegExpExecArray) => match[QUOTE_RUN_KEY_GROUP] !== runKey || match[QUOTE_BODY_HASH_GROUP] !== bodyHash);
      if (other) throw new Error(`no packet: ${entry.id} has a quote row ${other[QUOTE_RUN_KEY_GROUP] !== runKey ? `of ${other[QUOTE_RUN_KEY_GROUP] || 'no run'}, not of ${runKey}` : 'for an earlier text of its body'}`);
      if (rows.length && Buffer.byteLength(entry.body) > PACKET_SMALL_BYTES) item.lines = rows.map((match: RegExpExecArray) => {
        const line = match[1];
        if (line === undefined) throw new Error('buildPacket: expected a quote line capture');
        return Number(line);
      });
    }
    plan.push(item);
  }
  if (!plan.some((plannedEntry: PacketItem) => plannedEntry.lines)) throw new Error(`no packet: no listed source holds a quote row of ${runKey} on a text over ${PACKET_SMALL_BYTES} bytes, so there is nothing to cut`);
  const schema = loadSchema(pluginRoot, { vaultPath });
  let excerpted = 0;
  const created: { path: string; remove: Remove; stat: BigIntStats }[] = [];
  const remember = (path: string, remove: Remove) => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat) created.push({ path, remove, stat });
  };
  try {
    for (const { abs, e: entry, typeFolder, lines } of plan) {
      const folder = join(out, typeFolder);
      assertInsideVault(out, folder);
      makePacketFolder(folder, remember);
      const to = join(folder, `${entry.id}.md`);
      if (!lines) {
        assertInsideVault(out, to);
        copyFileSync(abs, to, constants.COPYFILE_EXCL);
        remember(to, unlinkSync);
        continue;
      }
      const body = entry.body.split('\n');
      const keep = new Set<number>();
      for (const at of lines) for (let nearbyLine = Math.max(1, at - AROUND); nearbyLine <= Math.min(body.length, at + AROUND); nearbyLine++) keep.add(nearbyLine);
      const cut = [`# ${screenText(textValue(entry.data.title))}`, '', `Excerpt of the stored page text: the lines within ${AROUND} of a quote this run checked, each with its line number in the stored body. The rest is left out, so this excerpt cannot show that the page lacks something.`, ''];
      let last = 0;
      for (const lineNumber of [...keep].sort((left: number, right: number) => left - right)) {
        if (last && lineNumber > last + 1) cut.push('[...]');
        const row = body[lineNumber - 1];
        if (row === undefined) throw new Error('buildPacket: expected a stored body line');
        cut.push(`L${lineNumber}: ${row}`);
        last = lineNumber;
      }
      writeEntry(to, entry.data, cut.join('\n') + '\n', fieldOrder(schema, 'source'), out, { exclusive: true });
      remember(to, unlinkSync);
      excerpted++;
    }
    // What must hold before the packet can be used; when it throws, the copies are removed below.
    beforePublish();
    // The atomic writer owns its temporary files. Manifest publication is the final write.
    writeFolderManifest(out, buildManifest(out, now));
  } catch (err) {
    // Remove only tracked files and empty directories, even if another writer added to the packet.
    // The cleanup guards need a concurrent path change or a failed removal to refuse an operation.
    for (const { path, remove, stat } of created.reverse()) {
      try {
        if (remove === unlinkSync) assertInsideVault(out, path);
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (current?.dev === stat.dev && current.ino === stat.ino) remove(path);
      } catch { /* keep the original publication error */ }
    }
    throw err;
  }
  return { dir: out, entries: plan.length, excerpted };
}
