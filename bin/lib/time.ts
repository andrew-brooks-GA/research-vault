export const ISO_DAY_LENGTH = 10;

const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

export const MS_PER_SECOND = 1000;
export const MS_PER_MINUTE = SECONDS_PER_MINUTE * MS_PER_SECOND;
export const MS_PER_HOUR = MINUTES_PER_HOUR * MS_PER_MINUTE;
export const MS_PER_DAY = HOURS_PER_DAY * MS_PER_HOUR;

// The UTC day of a date as YYYY-MM-DD.
export const isoDay = (date: Pick<Date, 'toISOString'>): string => date.toISOString().slice(0, ISO_DAY_LENGTH);
