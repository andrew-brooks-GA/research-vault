export const ISO_DAY_LENGTH = 10;

// The UTC day of a date as YYYY-MM-DD.
export const isoDay = (date: Pick<Date, 'toISOString'>): string => date.toISOString().slice(0, ISO_DAY_LENGTH);
