import rrulePkg, { type Options } from "rrule";
import { Temporal } from "temporal-polyfill";

const { RRule } = rrulePkg;

interface Occurrence {
  dueAt: Date;
  /** The rule from there on. One that ends after a number of times has fewer left. */
  repeatRule: string;
}

const MOST_TIMES = 1_000;
const FREQUENCIES = [RRule.HOURLY, RRule.DAILY, RRule.WEEKLY, RRule.MONTHLY, RRule.YEARLY];
const LONGEST_MONTHS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Whether we can tell when it comes next. More often than every hour is no reminder. */
export function isRepeatRule(repeatRule: string): boolean {
  try {
    const options = RRule.parseString(clean(repeatRule));
    const { freq, count, interval } = options;
    if (freq === undefined || !FREQUENCIES.includes(freq)) return false;
    if ((count ?? 1) < 1 || (count ?? 1) > MOST_TIMES || (interval ?? 1) < 1) return false;
    return !mayNeverCome(options) && nextOccurrence(repeatRule, new Date(), new Date(0), "UTC") !== null;
  } catch {
    return false;
  }
}

/**
 * `rrule` looks for the next time until the year 9999, and the whole server waits for it. So a day that is
 * not there, like 30 February, is refused, and so are parts that hardly anyone uses and that can rule each
 * other out, like every 7 days on a Tuesday, from a Monday.
 */
function mayNeverCome(options: Partial<Options>): boolean {
  const { freq = RRule.DAILY, interval, bymonth, bymonthday, byweekday, byhour, byminute, bysecond } = options;
  const { byyearday, byweekno, bysetpos, byeaster } = options;
  if ([byyearday, byweekno, byeaster].some((part) => part !== undefined && part !== null)) return true;
  const isWithin = (part: number | number[] | null | undefined, from: number, to: number) =>
    [part ?? []].flat().every((value) => value >= from && value <= to);
  if (!isWithin(byhour, 0, 23) || !isWithin(byminute, 0, 59) || !isWithin(bysecond, 0, 59) || !isWithin(bymonth, 1, 12)) return true;
  if (byweekday && bymonthday) return true;
  const isHourly = freq === RRule.HOURLY;
  const isShort = freq === RRule.DAILY || isHourly;
  if (isShort && (bysetpos || ((interval ?? 1) > 1 && (byweekday || bymonth || bymonthday || (isHourly && byhour))))) return true;
  const days = [bymonthday ?? []].flat();
  const months = [bymonth ?? []].flat();
  const longest = Math.max(...(months.length > 0 ? months : [1]).map((month) => LONGEST_MONTHS[month - 1] ?? 0));
  return days.length > 0 && days.every((day) => Math.abs(day) > longest || day === 0);
}

/**
 * When an RFC 5545 rule comes next after `after`, on the clock of the user: Monday at 5 in India is still
 * Sunday in UTC, and 8 o'clock stays 8 o'clock when the clocks change. Null when it is over or cannot be read.
 */
export function nextOccurrence(repeatRule: string, dueAt: Date, after: Date, timezone: string): Occurrence | null {
  const text = clean(repeatRule);
  let options: Partial<Options>;
  try {
    options = RRule.parseString(text);
  } catch {
    // Rules were not always checked before they were saved. One like that comes once.
    return null;
  }
  const start = toClock(dueAt, timezone);
  start.setUTCMilliseconds(0);
  options.dtstart = start;
  options.tzid = null;
  if (options.until && /UNTIL=\d{8}T\d{6}Z/i.test(text)) options.until = toClock(options.until, timezone);
  else if (options.until && !/UNTIL=\d{8}T/i.test(text)) options.until = new Date(options.until.getTime() + 86_399_000);

  const from = toClock(after, timezone);
  const rule = new RRule(options);
  if (!options.count) {
    const next = rule.after(from, false);
    return next && { dueAt: fromClock(next, timezone), repeatRule };
  }
  const all = rule.all();
  const index = all.findIndex((time) => time > from);
  const next = all[index];
  if (!next) return null;
  return {
    dueAt: fromClock(next, timezone),
    repeatRule: text.replace(/COUNT=\d+/i, `COUNT=${options.count - index}`),
  };
}

function clean(repeatRule: string): string {
  return repeatRule.trim().replace(/^RRULE:/i, "");
}

/** What the clock of the user shows, as if that were UTC, because `rrule` counts in UTC only. */
function toClock(date: Date, timezone: string): Date {
  const shown = Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(timezone).toPlainDateTime();
  return new Date(shown.toZonedDateTime("UTC").epochMilliseconds);
}

function fromClock(clock: Date, timezone: string): Date {
  const shown = Temporal.Instant.fromEpochMilliseconds(clock.getTime()).toZonedDateTimeISO("UTC").toPlainDateTime();
  return new Date(shown.toZonedDateTime(timezone).epochMilliseconds);
}
