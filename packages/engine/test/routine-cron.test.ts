import { expect, test } from "bun:test"
import { Cron } from "../src/jobs/cron"

const at = (iso: string) => Date.parse(iso)
const next = (cron: string, timezone: string, after: string) => {
  const value = Cron.next(Cron.parse(cron), timezone, at(after))
  return value === null ? null : new Date(value).toISOString()
}

test("weekday mornings in Ho Chi Minh City skip the weekend", () => {
  // Friday 2026-12-04 09:00 local is past 08:00, so the next run is Monday 08:00 local (01:00 UTC).
  expect(next("0 8 * * 1-5", "Asia/Ho_Chi_Minh", "2026-12-04T02:00:00Z")).toBe("2026-12-07T01:00:00.000Z")
  expect(next("0 8 * * 1-5", "Asia/Ho_Chi_Minh", "2026-12-04T00:30:00Z")).toBe("2026-12-04T01:00:00.000Z")
})

test("steps, lists and ranges", () => {
  expect(next("*/15 * * * *", "UTC", "2026-12-04T10:07:00Z")).toBe("2026-12-04T10:15:00.000Z")
  expect(next("5,35 9-10 * * *", "UTC", "2026-12-04T10:36:00Z")).toBe("2026-12-05T09:05:00.000Z")
  expect(next("0 0 1 */3 *", "UTC", "2026-12-04T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z")
})

test("day-of-month and day-of-week both restricted means either matches; 7 is Sunday", () => {
  // 2026-12-06 is a Sunday; the 15th comes later.
  expect(next("0 12 15 * 7", "UTC", "2026-12-04T00:00:00Z")).toBe("2026-12-06T12:00:00.000Z")
})

test("a local time skipped by daylight saving moves to the next existing match", () => {
  // America/New_York skips 02:00-03:00 on 2027-03-14; the 02:30 run happens the next day.
  expect(next("30 2 * * *", "America/New_York", "2027-03-13T12:00:00Z")).toBe("2027-03-15T06:30:00.000Z")
})

test("invalid expressions and time zones are rejected; impossible dates never run", () => {
  expect(() => Cron.parse("0 8 * *")).toThrow("five fields")
  expect(() => Cron.parse("61 * * * *")).toThrow("outside")
  expect(() => Cron.parse("0 8 * * mon")).toThrow("Invalid")
  expect(() => Cron.assertTimezone("Mars/Base")).toThrow("Unknown time zone")
  expect(next("0 0 31 2 *", "UTC", "2026-12-04T00:00:00Z")).toBeNull()
  expect(() => Cron.validateSchedule({ cron: "0 0 31 2 *", timezone: "UTC" })).toThrow("never runs")
})
