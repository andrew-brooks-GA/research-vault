// Expected public fields of a workflow result when the clerk reply carries extra data.
export function fieldsTheScriptReads({ status, next, stage, handIns, items, slots }) {
  return { status, next, stage, handIns, items: items.map(({ kind, index, code }) => ({ kind, index, code })),
    ...(slots === undefined ? {} : { slots }) };
}
