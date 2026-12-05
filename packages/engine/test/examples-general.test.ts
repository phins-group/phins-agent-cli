// Keeps the general-agent demos honest: their oracle answers, rubric figures and config follow from their files.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { Config } from "../src/settings/config"

const root = path.resolve(import.meta.dir, "../../../examples/general")
const read = (file: string) => readFileSync(path.join(root, file), "utf8")
const csv = (file: string) => {
  const [header, ...lines] = read(file).trimEnd().split(/\r?\n/)
  const names = header!.split(",")
  return lines.map((line) => Object.fromEntries(line.split(",").map((value, index) => [names[index]!, value])))
}

test("data-analysis oracle follows from orders.csv under the stated rules", () => {
  const lines = read("data-analysis/orders.csv").trimEnd().split(/\r?\n/).slice(1)
  const rows = csv("data-analysis/orders.csv")
  const unique = rows.filter((_, index) => lines.indexOf(lines[index]!) === index)
  const done = unique.filter((row) => row.status === "completed")
  const revenue = (row: Record<string, string>) => Number(row.quantity) * Number(row.unit_price_vnd)
  const group = (key: (row: Record<string, string>) => string) => {
    const totals: Record<string, number> = {}
    for (const row of done) totals[key(row)] = (totals[key(row)] ?? 0) + revenue(row)
    return totals
  }
  const products = group((row) => row.product!)
  const rate = (status: string) => Math.round(unique.filter((row) => row.status === status).length / unique.length * 10_000) / 10_000
  const expected = JSON.parse(read("data-analysis/expected.json"))
  expect({
    rows_in_file: rows.length, duplicate_rows: rows.length - unique.length, orders: unique.length,
    completed_orders: done.length, total_revenue_vnd: done.reduce((sum, row) => sum + revenue(row), 0),
    revenue_by_month_vnd: group((row) => row.order_date!.slice(0, 7)),
    revenue_by_region_vnd: group((row) => row.region || "Unknown"),
    top_product_by_revenue: Object.entries(products).sort((a, b) => b[1] - a[1])[0]![0],
    cancellation_rate: rate("cancelled"), refund_rate: rate("refunded"),
  }).toEqual({ ...expected, rules: undefined })
  expect(expected.duplicate_rows).toBe(1)
  expect(expected.revenue_by_region_vnd.Unknown).toBeGreaterThan(0)
})

test("business-flow rubric figures follow from the event log", () => {
  const requests = new Map<string, Map<string, number>>()
  for (const row of csv("business-flow/data/return-events.csv")) {
    const states = requests.get(row.request_id!) ?? new Map<string, number>()
    // A resubmitted request counts from its last submission; other states from their first occurrence.
    if (row.state === "submitted" || !states.has(row.state!)) states.set(row.state!, Date.parse(row.at!.replace(" ", "T") + "Z"))
    requests.set(row.request_id!, states)
  }
  const median = (from: string, to: string) => {
    const hours = [...requests.values()].filter((states) => states.has(from) && states.has(to))
      .map((states) => (states.get(to)! - states.get(from)!) / 3_600_000).sort((a, b) => a - b)
    return hours.length % 2 ? hours[(hours.length - 1) / 2] : (hours[hours.length / 2 - 1]! + hours[hours.length / 2]!) / 2
  }
  expect(median("received", "inspected_ok")).toBe(41.5)
  expect(median("inspected_ok", "refunded")).toBe(46.5)
  expect([...requests.values()].filter((states) => states.has("waiting_customer")).length).toBe(6)
  expect(requests.size).toBe(20)
  const rubric = read("business-flow/rubric.md")
  for (const figure of ["41.5 hours", "46.5 hours", "6 of 20"]) expect(rubric).toContain(figure)
})

test("routine demo config is a valid project config that writes only under outputs", () => {
  const config = Schema.decodeUnknownSync(Config.Info, { onExcessProperty: "error" })(JSON.parse(read("routine/phins.json")))
  const allowed = (config.permissions ?? []).filter((rule) => rule.effect === "allow").map((rule) => `${rule.action}:${rule.resource}`)
  expect(allowed).toEqual(["read:*", "glob:*", "grep:*", "edit:outputs/*"])
})
