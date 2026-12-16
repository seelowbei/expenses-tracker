import { isCurrencyCode, toMinor } from "./money";
import type { Extraction } from "./schema";

const COMPANY_SUFFIXES = [["pte", "ltd"], ["sdn", "bhd"], ["ltd"], ["inc"], ["llc"], ["co"]];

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

export function normaliseLabel(label: string): string {
  return label.normalize("NFKC").toLowerCase().replace(/[^\p{L}]+/gu, " ").trim().slice(0, 40).trim();
}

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

export interface Correction { kind: CorrectionKind; evidence: string }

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

export type RuleField = "txn_date" | "total" | "currency";

export function ruleField(kind: CorrectionKind): RuleField | null {
  switch (kind) {
    case "date_day_month_swapped": return "txn_date";
    case "total_wrong_line": case "total_tax_added": case "total_tax_removed": return "total";
    case "currency_wrong": return "currency";
    case "other": return null;
  }
}

export interface RuleRef { id: string; kind: CorrectionKind; evidence: string }

const DAY_MS = 86_400_000;

function isoDay(s: string): number | null {
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s ? null : t;
}

export function fixValue(x: Extraction, rule: RuleRef, today: string): string | number | null {
  switch (rule.kind) {
    case "date_day_month_swapped": {
      const [y, m, d] = x.txn_date.split("-");
      const swapped = `${y}-${d}-${m}`;
      const t = isoDay(swapped);
      const now = isoDay(today);
      if (t === null || now === null || swapped === x.txn_date) return null;
      const n = new Date(now);
      const tenYearsAgo = Date.UTC(n.getUTCFullYear() - 10, n.getUTCMonth(), n.getUTCDate());
      return t > now + DAY_MS || t < tenYearsAgo ? null : swapped;
    }
    case "total_wrong_line": {
      const line = x.amounts_seen.find((a) => normaliseLabel(a.label) === rule.evidence);
      return line && line.amount >= 0 && minor(line.amount, x.currency) !== minor(x.total, x.currency) ? line.amount : null;
    }
    case "total_tax_added":
      return x.tax !== null && x.tax > 0 ? x.total + x.tax : null;
    case "total_tax_removed":
      return x.tax !== null && x.tax > 0 && x.total - x.tax >= 0 ? x.total - x.tax : null;
    case "currency_wrong":
      return isCurrencyCode(rule.evidence) && rule.evidence !== x.currency ? rule.evidence : null;
    case "other":
      return null;
  }
}

export interface AppliedRules {
  extraction: Extraction;
  applied: { id: string; field: RuleField }[];
}

export function applyRules(x: Extraction, rules: readonly RuleRef[], today: string): AppliedRules {
  const fixed: Extraction = { ...x };
  const applied: AppliedRules["applied"] = [];
  for (const rule of rules) {
    const field = ruleField(rule.kind);
    if (!field || applied.some((a) => a.field === field)) continue;
    const value = fixValue(x, rule, today);
    if (value === null) continue;
    if (field === "total") fixed.total = value as number;
    else if (field === "txn_date") fixed.txn_date = value as string;
    else fixed.currency = value as string;
    applied.push({ id: rule.id, field });
  }
  return { extraction: fixed, applied };
}

export const FORMAT_RULE_MIN_USERS = 2;
export const FORMAT_RULE_MIN_OWN = 2;
export const FORMAT_RULE_MAX_REJECTIONS = 2;

export interface RuleStats extends RuleRef {
  approved: boolean;
  teachingUsers: number;
  teaching: number;
  ownerOnly: boolean;
  ownTeaching: number;
  ownRejected: number;
}

function isShared(rule: RuleStats, sameField: readonly RuleStats[]): boolean {
  if (rule.approved) return true;
  const taught = rule.teachingUsers >= FORMAT_RULE_MIN_USERS || (rule.ownerOnly && rule.teaching >= FORMAT_RULE_MIN_OWN);
  // Users disagree when another rule for the field has as many teaching users: then neither is shared.
  return taught && !sameField.some((other) => other.id !== rule.id && other.teachingUsers >= rule.teachingUsers);
}

/**
 * The rules to apply for one user, at most one per field: the user's own rule (taught by their own corrections)
 * wins, else the shared rule with the most teaching users. A rule the user rejected twice never applies to them.
 * Disabled and `other` rules must already be left out.
 */
export function chooseRules(rules: readonly RuleStats[]): RuleRef[] {
  const out: RuleRef[] = [];
  for (const field of ["txn_date", "total", "currency"] as const) {
    const sameField = rules.filter((r) => ruleField(r.kind) === field);
    const usable = sameField.filter((r) => r.ownRejected < FORMAT_RULE_MAX_REJECTIONS);
    const most = (key: "ownTeaching" | "teachingUsers") => (a: RuleStats, b: RuleStats) => b[key] - a[key];
    const personal = usable.filter((r) => r.ownTeaching >= FORMAT_RULE_MIN_OWN).sort(most("ownTeaching"))[0];
    const shared = usable.filter((r) => isShared(r, sameField)).sort(most("teachingUsers"))[0];
    const pick = personal ?? shared;
    if (pick) out.push({ id: pick.id, kind: pick.kind, evidence: pick.evidence });
  }
  return out;
}

export const SOFT_REASONS = ["total_unverified", "line_items_mismatch", "low_confidence"] as const;
export type SoftReason = (typeof SOFT_REASONS)[number];
export const REVIEW_STREAK_MIN = 3;

/**
 * The soft reasons among `reasons` that may be quieted: `line_items_mismatch` only when no `total_*` reason was
 * raised, so the total itself was checked.
 */
export function softReasons(reasons: readonly string[]): SoftReason[] {
  const totalFlagged = reasons.some((r) => r.startsWith("total_"));
  return SOFT_REASONS.filter((s) => reasons.includes(s) && !(s === "line_items_mismatch" && totalFlagged));
}

export function quietReasons<R extends string>(reasons: readonly R[], streaks: ReadonlyMap<string, number>): { kept: R[]; suppressed: R[] } {
  const soft = new Set<string>(softReasons(reasons));
  const quiet = (r: R) => soft.has(r) && (streaks.get(r) ?? 0) >= REVIEW_STREAK_MIN;
  return { kept: reasons.filter((r) => !quiet(r)), suppressed: reasons.filter(quiet) };
}

export function savedAsExtracted(x: Extraction, saved: SavedFields): boolean {
  return saved.txn_date === x.txn_date && saved.currency === x.currency && minor(x.total, x.currency) === saved.total_minor;
}
