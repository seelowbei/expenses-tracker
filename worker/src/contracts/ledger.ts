import { z } from "zod";

export interface LedgerFilters { from: string; to: string; category?: string }
export interface LedgerCursor extends LedgerFilters { id: string; date: string; time: string | null }

export interface LedgerSummary {
  id: string;
  receipt_id: string | null;
  category_id: string;
  category_name: string;
  merchant: string;
  txn_date: string;
  txn_time: string | null;
  currency: string;
  total_minor: number;
  receipt_status: string | null;
  drive_link: string | null;
  source: "ai" | "manual" | "ai_edited" | "recurring";
  /** The recurring rule that posted the entry, if any. */
  recurring_id: string | null;
}
export interface LedgerTotal {
  category_id: string;
  category_name: string;
  month: string;
  currency: string;
  total_minor: number;
  entry_count: number;
  needs_review_count: number;
}
export interface LedgerPage {
  entries: LedgerSummary[];
  totals: LedgerTotal[];
  nextCursor: string | null;
}
export interface LedgerDetail extends LedgerSummary {
  tax_minor: number | null;
  payment_method: string | null;
  line_items: { description: string; amount_minor: number }[] | null;
  notes: string | null;
  confidence: number | null;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
  review_reasons: string[] | null;
  /** Fields a format rule changed, with the model's own reading in stored form (L2c). Empty when none. */
  rule_changes: RuleChange[];
  /** Soft review reasons not raised because the user's own reviews of this format showed them unnecessary (L3). */
  suppressed_reasons: string[] | null;
}
export type RuleChange =
  | { field: "txn_date"; extracted: string }
  | { field: "currency"; extracted: string }
  | { field: "total"; extracted: number };

export const StoredLineItems = z.array(z.object({ description: z.string(), amount_minor: z.number().int().safe() })).max(50).nullable();
export const StoredReasons = z.array(z.string()).nullable();

/** One day's spending in one category and currency; the browser buckets these into weeks or months and period comparisons. */
export interface LedgerDailyTotal {
  date: string;
  category_id: string;
  currency: string;
  total_minor: number;
  entry_count: number;
}
export interface LedgerPaymentTotal {
  currency: string;
  /** `null` when the receipt did not show a payment method. */
  payment_method: string | null;
  total_minor: number;
  entry_count: number;
}
export interface LedgerInsights {
  daily: LedgerDailyTotal[];
  payment_methods: LedgerPaymentTotal[];
}
