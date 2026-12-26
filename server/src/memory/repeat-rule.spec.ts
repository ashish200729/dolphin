import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isRepeatRule, nextOccurrence } from "./repeat-rule.ts";

const INDIA = "Asia/Kolkata";
const next = (rule: string, dueAt: string, { after = dueAt, timezone = INDIA } = {}) =>
  nextOccurrence(rule, new Date(dueAt), new Date(after), timezone);
const nextAt = (...args: Parameters<typeof next>) => next(...args)?.dueAt.getTime() ?? null;
const at = (time: string) => new Date(time).getTime();

describe("repeat rules", () => {
  it("counts the days of the user, not those of UTC", () => {
    // Early on a Monday in India it is still Sunday in UTC.
    assert.equal(nextAt("FREQ=WEEKLY;BYDAY=MO", "2026-12-28T05:00:00+05:30"), at("2027-01-04T05:00:00+05:30"));
    assert.equal(nextAt("FREQ=MONTHLY;BYMONTHDAY=1", "2026-12-01T03:00:00+05:30"), at("2027-01-01T03:00:00+05:30"));
    assert.equal(nextAt("RRULE:FREQ=DAILY;BYHOUR=8;BYMINUTE=0", "2026-12-28T08:00:00+05:30"), at("2026-12-29T08:00:00+05:30"));
    assert.equal(
      nextAt("FREQ=WEEKLY;BYDAY=MO", "2026-12-28T20:00:00-05:00", { timezone: "America/New_York" }),
      at("2027-01-04T20:00:00-05:00"),
    );
  });

  it("stays at the same hour when the clocks change", () => {
    assert.equal(
      nextAt("FREQ=DAILY", "2027-03-13T08:00:00-05:00", { timezone: "America/New_York" }),
      at("2027-03-14T08:00:00-04:00"),
    );
  });

  it("goes on after now when some were missed", () => {
    const after = "2026-12-31T09:00:00+05:30";
    assert.equal(nextAt("FREQ=DAILY", "2026-12-28T08:00:00.250+05:30", { after }), at("2027-01-01T08:00:00+05:30"));
  });

  it("ends when it should", () => {
    const second = next("FREQ=DAILY;COUNT=3", "2026-12-28T08:00:00+05:30");
    assert.equal(second?.repeatRule, "FREQ=DAILY;COUNT=2");
    const third = next(second.repeatRule, second.dueAt.toISOString());
    assert.equal(third?.dueAt.getTime(), at("2026-12-30T08:00:00+05:30"));
    assert.equal(next(third.repeatRule, third.dueAt.toISOString()), null);
    // Until a day means that day too, and a time in UTC is one.
    assert.equal(nextAt("FREQ=DAILY;UNTIL=20261229", "2026-12-28T08:00:00+05:30"), at("2026-12-29T08:00:00+05:30"));
    assert.equal(nextAt("FREQ=DAILY;UNTIL=20261229T023000Z", "2026-12-28T08:00:00+05:30"), at("2026-12-29T08:00:00+05:30"));
    assert.equal(nextAt("FREQ=DAILY;UNTIL=20261229T022900Z", "2026-12-28T08:00:00+05:30"), null);
  });

  it("takes one that cannot be read for one that is over", () => assert.equal(next("weekly", "2026-12-28T08:00:00+05:30"), null));

  it("knows what it can read", () => {
    for (const rule of ["FREQ=DAILY", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE", "FREQ=HOURLY;INTERVAL=2", "FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0", "FREQ=HOURLY;BYHOUR=9,10,11"]) assert.ok(isRepeatRule(rule), rule);
    for (const rule of ["every day", "daily", "FREQ=OFTEN", "INTERVAL=2", "FREQ=MINUTELY"]) assert.ok(!isRepeatRule(rule), rule);
    assert.ok(isRepeatRule("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29"));
  });

  it("does not keep the server busy with a rule that never comes, or too often", () => {
    const startedAt = Date.now();
    for (const rule of [
      "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30",
      "FREQ=HOURLY;BYMONTH=2;BYMONTHDAY=30",
      "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30;COUNT=5",
      "FREQ=DAILY;COUNT=100000000",
      "FREQ=DAILY;INTERVAL=0",
      "FREQ=DAILY;INTERVAL=7;BYDAY=MO,TU",
      "FREQ=HOURLY;INTERVAL=24;BYHOUR=5",
      "FREQ=HOURLY;BYHOUR=24",
      "FREQ=HOURLY;BYHOUR=-1",
      "FREQ=DAILY;BYMONTH=13",
      "FREQ=DAILY;COUNT=1000;BYMONTH=2;BYMONTHDAY=29;BYDAY=MO",
    ]) {
      assert.ok(!isRepeatRule(rule), rule);
    }
    assert.ok(Date.now() - startedAt < 2_000);
  });
});
