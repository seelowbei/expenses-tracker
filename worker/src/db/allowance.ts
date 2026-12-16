// The daily allowance and the per-receipt retry cap (spec, "Daily allowance"). Every limit is a condition inside
// the write that uses it, so parallel requests cannot exceed it. `limit` null: no daily limit (the owner).
// Each write shares a batch (one transaction) with the read that explains a refusal, so the two cannot disagree.
import { and, eq, exists, gte, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { singaporeDay } from "../lib/singapore-day";
import type { AllowedMime } from "../lib/sniff";
import type { Db } from "./client";
import { receipts, usageEvents, users, type Receipt } from "./schema";

/** An `uploading` row older than this is treated as abandoned. A ≤ 5 MB Drive upload takes seconds. */
export const STALE_UPLOAD_MS = 2 * 60 * 1000;
export const MAX_RETRIES_PER_RECEIPT = 3;

/** `account_deleted`: the user was deleted while the request was running. */
export type Refusal = "duplicate_receipt" | "retry_limit_reached" | "daily_limit_reached" | "account_deleted";

export interface UploadFile {
  mimeType: AllowedMime;
  sizeBytes: number;
  sha256: string;
}

const account = (db: Db, userId: string) => db.select({ id: users.id }).from(users).where(eq(users.id, userId));

const staleBefore = (now: Date) => new Date(now.getTime() - STALE_UPLOAD_MS).toISOString();

/** Today's events plus uploads in flight, which hold a slot until they finish, fail or go stale. */
function usedSlots(db: Db, userId: string, now: Date): SQL<number> {
  const events = db.select({ n: sql`count(*)` }).from(usageEvents)
    .where(and(eq(usageEvents.userId, userId), eq(usageEvents.day, singaporeDay(now))));
  const inFlight = db.select({ n: sql`count(*)` }).from(receipts)
    .where(and(eq(receipts.userId, userId), eq(receipts.status, "uploading"), gte(receipts.createdAt, staleBefore(now))));
  return sql<number>`(${events}) + (${inFlight})`;
}

const slotLeft = (db: Db, userId: string, limit: number | null, now: Date): SQL =>
  limit === null ? sql`1` : sql`(${usedSlots(db, userId, now)}) < ${limit}`;

const eventsOf = (userId: string, receiptId: string, kind: "upload" | "retry") =>
  and(eq(usageEvents.userId, userId), eq(usageEvents.receiptId, receiptId), eq(usageEvents.kind, kind));

/** Retries since the receipt's last upload: a re-upload past the cap is an upload again, and starts a new set. */
const retriesUsed = (db: Db, userId: string, receiptId: string): SQL<number> => {
  const lastUpload = db.select({ at: sql`coalesce(max(${usageEvents.createdAt}), '')` }).from(usageEvents).where(eventsOf(userId, receiptId, "upload"));
  return sql<number>`(${db.select({ n: sql`count(*)` }).from(usageEvents)
    .where(and(eventsOf(userId, receiptId, "retry"), sql`${usageEvents.createdAt} >= (${lastUpload})`))})`;
};

export async function countUsedSlots(db: Db, userId: string, now: Date): Promise<number> {
  const row = await db.get<{ used: number }>(sql`SELECT ${usedSlots(db, userId, now)} AS used`);
  return row.used;
}

/** Creates the `uploading` receipt, holding a slot. A duplicate is reported as one even with no slot left. */
export async function startUpload(db: Db, userId: string, file: UploadFile, limit: number | null, now: Date):
  Promise<{ receipt: Receipt } | { refused: Refusal; receiptId?: string }> {
  const [inserted, [existing], [user]] = await db.batch([
    // Raw SELECT: Drizzle needs a table to select from. Columns follow the schema order.
    db.insert(receipts)
      .select(sql`SELECT ${crypto.randomUUID()}, ${userId}, NULL, NULL, ${file.mimeType}, ${file.sizeBytes}, ${file.sha256}, 'uploading', 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ${now.toISOString()} WHERE ${and(exists(account(db, userId)), slotLeft(db, userId, limit, now))}`)
      .onConflictDoNothing({ target: [receipts.userId, receipts.sha256] })
      .returning(),
    db.select({ id: receipts.id }).from(receipts).where(and(eq(receipts.userId, userId), eq(receipts.sha256, file.sha256))),
    account(db, userId),
  ]);
  if (inserted[0]) return { receipt: inserted[0] };
  if (!user) return { refused: "account_deleted" };
  // No slot, or an identical upload got there first (UNIQUE user_id, sha256).
  return existing ? { refused: "duplicate_receipt", receiptId: existing.id } : { refused: "daily_limit_reached" };
}

/**
 * Takes over an existing receipt for another upload, holding a slot. A row without a Drive file is reused when its
 * upload failed, or when it has been `uploading` for longer than any real upload takes (the Worker died mid-request),
 * so it never blocks a retry. A failed receipt whose Drive file the user deleted is reusable too: it gets a new file.
 * So is one that has used its retries, from the Singapore day after the last of them.
 * One conditional UPDATE: of two concurrent requests for the same file, only one gets the row, so Drive never
 * receives a second copy that the write-once rule would leave orphaned.
 */
export async function restartUpload(db: Db, userId: string, receiptId: string, file: UploadFile, limit: number | null, now: Date):
  Promise<{ receipt: Receipt } | { refused: Refusal }> {
  const owned = and(eq(receipts.id, receiptId), eq(receipts.userId, userId));
  const reusable = or(
    and(
      isNull(receipts.driveFileId),
      or(eq(receipts.status, "failed"), and(eq(receipts.status, "uploading"), lt(receipts.createdAt, staleBefore(now)))),
    ),
    and(eq(receipts.status, "failed"), eq(receipts.error, "drive_file_missing")),
  );
  const retries = retriesUsed(db, userId, receiptId);
  const capped = sql`${retries} >= ${MAX_RETRIES_PER_RECEIPT}`;
  const retriedToday = exists(db.select({ id: usageEvents.id }).from(usageEvents)
    .where(and(eventsOf(userId, receiptId, "retry"), eq(usageEvents.day, singaporeDay(now)))));
  // Without the Drive file check: past the cap, the old file is kept until the new one is in Drive.
  const startsOver = and(
    capped,
    or(
      and(eq(receipts.status, "failed"), sql`${receipts.error} IS NOT 'unsupported_scanned_pdf'`),
      and(eq(receipts.status, "uploading"), lt(receipts.createdAt, staleBefore(now))),
    ),
  );
  const claimable = and(owned, or(reusable, startsOver));
  const [claimed, [state], [user]] = await db.batch([
    // created_at restarts with the attempt: it makes an in-flight upload look fresh, and identifies the attempt.
    db.update(receipts)
      .set({ status: "uploading", error: null, mimeType: file.mimeType, sizeBytes: file.sizeBytes, createdAt: now.toISOString(),
        driveFileId: sql`CASE WHEN ${capped} THEN ${receipts.driveFileId} END`, driveLink: sql`CASE WHEN ${capped} THEN ${receipts.driveLink} END` })
      .where(and(claimable, or(sql`NOT (${capped})`, sql`NOT ${retriedToday}`), slotLeft(db, userId, limit, now)))
      .returning(),
    db.select({ refused: sql<number>`(${capped}) AND ${retriedToday}`.as("refused") }).from(receipts).where(claimable),
    account(db, userId),
  ]);
  if (claimed[0]) return { receipt: claimed[0] };
  if (!user) return { refused: "account_deleted" };
  if (!state) return { refused: "duplicate_receipt" };
  return { refused: state.refused ? "retry_limit_reached" : "daily_limit_reached" };
}

/** The row as this attempt claimed it: not after a later attempt took over a stale upload. */
const attempt = (r: Receipt) =>
  and(eq(receipts.id, r.id), eq(receipts.userId, r.userId), eq(receipts.status, "uploading"), eq(receipts.createdAt, r.createdAt));

/**
 * The file is in Drive: sets `queued` and records the slot, together. The slot belongs to the day the upload was
 * accepted. Superseded: another attempt has taken the receipt over.
 */
export async function acceptUpload(db: Db, r: Receipt, drive: { id: string; link: string }, now: Date):
  Promise<"accepted" | "superseded" | "account_deleted"> {
  const earlier = db.select({ id: usageEvents.id }).from(usageEvents)
    .where(eventsOf(r.userId, r.id, "upload"));
  // Past the cap, only a re-upload that starts over gets here.
  const isRetry = and(exists(earlier), sql`${retriesUsed(db, r.userId, r.id)} < ${MAX_RETRIES_PER_RECEIPT}`);
  const [queued, , [user]] = await db.batch([
    db.update(receipts)
      .set({ driveFileId: drive.id, driveLink: drive.link, status: "queued", error: null, retryAfter: null })
      .where(attempt(r))
      .returning({ id: receipts.id }),
    // changes() is the update just above: no event unless the receipt was queued.
    db.insert(usageEvents).select(
      sql`SELECT ${crypto.randomUUID()}, ${r.userId}, ${r.id}, CASE WHEN ${isRetry} THEN 'retry' ELSE 'upload' END, ${singaporeDay(now)}, ${now.toISOString()} WHERE changes() = 1`,
    ),
    account(db, r.userId),
  ]);
  if (queued.length) return "accepted";
  return user ? "superseded" : "account_deleted";
}

/** Frees the slot the upload held. A later attempt that took the receipt over is left alone. False when the account is gone. */
export async function failUpload(db: Db, r: Receipt, error: string): Promise<boolean> {
  const [, [user]] = await db.batch([
    db.update(receipts).set({ status: "failed", error }).where(attempt(r)),
    account(db, r.userId),
  ]);
  return user !== undefined;
}

/** Records a retry and re-queues the failed receipt, together. Of two clicks, only one gets a slot. */
export async function retryFailed(db: Db, userId: string, receiptId: string, limit: number | null, now: Date):
  Promise<"queued" | "not_retryable" | "retry_limit_reached" | "daily_limit_reached" | "account_deleted"> {
  const owned = and(eq(receipts.id, receiptId), eq(receipts.userId, userId));
  const retryable = and(
    owned,
    eq(receipts.status, "failed"),
    isNotNull(receipts.driveFileId),
    sql`${receipts.error} IS NOT 'unsupported_scanned_pdf'`,
    sql`${receipts.error} IS NOT 'drive_file_missing'`,
  );
  const retries = retriesUsed(db, userId, receiptId);
  const eligible = db.select({ id: receipts.id }).from(receipts).where(retryable);
  const [recorded, , [state], [user]] = await db.batch([
    db.insert(usageEvents).select(
      sql`SELECT ${crypto.randomUUID()}, ${userId}, ${receiptId}, 'retry', ${singaporeDay(now)}, ${now.toISOString()} WHERE ${and(exists(eligible), sql`${retries} < ${MAX_RETRIES_PER_RECEIPT}`, slotLeft(db, userId, limit, now))}`,
    ).returning({ id: usageEvents.id }),
    // changes() is the insert just above: nothing is queued without a slot.
    db.update(receipts).set({ status: "queued", error: null, retryAfter: null }).where(and(owned, sql`changes() = 1`)),
    db.select({ retries: retries.as("retries") }).from(receipts).where(retryable),
    account(db, userId),
  ]);
  if (recorded.length) return "queued";
  if (!user) return "account_deleted";
  if (!state) return "not_retryable";
  return state.retries >= MAX_RETRIES_PER_RECEIPT ? "retry_limit_reached" : "daily_limit_reached";
}
