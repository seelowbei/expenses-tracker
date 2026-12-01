import { describe, expect, it } from "vitest";
import { nextSingaporeMidnight, singaporeDay } from "../src/lib/singapore-day";

describe("Singapore day", () => {
  it.each([
    ["2026-12-01T15:59:59.000Z", "2026-12-01", "2026-12-01T16:00:00.000Z"],
    ["2026-12-01T15:59:59.999Z", "2026-12-01", "2026-12-01T16:00:00.000Z"],
    ["2026-12-01T16:00:00.000Z", "2026-12-02", "2026-12-02T16:00:00.000Z"],
    // The AI quota's reset (00:00 UTC, 08:00 SGT) changes nothing.
    ["2026-12-01T23:59:59.999Z", "2026-12-02", "2026-12-02T16:00:00.000Z"],
    ["2026-12-02T00:00:00.000Z", "2026-12-02", "2026-12-02T16:00:00.000Z"],
    ["2026-12-31T16:00:00.000Z", "2027-01-01", "2027-01-01T16:00:00.000Z"],
    ["2028-02-28T16:00:00.000Z", "2028-02-29", "2028-02-29T16:00:00.000Z"],
  ])("%s is %s and resets at %s", (at, day, resetsAt) => {
    expect(singaporeDay(new Date(at))).toBe(day);
    expect(nextSingaporeMidnight(new Date(at))).toBe(resetsAt);
  });
});
