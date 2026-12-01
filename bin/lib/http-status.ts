// HTTP statuses used by the server and fetch clients.
export const HTTP = {
  ok: 200,
  multipleChoices: 300,
  seeOther: 303,
  badRequest: 400,
  forbidden: 403,
  notFound: 404,
  methodNotAllowed: 405,
  conflict: 409,
  internalServerError: 500,
  serviceUnavailable: 503,
} as const;

export const HTTP_REDIRECT_MIN = HTTP.multipleChoices;
export const HTTP_ERROR_MIN = HTTP.badRequest;
