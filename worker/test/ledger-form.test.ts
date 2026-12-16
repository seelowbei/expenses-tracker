import { describe, expect, it } from "vitest";
import { decimalToMinor, minorToDecimal, entryForm, formPatch, lineItemsCheck } from "../../web/src/ledger/form";
import type { LedgerDetail } from "../src/contracts/ledger";

const entry: LedgerDetail = {
  id: "entry", receipt_id: "receipt", category_id: "sys_other", category_name: "Other", merchant: "Shop",
  txn_date: "2026-11-17", txn_time: null, currency: "SGD", total_minor: 1234, tax_minor: null,
  receipt_status: "needs_review", drive_link: null, payment_method: null, line_items: null, notes: null,
  source: "ai", recurring_id: null, confidence: 0.9, created_at: "2026-11-17T00:00:00.000Z", updated_at: "2026-11-17T00:00:00.000Z", reviewed_at: null, review_reasons: ["total_mismatch"], rule_changes: [], suppressed_reasons: null,
};
describe("exact human money inputs", () => {
  it.each([["12.34", "SGD", 1234], ["1234", "JPY", 1234], ["1.234", "KWD", 1234], ["-1.05", "USD", -105], ["90071992547409.91", "SGD", Number.MAX_SAFE_INTEGER]])("converts %s %s exactly", (value, currency, expected) => {
    expect(decimalToMinor(value, currency)).toBe(expected);
    expect(decimalToMinor(minorToDecimal(expected, currency), currency)).toBe(expected);
  });
  it.each([["1.234", "SGD"], ["1.0", "JPY"], ["1e3", "USD"], ["", "SGD"], ["NaN", "SGD"], ["90071992547409.92", "SGD"], ["1", "XXX"], ["1,000", "USD"]])("rejects %s %s without rounding", (value, currency) => {
    expect(() => decimalToMinor(value, currency)).toThrow();
  });
  it("round-trips an unchanged entry, including null optional fields", () => {
    const result = formPatch(entryForm(entry), entry, false);
    expect(result).toEqual({ patch: { confirm_review: true, expected_updated_at: entry.updated_at } });
    expect(formPatch(entryForm({ ...entry, notes: "  Original note  " }), { ...entry, notes: "  Original note  " }, false)).toEqual(result);
  });
  it("requires currency reconfirmation and never reinterprets saved minor units", () => {
    const form = { ...entryForm(entry), currency: "KWD" };
    expect(form.total).toBe("12.34");
    expect(formPatch(form, entry, false)).toMatchObject({ errors: { currency: expect.any(String) } });
    expect(formPatch(form, entry, true)).toMatchObject({ patch: { total_minor: 12340, confirm_currency: true } });
  });
  it("returns field errors for invalid dates, amounts and signed totals; permits discounts", () => {
    const form = { ...entryForm(entry), txn_date: "2026-02-30", total: "-1", tax: "1.001" };
    expect(formPatch(form, entry, false)).toMatchObject({ errors: { txn_date: expect.any(String), total: expect.any(String), tax: expect.any(String) } });
    expect(formPatch({ ...entryForm(entry), line_items: [{ description: "Discount", amount: "-1.00" }] }, entry, false)).toMatchObject({ patch: { line_items: [{ description: "Discount", amount_minor: -100 }] } });
  });
  it("checks line items against the total exactly, adding the tax when it is not already included", () => {
    const form = { ...entryForm(entry), total: "12.34", tax: "" };
    const items = (...amounts: string[]) => amounts.map((amount, i) => ({ description: `Item ${i}`, amount }));
    expect(lineItemsCheck({ ...form, line_items: [] })).toBeNull();
    expect(lineItemsCheck({ ...form, line_items: items("10.00", "3.34", "-1.00") })).toEqual({ sum: "12.34", tax: null, expected: "12.34", total: "12.34", difference: "0.00", adjustment: "0.00", matches: true });
    // tax added on top
    expect(lineItemsCheck({ ...form, tax: "1.34", line_items: items("11.00") })).toEqual({ sum: "11.00", tax: "1.34", expected: "12.34", total: "12.34", difference: "0.00", adjustment: "0.00", matches: true });
    // tax already included (e.g. GST included)
    expect(lineItemsCheck({ ...form, tax: "1.34", line_items: items("12.34") })).toMatchObject({ tax: null, matches: true });
    // mismatch with tax: difference includes the tax
    expect(lineItemsCheck({ ...form, tax: "1.34", line_items: items("10.00") })).toEqual({ sum: "10.00", tax: "1.34", expected: "11.34", total: "12.34", difference: "-1.00", adjustment: "1.00", matches: false });
    // mismatch closer to tax-included reading
    expect(lineItemsCheck({ ...form, tax: "1.34", line_items: items("12.00") })).toMatchObject({ tax: null, difference: "-0.34", matches: false });
    expect(lineItemsCheck({ ...form, line_items: items("10.00", "2.00") })).toMatchObject({ difference: "-0.34", matches: false });
    expect(lineItemsCheck({ ...form, line_items: items("12.35") })).toMatchObject({ difference: "0.01", adjustment: "-0.01", matches: false });
    expect(lineItemsCheck({ ...form, line_items: items("abc") })).toBeNull();
    expect(lineItemsCheck({ ...form, currency: "JPY", total: "1200", tax: "100", line_items: items("1000", "100") })).toMatchObject({ tax: "100", expected: "1200", matches: true });
  });
});
