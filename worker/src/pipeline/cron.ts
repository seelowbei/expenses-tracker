// `scheduled` handler (daily, PARK_CRON): purge expired deletion records and sessions, post due recurring entries, sweep crashed receipts, then re-send parked and orphaned ones.
// A system job over all users: every write is still scoped by receipt id and user id.
import { and, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { AccessPolicy } from "../auth/access-policy";
import { purgeExpiredSessions } from "../auth/session";
import type { Db } from "../db/client";
import { purgeDeletedAccounts } from "../db/deleted-accounts";
import { postDueRules } from "../db/recurring";
import { receipts, users } from "../db/schema";
import { log } from "../lib/log";
import { singaporeDay } from "../lib/singapore-day";
import type { ReceiptMessage } from "./message";
import { nextParkTime, PROCESSING_TIMEOUT_MS, QUEUE_RETENTION_MS } from "./timing";

/** Queue sendBatch takes up to 100 messages; D1 binds up to 100 parameters, so ids go 50 at a time. */
const CHUNK = 50;
/** Per run. The beta stays far below this; anything left waits for the next day. */
const MAX_PER_RUN = 1000;

export interface CronResult {
  resent: number;
  stillParked: number;
  timedOut: number;
}

/** The whole daily run. A failed purge must not keep receipts waiting: the next run tries it again. */
export async function runDailyCron(db: Db, queue: Queue<ReceiptMessage>, policy: AccessPolicy, now = new Date()): Promise<CronResult> {
  try {
    log("deleted_accounts_purged", { count: await purgeDeletedAccounts(db, now) });
  } catch (e) {
    log("deleted_accounts_purge_failed", { name: (e as Error).name });
  }
  try {
    log("sessions_purged", { count: await purgeExpiredSessions(db, now) });
  } catch (e) {
    log("sessions_purge_failed", { name: (e as Error).name });
  }
  try {
    log("recurring_posted", { ...await postRecurring(db, policy, now) });
  } catch (e) {
    log("recurring_post_failed", { name: (e as Error).name });
  }
  return runParkCron(db, queue, policy, now);
}

/** Due recurring entries, on today's Singapore date. A blocked user's rules wait, and catch up after an unblock. */
export async function postRecurring(db: Db, policy: AccessPolicy, now = new Date()) {
  const accounts = await db.select({ id: users.id, email: users.email }).from(users);
  const blocked = await policy.blockedAmong(accounts.map((u) => u.email));
  return postDueRules(db, accounts.filter((u) => blocked.has(u.email)).map((u) => u.id), singaporeDay(now), now);
}

export async function runParkCron(db: Db, queue: Queue<ReceiptMessage>, policy: AccessPolicy, now = new Date()): Promise<CronResult> {
  // 1. Receipts stuck in `processing`: the Worker died on every delivery and the message went to the DLQ.
  //    Runs before the re-send, so receipts claimed by this run's own messages are never swept.
  //    receipts has no "started at", so age is measured from upload; a slow receipt swept by mistake
  //    is still finished by its consumer, whose final write sets the real status.
  const timedOut = await db
    .update(receipts)
    .set({ status: "failed", error: "processing_timeout" })
    .where(and(eq(receipts.status, "processing"), lt(receipts.createdAt, new Date(now.getTime() - PROCESSING_TIMEOUT_MS).toISOString())))
    .returning({ id: receipts.id });

  // 2. Parked receipts whose time has come, and orphans: queued for longer than the queue keeps messages
  //    (uploads from before M3 sent anything, or a message lost some other way).
  //    A blocked user's receipts stay as they are: filtered in the query, so they neither get sent nor use up
  //    MAX_PER_RUN, and the first run after an unblock picks them up. One JSON parameter: D1 binds at most 100.
  const accounts = await db.select({ id: users.id, email: users.email }).from(users);
  const blocked = await policy.blockedAmong(accounts.map((u) => u.email));
  const blockedIds = JSON.stringify(accounts.filter((u) => blocked.has(u.email)).map((u) => u.id));
  const due = await db
    .select({ id: receipts.id, userId: receipts.userId })
    .from(receipts)
    .where(
      and(
        eq(receipts.status, "queued"),
        sql`${receipts.userId} NOT IN (SELECT value FROM json_each(${blockedIds}))`,
        or(
          and(isNotNull(receipts.retryAfter), lte(receipts.retryAfter, now.toISOString())),
          and(isNull(receipts.retryAfter), isNotNull(receipts.driveFileId), lt(receipts.createdAt, new Date(now.getTime() - QUEUE_RETENTION_MS).toISOString())),
        ),
      ),
    )
    .orderBy(receipts.retryAfter)
    .limit(MAX_PER_RUN);

  let resent = 0;
  for (let i = 0; i < due.length; i += CHUNK) {
    const chunk = due.slice(i, i + CHUNK);
    // Unparked before the send: the consumer skips receipts that still have retry_after, and a message
    // can arrive before this run's next statement.
    // One batch: D1 counts it as one query (Free: 50 per invocation), and the chunk changes as a whole or not at all.
    const setParked = (retryAfter: string | null, error: string | null) => {
      const updates = [...new Set(chunk.map((r) => r.userId))].map((userId) =>
        db
          .update(receipts)
          .set({ retryAfter, error })
          .where(
            and(
              inArray(receipts.id, chunk.filter((r) => r.userId === userId).map((r) => r.id)),
              eq(receipts.userId, userId),
              eq(receipts.status, "queued"),
            ),
          ),
      );
      // Cast: batch needs a non-empty tuple, and a chunk always has at least one receipt.
      return db.batch(updates as [(typeof updates)[number], ...typeof updates]);
    };
    await setParked(null, null);
    try {
      await queue.sendBatch(chunk.map((r) => ({ body: { receiptId: r.id, userId: r.userId } })));
    } catch (e) {
      log("park_cron_send_failed", { name: (e as Error).name, count: chunk.length });
      await setParked(nextParkTime(now), "queue_unavailable"); // try again tomorrow, with everything after it
      break;
    }
    resent += chunk.length;
  }

  const result = { resent, stillParked: due.length - resent, timedOut: timedOut.length };
  log("park_cron", { ...result });
  return result;
}
