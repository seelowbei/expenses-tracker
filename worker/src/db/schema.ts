// Drizzle schema for D1. Mirrors "Data model (D1)" in the technical spec; keep them in sync.
// Migrations are generated from this file (`pnpm db:generate`) and must stay additive.
import { sql } from "drizzle-orm";
import { CORRECTION_KINDS, SOFT_REASONS } from "../agent/format";
import { check, index, integer, primaryKey, real, sqliteTable, text, unique, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  googleSub: text("google_sub").notNull().unique(),
  email: text("email").notNull(),
  name: text("name"),
  defaultCurrency: text("default_currency").notNull().default("SGD"),
  driveFolderId: text("drive_folder_id"),
  refreshTokenEnc: text("refresh_token_enc"),
  driveStatus: text("drive_status", { enum: ["connected", "disconnected"] }).notNull().default("connected"),
  createdAt: text("created_at").notNull(),
  /** Last sign-in, which agrees to the privacy policy and terms then in force. Null for accounts not signed in since. */
  legalAcceptedAt: text("legal_accepted_at"),
});

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(), // sha256 hex of the cookie token
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [index("idx_sessions_user").on(t.userId)],
);

export const categories = sqliteTable(
  "categories",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }), // NULL = system default
    slug: text("slug").notNull(),
    name: text("name").notNull(),
  },
  (t) => [unique().on(t.userId, t.slug)],
);

export const RECEIPT_STATUSES = ["uploading", "queued", "processing", "done", "needs_review", "failed"] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];

export const receipts = sqliteTable(
  "receipts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    driveFileId: text("drive_file_id"),
    driveLink: text("drive_link"),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    status: text("status", { enum: RECEIPT_STATUSES }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    rawExtraction: text("raw_extraction"),
    retryAfter: text("retry_after"),
    reviewReasons: text("review_reasons"), // JSON array of ReviewReason, set with needs_review (M3)
    promptVersion: text("prompt_version"), // PROMPT_VERSION of the extraction in raw_extraction (L2a)
    appliedRuleIds: text("applied_rule_ids"), // JSON array of format rule IDs applied to this receipt (L2c); NULL if none
    suppressedReasons: text("suppressed_reasons"), // JSON array of soft reasons L3 quieted for this receipt; NULL if none
    createdAt: text("created_at").notNull(),
  },
  (t) => [unique().on(t.userId, t.sha256), index("idx_receipts_user_status").on(t.userId, t.status)],
);

export const ledgerEntries = sqliteTable(
  "ledger_entries",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    receiptId: text("receipt_id")
      .unique()
      .references(() => receipts.id, { onDelete: "set null" }),
    categoryId: text("category_id")
      .notNull()
      .references(() => categories.id),
    merchant: text("merchant").notNull(),
    txnDate: text("txn_date").notNull(),
    txnTime: text("txn_time"),
    currency: text("currency").notNull(),
    totalMinor: integer("total_minor").notNull(),
    taxMinor: integer("tax_minor"),
    paymentMethod: text("payment_method"),
    lineItems: text("line_items"),
    confidence: real("confidence"),
    source: text("source", { enum: ["ai", "manual", "ai_edited", "recurring"] }).notNull(),
    notes: text("notes"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    reviewedAt: text("reviewed_at"),
    /** The recurring rule that posted this entry (spec, "Manual and recurring entries"). */
    recurringId: text("recurring_id").references((): AnySQLiteColumn => recurringExpenses.id, { onDelete: "set null" }),
  },
  (t) => [
    index("idx_ledger_user_cat_date").on(t.userId, t.categoryId, t.txnDate),
    index("idx_ledger_user_date").on(t.userId, t.txnDate, t.txnTime),
    // A rule posts at most one entry per date, so a repeated or catching-up cron cannot double-post.
    uniqueIndex("idx_ledger_recurring_date").on(t.recurringId, t.txnDate).where(sql`recurring_id IS NOT NULL`),
  ],
);

/** A repeating expense with no invoice, e.g. an insurance premium by direct debit (spec, "Manual and recurring entries"). */
export const recurringExpenses = sqliteTable(
  "recurring_expenses",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    categoryId: text("category_id")
      .notNull()
      .references(() => categories.id),
    merchant: text("merchant").notNull(),
    currency: text("currency").notNull(),
    totalMinor: integer("total_minor").notNull(),
    paymentMethod: text("payment_method"),
    notes: text("notes"),
    frequency: text("frequency", { enum: ["monthly", "quarterly", "yearly"] }).notNull(),
    dayOfMonth: integer("day_of_month").notNull(), // the day of start_date; clamped to each month's last day
    startDate: text("start_date").notNull(), // YYYY-MM-DD, the first occurrence
    endDate: text("end_date"), // YYYY-MM-DD, inclusive; null = open-ended
    nextDueDate: text("next_due_date"), // next date to post; null once ended
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_recurring_due").on(t.nextDueDate),
    index("idx_recurring_user").on(t.userId),
    check("recurring_frequency", sql`${t.frequency} IN ('monthly', 'quarterly', 'yearly')`),
    check("recurring_day_of_month", sql`${t.dayOfMonth} BETWEEN 1 AND 31`),
  ],
);

export const aiUsage = sqliteTable(
  "ai_usage",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    receiptId: text("receipt_id").references(() => receipts.id, { onDelete: "set null" }),
    attempt: integer("attempt").notNull(),
    kind: text("kind").notNull(),
    model: text("model").notNull(),
    inputMode: text("input_mode"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    neuronsEst: real("neurons_est"),
    latencyMs: integer("latency_ms").notNull(),
    outcome: text("outcome").notNull(),
    errorCode: text("error_code"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("idx_ai_usage_created").on(t.createdAt),
    index("idx_ai_usage_user_created").on(t.userId, t.createdAt),
    index("idx_ai_usage_receipt").on(t.receiptId),
  ],
);

/** One row per daily slot used (spec, "Daily allowance"). Rows are what is counted, so they outlive the receipt. */
export const usageEvents = sqliteTable(
  "usage_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    receiptId: text("receipt_id").references(() => receipts.id, { onDelete: "set null" }),
    kind: text("kind", { enum: ["upload", "retry"] }).notNull(),
    day: text("day").notNull(), // YYYY-MM-DD, Singapore
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("idx_usage_events_user_day").on(t.userId, t.day),
    index("idx_usage_events_receipt_kind").on(t.receiptId, t.kind),
  ],
);

/**
 * Accounts deleted today: signing up again is refused until `expiresAt`, so deleting an account cannot reset the
 * daily slots (spec, "Account deletion"). No user_id and no Google subject: it outlives the account it came from.
 */
export const deletedAccounts = sqliteTable("deleted_accounts", {
  subHash: text("sub_hash").primaryKey(), // hex, deletedAccountHash()
  expiresAt: text("expires_at").notNull(), // the next Singapore midnight, ISO-8601 UTC
});

/**
 * The block list (spec, "Public beta"), managed by hand with `wrangler d1 execute`; no API writes it. No user_id: a
 * block outlives the account and also stops an address that never signed up. The check rejects addresses that
 * normalizeEmail() would change, so a hand-typed row cannot silently fail to match.
 */
export const blockedEmails = sqliteTable(
  "blocked_emails",
  {
    email: text("email").primaryKey(),
    createdAt: text("created_at").notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
  },
  (t) => [check("blocked_emails_normalized", sql`${t.email} <> '' AND ${t.email} = lower(trim(${t.email}))`)],
);

/**
 * Format rules (spec, "Learning from corrections", L2): a correction kind seen on receipts of one format, shared by
 * all users. Holds no receipt content beyond the merchant key and a normalised label or ISO code. Whether a rule
 * applies is worked out from its contributions when it is read; `approved_at` and `disabled_at` are set by hand
 * or by the rules in the spec.
 */
export const formatRules = sqliteTable(
  "format_rules",
  {
    id: text("id").primaryKey(),
    merchantKey: text("merchant_key").notNull(),
    mimeType: text("mime_type").notNull(),
    currency: text("currency").notNull(),
    kind: text("kind", { enum: CORRECTION_KINDS }).notNull(),
    evidence: text("evidence").notNull(), // normalised label or ISO code; '' for kinds without evidence (NULLs would not be unique)
    approvedAt: text("approved_at"), // set by the operator by hand
    disabledAt: text("disabled_at"), // set when users disagree or reject the fix
    createdAt: text("created_at").notNull(),
  },
  (t) => [unique("format_rules_format_kind").on(t.merchantKey, t.mimeType, t.currency, t.kind, t.evidence)],
);

export const FORMAT_RULE_OUTCOMES = ["correction", "confirmed", "rejected"] as const;

/** One row per receipt and rule: who taught, confirmed or rejected it. Cascades with the receipt and the account. */
export const formatRuleContributions = sqliteTable(
  "format_rule_contributions",
  {
    ruleId: text("rule_id").notNull().references(() => formatRules.id, { onDelete: "cascade" }),
    receiptId: text("receipt_id").notNull().references(() => receipts.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    isOwner: integer("is_owner", { mode: "boolean" }).notNull(), // the user was the owner when this was written
    outcome: text("outcome", { enum: FORMAT_RULE_OUTCOMES }).notNull(),
    labelSignature: text("label_signature"), // this receipt's label signature; NULL if amounts_seen was empty
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ruleId, t.receiptId] }),
    index("idx_format_rule_contributions_user").on(t.userId),
    index("idx_format_rule_contributions_receipt").on(t.receiptId),
  ],
);

/**
 * L3: per user and receipt format, how many first reviews in a row a soft review reason was unnecessary (the user
 * kept the model's total, date and currency). Reset to 0 when the user corrects one of them.
 */
export const reviewReasonStreaks = sqliteTable(
  "review_reason_streaks",
  {
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    merchantKey: text("merchant_key").notNull(),
    mimeType: text("mime_type").notNull(),
    currency: text("currency").notNull(),
    reason: text("reason", { enum: SOFT_REASONS }).notNull(),
    streak: integer("streak").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.merchantKey, t.mimeType, t.currency, t.reason] })],
);

export type User = typeof users.$inferSelect;
export type Receipt = typeof receipts.$inferSelect;
export type Category = typeof categories.$inferSelect;
export type NewLedgerEntry = typeof ledgerEntries.$inferInsert;
export type NewAiUsage = typeof aiUsage.$inferInsert;
