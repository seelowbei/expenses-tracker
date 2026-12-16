// L3: soft review reasons quieted per user and receipt format (spec, "Learning from corrections", L3).
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { merchantKey, savedAsExtracted, softReasons, type SavedFields, type SoftReason } from "../agent/format";
import type { Db } from "./client";
import { storedExtraction, type ReceiptFormat } from "./format-rules";
import { reviewReasonStreaks as streaks, type Receipt } from "./schema";

const formatOf = (userId: string, f: ReceiptFormat) => and(eq(streaks.userId, userId), eq(streaks.merchantKey, f.merchantKey),
  eq(streaks.mimeType, f.mimeType), eq(streaks.currency, f.currency));

/** The user's streak for each soft reason of a format, in one primary-key read. */
export async function streaksFor(db: Db, userId: string, format: ReceiptFormat): Promise<Map<string, number>> {
  const rows = await db.select({ reason: streaks.reason, streak: streaks.streak }).from(streaks).where(formatOf(userId, format));
  return new Map(rows.map((r) => [r.reason, r.streak]));
}

const StoredReasons = z.array(z.string().max(40)).max(20);
function reasonList(stored: string | null): string[] {
  if (!stored || stored.length > 2048) return [];
  try {
    const parsed = StoredReasons.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

type ReceiptReasons = Pick<Receipt, "mimeType" | "rawExtraction" | "reviewReasons" | "suppressedReasons">;

function receiptFormat(receipt: ReceiptReasons) {
  const raw = storedExtraction(receipt.rawExtraction);
  const key = raw ? merchantKey(raw.merchant) : "";
  return raw && key ? { raw, format: { merchantKey: key, mimeType: receipt.mimeType, currency: raw.currency } } : null;
}

function setStreaks(db: Db, userId: string, format: ReceiptFormat, reasons: readonly SoftReason[], streak: "add" | 0, now: Date) {
  const updatedAt = now.toISOString();
  return db.insert(streaks).values(reasons.map((reason) => ({ userId, ...format, reason, streak: streak === "add" ? 1 : 0, updatedAt })))
    .onConflictDoUpdate({
      target: [streaks.userId, streaks.merchantKey, streaks.mimeType, streaks.currency, streaks.reason],
      set: { streak: streak === "add" ? sql`${streaks.streak} + 1` : 0, updatedAt },
    });
}

/**
 * On the first reviewed save: every soft reason the receipt had (raised or quieted) adds 1 to its streak when the user
 * kept the model's total, date and currency, and goes back to 0 when they changed one of them.
 */
export async function learnReviewStreaks(db: Db, lesson: { userId: string; receipt: ReceiptReasons; saved: SavedFields; now: Date }) {
  const found = receiptFormat(lesson.receipt);
  if (!found) return;
  const reasons = softReasons([...reasonList(lesson.receipt.reviewReasons), ...reasonList(lesson.receipt.suppressedReasons)]);
  if (!reasons.length) return;
  await setStreaks(db, lesson.userId, found.format, reasons, savedAsExtracted(found.raw, lesson.saved) ? "add" : 0, lesson.now);
}

/** A later save changed the total, date or currency of a receipt L3 quieted: that check was needed after all. */
export async function resetQuietedStreaks(db: Db, userId: string, receipt: ReceiptReasons, now: Date) {
  const found = receiptFormat(receipt);
  const reasons = softReasons(reasonList(receipt.suppressedReasons));
  if (!found || !reasons.length) return;
  await db.update(streaks).set({ streak: 0, updatedAt: now.toISOString() })
    .where(and(formatOf(userId, found.format), inArray(streaks.reason, reasons)));
}
