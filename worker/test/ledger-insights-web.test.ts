import { describe, expect, it } from "vitest";
import type { LedgerDailyTotal } from "../src/contracts/ledger";
import { compareTotals, comparisonRanges, paymentSplit, percentChange, timelineBuckets, timelineSeries } from "../../web/src/ledger/insights";

const day = (date: string, total: number, currency = "SGD", category = "sys_other"): LedgerDailyTotal =>
  ({ date, category_id: category, currency, total_minor: total, entry_count: 1 });

describe("comparisonRanges", () => {
  it("compares a month in progress with the same days of the previous month", () => {
    expect(comparisonRanges({ from: "2026-12-01", to: "2026-12-31" }, "2026-12-08"))
      .toEqual({ current: { from: "2026-12-01", to: "2026-12-08" }, previous: { from: "2026-11-01", to: "2026-11-08" } });
  });
  it("compares whole past months with the whole months before them", () => {
    expect(comparisonRanges({ from: "2026-11-01", to: "2026-11-30" }, "2026-12-08")?.previous).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(comparisonRanges({ from: "2026-03-01", to: "2026-03-31" }, "2026-12-08")?.previous).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(comparisonRanges({ from: "2026-01-01", to: "2026-03-31" }, "2026-12-08")?.previous).toEqual({ from: "2025-10-01", to: "2025-12-31" });
  });
  it("compares the 1-year preset with the same days a year earlier", () => {
    expect(comparisonRanges({ from: "2026-01-01", to: "2026-12-08" }, "2026-12-08")?.previous).toEqual({ from: "2025-01-01", to: "2025-12-08" });
  });
  it("compares rolling ranges with the same number of days just before", () => {
    expect(comparisonRanges({ from: "2026-11-08", to: "2026-12-08" }, "2026-12-08")?.previous).toEqual({ from: "2026-10-08", to: "2026-11-07" });
  });
  it("clamps the same days to a shorter previous month", () => {
    expect(comparisonRanges({ from: "2026-03-01", to: "2026-03-31" }, "2026-03-30")?.previous).toEqual({ from: "2026-02-01", to: "2026-02-28" });
  });
  it("returns null for a future range", () => {
    expect(comparisonRanges({ from: "2027-01-01", to: "2027-01-31" }, "2026-12-08")).toBeNull();
  });
});

describe("compareTotals and percentChange", () => {
  it("keeps currencies apart and leaves out future-dated current rows", () => {
    const result = compareTotals(
      [day("2026-12-02", 1200), day("2026-12-03", 500, "JPY"), day("2026-12-20", 9999)],
      [day("2026-11-02", 1000), day("2026-11-03", 300, "SGD", "sys_groceries")],
      "2026-12-08",
    );
    expect(result.get("SGD")).toEqual({ current: 1200n, previous: 1300n, categories: new Map([
      ["sys_other", { current: 1200n, previous: 1000n }], ["sys_groceries", { current: 0n, previous: 300n }],
    ]) });
    expect(result.get("JPY")?.previous).toBe(0n);
  });
  it("rounds to one decimal and has no change without a positive base", () => {
    expect(percentChange(1099n, 1000n)).toBe(9.9);
    expect(percentChange(500n, 1000n)).toBe(-50);
    expect(percentChange(50302n, 31207n)).toBe(61.2);
    expect(percentChange(1825n, 1934n)).toBe(-5.6);
    expect(percentChange(500n, 0n)).toBeNull();
  });
});

describe("timeline", () => {
  it("splits short ranges into Monday-to-Sunday weeks clipped to the range", () => {
    const { unit, buckets } = timelineBuckets({ from: "2026-12-01", to: "2026-12-31" });
    expect(unit).toBe("week");
    expect(buckets.map((b) => [b.from, b.to])).toEqual([
      ["2026-12-01", "2026-12-06"], ["2026-12-07", "2026-12-13"], ["2026-12-14", "2026-12-20"], ["2026-12-21", "2026-12-27"], ["2026-12-28", "2026-12-31"],
    ]);
    expect(timelineSeries([day("2026-12-06", 100), day("2026-12-07", 50), day("2026-12-08", 25), day("2026-12-31", 5, "JPY")], buckets))
      .toEqual(new Map([["SGD", [100n, 75n, 0n, 0n, 0n]], ["JPY", [0n, 0n, 0n, 0n, 5n]]]));
  });
  it("uses calendar months clipped to the range for long ranges", () => {
    const { unit, buckets } = timelineBuckets({ from: "2025-11-15", to: "2026-03-10" });
    expect(unit).toBe("month");
    expect(buckets).toEqual([
      { from: "2025-11-15", to: "2025-11-30", label: "Nov" }, { from: "2025-12-01", to: "2025-12-31", label: "Dec" }, { from: "2026-01-01", to: "2026-01-31", label: "Jan" },
      { from: "2026-02-01", to: "2026-02-28", label: "Feb" }, { from: "2026-03-01", to: "2026-03-10", label: "Mar" },
    ]);
  });
});

describe("paymentSplit", () => {
  it("sorts methods by amount with unrecorded last, per currency", () => {
    const split = paymentSplit([
      { currency: "SGD", payment_method: null, total_minor: 9000, entry_count: 3 },
      { currency: "SGD", payment_method: "cash", total_minor: 100, entry_count: 1 },
      { currency: "SGD", payment_method: "card", total_minor: 800, entry_count: 2 },
    ]);
    expect(split.get("SGD")?.map((m) => m.method)).toEqual(["card", "cash", null]);
  });
});
