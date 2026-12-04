import { assertSafeUrl } from './ssrfguard.ts';

const ADDRESS_LENGTH_MAX = 2048; // The limit is 2048 URL characters.
type PolicyCode = 'invalid-address' | 'policy-refused';

function refuse(code: PolicyCode): never {
  throw Object.assign(new Error(code), { code });
}

export function checkFetchPolicy(address: string): URL {
  let parsed: URL;
  try { parsed = new URL(address); }
  catch { return refuse('invalid-address'); }
  // URL normalizes an explicit HTTPS port 443 to an empty port.
  if ([...address].length > ADDRESS_LENGTH_MAX || parsed.protocol !== 'https:'
      || parsed.username || parsed.password || parsed.port || parsed.hostname.endsWith('.')) return refuse('policy-refused');
  try { return assertSafeUrl(address); }
  catch { return refuse('policy-refused'); }
}
