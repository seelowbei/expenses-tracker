import { describe, expect, it } from "vitest";
import { applyRules, chooseRules, classifyCorrection, quietReasons, REVIEW_STREAK_MIN, savedAsExtracted, softReasons, fixValue, labelSignature, merchantKey, normaliseLabel, ruleField, type CorrectionKind, type RuleStats, type SavedFields } from "../src/agent/format";
import type { Extraction } from "../src/agent/schema";

describe("merchantKey", () => {
  it("normalises case, outlets, symbols and company suffixes", () => {
    expect(merchantKey("Kopitiam (Bedok)")).toBe("kopitiam");
    expect(merchantKey("KOPITIAM")).toBe("kopitiam");
    expect(merchantKey("FairPrice Xtra #01-23")).toBe("fairprice xtra");
    expect(merchantKey("Watsons Personal Care Stores Pte Ltd")).toBe("watsons personal care stores");
    expect(merchantKey("Hock Hua Tonic Sdn. Bhd.")).toBe("hock hua tonic");
    expect(merchantKey("Grab Inc")).toBe("grab");
    expect(merchantKey("7-Eleven 1234")).toBe("7eleven"); // symbols are removed, so "7-" stays part of the word
    expect(merchantKey("Ｃａｆé　Ｌａｔｔｅ")).toBe("café latte");
  });

  it("keeps a name that is only a suffix-like word and gives '' when nothing is left", () => {
    expect(merchantKey("Co")).toBe("co");
    expect(merchantKey("#12 1234")).toBe("");
    expect(merchantKey("()")).toBe("");
  });

  it("caps the key at 80 characters", () => {
    expect(merchantKey("a".repeat(100))).toHaveLength(80);
  });
});

describe("normaliseLabel", () => {
  it("keeps letters and single spaces only", () => {
    expect(normaliseLabel(" Nett Total: ")).toBe("nett total");
    expect(normaliseLabel("Total paid (MasterCard (credit)****5322)")).toBe("total paid mastercard credit");
    expect(normaliseLabel("GST 9% (incl)")).toBe("gst incl");
    expect(normaliseLabel("12.30")).toBe("");
  });
});

describe("labelSignature", () => {
  it("ignores order, duplicates and digits, and is null without labels", async () => {
    const a = await labelSignature([{ label: "Subtotal", amount: 1 }, { label: "TOTAL", amount: 2 }, { label: "Total 1", amount: 2 }]);
    const b = await labelSignature([{ label: "total", amount: 9 }, { label: "SUBTOTAL", amount: 8 }]);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(await labelSignature([{ label: "Total", amount: 1 }])).not.toBe(a);
    expect(await labelSignature([])).toBeNull();
    expect(await labelSignature([{ label: "1234", amount: 1 }])).toBeNull();
  });
});

describe("classifyCorrection", () => {
  const raw: Extraction = {
    merchant: "Kopitiam", txn_date: "2026-03-11", txn_time: null, currency: "SGD", total: 12.3, total_text: "Subtotal 12.30",
    tax: 1.02, payment_method: null, line_items: [], category_slug: "food-dining", confidence: 0.9,
    amounts_seen: [{ label: "Subtotal", amount: 12.3 }, { label: "Service Charge 10%", amount: 1.23 }, { label: "Nett Total:", amount: 13.53 }],
  };
  const same: SavedFields = { txn_date: "2026-03-11", currency: "SGD", total_minor: 1230, tax_minor: 102 };

  it("finds nothing when date, total, tax and currency are unchanged", () => {
    expect(classifyCorrection(raw, same)).toEqual([]);
  });

  it("recognises a day/month swap, and any other date change as other", () => {
    expect(classifyCorrection(raw, { ...same, txn_date: "2026-11-03" })).toEqual([{ kind: "date_day_month_swapped", evidence: "" }]);
    expect(classifyCorrection(raw, { ...same, txn_date: "2026-03-12" })).toEqual([{ kind: "other", evidence: "" }]);
    expect(classifyCorrection({ ...raw, txn_date: "2026-03-03" }, { ...same, txn_date: "2026-03-04" })).toEqual([{ kind: "other", evidence: "" }]);
  });

  it("recognises a total taken from another summary line, with its normalised label", () => {
    expect(classifyCorrection(raw, { ...same, total_minor: 1353 })).toEqual([{ kind: "total_wrong_line", evidence: "nett total" }]);
  });

  it("recognises tax added to or removed from the total when no line matches", () => {
    const noLines = { ...raw, amounts_seen: [] };
    expect(classifyCorrection(noLines, { ...same, total_minor: 1332 })).toEqual([{ kind: "total_tax_added", evidence: "" }]);
    expect(classifyCorrection(noLines, { ...same, total_minor: 1128 })).toEqual([{ kind: "total_tax_removed", evidence: "" }]);
    expect(classifyCorrection({ ...noLines, tax: null }, { ...same, total_minor: 1332, tax_minor: null })).toEqual([{ kind: "other", evidence: "" }]);
  });

  it("counts any other total or tax change as other, once", () => {
    expect(classifyCorrection(raw, { ...same, total_minor: 999 })).toEqual([{ kind: "other", evidence: "" }]);
    expect(classifyCorrection(raw, { ...same, tax_minor: null })).toEqual([{ kind: "other", evidence: "" }]);
    expect(classifyCorrection(raw, { ...same, total_minor: 999, tax_minor: 50 })).toEqual([{ kind: "other", evidence: "" }]);
  });

  it("keeps independent corrections apart", () => {
    expect(classifyCorrection(raw, { ...same, txn_date: "2026-11-03", total_minor: 1353 })).toEqual([
      { kind: "date_day_month_swapped", evidence: "" },
      { kind: "total_wrong_line", evidence: "nett total" },
    ]);
  });

  it("recognises a currency change that keeps the printed amount, using the new exponent", () => {
    expect(classifyCorrection(raw, { ...same, currency: "MYR" })).toEqual([{ kind: "currency_wrong", evidence: "MYR" }]);
    const yen = { ...raw, total: 1200, tax: null, amounts_seen: [] };
    expect(classifyCorrection(yen, { ...same, currency: "JPY", total_minor: 1200, tax_minor: null })).toEqual([{ kind: "currency_wrong", evidence: "JPY" }]);
    expect(classifyCorrection(raw, { ...same, currency: "MYR", total_minor: 5000 })).toEqual([{ kind: "other", evidence: "" }]);
  });

  it("matches summary lines in the extraction's currency, not by float equality", () => {
    const cents = { ...raw, total: 0.1, tax: null, amounts_seen: [{ label: "Total", amount: 0.30000000000000004 }] };
    expect(classifyCorrection(cents, { ...same, total_minor: 30, tax_minor: null })).toEqual([{ kind: "total_wrong_line", evidence: "total" }]);
  });
});

describe("applying rules", () => {
  const x: Extraction = {
    merchant: "Lantern Lane Cafe", txn_date: "2026-11-03", txn_time: null, currency: "SGD", total: 16.5, total_text: "Sub Total 16.50",
    tax: 1.63, payment_method: null, line_items: [], category_slug: "food-dining", confidence: 1,
    amounts_seen: [{ label: "Sub Total", amount: 16.5 }, { label: "GST 9%", amount: 1.63 }, { label: "Nett Total", amount: 19.78 }],
  };
  const rule = (kind: CorrectionKind, evidence = "", id: string = kind) => ({ id, kind, evidence });
  const today = "2026-12-16";

  it("maps kinds to the field they fix", () => {
    expect(ruleField("date_day_month_swapped")).toBe("txn_date");
    expect(ruleField("total_tax_removed")).toBe("total");
    expect(ruleField("currency_wrong")).toBe("currency");
    expect(ruleField("other")).toBeNull();
  });

  it("computes each kind's value from the receipt's own extraction", () => {
    expect(fixValue(x, rule("date_day_month_swapped"), today)).toBe("2026-03-11");
    expect(fixValue(x, rule("total_wrong_line", "nett total"), today)).toBe(19.78);
    expect(fixValue(x, rule("total_tax_added"), today)).toBeCloseTo(18.13);
    expect(fixValue(x, rule("total_tax_removed"), today)).toBeCloseTo(14.87);
    expect(fixValue(x, rule("currency_wrong", "MYR"), today)).toBe("MYR");
  });

  it("gives null when the fix can't be computed or changes nothing", () => {
    expect(fixValue({ ...x, txn_date: "2026-11-13" }, rule("date_day_month_swapped"), today)).toBeNull(); // no 13th month
    expect(fixValue({ ...x, txn_date: "2026-12-12" }, rule("date_day_month_swapped"), today)).toBeNull(); // same date
    expect(fixValue({ ...x, txn_date: "2026-03-02" }, rule("date_day_month_swapped"), "2026-02-01")).toBeNull(); // Feb 3: future
    expect(fixValue(x, rule("total_wrong_line", "grand total"), today)).toBeNull();
    expect(fixValue(x, rule("total_wrong_line", "sub total"), today)).toBeNull(); // already the total
    expect(fixValue({ ...x, amounts_seen: [{ label: "Change", amount: -1 }] }, rule("total_wrong_line", "change"), today)).toBeNull();
    expect(fixValue({ ...x, tax: null }, rule("total_tax_added"), today)).toBeNull();
    expect(fixValue({ ...x, tax: 20 }, rule("total_tax_removed"), today)).toBeNull();
    expect(fixValue(x, rule("currency_wrong", "SGD"), today)).toBeNull();
    expect(fixValue(x, rule("other"), today)).toBeNull();
  });

  it("applies one rule per field, keeping the rest of the extraction", () => {
    const r = applyRules(x, [rule("total_wrong_line", "nett total", "a"), rule("total_tax_added", "", "b"), rule("date_day_month_swapped", "", "c"), rule("other", "", "d")], today);
    expect(r.applied).toEqual([{ id: "a", field: "total" }, { id: "c", field: "txn_date" }]);
    expect(r.extraction).toEqual({ ...x, total: 19.78, txn_date: "2026-03-11" });
  });

  it("skips a rule it can't compute and tries the next one for the field", () => {
    const r = applyRules(x, [rule("total_wrong_line", "grand total", "a"), rule("total_tax_added", "", "b")], today);
    expect(r.applied).toEqual([{ id: "b", field: "total" }]);
  });
});

describe("chooseRules", () => {
  const stats = (id: string, kind: CorrectionKind, over: Partial<RuleStats> = {}): RuleStats => ({
    id, kind, evidence: "", approved: false, teachingUsers: 1, teaching: 1, ownerOnly: false, ownTeaching: 0, ownRejected: 0, ...over,
  });
  const ids = (rules: RuleStats[]) => chooseRules(rules).map((r) => r.id);

  it("applies a rule taught by 2 users, the owner twice, or approved by the operator", () => {
    expect(ids([stats("a", "total_wrong_line", { teachingUsers: 2, teaching: 2 })])).toEqual(["a"]);
    expect(ids([stats("a", "total_wrong_line", { ownerOnly: true, teaching: 2 })])).toEqual(["a"]);
    expect(ids([stats("a", "total_wrong_line", { approved: true })])).toEqual(["a"]);
    expect(ids([stats("a", "total_wrong_line")])).toEqual([]);
    expect(ids([stats("a", "total_wrong_line", { ownerOnly: true })])).toEqual([]);
  });

  it("applies a user's own rule after their own 2 corrections, whatever others think", () => {
    expect(ids([stats("a", "total_wrong_line", { ownTeaching: 2, teaching: 2 })])).toEqual(["a"]);
    const shared = stats("s", "total_wrong_line", { teachingUsers: 3, teaching: 3 });
    expect(ids([shared, stats("mine", "total_tax_added", { ownTeaching: 2, teaching: 2 })])).toEqual(["mine"]);
  });

  it("stops a rule for a user who rejected it twice, but not for others", () => {
    const shared = { teachingUsers: 2, teaching: 2 };
    expect(ids([stats("a", "total_wrong_line", { ...shared, ownRejected: 2 })])).toEqual([]);
    expect(ids([stats("a", "total_wrong_line", { ...shared, ownRejected: 1 })])).toEqual(["a"]);
  });

  it("shares neither rule when users disagree, unless the operator approved one", () => {
    const a = stats("a", "total_wrong_line", { evidence: "nett total", teachingUsers: 2, teaching: 2 });
    const b = stats("b", "total_tax_added", { teachingUsers: 2, teaching: 2 });
    expect(ids([a, b])).toEqual([]);
    expect(ids([a, { ...b, teachingUsers: 3, teaching: 3 }])).toEqual(["b"]);
    expect(ids([{ ...a, approved: true }, b])).toEqual(["a"]);
  });

  it("picks one rule per field, in date, total, currency order", () => {
    const on = { teachingUsers: 2, teaching: 2 };
    expect(ids([stats("c", "currency_wrong", on), stats("t", "total_tax_removed", on), stats("d", "date_day_month_swapped", on)])).toEqual(["d", "t", "c"]);
  });
});

describe("quieter checks", () => {
  it("treats only soft reasons as quietable, line items only when the total was checked", () => {
    expect(softReasons(["low_confidence", "total_unverified", "repaired"])).toEqual(["total_unverified", "low_confidence"]);
    expect(softReasons(["line_items_mismatch"])).toEqual(["line_items_mismatch"]);
    expect(softReasons(["line_items_mismatch", "total_mismatch"])).toEqual([]);
    expect(softReasons(["format_rule_applied", "invalid_date"])).toEqual([]);
  });

  it("quiets a soft reason once its streak reaches REVIEW_STREAK_MIN", () => {
    const streaks = new Map([["total_unverified", REVIEW_STREAK_MIN], ["low_confidence", REVIEW_STREAK_MIN - 1], ["repaired", 9]]);
    expect(quietReasons(["total_unverified", "low_confidence", "repaired"], streaks)).toEqual({ kept: ["low_confidence", "repaired"], suppressed: ["total_unverified"] });
    expect(quietReasons(["line_items_mismatch", "total_is_subtotal"], new Map([["line_items_mismatch", 5]]))).toEqual({ kept: ["line_items_mismatch", "total_is_subtotal"], suppressed: [] });
  });

  it("compares the saved total, date and currency with the extraction", () => {
    const x: Extraction = { merchant: "Kopitiam", txn_date: "2026-12-01", txn_time: null, currency: "SGD", total: 12.3, total_text: null, tax: null,
      payment_method: null, line_items: [], category_slug: "food-dining", confidence: 1, amounts_seen: [] };
    const saved = { txn_date: "2026-12-01", currency: "SGD", total_minor: 1230, tax_minor: 99 };
    expect(savedAsExtracted(x, saved)).toBe(true);
    expect(savedAsExtracted(x, { ...saved, total_minor: 1231 })).toBe(false);
    expect(savedAsExtracted(x, { ...saved, txn_date: "2026-01-12" })).toBe(false);
    expect(savedAsExtracted(x, { ...saved, currency: "MYR" })).toBe(false);
  });
});
