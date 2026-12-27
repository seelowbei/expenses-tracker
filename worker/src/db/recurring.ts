// Manual entries and recurring rules (spec, "Manual and recurring entries"). Every write is scoped by the session's
// user id and checks category visibility inside the statement, so a concurrent change cannot slip past a pre-check.
import { and, asc, desc, eq, exists, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { LedgerFields } from "../contracts/ledger-write";
import { MAX_ACTIVE_RULES, type RecurringCreate, type RecurringPatch, type RecurringRule } from "../contracts/recurring";
import { dueOccurrences } from "../lib/recurrence";
import type { Db } from "./client";
import { categories, ledgerEntries as ledger, recurringExpenses as rules, users } from "./schema";
import type { z } from "zod";

export const MAX_POSTED_PER_RUN = 13;

const visibleCategory = (userId: string, categoryId: string) =>
  and(eq(categories.id, categoryId), or(eq(categories.userId, userId), isNull(categories.userId)));

async function categoryVisible(db: Db, userId: string, categoryId: string) {
  return !!await db.select({ id: categories.id }).from(categories).where(visibleCategory(userId, categoryId)).get();
}

export async function createManualEntry(db: Db, userId: string, values: z.infer<typeof LedgerFields>): Promise<string | null> {
  const id = crypto.randomUUID(), stamp = new Date().toISOString();
  const saved = await db.insert(ledger).select(db.select({
    id: sql`${id}`.as("id"), userId: sql`${userId}`.as("user_id"), receiptId: sql`null`.as("receipt_id"),
    categoryId: categories.id, merchant: sql`${values.merchant}`.as("merchant"),
    txnDate: sql`${values.txn_date}`.as("txn_date"), txnTime: sql`${values.txn_time}`.as("txn_time"),
    currency: sql`${values.currency}`.as("currency"), totalMinor: sql`${values.total_minor}`.as("total_minor"), taxMinor: sql`${values.tax_minor}`.as("tax_minor"),
    paymentMethod: sql`${values.payment_method}`.as("payment_method"),
    lineItems: sql`${values.line_items === null ? null : JSON.stringify(values.line_items)}`.as("line_items"),
    confidence: sql`null`.as("confidence"), source: sql`'manual'`.as("source"), notes: sql`${values.notes}`.as("notes"),
    createdAt: sql`${stamp}`.as("created_at"), updatedAt: sql`${stamp}`.as("updated_at"), reviewedAt: sql`${stamp}`.as("reviewed_at"),
    recurringId: sql`null`.as("recurring_id"),
  }).from(categories).where(visibleCategory(userId, values.category_id))).returning({ id: ledger.id });
  return saved.length ? id : null;
}

/**
 * One statement per date, posting the rule's entry from its current values. Posted entries are confirmed: the person
 * confirmed the amount when creating the rule. `ON CONFLICT DO NOTHING` on the (recurring_id, txn_date) index makes a
 * repeat a no-op; `dueGuard` stops a run whose view of the rule is stale.
 */
function postEntries(db: Db, rule: { id: string; userId: string }, dates: string[], stamp: string, dueGuard?: string) {
  const visible = db.select({ id: categories.id }).from(categories).where(and(
    eq(categories.id, rules.categoryId), or(eq(categories.userId, rules.userId), isNull(categories.userId))));
  return dates.map((date) => db.insert(ledger).select(db.select({
    id: sql`${crypto.randomUUID()}`.as("id"), userId: rules.userId, receiptId: sql`null`.as("receipt_id"),
    categoryId: rules.categoryId, merchant: rules.merchant, txnDate: sql`${date}`.as("txn_date"), txnTime: sql`null`.as("txn_time"),
    currency: rules.currency, totalMinor: rules.totalMinor, taxMinor: sql`null`.as("tax_minor"), paymentMethod: rules.paymentMethod,
    lineItems: sql`null`.as("line_items"), confidence: sql`null`.as("confidence"), source: sql`'recurring'`.as("source"), notes: rules.notes,
    createdAt: sql`${stamp}`.as("created_at"), updatedAt: sql`${stamp}`.as("updated_at"), reviewedAt: sql`${stamp}`.as("reviewed_at"),
    recurringId: rules.id,
  }).from(rules).where(and(eq(rules.id, rule.id), eq(rules.userId, rule.userId),
    dueGuard === undefined ? undefined : eq(rules.nextDueDate, dueGuard), exists(visible))))
    .onConflictDoNothing().returning({ id: ledger.id }));
}

type CreateResult = { rule: RecurringRule; entriesPosted: number } | { error: "not_found" | "recurring_limit_reached" };

export async function createRule(db: Db, userId: string, values: RecurringCreate, today: string): Promise<CreateResult> {
  const id = crypto.randomUUID(), stamp = new Date().toISOString();
  const dayOfMonth = Number(values.start_date.slice(8, 10));
  const endDate = values.end_date ?? null;
  const { dates, next } = dueOccurrences({ frequency: values.frequency, dayOfMonth, endDate }, values.start_date, today, MAX_POSTED_PER_RUN);
  // Selected from the user's own row, so the limit and the category check are conditions inside the insert.
  const active = db.select({ n: sql`count(*)` }).from(rules).where(and(eq(rules.userId, userId), isNotNull(rules.nextDueDate)));
  const [inserted, ...posted] = await db.batch([
    db.insert(rules).select(db.select({
      id: sql`${id}`.as("id"), userId: users.id, categoryId: sql`${values.category_id}`.as("category_id"),
      merchant: sql`${values.merchant}`.as("merchant"), currency: sql`${values.currency}`.as("currency"),
      totalMinor: sql`${values.total_minor}`.as("total_minor"), paymentMethod: sql`${values.payment_method}`.as("payment_method"),
      notes: sql`${values.notes}`.as("notes"), frequency: sql`${values.frequency}`.as("frequency"),
      dayOfMonth: sql`${dayOfMonth}`.as("day_of_month"), startDate: sql`${values.start_date}`.as("start_date"),
      endDate: sql`${endDate}`.as("end_date"), nextDueDate: sql`${next}`.as("next_due_date"),
      createdAt: sql`${stamp}`.as("created_at"), updatedAt: sql`${stamp}`.as("updated_at"),
    }).from(users).where(and(eq(users.id, userId), sql`(${active}) < ${MAX_ACTIVE_RULES}`,
      exists(db.select({ id: categories.id }).from(categories).where(visibleCategory(userId, values.category_id))))))
      .returning({ id: rules.id }),
    ...postEntries(db, { id, userId }, dates, stamp),
  ]);
  if (inserted.length !== 1) {
    return { error: await categoryVisible(db, userId, values.category_id) ? "recurring_limit_reached" : "not_found" };
  }
  const rule = await readRule(db, userId, id);
  if (!rule) return { error: "not_found" };
  return { rule, entriesPosted: posted.reduce((sum, rows) => sum + rows.length, 0) };
}

const ruleColumns = {
  id: rules.id, merchant: rules.merchant, category_id: rules.categoryId, category_name: categories.name,
  currency: rules.currency, total_minor: rules.totalMinor, payment_method: rules.paymentMethod, notes: rules.notes,
  frequency: rules.frequency, day_of_month: rules.dayOfMonth, start_date: rules.startDate, end_date: rules.endDate,
  next_due_date: rules.nextDueDate, created_at: rules.createdAt, updated_at: rules.updatedAt,
};
const ruleCategory = and(eq(categories.id, rules.categoryId), or(eq(categories.userId, rules.userId), isNull(categories.userId)));

export function readRule(db: Db, userId: string, id: string): Promise<RecurringRule | undefined> {
  return db.select(ruleColumns).from(rules).innerJoin(categories, ruleCategory)
    .where(and(eq(rules.userId, userId), eq(rules.id, id))).get();
}

export function listRules(db: Db, userId: string): Promise<RecurringRule[]> {
  return db.select(ruleColumns).from(rules).innerJoin(categories, ruleCategory).where(eq(rules.userId, userId))
    .orderBy(sql`${rules.nextDueDate} IS NULL`, asc(rules.nextDueDate), desc(rules.endDate), desc(rules.createdAt), asc(rules.id))
    .limit(100);
}

type PatchResult = RecurringRule | "not_found" | "rule_changed" | "rule_ended" | "invalid_end_date";

/** Edits apply to occurrences posted later; entries already posted keep their values. */
export async function patchRule(db: Db, userId: string, id: string, patch: RecurringPatch): Promise<PatchResult> {
  const owned = and(eq(rules.userId, userId), eq(rules.id, id));
  const current = await db.select().from(rules).where(owned).get();
  if (!current) return "not_found";
  if (patch.category_id !== undefined && !await categoryVisible(db, userId, patch.category_id)) return "not_found";
  if (current.updatedAt !== patch.expected_updated_at) return "rule_changed";
  if (current.nextDueDate === null) return "rule_ended";
  const endDate = patch.end_date === undefined ? current.endDate : patch.end_date;
  if (endDate !== null && endDate < current.startDate) return "invalid_end_date";
  const stamp = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString();
  const categoryId = patch.category_id ?? current.categoryId;
  const saved = await db.update(rules).set({
    merchant: patch.merchant ?? current.merchant, categoryId,
    totalMinor: patch.total_minor ?? current.totalMinor,
    paymentMethod: patch.payment_method === undefined ? current.paymentMethod : patch.payment_method,
    notes: patch.notes === undefined ? current.notes : patch.notes,
    // From the stored value, not `current`: the cron may have moved it since the read.
    endDate, nextDueDate: sql`CASE WHEN ${endDate} IS NOT NULL AND ${endDate} < ${rules.nextDueDate} THEN NULL ELSE ${rules.nextDueDate} END`, updatedAt: stamp,
  }).where(and(owned, eq(rules.updatedAt, patch.expected_updated_at), isNotNull(rules.nextDueDate),
    sql`EXISTS (SELECT 1 FROM categories WHERE id = ${categoryId} AND (user_id = ${userId} OR user_id IS NULL))`,
  )).returning({ id: rules.id });
  if (!saved.length) return "rule_changed";
  return await readRule(db, userId, id) ?? "not_found";
}

/** Posted entries stay: the foreign key clears their `recurring_id`. */
export async function deleteRule(db: Db, userId: string, id: string, version: string): Promise<"deleted" | "not_found" | "rule_changed"> {
  const owned = and(eq(rules.userId, userId), eq(rules.id, id));
  const deleted = await db.delete(rules).where(and(owned, eq(rules.updatedAt, version))).returning({ id: rules.id });
  if (deleted.length) return "deleted";
  return await db.select({ id: rules.id }).from(rules).where(owned).get() ? "rule_changed" : "not_found";
}

export const DUE_RULES_PER_RUN = 50;

/**
 * The cron's part: post due occurrences for up to 50 rules in one D1 batch, skipping blocked users. A system job
 * over all users; every write is still scoped by rule id and user id.
 */
export async function postDueRules(db: Db, blockedUserIds: string[], today: string, now = new Date()): Promise<{ rules: number; posted: number }> {
  const due = await db.select({
    id: rules.id, userId: rules.userId, frequency: rules.frequency, dayOfMonth: rules.dayOfMonth,
    endDate: rules.endDate, nextDueDate: rules.nextDueDate,
  }).from(rules)
    .where(and(isNotNull(rules.nextDueDate), sql`${rules.nextDueDate} <= ${today}`,
      sql`${rules.userId} NOT IN (SELECT value FROM json_each(${JSON.stringify(blockedUserIds)}))`))
    .orderBy(asc(rules.nextDueDate), asc(rules.id)).limit(DUE_RULES_PER_RUN);
  if (!due.length) return { rules: 0, posted: 0 };
  const stamp = now.toISOString();
  const groups = due.map((rule) => {
    const from = rule.nextDueDate!;
    const { dates, next } = dueOccurrences({ frequency: rule.frequency, dayOfMonth: rule.dayOfMonth, endDate: rule.endDate }, from, today, MAX_POSTED_PER_RUN);
    return [
      ...postEntries(db, rule, dates, stamp, from),
      // After the inserts, which need the old due date; guarded by it, so a concurrent edit or run is not undone.
      db.update(rules).set({ nextDueDate: next })
        .where(and(eq(rules.id, rule.id), eq(rules.userId, rule.userId), eq(rules.nextDueDate, from))).returning({ id: rules.id }),
    ];
  });
  const statements = groups.flat();
  // Cast: batch needs a non-empty tuple, and `due` is not empty here.
  const results = await db.batch(statements as [(typeof statements)[number], ...typeof statements]);
  // Each rule's last statement is its due-date update; the others return the entries posted.
  let index = 0, posted = 0;
  for (const group of groups) {
    for (let i = 0; i < group.length - 1; i++) posted += results[index + i]!.length;
    index += group.length;
  }
  return { rules: due.length, posted };
}
