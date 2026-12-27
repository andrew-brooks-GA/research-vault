// HTTP statuses used by the server and fetch clients.
export const HTTP = {
  ok: 200,
  multipleChoices: 300,
  seeOther: 303,
  badRequest: 400,
  unauthorized: 401,
  forbidden: 403,
  notFound: 404,
  methodNotAllowed: 405,
  requestTimeout: 408,
  conflict: 409,
  gone: 410,
  tooManyRequests: 429,
  internalServerError: 500,
  badGateway: 502,
  serviceUnavailable: 503,
  gatewayTimeout: 504,
} as const;

export const HTTP_REDIRECT_MIN = HTTP.multipleChoices;
export const HTTP_ERROR_MIN = HTTP.badRequest;
