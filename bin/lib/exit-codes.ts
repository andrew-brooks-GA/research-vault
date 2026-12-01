// The command did its work.
export const EXIT_OK = 0;
// The command ran and found issues, refused, failed a step, or got a declined prompt.
export const EXIT_FAIL = 1;
// The command could not do the work: wrong usage, bad input, a missing condition or an unexpected error.
export const EXIT_ERROR = 2;

export type ExitCode = typeof EXIT_OK | typeof EXIT_FAIL | typeof EXIT_ERROR;
