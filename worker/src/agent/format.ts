// Receipt formats and correction kinds for format rules (spec, "Learning from corrections", L2). Pure functions:
// everything here is computed from the model's extraction and the user's saved values, never sent anywhere.
import { isCurrencyCode, toMinor } from "./money";
import type { Extraction } from "./schema";

const COMPANY_SUFFIXES = [["pte", "ltd"], ["sdn", "bhd"], ["ltd"], ["inc"], ["llc"], ["co"]];

/**
 * The merchant part of a receipt's format: NFKC, lowercase, no trailing "(Outlet)", letters, digits and spaces
 * only, without all-digit words, "#12" words or a trailing company suffix, capped at 80. "" means no format.
 */
export function merchantKey(merchant: string): string {
  const base = merchant.normalize("NFKC").toLowerCase().replace(/\s*\([^()]*\)\s*$/u, "");
  const words = base.split(/\s+/u).filter((w) => !w.startsWith("#")).join(" ")
    .replace(/[^\p{L}\p{N}\s]+/gu, "").split(/\s+/u).filter((w) => w !== "" && !/^\p{N}+$/u.test(w));
  for (const suffix of COMPANY_SUFFIXES) {
    if (words.length > suffix.length && suffix.every((s, i) => words[words.length - suffix.length + i] === s)) {
      words.length -= suffix.length;
      break;
    }
  }
  return words.join(" ").slice(0, 80).trim();
}

/** A summary-line label as stored in a rule: NFKC, lowercase, letters and single spaces only, max 40. */
export function normaliseLabel(label: string): string {
  return label.normalize("NFKC").toLowerCase().replace(/[^\p{L}]+/gu, " ").trim().slice(0, 40).trim();
}

/** SHA-256 hex of the sorted, distinct normalised labels: tells layouts of one merchant apart. null without labels. */
export async function labelSignature(amounts: Extraction["amounts_seen"]): Promise<string | null> {
  const labels = [...new Set(amounts.map((a) => normaliseLabel(a.label)).filter(Boolean))].sort();
  if (!labels.length) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(labels.join("\n")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const CORRECTION_KINDS = [
  "date_day_month_swapped", "total_wrong_line", "total_tax_added", "total_tax_removed", "currency_wrong", "other",
] as const;
export type CorrectionKind = (typeof CORRECTION_KINDS)[number];

/** `evidence` is a normalised label (total_wrong_line), an ISO code (currency_wrong) or "". */
export interface Correction { kind: CorrectionKind; evidence: string }

/** The saved values a correction is judged on, in stored form (minor units). */
export interface SavedFields { txn_date: string; currency: string; total_minor: number; tax_minor: number | null }

const OTHER: Correction = { kind: "other", evidence: "" };

function minor(amount: number, currency: string): number | null {
  if (!isCurrencyCode(currency)) return null;
  const n = toMinor(amount, currency);
  return Number.isSafeInteger(n) ? n : null;
}

function isDayMonthSwap(extracted: string, saved: string): boolean {
  const [ey, em, ed] = extracted.split("-");
  const [sy, sm, sd] = saved.split("-");
  return ey === sy && em !== ed && em === sd && ed === sm;
}

function totalCorrection(raw: Extraction, rawTotal: number, rawTax: number | null, savedTotal: number): Correction {
  for (const line of raw.amounts_seen) {
    if (minor(line.amount, raw.currency) !== savedTotal) continue;
    const label = normaliseLabel(line.label);
    if (label) return { kind: "total_wrong_line", evidence: label };
  }
  if (rawTax !== null && rawTax > 0) {
    if (rawTotal + rawTax === savedTotal) return { kind: "total_tax_added", evidence: "" };
    if (rawTotal - rawTax === savedTotal) return { kind: "total_tax_removed", evidence: "" };
  }
  return OTHER;
}

/**
 * What the user corrected in the model's extraction, as rule kinds. Only date, total, tax and currency teach
 * anything; a change that fits no kind is `other`, which is counted but never applied. Unchanged fields give [].
 */
export function classifyCorrection(raw: Extraction, saved: SavedFields): Correction[] {
  const out: Correction[] = [];
  if (raw.txn_date !== saved.txn_date) {
    out.push(isDayMonthSwap(raw.txn_date, saved.txn_date) ? { kind: "date_day_month_swapped", evidence: "" } : OTHER);
  }
  if (raw.currency !== saved.currency) {
    // Amounts in another currency can't be compared with the extraction's, so the currency judges them alone.
    const sameAmount = minor(raw.total, saved.currency) === saved.total_minor;
    out.push(sameAmount ? { kind: "currency_wrong", evidence: saved.currency } : OTHER);
  } else {
    const rawTotal = minor(raw.total, raw.currency);
    const rawTax = raw.tax === null ? null : minor(raw.tax, raw.currency);
    if (rawTotal === null) return [OTHER];
    if (rawTotal !== saved.total_minor) out.push(totalCorrection(raw, rawTotal, rawTax, saved.total_minor));
    if (rawTax !== saved.tax_minor) out.push(OTHER);
  }
  return out.filter((c, i) => out.findIndex((d) => d.kind === c.kind && d.evidence === c.evidence) === i);
}
