/** First delivery plus `max_retries: 3` (wrangler.jsonc / infrastructure/services). */
export const MAX_DELIVERIES = 4;

const BACKOFF_SECONDS = [30, 120, 600] as const;

export function retryDelaySeconds(delivery: number): number {
  return BACKOFF_SECONDS[Math.min(Math.max(delivery, 1), BACKOFF_SECONDS.length) - 1]!;
}

/** Cron schedule (`5 0 * * *`): five minutes after the Workers AI daily reset at 00:00 UTC. */
export const PARK_CRON = "5 0 * * *";

export function nextParkTime(now: Date): string {
  const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 5));
  if (t.getTime() <= now.getTime()) t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString();
}

/** The Workers AI quota day containing `now`: 00:00 UTC up to the next one. Not the Singapore day of the slots. */
export function aiQuotaDay(now: Date): { from: string; to: string } {
  const day = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset)).toISOString();
  return { from: day(0), to: day(1) };
}

/** A receipt still `processing` after this is treated as crashed (the message died in the DLQ). */
export const PROCESSING_TIMEOUT_MS = 60 * 60 * 1000;

/** Queues keep messages for a fixed 24 h on the Free plan; a receipt queued longer has no message left. */
export const QUEUE_RETENTION_MS = 24 * 60 * 60 * 1000;
