/** Five-field cron (minute hour day-of-month month day-of-week) evaluated in an IANA time zone. */
export * as Cron from "./cron"

export interface Expression {
  readonly minute: ReadonlySet<number>
  readonly hour: ReadonlySet<number>
  readonly day: ReadonlySet<number>
  readonly month: ReadonlySet<number>
  readonly weekday: ReadonlySet<number>
  readonly anyDay: boolean
  readonly anyWeekday: boolean
}

const field = (text: string, min: number, max: number) => {
  const values = new Set<number>()
  for (const part of text.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
    if (!match) throw new Error(`Invalid cron field "${text}"`)
    const start = match[1] === "*" ? min : Number(match[2])
    const end = match[1] === "*" ? max : match[3] === undefined ? (match[4] ? max : start) : Number(match[3])
    const step = match[4] === undefined ? 1 : Number(match[4])
    if (start < min || end > max || start > end || step < 1) throw new Error(`Cron field "${text}" is outside ${min}-${max}`)
    for (let value = start; value <= end; value += step) values.add(value)
  }
  return values
}

export function parse(text: string): Expression {
  const parts = text.trim().split(/\s+/)
  if (parts.length !== 5) throw new Error("Cron needs five fields: minute hour day-of-month month day-of-week")
  const weekday = field(parts[4]!, 0, 7)
  if (weekday.delete(7)) weekday.add(0)
  return {
    minute: field(parts[0]!, 0, 59), hour: field(parts[1]!, 0, 23), day: field(parts[2]!, 1, 31),
    month: field(parts[3]!, 1, 12), weekday, anyDay: parts[2] === "*", anyWeekday: parts[4] === "*",
  }
}

export function assertTimezone(timezone: string) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }) }
  catch { throw new Error(`Unknown time zone "${timezone}"`) }
}

const formatters = new Map<string, Intl.DateTimeFormat>()
function local(time: number, timezone: string) {
  let format = formatters.get(timezone)
  if (!format) formatters.set(timezone, format = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" }))
  const parts = Object.fromEntries(format.formatToParts(time).map((part) => [part.type, part.value]))
  return { month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday!) }
}

const MINUTE = 60_000
/** The first matching minute strictly after `after`, or null if none falls within two years. */
export function next(expression: Expression, timezone: string, after: number): number | null {
  let time = Math.floor(after / MINUTE) * MINUTE + MINUTE
  const end = after + 2 * 366 * 24 * 60 * MINUTE
  while (time <= end) {
    const at = local(time, timezone)
    const dayMatches = expression.anyDay && expression.anyWeekday ? true
      : expression.anyDay ? expression.weekday.has(at.weekday)
        : expression.anyWeekday ? expression.day.has(at.day)
          : expression.day.has(at.day) || expression.weekday.has(at.weekday)
    // Skip whole local days and hours that cannot match; minute steps stay correct across DST changes.
    if (!expression.month.has(at.month) || !dayMatches) time += ((23 - at.hour) * 60 + 60 - at.minute) * MINUTE
    else if (!expression.hour.has(at.hour)) time += (60 - at.minute) * MINUTE
    else if (!expression.minute.has(at.minute)) time += MINUTE
    else return time
  }
  return null
}

export interface Schedule { readonly cron: string; readonly timezone: string }
export function nextRun(schedule: Schedule | undefined, after: number) {
  if (!schedule) return null
  return next(parse(schedule.cron), schedule.timezone, after)
}
export function validateSchedule(schedule: Schedule | undefined) {
  if (!schedule) return
  assertTimezone(schedule.timezone)
  if (nextRun(schedule, Date.now()) === null) throw new Error("The schedule never runs within two years")
}
