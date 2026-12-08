import { describe, expect, it } from "vitest";
import { addMonths, dueOccurrences, earliestStart, nextOccurrence } from "../src/lib/recurrence";

describe("occurrence dates", () => {
  it("clamps to the month's last day without drifting", () => {
    const dates = ["2026-01-31"];
    for (let i = 0; i < 3; i++) dates.push(nextOccurrence(dates.at(-1)!, "monthly", 31));
    expect(dates).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
    expect(nextOccurrence("2027-12-31", "monthly", 31)).toBe("2028-01-31");
    expect(nextOccurrence("2028-01-31", "monthly", 31)).toBe("2028-02-29");
  });

  it("steps quarterly and yearly, crossing years", () => {
    expect(nextOccurrence("2026-11-15", "quarterly", 15)).toBe("2027-02-15");
    expect(nextOccurrence("2026-11-30", "quarterly", 30)).toBe("2027-02-28");
    expect(nextOccurrence("2028-02-29", "yearly", 29)).toBe("2029-02-28");
    expect(nextOccurrence("2031-02-28", "yearly", 29)).toBe("2032-02-29");
  });

  it("goes back 12 months for the earliest start", () => {
    expect(earliestStart("2026-12-08")).toBe("2025-12-08");
    expect(earliestStart("2028-02-29")).toBe("2027-02-28");
    expect(addMonths("2026-01-15", -1, 15)).toBe("2025-12-15");
  });
});

describe("dueOccurrences", () => {
  const monthly = { frequency: "monthly" as const, dayOfMonth: 8, endDate: null };

  it("posts up to and including today, and returns the next date", () => {
    expect(dueOccurrences(monthly, "2026-10-08", "2026-12-08", 13)).toEqual({ dates: ["2026-10-08", "2026-11-08", "2026-12-08"], next: "2027-01-08" });
    expect(dueOccurrences(monthly, "2026-12-09", "2026-12-08", 13)).toEqual({ dates: [], next: "2026-12-09" });
  });

  it("stops at the end date and ends the rule", () => {
    expect(dueOccurrences({ ...monthly, endDate: "2026-11-30" }, "2026-10-08", "2026-12-08", 13)).toEqual({ dates: ["2026-10-08", "2026-11-08"], next: null });
    expect(dueOccurrences({ ...monthly, endDate: "2027-01-08" }, "2026-12-08", "2026-12-08", 13)).toEqual({ dates: ["2026-12-08"], next: "2027-01-08" });
  });

  it("leaves a capped run still due", () => {
    expect(dueOccurrences(monthly, "2026-01-08", "2026-12-08", 3)).toEqual({ dates: ["2026-01-08", "2026-02-08", "2026-03-08"], next: "2026-04-08" });
  });
});
