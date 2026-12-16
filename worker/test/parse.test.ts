import { describe, expect, it } from "vitest";
import { DEFAULT_CATEGORIES } from "../src/agent/categories";
import { dropDoubleCountedDiscounts, extractJsonObject, normalizeAmountsSeen, normalizeDate, normalizeTime, parseExtraction } from "../src/agent/parse";
import { postValidate } from "../src/agent/validate";

describe("normalizeTime", () => {
  it("converts 12-hour times to 24-hour", () => {
    expect(normalizeTime("6:19 PM")).toBe("18:19");
    expect(normalizeTime("06:19pm")).toBe("18:19");
    expect(normalizeTime("12:05 a.m.")).toBe("00:05");
    expect(normalizeTime("12:30 PM")).toBe("12:30");
  });

  it("pads hours and drops seconds", () => {
    expect(normalizeTime("9:05")).toBe("09:05");
    expect(normalizeTime("18:19:42")).toBe("18:19");
    expect(normalizeTime("18.19")).toBe("18:19");
  });

  it("returns null for anything it can't read", () => {
    expect(normalizeTime("25:00")).toBeNull();
    expect(normalizeTime("13:00 PM")).toBeNull();
    expect(normalizeTime("evening")).toBeNull();
    expect(normalizeTime(1819)).toBeNull();
    expect(normalizeTime(null)).toBeNull();
  });
});

describe("normalizeDate", () => {
  it("reads ambiguous dates day-first", () => {
    expect(normalizeDate("09/11/2026")).toBe("2026-11-09");
    expect(normalizeDate("9-1-2026")).toBe("2026-01-09");
    expect(normalizeDate("03.10.2026")).toBe("2026-10-03");
  });

  it("switches to month-first only when the second number must be a day", () => {
    expect(normalizeDate("11/25/2026")).toBe("2026-11-25");
  });

  it("pads year-first dates and leaves ISO alone", () => {
    expect(normalizeDate("2026/11/9")).toBe("2026-11-09");
    expect(normalizeDate("2026-11-09")).toBe("2026-11-09");
  });

  it("reads month names in any order", () => {
    expect(normalizeDate("9 Nov 2026")).toBe("2026-11-09");
    expect(normalizeDate("Sep-03-2026")).toBe("2026-09-03");
    expect(normalizeDate("October 27, 2026")).toBe("2026-10-27");
    expect(normalizeDate("12 October 2026")).toBe("2026-10-12");
    expect(normalizeDate("Oct. 11, 25")).toBe("2025-10-11");
  });

  it("treats two-digit years as 20YY and ignores weekdays and times", () => {
    expect(normalizeDate("27/09/25 01:14 pm")).toBe("2025-09-27");
    expect(normalizeDate("09/07/2026 (THU)")).toBe("2026-07-09");
    expect(normalizeDate("Sep-03-2026 06:08PM")).toBe("2026-09-03");
    expect(normalizeDate("Date : 8/7/2026 8:02:04 PM")).toBe("2026-07-08");
    expect(normalizeDate("07/07/26 19:31:55 8889 SC021")).toBe("2026-07-07");
    expect(normalizeDate("Marina Sq 09/07/2026")).toBe("2026-07-09");
  });

  it("reads compact POS date stamps", () => {
    expect(normalizeDate("070726")).toBe("2026-07-07");
    expect(normalizeDate("20260707")).toBe("2026-07-07");
    expect(normalizeDate("07072026")).toBe("2026-07-07");
    expect(normalizeDate("070726 19221 0204 19:31:55 8889")).toBe("2026-07-07");
  });

  it("leaves unreadable dates for the schema to reject", () => {
    expect(normalizeDate("123456789")).toBe("123456789");
    expect(normalizeDate("071326")).toBe("071326");
    expect(normalizeDate("Receipt 070726")).toBe("Receipt 070726");
    expect(normalizeDate("32/13/2026")).toBe("32/13/2026");
    expect(normalizeDate("yesterday")).toBe("yesterday");
    expect(normalizeDate("??")).toBe("??");
  });
});

const valid = {
  merchant: "FairPrice Xtra",
  txn_date: "2026-10-03",
  currency: "SGD",
  total: 45.2,
  tax: 3.73,
  payment_method: "card",
  line_items: [{ description: "Milk", amount: 5.2 }],
  category_slug: "groceries",
  confidence: 0.92,
};

describe("normalizeAmountsSeen", () => {
  it("keeps labelled amounts, trimming labels and coercing numeric strings", () => {
    expect(normalizeAmountsSeen([
      { label: " Subtotal ", amount: 12.3 },
      { label: "Discount", amount: "-1.00" },
      { label: "Nett Total", amount: 11.3 },
    ])).toEqual([
      { label: "Subtotal", amount: 12.3 },
      { label: "Discount", amount: -1 },
      { label: "Nett Total", amount: 11.3 },
    ]);
  });

  it("drops unusable entries instead of failing", () => {
    expect(normalizeAmountsSeen([
      { label: "", amount: 1 },
      { label: "   ", amount: 1 },
      { label: "Total", amount: "S$1.00" },
      { label: "Total", amount: null },
      { label: 5, amount: 1 },
      null,
      "Total 1.00",
      { label: "Paid", amount: 1 },
    ])).toEqual([{ label: "Paid", amount: 1 }]);
  });

  it("returns [] for anything that is not an array", () => {
    for (const v of [undefined, null, "Total 1.00", { label: "Total", amount: 1 }]) expect(normalizeAmountsSeen(v)).toEqual([]);
  });

  it("caps labels at 40 characters and keeps at most 12 entries", () => {
    const long = normalizeAmountsSeen([{ label: "x".repeat(60), amount: 1 }]);
    expect(long[0]!.label).toHaveLength(40);
    const many = normalizeAmountsSeen(Array.from({ length: 20 }, (_, i) => ({ label: `Line ${i}`, amount: i })));
    expect(many).toHaveLength(12);
    expect(many[11]).toEqual({ label: "Line 11", amount: 11 });
  });
});

describe("extractJsonObject", () => {
  it("handles code fences and surrounding prose", () => {
    const text = 'Here you go:\n```json\n{"a": {"b": "}"}}\n```\nThanks';
    expect(extractJsonObject(text)).toBe('{"a": {"b": "}"}}');
  });

  it("returns null when there is no complete object", () => {
    expect(extractJsonObject("no json")).toBeNull();
    expect(extractJsonObject('{"a": 1')).toBeNull();
  });
});

describe("parseExtraction", () => {
  it("accepts a valid reply string", () => {
    const r = parseExtraction(JSON.stringify(valid));
    expect(r.ok).toBe(true);
  });

  it("accepts an already-parsed object", () => {
    expect(parseExtraction(valid).ok).toBe(true);
  });

  it("fills omitted nullable keys and coerces numeric strings", () => {
    const { tax: _t, payment_method: _p, line_items: _l, ...rest } = valid;
    const r = parseExtraction(JSON.stringify({ ...rest, total: "45.20", currency: "sgd", confidence: "0.9" }));
    expect(r.ok && r.value).toMatchObject({ total: 45.2, currency: "SGD", tax: null, payment_method: null, line_items: [] });
  });

  it("keeps amounts_seen and never fails on a missing or malformed one", () => {
    const amounts_seen = [{ label: "Subtotal", amount: 12.3 }, { label: "Nett Total", amount: 11.3 }];
    const kept = parseExtraction(JSON.stringify({ ...valid, amounts_seen }));
    expect(kept.ok && kept.value.amounts_seen).toEqual(amounts_seen);
    const missing = parseExtraction(JSON.stringify(valid));
    expect(missing.ok && missing.value.amounts_seen).toEqual([]);
    const malformed = parseExtraction(JSON.stringify({ ...valid, amounts_seen: "Subtotal 12.30" }));
    expect(malformed.ok && malformed.value.amounts_seen).toEqual([]);
  });

  it("makes discount line items negative and leaves other items alone", () => {
    const line_items = [
      { description: "Amount", amount: 26759 },
      { description: "Discount", amount: "2103" },
      { description: "Voucher", amount: -4.56 },
      { description: "COFFEE SHAMPOO 35% OFF", amount: 4.69 },
      { description: "Drop-off fee", amount: 2 },
      { description: "Bento Rice $3.50 (Discount -$1.00)", amount: 2.5 },
    ];
    const r = parseExtraction({ ...valid, line_items });
    expect(r.ok && r.value.line_items.map((li) => li.amount)).toEqual([26759, -2103, -4.56, -4.69, 2, 2.5]);
  });

  it("defaults a missing time to null and never fails on an unreadable one", () => {
    const plain = parseExtraction(JSON.stringify(valid));
    expect(plain.ok && plain.value.txn_time).toBeNull();
    const r = parseExtraction(JSON.stringify({ ...valid, txn_time: "around dinner" }));
    expect(r.ok && r.value.txn_time).toBeNull();
    const pm = parseExtraction(JSON.stringify({ ...valid, txn_time: "6:19 PM" }));
    expect(pm.ok && pm.value.txn_time).toBe("18:19");
  });

  it("maps printed payment methods to the enum and never fails on an unknown one", () => {
    const pm = (v: unknown) => {
      const r = parseExtraction(JSON.stringify({ ...valid, payment_method: v }));
      return r.ok ? r.value.payment_method : "FAILED";
    };
    expect(pm("Apple Pay")).toBe("ewallet");
    expect(pm("VISA2")).toBe("card");
    expect(pm("NETS")).toBe("card");
    expect(pm("PayNow")).toBe("bank_transfer");
    expect(pm("CASH")).toBe("cash");
    expect(pm("ewallet")).toBe("ewallet");
    expect(pm("voucher")).toBe("other");
    expect(pm("")).toBeNull();
    expect(pm(42)).toBeNull();
  });

  it("converts printed DD/MM/YYYY dates before validation", () => {
    const r = parseExtraction(JSON.stringify({ ...valid, txn_date: "09/11/2026" }));
    expect(r.ok && r.value.txn_date).toBe("2026-11-09");
  });

  it("reports schema errors with paths", () => {
    const r = parseExtraction(JSON.stringify({ ...valid, txn_date: "yesterday", total: -1 }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.some((e) => e.startsWith("txn_date"))).toBe(true);
      expect(r.errors.some((e) => e.startsWith("total"))).toBe(true);
    }
  });

  it("reports invalid JSON", () => {
    const r = parseExtraction('{"merchant": "x",}');
    expect(r.ok).toBe(false);
  });

  it("returns the fields that passed on their own when the reply fails as a whole", () => {
    const r = parseExtraction(JSON.stringify({ ...valid, txn_date: "sometime last week", merchant: "" }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.partial).toMatchObject({ total: valid.total, currency: valid.currency, category_slug: valid.category_slug });
    expect(r.partial).not.toHaveProperty("txn_date");
    expect(r.partial).not.toHaveProperty("merchant");
  });

  it("returns no partial fields when there is no JSON", () => {
    const r = parseExtraction("no json here");
    expect(!r.ok && r.partial).toEqual({});
    const bad = parseExtraction('{"merchant": "x",}');
    expect(!bad.ok && bad.partial).toEqual({});
  });
});

describe("savings summaries counted twice", () => {
  const reply = (line_items: { description: string; amount: number }[], total: number, tax: number | null = null) => JSON.stringify({
    merchant: "Kopitiam", txn_date: "15/12/2026", txn_time: "19:08", currency: "SGD", total, total_text: `Total $${total.toFixed(2)}`,
    tax, payment_method: "VISA", line_items, category_slug: "food-dining", confidence: 1,
  });
  const slugs = DEFAULT_CATEGORIES.map((c) => c.slug);

  it("drops the savings summary when item prices already include the deals (digital receipt)", () => {
    const r = parseExtraction(reply([
      { description: "3. Lean Meat Soup", amount: 5.31 },
      { description: "Braised Egg", amount: 0.9 },
      { description: "Savings from deals", amount: -0.69 },
    ], 6.21));
    expect(r.ok && r.value.line_items).toEqual([
      { description: "3. Lean Meat Soup", amount: 5.31 },
      { description: "Braised Egg", amount: 0.9 },
    ]);
    expect(r.ok && r.value.total).toBe(6.21);
    expect(r.ok && postValidate(r.value, slugs, "2026-12-16")).toMatchObject({ status: "done", reasons: [] });
  });

  it("keeps a real discount line when items are at full price (thermal receipt)", () => {
    const items = [
      { description: "3. Lean Meat Soup", amount: 5.9 },
      { description: "White rice", amount: 1 },
      { description: "App Payment Disc (10.00%)", amount: -0.69 },
    ];
    const r = parseExtraction(reply(items, 6.21));
    expect(r.ok && r.value.line_items).toEqual(items);
    expect(r.ok && postValidate(r.value, slugs, "2026-12-16").status).toBe("done");
  });

  it("matches total - tax as well as the total (the eval's GST-inclusive Kopitiam receipt)", () => {
    const items = [{ description: "Veg", amount: 2.97 }, { description: "Meat", amount: 1.53 }, { description: "Savings from deals", amount: -0.5 }];
    expect(dropDoubleCountedDiscounts(items, 4.5, 0.37)).toEqual(items.slice(0, 2));
    expect(dropDoubleCountedDiscounts([{ amount: 4.13 }, { amount: -0.2 }], 4.5, 0.37)).toEqual([{ amount: 4.13 }]);
  });

  it("changes nothing when the positive items do not add up either, or there is no negative line", () => {
    const off = [{ amount: 5.0 }, { amount: 0.9 }, { amount: -0.69 }];
    expect(dropDoubleCountedDiscounts(off, 6.21, null)).toBe(off);
    const plain = [{ amount: 5.0 }, { amount: 0.9 }];
    expect(dropDoubleCountedDiscounts(plain, 6.21, null)).toBe(plain);
    const onlyNegative = [{ amount: -0.69 }];
    expect(dropDoubleCountedDiscounts(onlyNegative, 0, null)).toBe(onlyNegative);
  });

  it("leaves malformed items for the schema to reject", () => {
    const bad = [{ amount: "5.31x" }, { amount: -0.69 }];
    expect(dropDoubleCountedDiscounts(bad, 5.31, null)).toBe(bad);
    expect(dropDoubleCountedDiscounts([{ amount: 5.31 }, { amount: -0.69 }], "6.21", null)).toEqual([{ amount: 5.31 }, { amount: -0.69 }]);
  });
});
