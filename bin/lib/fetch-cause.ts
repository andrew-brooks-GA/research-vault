import { HTTP, HTTP_ERROR_MIN } from './http-status.ts';
import type { FetchCause } from './research-contract.ts';
import type { fetchSource } from './fetchsource.ts';
import { errorCode } from './unknowns.ts';

export type FetchOutcome = { reply: Awaited<ReturnType<typeof fetchSource>> } | { error: unknown };

export function fetchCause(outcome: FetchOutcome): FetchCause | undefined {
  if ('error' in outcome) {
    switch (errorCode(outcome.error)) {
      case 'FETCH_TIMEOUT':
      case 'ETIMEDOUT': return 'timeout';
      case 'ECONNRESET':
      case 'ECONNREFUSED':
      case 'EPIPE':
      case 'EAI_AGAIN': return 'connection';
      case 'ENOTFOUND': return 'no-such-host';
      case 'FETCH_REDIRECT': return 'redirect';
      case 'FETCH_BODY_TOO_LARGE': return 'body-too-large';
      default: return 'other';
    }
  }
  const { status } = outcome.reply;
  switch (status) {
    case HTTP.requestTimeout:
    case HTTP.tooManyRequests:
    case HTTP.badGateway:
    case HTTP.serviceUnavailable:
    case HTTP.gatewayTimeout: return 'server-busy';
    case HTTP.notFound:
    case HTTP.gone: return 'not-found';
    case HTTP.unauthorized:
    case HTTP.forbidden: return 'not-allowed';
    default: return status !== undefined && status >= HTTP_ERROR_MIN ? 'http-error' : undefined;
  }
}

export function isTransient(cause: FetchCause | undefined): boolean {
  return cause === 'timeout' || cause === 'connection' || cause === 'server-busy';
}
