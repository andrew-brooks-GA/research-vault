// Item visits during replay, including repeated visits to inherited history.
const FILE_REPLAY_ITEMS = 3_000_000;
const STOP_REPLAY_ITEMS = 12_000_000;
// A smaller ceiling bounds expansion of findings and rechecks of judged evidence.
const REPEATED_REPLAY_ITEMS = 500_000;
const TEXT_ITEM_CHARS = 64;
export const REPLAY_LIMIT = Symbol('claims ledger replay limit');
export const STOP_REPLAY_LIMIT = Symbol('Stop hook shared claims replay limit');
export const REPLAY_LIMIT_REASON = 'the ledger is too large to replay';

export type ChargeReplay = (items: number) => void;
function itemBudget(limit: number, shared?: ChargeReplay, exhausted = REPLAY_LIMIT): ChargeReplay {
  let remaining = limit;
  return items => {
    if (items > remaining) {
      shared?.(remaining);
      remaining = 0;
      throw exhausted;
    }
    shared?.(items);
    remaining -= items;
  };
}
export function replayBudget(shared?: ChargeReplay) {
  const charge = itemBudget(FILE_REPLAY_ITEMS, shared);
  return Object.assign(charge, { repeated: itemBudget(REPEATED_REPLAY_ITEMS, charge) });
}
export type ReplayBudget = ReturnType<typeof replayBudget>;
export const stopReplayBudget = () => itemBudget(STOP_REPLAY_ITEMS, undefined, STOP_REPLAY_LIMIT);
export const textItems = (text: string | Buffer) => Math.ceil(text.length / TEXT_ITEM_CHARS);

// Charge the input before making any derived arrays, maps or evidence reads.
export function chargeReplayRows(rows: readonly Readonly<Record<string, unknown>>[], charge: ChargeReplay) {
  // Parsed ledger rows are JSON. Iterate deeply without copying arrays or recursing on nested objects.
  function* children(record: object): Generator<unknown> {
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      charge(textItems(key));
      yield Reflect.get(record, key);
    }
  }
  const stack: Iterator<unknown>[] = [rows.values()];
  while (stack.length) {
    const visit = stack.at(-1)?.next();
    if (!visit || visit.done) {
      stack.pop();
      continue;
    }
    const item: unknown = visit.value;
    charge(1);
    if (typeof item === 'string') charge(textItems(item));
    if (item !== null && typeof item === 'object') {
      stack.push(Array.isArray(item) ? item.values() : children(item));
    }
  }
}
