// Addresses and host names as people type them.

const WEB_SCHEMES = ['http', 'https'];
const SWAPPED = 2;
// Schemes whose ids can begin with digits and a slash, like a host's port and path.
const NUMBERED_SCHEMES = new Set(['ark', 'hdl']);

// Whether one character added, left out or replaced, or two neighbours swapped, turns one text into the other.
function isOneTypoFrom(typed: string, meant: string): boolean {
  if (typed === meant) return false;
  let start = 0;
  while (start < typed.length && typed[start] === meant[start]) start++;
  let typedEnd = typed.length;
  let meantEnd = meant.length;
  while (typedEnd > start && meantEnd > start && typed[typedEnd - 1] === meant[meantEnd - 1]) { typedEnd--; meantEnd--; }
  const left = typed.slice(start, typedEnd);
  const right = meant.slice(start, meantEnd);
  if (left.length <= 1 && right.length <= 1) return true;
  return left.length === SWAPPED && right.length === SWAPPED && left[0] === right[1] && left[1] === right[0];
}

// What is wrong with the address of a source, or null. Any scheme may stand, since a source can be a file, a book or an
// item of an MCP server; a slip for http or https may not, nor a host with its port and no scheme.
export function addressProblem(address: string): string | null {
  const scheme = URL.parse(address)?.protocol.slice(0, -1);
  const isNumbered = scheme !== undefined && NUMBERED_SCHEMES.has(scheme);
  if (/^localhost(?::|$)/i.test(address) || (!isNumbered && /^[^\s/?#:]+:\d{1,5}\//.test(address))) {
    return 'it has no scheme; begin it with https:// or http://';
  }
  if (scheme === undefined) return 'it is not a full address, such as https://example.org/page';
  return !WEB_SCHEMES.includes(scheme) && WEB_SCHEMES.some(meant => isOneTypoFrom(scheme, meant)) ? `its scheme is "${scheme}"; did you mean https?` : null;
}

const HOSTS_RULE = 'references.hosts must be a list of host names, such as kubernetes.io, with no scheme, port, path or wildcard';

function isHostName(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('*') && URL.parse(`https://${value}`)?.hostname === value.toLowerCase();
}

// Read the post-edit advisory list without making it a condition of loading the binding.
export function referenceHosts(references: { hosts?: unknown }): { hosts: readonly string[]; problem?: string } {
  const { hosts } = references;
  if (hosts === undefined) return { hosts: [] };
  return Array.isArray(hosts) && hosts.every(isHostName) ? { hosts } : { hosts: [], problem: HOSTS_RULE };
}
