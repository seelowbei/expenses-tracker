// L2c: the queue consumer applies format rules to a new receipt (spec, "Learning from corrections").
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { AiClient } from "../src/agent/extract";
import { formatRuleContributions, formatRules, ledgerEntries, receipts, reviewReasonStreaks } from "../src/db/schema";
import { cacheAccessToken } from "../src/drive/access";
import { processReceipt } from "../src/pipeline/process";
import { bindings, db, downloadUrl, fakeGoogle, makeApp, requestWithEnv, seedUser } from "./helpers";

const NOW = new Date("2026-12-16T10:00:00.000Z");
const stamp = NOW.toISOString();

// Lantern Lane Cafe: the model takes the Sub Total, the Nett Total is right.
const reply = (over: Record<string, unknown> = {}) => JSON.stringify({
  merchant: "Lantern Lane Cafe", txn_date: "07/10/2026", txn_time: null, currency: "SGD", total: 12, total_text: "Nett Total 12.00",
  tax: 1.19, payment_method: "VISA", line_items: [], category_slug: "food-dining", confidence: 1,
  amounts_seen: [{ label: "Sub Total", amount: 12 }, { label: "Service Charge 10%", amount: 1.2 }, { label: "GST 9%", amount: 1.19 }, { label: "Nett Total", amount: 14.39 }],
  ...over,
});
const ai = (text: string): AiClient => ({
  run: async () => ({ response: text, usage: { prompt_tokens: 1000, completion_tokens: 200 } }),
  toMarkdown: async () => ({ format: "markdown", data: "receipt" }),
});

async function receipt(userId: string, status: "queued" | "done" = "queued") {
  const id = crypto.randomUUID();
  await db().insert(receipts).values({ id, userId, driveFileId: `file-${id}`, mimeType: "image/jpeg", sizeBytes: 5, sha256: id, status, createdAt: stamp });
  return id;
}

async function rule(id: string, kind: "total_wrong_line" | "date_day_month_swapped" | "other", evidence: string, teachers: { userId: string; isOwner?: boolean }[], over: { disabledAt?: string } = {}) {
  await db().insert(formatRules).values({ id, merchantKey: "lantern lane cafe", mimeType: "image/jpeg", currency: "SGD", kind, evidence, createdAt: stamp, ...over });
  for (const t of teachers) {
    await db().insert(formatRuleContributions).values({ ruleId: id, receiptId: await receipt(t.userId, "done"), userId: t.userId, isOwner: t.isOwner ?? false, outcome: "correction", createdAt: stamp });
  }
}

async function process(userId: string, text = reply()) {
  const id = await receipt(userId);
  cacheAccessToken(userId, "at-cached", 3600);
  const google = fakeGoogle({ [downloadUrl(`file-${id}`)]: () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 1, 2])) });
  await processReceipt({ db: db(), env: bindings(), app: { fetch: google.fetch }, ai: ai(text), now: () => NOW }, { receiptId: id, userId }, 1);
  const row = await db().select().from(receipts).where(eq(receipts.id, id)).get();
  const entry = await db().select().from(ledgerEntries).where(eq(ledgerEntries.receiptId, id)).get();
  return { row: row!, entry: entry! };
}

describe("applying format rules", () => {
  it("applies the user's own rule after 2 corrections, flags the receipt and keeps the model's output", async () => {
    const me = await seedUser();
    await rule("total", "total_wrong_line", "nett total", [{ userId: me.id }, { userId: me.id }]);
    const { row, entry } = await process(me.id);
    expect(entry).toMatchObject({ totalMinor: 1439, txnDate: "2026-10-07", source: "ai", reviewedAt: null });
    expect(row).toMatchObject({ status: "needs_review", appliedRuleIds: '["total"]' });
    expect(JSON.parse(row.reviewReasons!)).toContain("format_rule_applied");
    expect(JSON.parse(row.rawExtraction!)).toMatchObject({ total: 12 });
  });

  it("applies a rule 2 users taught to a third user, and several fields at once", async () => {
    const [a, b, me] = [await seedUser({ email: "a@example.com" }), await seedUser({ email: "b@example.com" }), await seedUser()];
    await rule("total", "total_wrong_line", "nett total", [{ userId: a.id }, { userId: b.id }]);
    await rule("date", "date_day_month_swapped", "", [{ userId: a.id }, { userId: b.id }]);
    const { row, entry } = await process(me.id);
    expect(entry).toMatchObject({ totalMinor: 1439, txnDate: "2026-07-10" });
    expect(JSON.parse(row.appliedRuleIds!)).toEqual(["date", "total"]);
  });

  it("leaves the receipt as the model read it without enough teaching, or when a rule is disabled or other", async () => {
    const [me, other] = [await seedUser(), await seedUser({ email: "b@example.com" })];
    await rule("once", "total_wrong_line", "nett total", [{ userId: me.id }]);
    await rule("off", "date_day_month_swapped", "", [{ userId: me.id }, { userId: other.id }], { disabledAt: stamp });
    await rule("other", "other", "", [{ userId: me.id }, { userId: other.id }]);
    const { row, entry } = await process(me.id);
    expect(entry).toMatchObject({ totalMinor: 1200, txnDate: "2026-10-07" });
    expect(row).toMatchObject({ status: "done", appliedRuleIds: null, reviewReasons: null });
  });

  it("applies nothing when the fix can't be computed from this receipt", async () => {
    const me = await seedUser();
    await rule("total", "total_wrong_line", "nett total", [{ userId: me.id }, { userId: me.id }]);
    const { row, entry } = await process(me.id, reply({ amounts_seen: [{ label: "Total", amount: 12 }] }));
    expect(entry.totalMinor).toBe(1200);
    expect(row.appliedRuleIds).toBeNull();
  });

  it("shows the changed fields with the model's reading in the entry detail", async () => {
    const me = await seedUser();
    await rule("total", "total_wrong_line", "nett total", [{ userId: me.id }, { userId: me.id }]);
    await rule("date", "date_day_month_swapped", "", [{ userId: me.id }, { userId: me.id }]);
    const { entry } = await process(me.id);
    const res = await requestWithEnv(makeApp().app, {})(`/api/ledger/${entry.id}`, { headers: { Cookie: me.cookie } });
    const body = await res.json<{ entry: { rule_changes: unknown; review_reasons: string[] } }>();
    expect(body.entry.rule_changes).toEqual([{ field: "txn_date", extracted: "2026-10-07" }, { field: "total", extracted: 1200 }]);
    expect(body.entry.review_reasons).toContain("format_rule_applied");
  });

  it("shows no changes for an entry no rule touched", async () => {
    const me = await seedUser();
    const { entry } = await process(me.id);
    const res = await requestWithEnv(makeApp().app, {})(`/api/ledger/${entry.id}`, { headers: { Cookie: me.cookie } });
    expect((await res.json<{ entry: { rule_changes: unknown } }>()).entry.rule_changes).toEqual([]);
  });
});

describe("quieting soft review reasons (L3)", () => {
  const streak = (userId: string, reason: "total_unverified" | "low_confidence" | "line_items_mismatch", n: number) =>
    db().insert(reviewReasonStreaks).values({ userId, merchantKey: "lantern lane cafe", mimeType: "image/jpeg", currency: "SGD", reason, streak: n, updatedAt: stamp });

  it("drops a soft reason after 3 unnecessary flags and saves the receipt as done", async () => {
    const me = await seedUser();
    await streak(me.id, "total_unverified", 3);
    const { row } = await process(me.id, reply({ total_text: null }));
    expect(row).toMatchObject({ status: "done", reviewReasons: null, suppressedReasons: '["total_unverified"]' });
    const { entry } = await process(me.id, reply({ total_text: null, total: 13 }));
    const res = await requestWithEnv(makeApp().app, {})(`/api/ledger/${entry.id}`, { headers: { Cookie: me.cookie } });
    expect((await res.json<{ entry: { suppressed_reasons: unknown } }>()).entry.suppressed_reasons).toEqual(["total_unverified"]);
  });

  it("keeps a soft reason below the streak, another user's streak, and every hard reason", async () => {
    const [me, other] = [await seedUser(), await seedUser({ email: "b@example.com" })];
    await streak(me.id, "total_unverified", 2);
    await streak(other.id, "low_confidence", 9);
    const { row } = await process(me.id, reply({ total_text: null, confidence: 0.5 }));
    expect(row).toMatchObject({ status: "needs_review", suppressedReasons: null });
    expect(JSON.parse(row.reviewReasons!)).toEqual(["total_unverified", "low_confidence"]);
  });

  it("still sends a receipt a rule changed to review, with the soft reason quieted", async () => {
    const me = await seedUser();
    await rule("total", "total_wrong_line", "nett total", [{ userId: me.id }, { userId: me.id }]);
    await streak(me.id, "total_unverified", 3);
    const { row } = await process(me.id, reply({ total_text: null }));
    expect(row).toMatchObject({ status: "needs_review", reviewReasons: '["format_rule_applied"]', suppressedReasons: '["total_unverified"]' });
  });
});

