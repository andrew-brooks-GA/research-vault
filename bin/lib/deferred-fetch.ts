type FetchRequest = { address: string; checkUrl: (url: string) => void; storedAddress?: string };
export const FETCH_ADDRESS_CHANGED = "the source's address changed while its page was read";
const DEFER_FETCH = new Error('deferred fetch');

export function fetchProbe() {
  let request: FetchRequest | undefined;
  return {
    request: () => request,
    fetch: async (address: string, options: Omit<FetchRequest, 'address'>): Promise<never> => {
      request = { address, ...options };
      throw DEFER_FETCH;
    },
  };
}

export type FetchOutcome<Reply> = { reply: Reply } | { error: unknown };

export async function fetchOutcome<Reply>(read: () => Promise<Reply>): Promise<FetchOutcome<Reply>> {
  try { return { reply: await read() }; }
  catch (error) { return { error: error ?? DEFER_FETCH }; }
}

export function replayFetch<Reply>(address: string, outcome: FetchOutcome<Reply>) {
  const acceptsAddress = (requested: string | undefined) => requested === address;
  const fetch = async (requested: string): Promise<Reply> => {
    if (!acceptsAddress(requested)) throw new Error(FETCH_ADDRESS_CHANGED);
    if ('error' in outcome) throw outcome.error;
    return outcome.reply;
  };
  return Object.assign(fetch, { acceptsAddress });
}
