// L2b: the first reviewed save of an AI entry teaches format rules (spec, "Learning from corrections").
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Extraction } from "../src/agent/schema";
import { formatRuleContributions, formatRules, ledgerEntries, receipts, reviewReasonStreaks } from "../src/db/schema";
import { db, makeApp, ORIGIN, requestWithEnv, seedUser } from "./helpers";

const stamp = "2026-12-16T00:00:00.000Z";
const extraction: Extraction = {
  merchant: "Kopitiam (Bedok)", txn_date: "2026-03-11", txn_time: null, currency: "SGD", total: 12.3, total_text: "Subtotal 12.30",
  tax: 1.02, payment_method: null, line_items: [], category_slug: "food-dining", confidence: 0.9,
  amounts_seen: [{ label: "Subtotal", amount: 12.3 }, { label: "Nett Total:", amount: 13.53 }],
};

async function entry(user: { id: string }, raw: unknown = extraction, opts: { source?: "ai" | "manual"; reviewedAt?: string | null; applied?: string[]; totalMinor?: number; reasons?: string[]; suppressed?: string[] } = {}) {
  const id = crypto.randomUUID();
  await db().insert(receipts).values({ id, userId: user.id, mimeType: "image/jpeg", sizeBytes: 10, sha256: id, status: "needs_review",
    rawExtraction: typeof raw === "string" ? raw : JSON.stringify(raw), appliedRuleIds: opts.applied ? JSON.stringify(opts.applied) : null,
    reviewReasons: opts.reasons ? JSON.stringify(opts.reasons) : null, suppressedReasons: opts.suppressed ? JSON.stringify(opts.suppressed) : null, createdAt: stamp });
  await db().insert(ledgerEntries).values({ id, userId: user.id, receiptId: id, categoryId: "sys_other", merchant: "Kopitiam", txnDate: "2026-03-11",
    currency: "SGD", totalMinor: opts.totalMinor ?? 1230, taxMinor: 102, source: opts.source ?? "ai", reviewedAt: opts.reviewedAt ?? null, createdAt: stamp, updatedAt: stamp });
  return id;
}

async function setup(env: { OWNER_EMAIL?: string } = {}, email = "alice@example.com") {
  const user = await seedUser({ email });
  const request = requestWithEnv(makeApp().app, env);
  const patch = async (id: string, body: Record<string, unknown>) => {
    const current = await db().select({ updatedAt: ledgerEntries.updatedAt }).from(ledgerEntries).where(eq(ledgerEntries.id, id)).get();
    return request(`/api/ledger/${id}`, { method: "PATCH", headers: { Cookie: user.cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ expected_updated_at: current!.updatedAt, ...body }) });
  };
  return { user, patch };
}

const rules = () => db().select().from(formatRules).orderBy(formatRules.kind);
const contributions = () => db().select().from(formatRuleContributions).orderBy(formatRuleContributions.createdAt);

describe("learning from the first review", () => {
  it("records a total taken from another line as a rule for the receipt's format", async () => {
    const { user, patch } = await setup();
    const id = await entry(user);
    expect((await patch(id, { total_minor: 1353 })).status).toBe(200);
    expect(await rules()).toEqual([expect.objectContaining({ merchantKey: "kopitiam", mimeType: "image/jpeg", currency: "SGD",
      kind: "total_wrong_line", evidence: "nett total", approvedAt: null, disabledAt: null })]);
    const [c] = await contributions();
    expect(c).toMatchObject({ receiptId: id, userId: user.id, isOwner: false, outcome: "correction", labelSignature: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it("marks the owner's contributions", async () => {
    const { user, patch } = await setup({ OWNER_EMAIL: "alice@example.com" });
    const id = await entry(user);
    await patch(id, { txn_date: "2026-11-03" });
    expect(await contributions()).toEqual([expect.objectContaining({ isOwner: true })]);
    expect((await rules()).map((r) => r.kind)).toEqual(["date_day_month_swapped"]);
  });

  it("adds one contribution per receipt to the same rule, and records several corrections at once", async () => {
    const { user, patch } = await setup();
    const [a, b] = [await entry(user), await entry(user)];
    await patch(a, { total_minor: 1353 });
    await patch(b, { total_minor: 1353, txn_date: "2026-11-03" });
    expect((await rules()).map((r) => r.kind)).toEqual(["date_day_month_swapped", "total_wrong_line"]);
    const perRule = new Map<string, number>();
    for (const c of await contributions()) perRule.set(c.ruleId, (perRule.get(c.ruleId) ?? 0) + 1);
    expect([...perRule.values()].sort()).toEqual([1, 2]);
  });

  it("learns only on the first review, and not from a confirmation without changes", async () => {
    const { user, patch } = await setup();
    const confirmed = await entry(user);
    expect((await patch(confirmed, { confirm_review: true })).status).toBe(200);
    expect((await patch(confirmed, { total_minor: 1353 })).status).toBe(200); // already reviewed: an ordinary edit
    const reviewed = await entry(user, extraction, { reviewedAt: stamp });
    expect((await patch(reviewed, { total_minor: 1353 })).status).toBe(200);
    expect(await rules()).toEqual([]);
  });

  it("counts unclassified corrections as other, which is stored but is not a fix", async () => {
    const { user, patch } = await setup();
    await patch(await entry(user), { total_minor: 999 });
    expect(await rules()).toEqual([expect.objectContaining({ kind: "other", evidence: "" })]);
  });

  it("still learns date, tax and currency corrections from extractions stored before amounts_seen", async () => {
    const { user, patch } = await setup();
    const { amounts_seen: _a, ...old } = extraction;
    await patch(await entry(user, old), { currency: "MYR", confirm_currency: true, total_minor: 1230, tax_minor: 102, line_items: [] });
    expect(await rules()).toEqual([expect.objectContaining({ kind: "currency_wrong", evidence: "MYR", currency: "SGD" })]);
  });

  it("teaches nothing from a manual entry, a partial or unreadable extraction, or a merchant with no key", async () => {
    const { user, patch } = await setup();
    const manual = await entry(user, extraction, { source: "manual" });
    const partial = await entry(user, { merchant: "Kopitiam", total: 12.3 });
    const unreadable = await entry(user, "{not json");
    const noKey = await entry(user, { ...extraction, merchant: "#12 3456" });
    for (const id of [manual, partial, unreadable, noKey]) expect((await patch(id, { total_minor: 1353 })).status).toBe(200);
    expect(await rules()).toEqual([]);
  });

});

describe("judging the rules applied to a receipt (L2c)", () => {
  const nett = async () => {
    await db().insert(formatRules).values({ id: "nett", merchantKey: "kopitiam", mimeType: "image/jpeg", currency: "SGD", kind: "total_wrong_line", evidence: "nett total", createdAt: stamp });
  };
  const outcomes = async (ruleId: string) => (await db().select().from(formatRuleContributions)).filter((c) => c.ruleId === ruleId).map((c) => c.outcome).sort();
  const disabled = async () => (await db().select().from(formatRules).where(eq(formatRules.id, "nett")).get())?.disabledAt ?? null;

  it("confirms a kept fix without counting it again as a correction", async () => {
    const { user, patch } = await setup();
    await nett();
    const id = await entry(user, extraction, { applied: ["nett"], totalMinor: 1353 });
    expect((await patch(id, { confirm_review: true })).status).toBe(200);
    expect(await outcomes("nett")).toEqual(["confirmed"]);
    expect((await rules()).map((r) => r.id)).toEqual(["nett"]);
  });

  it("rejects a changed fix, and still learns what the user saved instead", async () => {
    const { user, patch } = await setup();
    await nett();
    const back = await entry(user, extraction, { applied: ["nett"], totalMinor: 1353 });
    await patch(back, { total_minor: 1230 }); // back to the model's value: nothing else to learn
    const other = await entry(user, extraction, { applied: ["nett"], totalMinor: 1353 });
    await patch(other, { total_minor: 1332 }); // the extracted total plus tax
    expect(await outcomes("nett")).toEqual(["rejected", "rejected"]);
    expect((await rules()).map((r) => r.kind)).toEqual(["total_tax_added", "total_wrong_line"]);
  });

  it("disables a rule for everyone after 2 rejections by the owner, or 2 each by 2 users, but not by 1 user", async () => {
    await nett();
    const bob = await setup({}, "bob@example.com");
    for (let i = 0; i < 2; i++) await bob.patch(await entry(bob.user, extraction, { applied: ["nett"], totalMinor: 1353 }), { total_minor: 1230 });
    expect(await disabled()).toBeNull();
    const carol = await setup({}, "carol@example.com");
    for (let i = 0; i < 2; i++) await carol.patch(await entry(carol.user, extraction, { applied: ["nett"], totalMinor: 1353 }), { total_minor: 1230 });
    expect(await disabled()).not.toBeNull();
  });

  it("disables a rule after the owner rejects it twice", async () => {
    await nett();
    const owner = await setup({ OWNER_EMAIL: "alice@example.com" });
    await owner.patch(await entry(owner.user, extraction, { applied: ["nett"], totalMinor: 1353 }), { total_minor: 1230 });
    expect(await disabled()).toBeNull();
    await owner.patch(await entry(owner.user, extraction, { applied: ["nett"], totalMinor: 1353 }), { total_minor: 1230 });
    expect(await disabled()).not.toBeNull();
  });
});

describe("review reason streaks (L3)", () => {
  const streaks = async () => Object.fromEntries((await db().select().from(reviewReasonStreaks)).map((r) => [`${r.merchantKey}/${r.reason}`, r.streak]));

  it("counts a first review that kept the model's total, date and currency, for each soft reason", async () => {
    const { user, patch } = await setup();
    const reasons = ["total_is_subtotal", "low_confidence", "line_items_mismatch"];
    await patch(await entry(user, extraction, { reasons }), { confirm_review: true });
    await patch(await entry(user, extraction, { reasons }), { notes: "lunch" });
    // line_items_mismatch is not counted next to a total reason; total_is_subtotal is hard.
    expect(await streaks()).toEqual({ "kopitiam/low_confidence": 2 });
  });

  it("resets the streak when the review changed the total, date or currency", async () => {
    const { user, patch } = await setup();
    await patch(await entry(user, extraction, { reasons: ["total_unverified"] }), { confirm_review: true });
    await patch(await entry(user, extraction, { reasons: ["total_unverified"] }), { txn_date: "2026-11-03" });
    expect(await streaks()).toEqual({ "kopitiam/total_unverified": 0 });
  });

  it("counts quieted reasons too, and resets them when a later save changes the total", async () => {
    const { user, patch } = await setup();
    const id = await entry(user, extraction, { suppressed: ["total_unverified"] });
    await patch(id, { confirm_review: true });
    expect(await streaks()).toEqual({ "kopitiam/total_unverified": 1 });
    await patch(id, { notes: "no change to the total" });
    expect(await streaks()).toEqual({ "kopitiam/total_unverified": 1 });
    await patch(id, { total_minor: 1353 });
    expect(await streaks()).toEqual({ "kopitiam/total_unverified": 0 });
  });

  it("learns nothing from a receipt with no soft reason or no readable extraction", async () => {
    const { user, patch } = await setup();
    await patch(await entry(user, extraction, { reasons: ["repaired"] }), { confirm_review: true });
    await patch(await entry(user, "{", { reasons: ["total_unverified"] }), { confirm_review: true });
    expect(await streaks()).toEqual({});
  });
});

