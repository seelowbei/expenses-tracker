import { describe, expect, it } from "vitest";
import { classifyCorrection, labelSignature, merchantKey, normaliseLabel, type SavedFields } from "../src/agent/format";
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
