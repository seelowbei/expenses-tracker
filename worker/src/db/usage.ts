// `ai_usage` rows from the agent's per-call records. Counts and codes only, never receipt content.
import type { AiCallRecord } from "../agent/usage";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { Db } from "./client";
import { aiUsage, receipts, type NewAiUsage } from "./schema";

export function usageRows(
  records: readonly AiCallRecord[],
  ctx: { userId: string; receiptId: string; attempt: number; createdAt: string },
): NewAiUsage[] {
  return records.map((r) => ({
    id: crypto.randomUUID(),
    userId: ctx.userId,
    receiptId: ctx.receiptId,
    attempt: ctx.attempt,
    kind: r.kind,
    model: r.model,
    inputMode: r.inputMode,
    promptTokens: r.promptTokens,
    completionTokens: r.completionTokens,
    neuronsEst: r.neuronsEst,
    latencyMs: r.latencyMs,
    outcome: r.outcome,
    errorCode: r.errorCode,
    createdAt: ctx.createdAt,
  }));
}

/**
 * Estimated neurons recorded in `[from, to)` by every user, the owner included: the quota is the account's. A range
 * over idx_ai_usage_created. Can read low: calls without token counts, calls in progress, deleted accounts, and the
 * other environments that share the quota but not this database.
 */
export const neuronsUsed = (db: Db, { from, to }: { from: string; to: string }) =>
  db.select({ neurons: sql<number>`coalesce(sum(${aiUsage.neuronsEst}), 0)` }).from(aiUsage)
    .where(and(gte(aiUsage.createdAt, from), lt(aiUsage.createdAt, to)));

/**
 * Inserts the row only while its receipt exists: a receipt goes only with its whole account, and a plain insert
 * would then fail the foreign key, and with it the batch.
 */
export function insertUsage(db: Db, row: NewAiUsage) {
  const { userId, receiptId } = row;
  return db.insert(aiUsage).select(db.select({
    id: sql`${row.id}`.as("id"),
    userId: receipts.userId,
    receiptId: receipts.id,
    attempt: sql`${row.attempt}`.as("attempt"),
    kind: sql`${row.kind}`.as("kind"),
    model: sql`${row.model}`.as("model"),
    inputMode: sql`${row.inputMode ?? null}`.as("input_mode"),
    promptTokens: sql`${row.promptTokens ?? null}`.as("prompt_tokens"),
    completionTokens: sql`${row.completionTokens ?? null}`.as("completion_tokens"),
    neuronsEst: sql`${row.neuronsEst ?? null}`.as("neurons_est"),
    latencyMs: sql`${row.latencyMs}`.as("latency_ms"),
    outcome: sql`${row.outcome}`.as("outcome"),
    errorCode: sql`${row.errorCode ?? null}`.as("error_code"),
    createdAt: sql`${row.createdAt}`.as("created_at"),
  }).from(receipts).where(and(eq(receipts.id, receiptId ?? ""), eq(receipts.userId, userId))));
}
