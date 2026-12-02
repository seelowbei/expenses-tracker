import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { AiClient } from "../src/agent/extract";
import { accessPolicy } from "../src/auth/access-policy";
import { neuronsUsed } from "../src/db/usage";
import { aiUsage, receipts, usageEvents, users } from "../src/db/schema";
import { cacheAccessToken, clearAccessTokenCache } from "../src/drive/access";
import { runParkCron } from "../src/pipeline/cron";
import { NEURON_GUARD, processReceipt } from "../src/pipeline/process";
import { aiQuotaDay } from "../src/pipeline/timing";
import { bindings, blockEmails, d1WithHook, db, deleteAccountAs, downloadUrl, fakeGoogle, fakeQueue, seedUser } from "./helpers";

const NOW = new Date("2026-11-11T18:00:00.000Z"); // already Nov 12 in Singapore, still the Nov 11 quota day
const OWNER = { OWNER_EMAIL: "guard-owner@example.com" };

const VALID = JSON.stringify({
  merchant: "Grab", txn_date: "01/11/2026", txn_time: null, currency: "SGD", total: 18.4, total_text: "Total Paid S$18.40",
  tax: null, payment_method: null, line_items: [], category_slug: "transport", confidence: 0.95,
});

beforeEach(async () => {
  clearAccessTokenCache();
  await db().delete(users); // the sum is over every user
});

async function used(neurons: number | null, createdAt = "2026-11-11T09:00:00.000Z") {
  const user = await seedUser({ email: "spender@example.com" });
  await db().insert(aiUsage).values({
    id: crypto.randomUUID(), userId: user.id, attempt: 1, kind: "extract", model: "m", neuronsEst: neurons, latencyMs: 1, outcome: "ok", createdAt,
  });
  return user;
}

async function setup(email = "alice@example.com") {
  const user = await seedUser({ email });
  cacheAccessToken(user.id, "at-cached", 3600);
  const id = crypto.randomUUID();
  await db().insert(receipts).values({
    id, userId: user.id, driveFileId: `file-${id}`, mimeType: "image/jpeg", sizeBytes: 5, sha256: `sha-${id}`, status: "queued", createdAt: NOW.toISOString(),
  });
  const google = fakeGoogle({ [downloadUrl(`file-${id}`)]: () => new Response(new Uint8Array([0xff, 0xd8, 0xff])) });
  let aiCalls = 0;
  const ai: AiClient = {
    run: async () => (aiCalls++, { response: VALID, usage: { prompt_tokens: 1000, completion_tokens: 100 } }),
    toMarkdown: async () => { throw new Error("not a PDF"); },
  };
  const run = (opts: { now?: () => Date; delivery?: number; env?: Parameters<typeof bindings>[0] } = {}) =>
    processReceipt({ db: db(), env: bindings(opts.env), app: { fetch: google.fetch }, ai, now: opts.now ?? (() => NOW) }, { receiptId: id, userId: user.id }, opts.delivery ?? 1);
  const row = () => db().select().from(receipts).where(eq(receipts.id, id)).get();
  return { user, id, google, run, row, aiCalls: () => aiCalls };
}

const PARKED = { status: "queued", error: "ai_quota", retryAfter: "2026-11-12T00:05:00.000Z" };

describe("neuron guard", () => {
  it("parks a receipt at the limit with no Drive call, AI call, usage row or slot", async () => {
    await used(NEURON_GUARD - 1);
    await used(1);
    const r = await setup();
    expect(await r.run()).toEqual({ action: "ack" });
    expect(await r.row()).toMatchObject(PARKED);
    expect(r.aiCalls()).toBe(0);
    expect(r.google.calls).toEqual([]);
    expect(await db().select().from(aiUsage).where(eq(aiUsage.userId, r.user.id)).all()).toEqual([]);
    expect(await db().select().from(usageEvents).all()).toEqual([]);
    // A duplicate delivery leaves the parked receipt alone.
    await r.run({ delivery: 2 });
    expect(await r.row()).toMatchObject({ ...PARKED, attempts: 1 });
  });

  it("lets a receipt through just below the limit", async () => {
    await used(NEURON_GUARD - 0.5);
    const r = await setup();
    await r.run();
    expect(await r.row()).toMatchObject({ status: "done" });
  });

  it("counts unknown neurons as none", async () => {
    await used(null);
    const r = await setup();
    await r.run();
    expect(await r.row()).toMatchObject({ status: "done" });
  });

  it.each([1, 4])("parks a redelivery too (delivery %i), instead of failing it", async (delivery) => {
    await used(NEURON_GUARD);
    const r = await setup();
    expect(await r.run({ delivery })).toEqual({ action: "ack" });
    expect(await r.row()).toMatchObject(PARKED);
  });

  it("never parks the owner, whose own use still counts for everyone else", async () => {
    const owner = await setup("Guard-Owner@example.com");
    await db().insert(aiUsage).values({
      id: crypto.randomUUID(), userId: owner.user.id, attempt: 1, kind: "extract", model: "m", neuronsEst: 20_000, latencyMs: 1, outcome: "ok", createdAt: NOW.toISOString(),
    });
    await owner.run({ env: OWNER });
    expect(await owner.row()).toMatchObject({ status: "done" });
    const other = await setup();
    await other.run({ env: OWNER });
    expect(await other.row()).toMatchObject(PARKED);
  });

  it("parks a blocked user as blocked, whatever the quota", async () => {
    await used(NEURON_GUARD);
    const r = await setup("guard-blocked@example.com");
    await blockEmails("guard-blocked@example.com");
    await r.run();
    expect(await r.row()).toMatchObject({ status: "queued", error: "account_blocked" });
  });

  it("uses UTC days, not the Singapore days of the slots", async () => {
    expect(aiQuotaDay(NOW)).toEqual({ from: "2026-11-11T00:00:00.000Z", to: "2026-11-12T00:00:00.000Z" });
    expect(aiQuotaDay(new Date("2026-12-31T23:59:59.999Z"))).toEqual({ from: "2026-12-31T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" });
    await used(NEURON_GUARD, "2026-11-10T23:59:59.999Z");
    await used(NEURON_GUARD, "2026-11-12T00:00:00.000Z");
    const yesterdayAndTomorrow = await setup();
    await yesterdayAndTomorrow.run();
    expect(await yesterdayAndTomorrow.row()).toMatchObject({ status: "done" });

    await used(NEURON_GUARD, "2026-11-11T00:00:00.000Z");
    const today = await setup();
    await today.run();
    expect(await today.row()).toMatchObject(PARKED);
  });

  it("checks the quota and sets the park time from one clock reading, across midnight UTC", async () => {
    await used(NEURON_GUARD);
    const r = await setup();
    const times = ["2026-11-11T23:59:59.999Z"];
    await r.run({ now: () => new Date(times.shift() ?? "2026-11-12T00:06:00.000Z") });
    expect(await r.row()).toMatchObject(PARKED);
  });

  it("waits for the cron, which sends it again on the new quota day", async () => {
    await used(NEURON_GUARD);
    const r = await setup();
    await r.run();
    const queue = fakeQueue();
    const cronTime = new Date("2026-11-12T00:05:00.000Z");
    await runParkCron(db(), queue.queue, accessPolicy({}, db()), cronTime);
    expect(queue.sent).toContainEqual({ receiptId: r.id, userId: r.user.id });
    await r.run({ now: () => cronTime });
    expect(await r.row()).toMatchObject({ status: "done", error: null });
    expect(await db().select().from(usageEvents).all()).toEqual([]);
  });

  it("is lifted by deleting the account whose usage reached it: the quota error is the backstop", async () => {
    const spender = await used(NEURON_GUARD);
    expect(await deleteAccountAs(spender.cookie)).toBe(200);
    const r = await setup();
    await r.run();
    expect(await r.row()).toMatchObject({ status: "done" });
  });

  it("writes nothing when the account is deleted during the check", async () => {
    await used(NEURON_GUARD);
    const r = await setup();
    const hooked = bindings({ DB: d1WithHook(/sum\("ai_usage"|sum\("neurons_est"/i, async () => { await deleteAccountAs(r.user.cookie); }) });
    const { getDb } = await import("../src/db/client");
    const ai: AiClient = { run: async () => { throw new Error("no AI call expected"); }, toMarkdown: async () => { throw new Error("no AI call expected"); } };
    expect(await processReceipt({ db: getDb(hooked.DB), env: hooked, app: { fetch: r.google.fetch }, ai, now: () => NOW }, { receiptId: r.id, userId: r.user.id }, 1)).toEqual({ action: "ack" });
    expect(await r.row()).toBeUndefined();
    expect(r.google.calls).toEqual([]);
  });

  it("reads one range of the created_at index", async () => {
    const { sql, params } = neuronsUsed(db(), aiQuotaDay(NOW)).toSQL();
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
    expect(results.map((s) => s.detail).join("\n")).toMatch(/SEARCH ai_usage USING INDEX idx_ai_usage_created \(created_at>\? AND created_at<\?\)/);
  });
});
