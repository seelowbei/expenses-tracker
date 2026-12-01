// The daily allowance runs on Singapore days (UTC+8, no DST). Not the AI quota's day, which is UTC (pipeline/timing.ts).

const OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The Singapore calendar date, `YYYY-MM-DD`. */
export function singaporeDay(now: Date): string {
  return new Date(now.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/** The next 00:00 in Singapore, strictly after `now`, as ISO-8601 UTC. */
export function nextSingaporeMidnight(now: Date): string {
  const day = Math.floor((now.getTime() + OFFSET_MS) / DAY_MS);
  return new Date((day + 1) * DAY_MS - OFFSET_MS).toISOString();
}
