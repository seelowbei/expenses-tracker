import { FALLBACK_CATEGORY } from "./categories";
import { currencyExponent, isCurrencyCode, toMinor } from "./money";
import type { Extraction } from "./schema";

export const CONFIDENCE_THRESHOLD = 0.7;
const LINE_ITEM_TOLERANCE = 0.02;

export type ReviewReason =
  | "low_confidence"
  | "unknown_category"
  | "date_out_of_range"
  | "invalid_date"
  | "invalid_currency"
  | "line_items_mismatch"
  | "total_mismatch"
  | "total_unverified"
  | "total_is_subtotal"
  | "repaired"
  | "format_rule_applied"; // a format rule changed a field (L2c); set by the consumer, not here

export interface LedgerDraft {
  merchant: string;
  txn_date: string;
  txn_time: string | null;
  currency: string;
  total_minor: number;
  tax_minor: number | null;
  payment_method: Extraction["payment_method"];
  line_items: { description: string; amount_minor: number }[];
  category_slug: string;
  confidence: number;
}

export interface ValidationResult {
  status: "done" | "needs_review";
  reasons: ReviewReason[];
  draft: LedgerDraft;
}

const DAY_MS = 86_400_000;

// Labels for amounts that are not the final amount paid.
const NOT_FINAL_TOTAL = /sub[\s-]*total|before\s+(?:discount|voucher|promo|gst|tax)|\bexcl/i;
// Words that mark a line as the one carrying the amount paid.
// An amount printed right after a tax label ("(GST : $0.18)", "VAT 1.20") is the tax, not the total.
const TAX_AMOUNT = /\b(?:gst|vat|sst|tax)\b[^\d\n]{0,6}\d[\d,]*(?:\.\d+)?/gi;
const TOTAL_WORD = /total|paid|amount|charge|due|balance|payable|合計|合计|总计|小計|小计/i;

/**
 * Money amounts printed in a line: "S$ 1,234.50" -> 1234.5; "12,50" (comma decimal) -> 12.5.
 * Only amounts with decimals unless `wholeNumbers` (zero-decimal currencies such as JPY), so
 * receipt numbers and quantities ("Receipt #1414-8063", "TOTAL(6Qt)") are not taken as amounts.
 */
export function amountsIn(text: string, wholeNumbers = false): number[] {
  const out: number[] = [];
  for (const m of text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []) {
    if (/^\d+,\d{2}$/.test(m)) out.push(Number(m.replace(",", ".")));
    else if (m.includes(".")) out.push(Number(m.replace(/,/g, "")));
    else if (wholeNumbers) out.push(Number(m.replace(/,/g, "")));
  }
  return out;
}

export interface ValidateOptions {
  /** The extraction needed a repair call: the first reply was invalid, so trust it less. */
  repaired?: boolean;
}

function parseIsoDate(s: string): number | null {
  const t = Date.parse(`${s}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) return null;
  return t;
}

// Post-validation rules from the spec (code, not LLM). `today` is YYYY-MM-DD (UTC).
export function postValidate(
  x: Extraction,
  categorySlugs: readonly string[],
  today: string,
  opts: ValidateOptions = {},
): ValidationResult {
  const reasons: ReviewReason[] = [];

  let category = x.category_slug.trim().toLowerCase();
  if (!categorySlugs.includes(category)) {
    category = FALLBACK_CATEGORY;
    reasons.push("unknown_category");
  }

  const txn = parseIsoDate(x.txn_date);
  const now = parseIsoDate(today);
  if (txn === null || now === null) {
    reasons.push("invalid_date");
  } else {
    const tenYearsAgo = Date.UTC(new Date(now).getUTCFullYear() - 10, new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    if (txn > now + DAY_MS || txn < tenYearsAgo) reasons.push("date_out_of_range");
  }

  // The schema already guarantees 3 chars; also require A-Z so minor-unit conversion is safe.
  let currency = x.currency;
  if (!isCurrencyCode(currency)) {
    reasons.push("invalid_currency");
    currency = "XXX"; // ISO 4217 "no currency"; entry must be reviewed anyway
  }

  if (x.line_items.length > 0) {
    const sum = x.line_items.reduce((acc, li) => acc + li.amount, 0);
    const tax = x.tax ?? 0;
    // Spec: compare with total - tax. Also accept tax-inclusive receipts (e.g. "GST included"), where items sum to total.
    const matches = (expected: number) =>
      expected === 0 ? Math.abs(sum) < 0.005 : Math.abs(sum - expected) / Math.abs(expected) <= LINE_ITEM_TOLERANCE;
    if (!matches(x.total - tax) && !matches(x.total)) reasons.push("line_items_mismatch");
  }

  // The model reports confidence 1.0 almost always (M1 eval), so check the total against the line
  // it says it was copied from:
  // - amounts in the line (other than the tax, by value or by label) and none equal to the total -> conflict;
  // - no amount but a total word ("Total", "TOTAL(6Qt)") -> table layout, can't check, accept;
  // - neither, or no line at all -> the model couldn't point to the total -> unverified.
  if (x.total_text === null) {
    reasons.push("total_unverified");
  } else {
    const same = (a: number, b: number) => Math.abs(a - b) < 0.005;
    const printed = amountsIn(x.total_text.replace(TAX_AMOUNT, " "), currencyExponent(currency) === 0).filter(
      (n) => x.tax === null || !same(n, x.tax) || same(n, x.total),
    );
    if (printed.length > 0) {
      if (!printed.some((n) => same(n, x.total))) reasons.push("total_mismatch");
    } else if (!TOTAL_WORD.test(x.total_text)) {
      reasons.push("total_unverified");
    }
    if (NOT_FINAL_TOTAL.test(x.total_text)) reasons.push("total_is_subtotal");
  }
  if (opts.repaired) reasons.push("repaired");

  if (x.confidence < CONFIDENCE_THRESHOLD) reasons.push("low_confidence");

  return {
    status: reasons.length === 0 ? "done" : "needs_review",
    reasons,
    draft: {
      merchant: x.merchant,
      txn_date: x.txn_date,
      txn_time: x.txn_time, // never forces review
      currency,
      total_minor: toMinor(x.total, currency),
      tax_minor: x.tax === null ? null : toMinor(x.tax, currency),
      payment_method: x.payment_method,
      line_items: x.line_items.map((li) => ({ description: li.description, amount_minor: toMinor(li.amount, currency) })),
      category_slug: category,
      confidence: x.confidence,
    },
  };
}
