// Issue 65 (spec 47 D2): an asciicast (v3, or v2, whose events have the same shape) read as text: the secret scan
// and the transcript. Pure; `teach cast` and `teach lint` call it.

import { findSecrets, secretSafe, TOKEN_SHAPES } from './secrets.ts';
import type { SecretValues } from './secrets.ts';
import { isRecord, parseJson } from './unknowns.ts';

const ASCIICAST_V2 = 2;
const ASCIICAST_V3 = 3;

type CastEvent = [number, string, string, ...unknown[]];
const CAST_EVENT_DATA_INDEX = 2;
type CastHit = { kind: string; at: number | 'header' };

// Spec 47 F3 and D1: the one player release a workspace may hold in assets/, by file name and sha256.
export const PLAYER_VERSION: '3.18.0' = '3.18.0';
export const PLAYER_FILES: Record<'asciinema-player.min.js' | 'asciinema-player.css', string> = {
  'asciinema-player.min.js': '752c9b528b664f5b16f27c68ba22fc7973d1d6063a1c3e4795a4c8015943acf6',
  'asciinema-player.css': '981fe7bc6042048b2a373b6da297f747e324e90a8b6264e833e3a92cec22dfb9',
};

// CSI and OSC sequences, and the charset designations tput sgr0 prints (ESC ( B).
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[()*+][0-9A-Za-z]/g;

function parseCastLine(line: string): unknown {
  try { return parseJson(line); } catch { throw new Error('asciicast line is not JSON'); }
}

// { header, events }, each event [time, code, data]; throws on a cast that does not parse.
export function parseCast(text: string, values: SecretValues = []): { header: Record<string, unknown>; events: CastEvent[] } {
  const lines = text.split('\n').filter((line: string) => line.trim() && !line.startsWith('#'));
  const parsed = parseCastLine(lines[0] ?? '');
  const header = isRecord(parsed) ? parsed : undefined;
  const version = header?.version;
  if (!header || (version !== ASCIICAST_V2 && version !== ASCIICAST_V3)) throw new Error(`asciicast version ${secretSafe(String(version), values)} (expected 2 or 3)`);
  const isEvent = (value: unknown): value is CastEvent => {
    const eventFields: unknown[] = Array.isArray(value) ? value : [];
    const [time, code, data] = eventFields;
    return typeof time === 'number' && Number.isFinite(time) && typeof code === 'string' && typeof data === 'string';
  };
  const events = lines.slice(1).map((eventLine: string, i: number) => {
    const parsedEvent = parseCastLine(eventLine);
    if (!isEvent(parsedEvent)) throw new Error(`event ${i} is not [time, code, data]`);
    return parsedEvent;
  });
  return { header, events };
}

const strings = (value: unknown): string[] => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []);

// Each needle found: { kind, at }, `at` the index (from 0) of the event where the match starts, or 'header'. `needles`
// are literal values; a hit on one has kind `needle N` (from 1), so a hit line never repeats the value. The o and i
// events are joined in order with escape sequences removed. Individual events also supply token shapes whose
// boundaries are lost in the join.
export function scanCast(text: string, needles: readonly string[] = [], examples?: ReadonlySet<string>): CastHit[] {
  const empty = needles.indexOf('');
  if (empty !== -1) throw new Error(`needle ${empty + 1} is empty`);
  const values = needles.map((needle: string, i: number): [string, string] => [`needle ${i + 1}`, needle]);
  const { header, events } = parseCast(text, values);
  let joined = '';
  const chunks: { offset: number; event: number; text: string }[] = [];
  events.forEach(([, code, data]: CastEvent, i: number) => {
    if (code !== 'o' && code !== 'i') return;
    const eventText = data.replace(ESCAPES, '');
    chunks.push({ offset: joined.length, event: i, text: eventText });
    joined += eventText;
  });
  const heads = strings(header).map((headerText: string) => headerText.replace(ESCAPES, ''));
  const scan = (candidateText: string) => findSecrets(candidateText, values, examples, { first: true });
  const headerKinds = new Set(heads.flatMap((head: string) => scan(head).map(({ kind }) => kind)));
  const eventMatches = new Map(scan(joined).map(({ kind, index }) => [kind, index]));
  // A marked example in the joined text can look like an unmarked fragment in a single event.
  const joinedShapes = examples?.size ? new Set(findSecrets(joined).map(({ kind, index }) => `${kind}:${index}`)) : undefined;
  const eventShapes = new Map<string, number>();
  for (const chunk of chunks) {
    for (const { kind, index } of findSecrets(chunk.text, [], examples)) {
      if (eventMatches.has(kind) || eventShapes.has(kind) || joinedShapes?.has(`${kind}:${chunk.offset + index}`)) continue;
      eventShapes.set(kind, chunk.event);
    }
  }
  const hits: CastHit[] = [];
  for (const kind of [...Object.keys(TOKEN_SHAPES), ...values.map(([name]) => name)]) {
    if (headerKinds.has(kind)) hits.push({ kind, at: 'header' });
    const pos = eventMatches.get(kind);
    if (pos === undefined) {
      const at = eventShapes.get(kind);
      if (at !== undefined) hits.push({ kind, at });
    } else {
      const chunk = chunks.findLast(({ offset }) => offset <= pos);
      if (!chunk) throw new Error('scanCast: no event starts at or before a match');
      hits.push({ kind, at: chunk.event });
    }
  }
  return hits;
}

// The output events as plain text for a <pre>: escape sequences removed, CRLF a line break, other control characters
// dropped. ponytail: a line overwritten after a bare CR shows both texts run together; render a terminal if that bites.
export function castTranscript(text: string): string {
  return parseCast(text).events.filter((castEvent: CastEvent) => castEvent[1] === 'o').map((outputEvent: CastEvent) => outputEvent[CAST_EVENT_DATA_INDEX]).join('')
    .replace(ESCAPES, '').replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}
