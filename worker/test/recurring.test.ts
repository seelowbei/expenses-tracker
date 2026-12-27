import { and, eq, isNotNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessPolicy } from "../src/auth/access-policy";
import { MAX_ACTIVE_RULES } from "../src/contracts/recurring";
import { categories, ledgerEntries, recurringExpenses } from "../src/db/schema";
import { postRecurring } from "../src/pipeline/cron";
import { blockEmails, db, makeApp, ORIGIN, seedUser } from "./helpers";

// 12:00 on Dec 8 in Singapore.
const NOW = new Date("2026-12-08T04:00:00.000Z");
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

const policy = () => accessPolicy({}, db());
const rule = { merchant: "Synthetic Insurer", category_id: "sys_insurance", currency: "SGD", total_minor: 12000,
  payment_method: null, notes: "Policy 1", frequency: "monthly", start_date: "2026-10-08" };
const manual = { merchant: "Hawker stall", txn_date: "2026-12-07", txn_time: null, currency: "SGD", total_minor: 450,
  tax_minor: null, category_id: "sys_food-dining", payment_method: "cash", line_items: null, notes: null };

async function fixture(email?: string) {
  const user = await seedUser(email ? { email } : {});
  const app = makeApp();
  const send = (method: string, path: string, body?: unknown, cookie = user.cookie) => app.request(path, {
    method, headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const entries = () => db().select().from(ledgerEntries).where(eq(ledgerEntries.userId, user.id)).orderBy(ledgerEntries.txnDate);
  const create = async (overrides: Record<string, unknown> = {}) => {
    const res = await send("POST", "/api/recurring", { ...rule, ...overrides });
    return { res, body: await res.json() as { rule: { id: string; updated_at: string; next_due_date: string | null }; entries_posted: number; error?: string } };
  };
  return { ...app, user, send, entries, create };
}

describe("POST /api/ledger (manual entries)", () => {
  it("creates a confirmed entry with no receipt, without Drive or AI calls", async () => {
    const f = await fixture();
    const res = await f.send("POST", "/api/ledger", manual);
    expect(res.status).toBe(201);
    const { entry } = await res.json() as { entry: Record<string, unknown> };
    expect(entry).toMatchObject({ merchant: "Hawker stall", total_minor: 450, source: "manual", receipt_id: null, recurring_id: null,
      confidence: null, reviewed_at: expect.any(String), payment_method: "cash" });
    expect(f.fake.calls).toEqual([]);
    const list = await (await f.send("GET", "/api/ledger?from=2026-12-01&to=2026-12-31")).json() as { entries: { source: string }[] };
    expect(list.entries).toMatchObject([{ source: "manual" }]);
  });

  it("refuses another user's category and invalid bodies", async () => {
    const f = await fixture(); const other = await seedUser({ email: "other@example.com" });
    const theirs = crypto.randomUUID();
    await db().insert(categories).values({ id: theirs, userId: other.id, slug: "theirs", name: "Theirs" });
    expect((await f.send("POST", "/api/ledger", { ...manual, category_id: theirs })).status).toBe(404);
    const bad = await f.send("POST", "/api/ledger", { ...manual, total_minor: -1, receipt_id: "x" });
    expect(bad.status).toBe(400);
    expect(await f.entries()).toEqual([]);
  });

  it("needs our Origin", async () => {
    const f = await fixture();
    const res = await f.request("/api/ledger", { method: "POST", headers: { Cookie: f.user.cookie, "Content-Type": "application/json" }, body: JSON.stringify(manual) });
    expect(res.status).toBe(403);
  });
});

describe("POST /api/recurring", () => {
  it("creates a rule and backfills every occurrence up to today", async () => {
    const f = await fixture();
    const { res, body } = await f.create();
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ entries_posted: 3, rule: { day_of_month: 8, next_due_date: "2027-01-08", category_name: "Insurance", end_date: null } });
    const rows = await f.entries();
    expect(rows.map((r) => r.txnDate)).toEqual(["2026-10-08", "2026-11-08", "2026-12-08"]);
    expect(rows[0]).toMatchObject({ source: "recurring", recurringId: body.rule.id, receiptId: null, totalMinor: 12000, notes: "Policy 1",
      reviewedAt: expect.any(String), txnTime: null, taxMinor: null });
    expect(f.fake.calls).toEqual([]);
  });

  it("posts nothing yet for a future start, and stops at the end date", async () => {
    const f = await fixture();
    expect((await f.create({ start_date: "2027-01-31" })).body).toMatchObject({ entries_posted: 0, rule: { next_due_date: "2027-01-31", day_of_month: 31 } });
    const ended = await f.create({ frequency: "quarterly", start_date: "2026-01-15", end_date: "2026-09-30" });
    expect(ended.body).toMatchObject({ entries_posted: 3, rule: { next_due_date: null } });
  });

  it("validates the dates", async () => {
    const f = await fixture();
    expect((await f.create({ start_date: "2025-12-07" })).body).toMatchObject({ error: "invalid_body", fields: ["start_date"] });
    expect((await f.create({ start_date: "2025-12-08", frequency: "yearly" })).res.status).toBe(201);
    expect((await f.create({ end_date: "2026-10-07" })).body).toMatchObject({ error: "invalid_body", fields: ["end_date"] });
    expect((await f.create({ frequency: "weekly" })).res.status).toBe(400);
    expect((await f.create({ start_date: "2026-02-30" })).res.status).toBe(400);
  });

  it("refuses another user's category", async () => {
    const f = await fixture(); const other = await seedUser({ email: "other@example.com" });
    const theirs = crypto.randomUUID();
    await db().insert(categories).values({ id: theirs, userId: other.id, slug: "theirs", name: "Theirs" });
    expect((await f.create({ category_id: theirs })).res.status).toBe(404);
    expect(await db().select().from(recurringExpenses).where(eq(recurringExpenses.userId, f.user.id))).toEqual([]);
  });

  it(`allows ${MAX_ACTIVE_RULES} rules that have not ended`, async () => {
    const f = await fixture();
    await f.create({ start_date: "2026-01-01", end_date: "2026-02-01" }); // ended: does not count
    for (let i = 0; i < MAX_ACTIVE_RULES; i++) expect((await f.create({ start_date: "2027-01-01" })).res.status).toBe(201);
    expect((await f.create({ start_date: "2027-01-01" })).body).toMatchObject({ error: "recurring_limit_reached" });
  });
});

describe("GET /api/recurring", () => {
  it("lists the user's rules, active by next date first, then ended ones", async () => {
    const f = await fixture(); const other = await fixture("other@example.com");
    await other.create();
    await f.create({ merchant: "Later", start_date: "2027-03-01" });
    await f.create({ merchant: "Sooner", start_date: "2027-01-02" });
    await f.create({ merchant: "Ended", start_date: "2026-01-01", end_date: "2026-03-01" });
    const { rules } = await (await f.send("GET", "/api/recurring")).json() as { rules: { merchant: string }[] };
    expect(rules.map((r) => r.merchant)).toEqual(["Sooner", "Later", "Ended"]);
  });
});

describe("PATCH /api/recurring/:id", () => {
  it("changes future occurrences only", async () => {
    const f = await fixture();
    const { body } = await f.create();
    const res = await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at, total_minor: 13000, notes: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ rule: { total_minor: 13000, notes: null, next_due_date: "2027-01-08" } });
    expect((await f.entries()).map((r) => r.totalMinor)).toEqual([12000, 12000, 12000]);
    expect((await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at, total_minor: 1 })).status).toBe(409);
  });

  it("ends a rule, keeps its entries, and refuses edits afterwards", async () => {
    const f = await fixture();
    const { body } = await f.create();
    const ended = await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at, end_date: "2026-12-31" });
    const { rule } = await ended.json() as { rule: { updated_at: string; next_due_date: string | null } };
    expect(rule.next_due_date).toBeNull();
    expect(await f.entries()).toHaveLength(3);
    expect(await (await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: rule.updated_at, end_date: null })).json()).toEqual({ error: "rule_ended" });
  });

  it("removes an end that has not been reached, and rejects an end before the start", async () => {
    const f = await fixture();
    const { body } = await f.create({ end_date: "2027-06-30" });
    expect((await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at, end_date: "2026-01-01" })).status).toBe(400);
    const res = await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at, end_date: null });
    expect(await res.json()).toMatchObject({ rule: { end_date: null, next_due_date: "2027-01-08" } });
  });

  it("keeps a due date the cron moved after the edit read it", async () => {
    const f = await fixture();
    const { body } = await f.create();
    await db().update(recurringExpenses).set({ nextDueDate: "2027-02-08" }).where(eq(recurringExpenses.id, body.rule.id));
    const res = await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at, merchant: "Renamed" });
    expect(await res.json()).toMatchObject({ rule: { merchant: "Renamed", next_due_date: "2027-02-08" } });
  });

  it("is scoped to the owner and rejects fields that are fixed", async () => {
    const f = await fixture(); const other = await fixture("other@example.com");
    const { body } = await f.create();
    expect((await other.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at, total_minor: 1 })).status).toBe(404);
    expect((await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at, currency: "USD" })).status).toBe(400);
    expect((await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at })).status).toBe(400);
  });
});

describe("DELETE /api/recurring/:id", () => {
  it("deletes the rule, keeps its posted entries, and posts nothing more", async () => {
    const f = await fixture();
    const { body } = await f.create();
    const before = await f.entries();
    const res = await f.send("DELETE", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at });
    expect(res.status).toBe(204);
    expect(await (await f.send("GET", "/api/recurring")).json()).toEqual({ rules: [] });
    expect(before).toHaveLength(3);
    expect(await f.entries()).toEqual(before.map((e) => ({ ...e, recurringId: null })));
    await postRecurring(db(), policy(), new Date("2027-01-09T00:05:00.000Z"));
    expect(await f.entries()).toHaveLength(3);
    expect((await f.send("DELETE", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at })).status).toBe(404);
  });

  it("deletes an ended rule", async () => {
    const f = await fixture();
    const { body } = await f.create({ start_date: "2026-01-01", end_date: "2026-02-01" });
    expect(body.rule.next_due_date).toBeNull();
    expect((await f.send("DELETE", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at })).status).toBe(204);
  });

  it("refuses a stale version, a missing version, another user and a foreign Origin", async () => {
    const f = await fixture(); const other = await fixture("other@example.com");
    const { body } = await f.create();
    const path = `/api/recurring/${body.rule.id}`, version = { expected_updated_at: body.rule.updated_at };
    const stale = await f.send("DELETE", path, { expected_updated_at: "2026-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "rule_changed" });
    expect((await f.send("DELETE", path, {})).status).toBe(400);
    expect((await other.send("DELETE", path, version)).status).toBe(404);
    expect((await f.request(path, { method: "DELETE", headers: { Cookie: f.user.cookie, "Content-Type": "application/json" }, body: JSON.stringify(version) })).status).toBe(403);
    expect(await db().select().from(recurringExpenses).where(eq(recurringExpenses.id, body.rule.id))).toHaveLength(1);
  });
});

describe("daily cron posting", () => {
  // The cron sees every user's rules: start each test from none, so counts are this test's own.
  beforeEach(async () => {
    await db().delete(ledgerEntries).where(isNotNull(ledgerEntries.recurringId));
    await db().delete(recurringExpenses);
  });
  const dates = (rows: { txnDate: string }[]) => rows.map((r) => r.txnDate);

  it("posts what is due today, once, and never brings back a deleted entry", async () => {
    const f = await fixture();
    const { body } = await f.create({ start_date: "2026-11-09" }); // Nov 9 posted; next Dec 9
    expect(await postRecurring(db(), policy(), NOW)).toEqual({ rules: 0, posted: 0 });
    const tomorrow = new Date("2026-12-09T00:05:00.000Z"); // 08:05 in Singapore
    expect(await postRecurring(db(), policy(), tomorrow)).toMatchObject({ posted: 1 });
    expect(await postRecurring(db(), policy(), tomorrow)).toEqual({ rules: 0, posted: 0 });
    expect(dates(await f.entries())).toEqual(["2026-11-09", "2026-12-09"]);
    await db().delete(ledgerEntries).where(and(eq(ledgerEntries.recurringId, body.rule.id), eq(ledgerEntries.txnDate, "2026-12-09")));
    await postRecurring(db(), policy(), tomorrow);
    expect(dates(await f.entries())).toEqual(["2026-11-09"]);
  });

  it("catches up missed months, posts the rule's current values, and ends at the end date", async () => {
    const f = await fixture();
    const { body } = await f.create({ start_date: "2027-01-31", end_date: "2027-04-15" });
    await f.send("PATCH", `/api/recurring/${body.rule.id}`, { expected_updated_at: body.rule.updated_at, total_minor: 15000 });
    expect(await postRecurring(db(), policy(), new Date("2027-05-01T00:05:00.000Z"))).toEqual({ rules: 1, posted: 3 });
    const rows = await f.entries();
    expect(dates(rows)).toEqual(["2027-01-31", "2027-02-28", "2027-03-31"]);
    expect(rows.every((r) => r.totalMinor === 15000 && r.reviewedAt !== null)).toBe(true);
    expect((await db().select().from(recurringExpenses).where(eq(recurringExpenses.id, body.rule.id)).get())?.nextDueDate).toBeNull();
  });

  it("skips a blocked user's rules until the block is lifted", async () => {
    const f = await fixture("blocked@example.com");
    await f.create({ start_date: "2026-12-09" });
    await blockEmails("blocked@example.com");
    expect(await postRecurring(db(), policy(), new Date("2026-12-10T00:05:00.000Z"))).toEqual({ rules: 0, posted: 0 });
    expect(await f.entries()).toEqual([]);
  });
});
