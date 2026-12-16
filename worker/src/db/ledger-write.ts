import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { LedgerFields, type LedgerPatch } from "../contracts/ledger-write";
import type { SavedFields } from "../agent/format";
import type { Db } from "./client";
import { categories, ledgerEntries as ledger, receipts, type Receipt } from "./schema";

/**
 * Called after each successful save of an AI entry with a receipt. `firstReview` marks the save that first sets
 * `reviewed_at` (L2b and L3 learn from it); `coreChanged` says whether this save changed the total, date or currency.
 */
export type OnReview = (review: { receipt: Receipt; saved: SavedFields; firstReview: boolean; coreChanged: boolean }) => Promise<void>;

export async function saveLedgerEntry(db: Db, userId: string, id: string, patch: LedgerPatch, onReview?: OnReview) {
  const owned = and(eq(ledger.userId, userId), eq(ledger.id, id));
  const current = await db.select().from(ledger).where(owned).get();
  if (!current) return "not_found";
  const visibleCategory = (categoryId: string) => and(eq(categories.id, categoryId), or(eq(categories.userId, userId), isNull(categories.userId)));
  for (const categoryId of new Set([current.categoryId, patch.category_id ?? current.categoryId])) {
    if (!await db.select({ id: categories.id }).from(categories).where(visibleCategory(categoryId)).get()) return "not_found";
  }
  let receipt: Receipt | undefined;
  if (current.receiptId) {
    receipt = await db.select().from(receipts).where(and(eq(receipts.userId, userId), eq(receipts.id, current.receiptId))).get();
    if (!receipt) return "not_found";
    if (receipt.status !== "done" && receipt.status !== "needs_review") return "receipt_busy";
  }
  if (current.updatedAt !== patch.expected_updated_at) return "entry_changed";
  if (patch.currency !== undefined && patch.currency !== current.currency &&
    (!patch.confirm_currency || patch.total_minor === undefined || patch.tax_minor === undefined || patch.line_items === undefined)) return "currency_confirmation_required";
  let storedItems: unknown;
  try { storedItems = current.lineItems === null ? null : JSON.parse(current.lineItems); }
  catch { return "invalid_stored_entry"; }
  const before = { merchant: current.merchant, txn_date: current.txnDate, txn_time: current.txnTime, currency: current.currency,
    total_minor: current.totalMinor, tax_minor: current.taxMinor, category_id: current.categoryId,
    payment_method: current.paymentMethod, line_items: storedItems, notes: current.notes };
  const { expected_updated_at, confirm_review, confirm_currency, ...edits } = patch;
  const parsed = LedgerFields.safeParse({ ...before, ...edits });
  if (!parsed.success) return "invalid_body";
  const values = parsed.data;
  const changed = (Object.keys(edits) as (keyof typeof values)[]).some((key) => {
    if (key !== "line_items") return before[key] !== values[key];
    // Compare values, not JSON property order; omitted stored fields stay byte-for-byte intact.
    const items = values.line_items;
    if (!Array.isArray(storedItems) || items === null) return storedItems !== items;
    return storedItems.length !== items.length || items.some((item, i) =>
      storedItems[i]?.description !== item.description || storedItems[i]?.amount_minor !== item.amount_minor);
  });
  const stamp = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString();
  const eligibleReceipt = db.select({ id: receipts.id }).from(receipts).where(and(
    eq(receipts.id, ledger.receiptId), eq(receipts.userId, userId), inArray(receipts.status, ["done", "needs_review"]),
  ));
  const [saved] = await db.batch([
    db.update(ledger).set({
      merchant: edits.merchant === undefined ? current.merchant : values.merchant, txnDate: values.txn_date, txnTime: values.txn_time, currency: values.currency,
      totalMinor: values.total_minor, taxMinor: values.tax_minor, categoryId: values.category_id,
      paymentMethod: values.payment_method, lineItems: edits.line_items === undefined ? current.lineItems : values.line_items === null ? null : JSON.stringify(values.line_items),
      notes: edits.notes === undefined ? current.notes : values.notes,
      source: changed && current.source === "ai" ? "ai_edited" : current.source, reviewedAt: stamp, updatedAt: stamp,
    }).where(and(owned, eq(ledger.updatedAt, expected_updated_at),
      or(isNull(ledger.receiptId), exists(eligibleReceipt)),
      exists(db.select({ id: categories.id }).from(categories).where(visibleCategory(values.category_id))),
    )).returning({ id: ledger.id }),
    // changes() refers to the immediately preceding conditional UPDATE in this atomic batch.
    // A losing save must not resolve review, even when two requests compute the same timestamp.
    db.update(receipts).set({ status: "done", error: null, retryAfter: null }).where(and(
      eq(receipts.userId, userId), eq(receipts.id, current.receiptId ?? ""), eq(receipts.status, "needs_review"), sql`changes() = 1`,
    )),
  ]);
  if (!saved.length) return "entry_changed";
  if (receipt && (current.source === "ai" || current.source === "ai_edited")) {
    await onReview?.({
      receipt,
      saved: { txn_date: values.txn_date, currency: values.currency, total_minor: values.total_minor, tax_minor: values.tax_minor },
      firstReview: current.reviewedAt === null,
      coreChanged: before.total_minor !== values.total_minor || before.txn_date !== values.txn_date || before.currency !== values.currency,
    });
  }
  return "saved";
}
