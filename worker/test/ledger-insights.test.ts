import { describe, expect, it } from "vitest";
import { categories, ledgerEntries, type NewLedgerEntry } from "../src/db/schema";
import { db, makeApp, seedUser } from "./helpers";

async function entry(userId: string, values: Partial<NewLedgerEntry> = {}) {
  const row: NewLedgerEntry = {
    id: crypto.randomUUID(), userId, categoryId: "sys_other", merchant: "Synthetic shop",
    txnDate: "2026-11-16", txnTime: "12:00", currency: "SGD", totalMinor: 1000,
    source: "ai", createdAt: "2026-11-16T00:00:00.000Z", updatedAt: "2026-11-16T00:00:00.000Z", ...values,
  };
  await db().insert(ledgerEntries).values(row);
  return row;
}
const get = (cookie: string, query = "from=2026-11-01&to=2026-11-30") =>
  makeApp().request(`/api/ledger/insights?${query}`, { headers: { Cookie: cookie } });

describe("ledger insights", () => {
  it("groups the range by day, category and currency, and by payment method", async () => {
    const user = await seedUser();
    await entry(user.id, { paymentMethod: "card" });
    await entry(user.id, { paymentMethod: "card", totalMinor: 500 });
    await entry(user.id, { paymentMethod: null, currency: "JPY", totalMinor: 800 });
    await entry(user.id, { txnDate: "2026-11-20", categoryId: "sys_groceries", paymentMethod: "cash", totalMinor: 250 });
    await entry(user.id, { txnDate: "2026-10-31", paymentMethod: "cash", totalMinor: 9999 });
    const res = await get(user.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      daily: [
        { date: "2026-11-16", category_id: "sys_other", currency: "JPY", total_minor: 800, entry_count: 1 },
        { date: "2026-11-16", category_id: "sys_other", currency: "SGD", total_minor: 1500, entry_count: 2 },
        { date: "2026-11-20", category_id: "sys_groceries", currency: "SGD", total_minor: 250, entry_count: 1 },
      ],
      payment_methods: [
        { currency: "JPY", payment_method: null, total_minor: 800, entry_count: 1 },
        { currency: "SGD", payment_method: "card", total_minor: 1500, entry_count: 2 },
        { currency: "SGD", payment_method: "cash", total_minor: 250, entry_count: 1 },
      ],
    });
  });

  it("applies the category filter and hides other users' data", async () => {
    const a = await seedUser();
    const b = await seedUser({ email: "bob@example.com" });
    await entry(a.id, { categoryId: "sys_groceries", totalMinor: 300 });
    await entry(a.id, { totalMinor: 700 });
    await entry(b.id, { categoryId: "sys_groceries", totalMinor: 5000 });
    const body = await (await get(a.cookie, "from=2026-11-01&to=2026-11-30&category=sys_groceries")).json() as { daily: unknown[] };
    expect(body.daily).toEqual([{ date: "2026-11-16", category_id: "sys_groceries", currency: "SGD", total_minor: 300, entry_count: 1 }]);
    const privateId = crypto.randomUUID();
    await db().insert(categories).values({ id: privateId, userId: b.id, slug: "private", name: "Private" });
    expect((await get(a.cookie, `from=2026-11-01&to=2026-11-30&category=${privateId}`)).status).toBe(404);
  });

  it("accepts a rolling window over 13 calendar months but rejects wider or paged queries", async () => {
    const user = await seedUser();
    expect((await get(user.cookie, "from=2025-12-15&to=2026-12-14")).status).toBe(200);
    for (const q of ["from=2025-11-30&to=2026-12-01", "from=2026-11-30&to=2026-11-01", "from=2026-11-01&to=2026-11-30&limit=5", "from=2026-11-01&to=2026-11-30&cursor=x"]) {
      expect((await get(user.cookie, q)).status).toBe(400);
    }
  });

  it("rejects unsafe sums and requires a session", async () => {
    const user = await seedUser();
    await entry(user.id, { totalMinor: Number.MAX_SAFE_INTEGER });
    await entry(user.id, { totalMinor: 1 });
    const res = await get(user.cookie);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "amount_out_of_range" });
    expect((await makeApp().request("/api/ledger/insights")).status).toBe(401);
  });
});
