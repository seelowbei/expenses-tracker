// Occurrence dates for recurring rules (spec, "Manual and recurring entries"). Pure calendar arithmetic on
// `YYYY-MM-DD` strings: no time zones, so a date is the Singapore day it names.

export type Frequency = "monthly" | "quarterly" | "yearly";
export const FREQUENCIES = ["monthly", "quarterly", "yearly"] as const;
const STEP: Record<Frequency, number> = { monthly: 1, quarterly: 3, yearly: 12 };

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate(); // month 1–12

/** The date `months` calendar months after `date`'s month, on `dayOfMonth` clamped to that month's last day. */
export function addMonths(date: string, months: number, dayOfMonth: number): string {
  const index = Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1 + months;
  const year = Math.floor(index / 12), month = (index % 12) + 1;
  return `${pad(year, 4)}-${pad(month)}-${pad(Math.min(dayOfMonth, daysIn(year, month)))}`;
}

/** The occurrence after `date`, which must itself be an occurrence of the rule. */
export const nextOccurrence = (date: string, frequency: Frequency, dayOfMonth: number) =>
  addMonths(date, STEP[frequency], dayOfMonth);

/** The earliest allowed `start_date`: the same day 12 calendar months before `today`, clamped. */
export const earliestStart = (today: string) => addMonths(today, -12, Number(today.slice(8, 10)));

export interface Schedule {
  frequency: Frequency;
  dayOfMonth: number;
  endDate: string | null;
}

/**
 * The occurrences to post from `from` (an occurrence) up to `today` and the rule's end, at most `max`, and the
 * rule's next due date after them: null once past the end. Stopped by `max`, the next date is still due.
 */
export function dueOccurrences(rule: Schedule, from: string, today: string, max: number): { dates: string[]; next: string | null } {
  const dates: string[] = [];
  let date = from;
  while (date <= today && (rule.endDate === null || date <= rule.endDate) && dates.length < max) {
    dates.push(date);
    date = nextOccurrence(date, rule.frequency, rule.dayOfMonth);
  }
  return { dates, next: rule.endDate !== null && date > rule.endDate ? null : date };
}
