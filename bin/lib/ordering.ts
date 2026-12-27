// Compare strings by UTF-16 code unit.
export const compareText = (left: string, right: string): number => left < right ? -1 : Number(left > right);
