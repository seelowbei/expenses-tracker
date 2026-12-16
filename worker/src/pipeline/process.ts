// Queue consumer: one receipt per message (spec "Key flows" 3, "When a limit is hit").
// Pure orchestration over injected AI, fetch, D1 and clock, so every outcome is testable without Workers AI.
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { applyRules, chooseRules, merchantKey, quietReasons, softReasons } from "../agent/format";
import { PROMPT_VERSION } from "../agent/prompt";
import { postValidate, type LedgerDraft, type ReviewReason } from "../agent/validate";
import { ruleStatsFor } from "../db/format-rules";
import { streaksFor } from "../db/review-streaks";
import { extractReceipt, type AiClient, type ExtractResult, type ReceiptInput } from "../agent/extract";
import type { AppDeps } from "../app-env";
import { accessPolicy } from "../auth/access-policy";
import { categoriesFor, categoryIdFor, categorySlugs } from "../db/categories";
import type { Db } from "../db/client";
import { ledgerEntries, receipts, users, type Receipt } from "../db/schema";
import { insertUsage, neuronsUsed, usageRows } from "../db/usage";
import { userExists } from "../db/users";
import { clearAccessToken, DriveDisconnectedError, withDrive } from "../drive/access";
import { DriveError, DriveFileTooLargeError } from "../drive/client";
import { MAX_UPLOAD_BYTES } from "../lib/sniff";
import type { Bindings } from "../env";
import { log } from "../lib/log";
import { ReceiptMessage } from "./message";
import { aiQuotaDay, MAX_DELIVERIES, nextParkTime, retryDelaySeconds } from "./timing";

export interface PipelineDeps {
  db: Db;
  env: Bindings;
  app: AppDeps;
  ai: AiClient;
  now?: () => Date;
}

/** What the queue handler does with the message. */
export type Outcome = { action: "ack" } | { action: "retry"; delaySeconds: number };

/** Stable codes stored in `receipts.error`. */
export type PipelineError =
  | "invalid_output"
  | "ai_quota"
  | "account_blocked"
  | "ai_error"
  | "unsupported_scanned_pdf"
  | "pdf_conversion_failed"
  | "drive_disconnected"
  | "drive_file_missing"
  | "file_too_large"
  | "drive_unavailable"
  | "drive_error"
  | "internal_error"
  | "queue_unavailable";

const ACK: Outcome = { action: "ack" };
const LOCALE = "en-SG";

/** Out of Workers AI's 10,000 a day. Non-owner receipts wait from here on, leaving the rest for calls in progress and the owner. */
export const NEURON_GUARD = 9_500;

/** Failures worth another delivery. Everything else is final on the first try. */
type Transient = "ai_error" | "drive_unavailable" | "drive_error" | "internal_error";

export async function processReceipt(deps: PipelineDeps, body: unknown, delivery: number): Promise<Outcome> {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());

  const msg = ReceiptMessage.safeParse(body);
  if (!msg.success) {
    log("receipt_message_invalid", {});
    return ACK;
  }
  const { receiptId, userId } = msg.data;

  // Claim. At-least-once delivery: a receipt already finished, parked or belonging to someone else is left alone.
  // `processing` is accepted so a redelivery after a crash can resume.
  const receipt = await db
    .update(receipts)
    .set({ status: "processing", attempts: sql`${receipts.attempts} + 1`, error: null })
    .where(
      and(
        eq(receipts.id, receiptId),
        eq(receipts.userId, userId),
        inArray(receipts.status, ["queued", "processing"]),
        isNull(receipts.retryAfter),
        isNotNull(receipts.driveFileId),
      ),
    )
    .returning()
    .get();
  if (!receipt) {
    log("receipt_skipped", { receiptId });
    return ACK;
  }
  const user = await db.select().from(users).where(eq(users.id, userId)).get();
  if (!user) return ACK; // FK cascade removes receipts with their user; nothing left to do

  // A redelivery may claim while an older delivery is still awaiting I/O. Only the latest
  // claim may finish, but all deliveries still record the AI calls they actually made.
  const scope = and(eq(receipts.id, receipt.id), eq(receipts.userId, user.id), eq(receipts.attempts, receipt.attempts));
  // The account was deleted while this delivery was running: nothing was written, and the message is acked.
  const accountDeleted = (): Outcome => {
    log("account_deleted_in_flight", { receiptId: receipt.id });
    clearAccessToken(user.id); // this delivery may have cached one after the deletion cleared it
    return ACK;
  };

  const finish = async (
    set: Partial<Receipt>,
    extra: { result?: ExtractResult; ledger?: BatchItem<"sqlite"> } = {},
  ): Promise<boolean> => {
    const createdAt = now().toISOString();
    const usage = usageRows(extra.result?.calls ?? [], { userId: user.id, receiptId: receipt.id, attempt: receipt.attempts, createdAt });
    const update = db.update(receipts).set(set).where(scope).returning({ id: receipts.id });
    // One batch: ai_usage rows are never lost when the status update or ledger insert is written, and vice versa.
    const [updated] = await db.batch([
      update,
      ...usage.map((row) => insertUsage(db, row)),
      ...(extra.ledger ? [extra.ledger] : []),
    ]);
    if (!updated.length) {
      if (!(await userExists(db, user.id))) {
        accountDeleted();
        return false;
      }
      log("receipt_superseded", { receiptId: receipt.id, attempt: receipt.attempts });
      return false;
    }
    log("receipt_processed", { receiptId: receipt.id, status: set.status ?? null, code: set.error ?? null, attempt: receipt.attempts });
    return true;
  };

  const fail = async (code: PipelineError, result?: ExtractResult): Promise<Outcome> => {
    await finish({ status: "failed", error: code }, { result });
    return ACK;
  };

  const transient = async (code: Transient, result?: ExtractResult): Promise<Outcome> => {
    if (delivery >= MAX_DELIVERIES) return fail(code, result);
    if (!(await finish({ status: "queued", error: code }, { result }))) return ACK;
    return { action: "retry", delaySeconds: retryDelaySeconds(delivery) };
  };

  // Blocked: parked before any Drive or AI call. The cron leaves a blocked user's receipts parked, and sends
  // this one again on its first run after the user is unblocked.
  const policy = accessPolicy(deps.env, db);
  if (await policy.isBlocked(user.email)) {
    await finish({ status: "queued", error: "account_blocked", retryAfter: nextParkTime(now()) });
    return ACK;
  }

  // Neuron guard: parked like a used-up quota, before any Drive or AI call. Concurrent consumers can overshoot it a
  // little and the sum can read low, so the quota error below stays the backstop.
  // One clock reading: across midnight UTC, yesterday's sum must not park the receipt until tomorrow's cron.
  if (!policy.isOwner(user.email)) {
    const at = now();
    const used = await neuronsUsed(db, aiQuotaDay(at)).get();
    if (used && used.neurons >= NEURON_GUARD) {
      log("neuron_guard", { receiptId: receipt.id });
      await finish({ status: "queued", error: "ai_quota", retryAfter: nextParkTime(at) });
      return ACK;
    }
  }

  // 1. The file, from the user's Drive.
  let bytes: Uint8Array;
  try {
    bytes = await withDrive(deps.env, deps.app, db, user, (drive) => drive.downloadFile(receipt.driveFileId!, MAX_UPLOAD_BYTES));
  } catch (e) {
    if (e instanceof DriveDisconnectedError) return fail("drive_disconnected");
    if (e instanceof DriveError && e.kind === "not_found") return fail("drive_file_missing");
    // The Drive file grew past the upload limit (replaced in Drive). Buffering it could exhaust isolate memory.
    if (e instanceof DriveFileTooLargeError) return fail("file_too_large");
    if (e instanceof DriveError) return transient(e.kind === "unavailable" ? "drive_unavailable" : "drive_error");
    log("receipt_download_error", { receiptId: receipt.id, name: (e as Error).name });
    return transient("internal_error");
  }

  // 2. Extraction (one call + at most one repair), with the user's categories and currency.
  // Not for an account that has just been deleted: its receipt must not go to the model.
  if (!(await userExists(db, user.id))) return accountDeleted();
  const cats = await categoriesFor(db, user.id);
  const input: ReceiptInput =
    receipt.mimeType === "application/pdf"
      ? { kind: "pdf", bytes }
      : { kind: "image", mimeType: receipt.mimeType === "image/png" ? "image/png" : "image/jpeg", bytes };
  let result: ExtractResult;
  const today = now().toISOString().slice(0, 10);
  try {
    result = await extractReceipt(deps.ai, input, {
      categorySlugs: categorySlugs(cats),
      defaultCurrency: user.defaultCurrency,
      locale: LOCALE,
      today,
    });
  } catch (e) {
    log("receipt_extract_error", { receiptId: receipt.id, name: (e as Error).name });
    return transient("internal_error");
  }

  // 3. Outcome.
  if (result.ok) {
    // 4. Format rules (spec, "Learning from corrections", L2c): fixes learned from users' corrections, computed from this
    // receipt's own extraction. A changed receipt always goes to review; raw_extraction keeps the model's output.
    let draft: LedgerDraft = result.draft;
    let status = result.status;
    let reasons: ReviewReason[] = result.reasons;
    let appliedRuleIds: string[] = [];
    const key = merchantKey(result.extraction.merchant);
    const format = { merchantKey: key, mimeType: receipt.mimeType, currency: result.extraction.currency };
    if (key) {
      try {
        const rules = chooseRules(await ruleStatsFor(db, user.id, format));
        const fixed = applyRules(result.extraction, rules, today);
        if (fixed.applied.length) {
          draft = postValidate(fixed.extraction, categorySlugs(cats), today).draft;
          status = "needs_review";
          reasons = [...reasons, "format_rule_applied"];
          appliedRuleIds = fixed.applied.map((a) => a.id);
        }
      } catch (e) {
        // Rules are a hint: without them the receipt is saved as the model read it.
        log("format_rules_error", { receiptId: receipt.id, name: (e as Error).name });
      }
    }
    // 5. Quieter checks (L3): soft reasons this user's own reviews of the format showed to be unnecessary are dropped.
    // Hard reasons, format_rule_applied included, always stay.
    let suppressed: ReviewReason[] = [];
    if (key && softReasons(reasons).length) {
      try {
        const quiet = quietReasons(reasons, await streaksFor(db, user.id, format));
        if (quiet.suppressed.length) {
          suppressed = quiet.suppressed;
          reasons = quiet.kept;
          if (!reasons.length) status = "done";
        }
      } catch (e) {
        // Without streaks the receipt keeps every flag.
        log("review_streaks_error", { receiptId: receipt.id, name: (e as Error).name });
      }
    }
    const stamp = now().toISOString();
    const ledger = db
      .insert(ledgerEntries)
      // INSERT ... SELECT uses the same attempt guard as the receipt update in the batch.
      // Guarding only the update would still let a superseded success insert a stale ledger row.
      .select(db.select({
        id: sql`${crypto.randomUUID()}`.as("id"),
        userId: receipts.userId,
        receiptId: receipts.id,
        categoryId: sql`${categoryIdFor(cats, draft.category_slug) ?? "sys_other"}`.as("category_id"),
        merchant: sql`${draft.merchant}`.as("merchant"),
        txnDate: sql`${draft.txn_date}`.as("txn_date"),
        txnTime: sql`${draft.txn_time}`.as("txn_time"),
        currency: sql`${draft.currency}`.as("currency"),
        totalMinor: sql`${draft.total_minor}`.as("total_minor"),
        taxMinor: sql`${draft.tax_minor}`.as("tax_minor"),
        paymentMethod: sql`${draft.payment_method}`.as("payment_method"),
        lineItems: sql`${JSON.stringify(draft.line_items)}`.as("line_items"),
        confidence: sql`${draft.confidence}`.as("confidence"),
        source: sql`${"ai"}`.as("source"),
        notes: sql`null`.as("notes"),
        createdAt: sql`${stamp}`.as("created_at"),
        updatedAt: sql`${stamp}`.as("updated_at"),
        reviewedAt: sql`null`.as("reviewed_at"),
        recurringId: sql`null`.as("recurring_id"),
      }).from(receipts).where(scope))
      .onConflictDoNothing({ target: ledgerEntries.receiptId }); // redelivery never makes a second entry
    await finish(
      {
        status,
        error: null,
        rawExtraction: JSON.stringify(result.extraction),
        promptVersion: PROMPT_VERSION,
        reviewReasons: status === "needs_review" ? JSON.stringify(reasons) : null,
        appliedRuleIds: appliedRuleIds.length ? JSON.stringify(appliedRuleIds) : null,
        suppressedReasons: suppressed.length ? JSON.stringify(suppressed) : null,
      },
      { result, ledger },
    );
    return ACK;
  }

  switch (result.code) {
    case "invalid_output":
      // No ledger entry: the review form (M4) is pre-filled from the fields that did parse.
      await finish(
        { status: "needs_review", error: "invalid_output", rawExtraction: JSON.stringify(result.partial ?? {}), reviewReasons: null, promptVersion: PROMPT_VERSION },
        { result },
      );
      return ACK;
    case "quota_exceeded":
      // Parked in D1 until the daily cron; queue retries can't wait for the reset on the Free plan.
      await finish({ status: "queued", error: "ai_quota", retryAfter: nextParkTime(now()) }, { result });
      return ACK;
    case "unsupported_scanned_pdf":
    case "pdf_conversion_failed":
      return fail(result.code, result);
    case "ai_error":
      return transient("ai_error", result);
  }
}
