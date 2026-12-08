import type { LedgerDailyTotal, LedgerPaymentTotal } from "../../../worker/src/contracts/ledger";
import { shiftMonth } from "./format";

export interface Range { from: string; to: string }

const DAY = 86_400_000;
const toTime = (day: string) => Date.parse(`${day}T00:00:00Z`);
const fromTime = (time: number) => new Date(time).toISOString().slice(0, 10);
export const addDays = (day: string, days: number) => fromTime(toTime(day) + days * DAY);
const daysBetween = (from: string, to: string) => Math.round((toTime(to) - toTime(from)) / DAY);
const monthSpan = (from: string, to: string) =>
  (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));

/**
 * The part of the range up to today, and the period just before it, the same length.
 * A range of whole months already over compares with the same number of whole months before it
 * (November with October). Another range starting on the 1st compares with the same days of the
 * previous month(s), so "This month" on Dec 8 compares Dec 1–8 with Nov 1–8.
 * Other ranges compare with the same number of days ending the day before. Null for a range that is all in the future.
 */
export function comparisonRanges(range: Range, today: string): { current: Range; previous: Range } | null {
  const to = range.to < today ? range.to : today;
  if (to < range.from) return null;
  const length = daysBetween(range.from, to) + 1;
  const dayBefore = addDays(range.from, -1);
  if (range.from.endsWith("-01")) {
    const from = `${shiftMonth(range.from.slice(0, 7), -(monthSpan(range.from, range.to) + 1))}-01`;
    const wholeMonths = to === range.to && addDays(range.to, 1).endsWith("-01");
    const end = wholeMonths ? dayBefore : addDays(from, length - 1);
    return { current: { from: range.from, to }, previous: { from, to: end < dayBefore ? end : dayBefore } };
  }
  return { current: { from: range.from, to }, previous: { from: addDays(range.from, -length), to: dayBefore } };
}

export interface CurrencyComparison {
  current: bigint;
  previous: bigint;
  categories: Map<string, { current: bigint; previous: bigint }>;
}

/** Totals per currency and category for both periods. `current` rows past `currentTo` (future-dated entries) are left out. */
export function compareTotals(current: LedgerDailyTotal[], previous: LedgerDailyTotal[], currentTo: string) {
  const result = new Map<string, CurrencyComparison>();
  const add = (row: LedgerDailyTotal, key: "current" | "previous") => {
    const group = result.get(row.currency) ?? { current: 0n, previous: 0n, categories: new Map() };
    const category = group.categories.get(row.category_id) ?? { current: 0n, previous: 0n };
    const amount = BigInt(row.total_minor);
    group[key] += amount;
    category[key] += amount;
    group.categories.set(row.category_id, category);
    result.set(row.currency, group);
  };
  for (const row of current) if (row.date <= currentTo) add(row, "current");
  for (const row of previous) add(row, "previous");
  return result;
}

/** Percentage change to one decimal, or null when there is nothing positive to compare with. */
export function percentChange(current: bigint, previous: bigint): number | null {
  if (previous <= 0n) return null;
  // Integer basis points first keeps it exact for large sums; then round half away from zero to one decimal.
  const bp = Number(((current - previous) * 10000n) / previous);
  return Math.sign(bp) * Math.round(Math.abs(bp) / 10) / 10;
}

export interface Bucket extends Range { label: string }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const short = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8))}`;

/** Monday-to-Sunday weeks (clipped to the range) up to 92 days, calendar months beyond that. Labels are short; bars carry full dates for screen readers. */
export function timelineBuckets(range: Range): { unit: "week" | "month"; buckets: Bucket[] } {
  const buckets: Bucket[] = [];
  if (daysBetween(range.from, range.to) < 92) {
    for (let start = range.from; start <= range.to;) {
      const weekday = (new Date(toTime(start)).getUTCDay() + 6) % 7; // Monday = 0
      const sunday = addDays(start, 6 - weekday);
      const end = sunday < range.to ? sunday : range.to;
      buckets.push({ from: start, to: end, label: short(start) });
      start = addDays(end, 1);
    }
    return { unit: "week", buckets };
  }
  for (let month = range.from.slice(0, 7); month <= range.to.slice(0, 7); month = shiftMonth(month, 1)) {
    const last = addDays(`${shiftMonth(month, 1)}-01`, -1);
    buckets.push({
      from: `${month}-01` < range.from ? range.from : `${month}-01`,
      to: last < range.to ? last : range.to,
      label: MONTHS[Number(month.slice(5)) - 1]!,
    });
  }
  return { unit: "month", buckets };
}

/** Sum of each bucket per currency, in bucket order. */
export function timelineSeries(daily: LedgerDailyTotal[], buckets: Bucket[]) {
  const series = new Map<string, bigint[]>();
  for (const row of daily) {
    const index = buckets.findIndex((b) => row.date >= b.from && row.date <= b.to);
    if (index < 0) continue;
    const values = series.get(row.currency) ?? buckets.map(() => 0n);
    values[index] = values[index]! + BigInt(row.total_minor);
    series.set(row.currency, values);
  }
  return series;
}

const METHOD_LABELS: Record<string, string> = { cash: "Cash", card: "Card", ewallet: "E-wallet", bank_transfer: "Bank transfer", other: "Other" };
export const paymentLabel = (method: string | null) => (method === null ? "Not recorded" : METHOD_LABELS[method] ?? method);

/** Payment methods per currency, largest first, "Not recorded" last. */
export function paymentSplit(rows: LedgerPaymentTotal[]) {
  const result = new Map<string, { method: string | null; total: bigint; count: number }[]>();
  for (const row of rows) {
    const list = result.get(row.currency) ?? [];
    list.push({ method: row.payment_method, total: BigInt(row.total_minor), count: row.entry_count });
    result.set(row.currency, list);
  }
  for (const list of result.values()) {
    list.sort((a, b) => Number(a.method === null) - Number(b.method === null) || (a.total === b.total ? 0 : a.total > b.total ? -1 : 1));
  }
  return result;
}
