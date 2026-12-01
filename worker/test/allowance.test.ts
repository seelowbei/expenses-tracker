// Daily slots and the retry cap (spec, "Daily allowance"), through the API against real D1. Limit 5 (vitest.config.ts).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STALE_UPLOAD_MS } from "../src/db/allowance";
import { ledgerEntries, receipts, usageEvents, users } from "../src/db/schema";
import { cacheAccessToken, clearAccessTokenCache } from "../src/drive/access";
import type { Bindings } from "../src/env";
import { nextSingaporeMidnight, singaporeDay } from "../src/lib/singapore-day";
import { db, d1WithHook, fakeGoogle, fakeQueue, json, makeApp, ORIGIN, requestWithEnv, seedUser, UPLOAD_URL } from "./helpers";

const OWNER = "owner@example.com";
// 23:30 in Singapore, 15:30 UTC: the Singapore midnight is next, and the UTC one is not.
const NOW = new Date("2026-12-01T15:30:00.000Z");
const TODAY = "2026-12-01";
const RESETS_AT = "2026-12-01T16:00:00.000Z";

beforeEach(() => {
  clearAccessTokenCache();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterEach(() => vi.useRealTimers());

type Handler = () => Response | Promise<Response>;
let files = 0;
const uploadOk: Handler = () => json({ id: `file-${++files}`, webViewLink: "https://drive.google.com/x" });
const drive503: Handler = () => new Response("", { status: 503 });
/** Polls in real time: vi.waitFor would move the fake clock. */
async function until(done: () => boolean) {
  for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(done()).toBe(true);
}
const pass = () => vi.setSystemTime(Date.now() + 1000);

async function setup(opts: { email?: string; env?: Partial<Bindings> } = {}) {
  const user = await seedUser({ email: opts.email });
  cacheAccessToken(user.id, "at", 7 * 24 * 3600);
  const google = fakeGoogle({ [UPLOAD_URL]: uploadOk });
  const queue = fakeQueue();
  const { app } = makeApp(google);
  const env: Partial<Bindings> = { OWNER_EMAIL: OWNER, RECEIPT_QUEUE: queue.queue, ...opts.env };
  const request = requestWithEnv(app, env);
  const upload = async (bytes: Uint8Array, cookie = user.cookie, via = request) => {
    const form = new FormData();
    form.append("file", new File([bytes], "r.jpg"));
    const encoded = new Request("http://localhost/", { method: "POST", body: form });
    const body = new Uint8Array(await encoded.arrayBuffer());
    return via("/api/receipts", {
      method: "POST", body,
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": encoded.headers.get("Content-Type")!, "Content-Length": String(body.length) },
    });
  };
  const uploadMany = async (n: number) => {
    for (let i = 0; i < n; i++) expect((await upload(jpeg())).status).toBe(202);
  };
  const retry = (id: string, via = request) => via(`/api/receipts/${id}/retry`, { method: "POST", headers: { Cookie: user.cookie, Origin: ORIGIN } });
  return { user, google, queue, app, env, request, upload, uploadMany, retry };
}

let n = 0;
const jpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new TextEncoder().encode(`#${++n}-${crypto.randomUUID()}`)]);
const events = (userId: string) => db().select().from(usageEvents).where(eq(usageEvents.userId, userId)).orderBy(usageEvents.createdAt);
const receiptsOf = (userId: string) => db().select().from(receipts).where(eq(receipts.userId, userId));
const receiptId = async (res: Response) => ((await res.json()) as { receipt: { id: string } }).receipt.id;
const addEvents = async (userId: string, count: number, set: Partial<typeof usageEvents.$inferInsert> = {}) => {
  for (let i = 0; i < count; i++)
    await db().insert(usageEvents).values({ id: crypto.randomUUID(), userId, kind: "upload", day: TODAY, createdAt: NOW.toISOString(), ...set });
};
const fail = (id: string, error: string) => db().update(receipts).set({ status: "failed", error }).where(eq(receipts.id, id));
const statuses = (all: Response[]) => all.map((r) => r.status).sort();

const expectLimit = async (res: Response, resetsAt = RESETS_AT) => {
  expect(res.status).toBe(429);
  expect(await res.json()).toEqual({ error: "daily_limit_reached", resetsAt });
};
const expectRetryLimit = async (res: Response, id: string) => {
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: "retry_limit_reached", receiptId: id });
};

describe("POST /api/receipts allowance", () => {
  it("accepts the fifth upload and refuses the sixth before any Drive call, storing nothing", async () => {
    const t = await setup();
    await t.uploadMany(5);
    await expectLimit(await t.upload(jpeg()));
    expect(t.google.callsTo(UPLOAD_URL)).toHaveLength(5);
    expect(t.queue.sent).toHaveLength(5);
    expect(await receiptsOf(t.user.id)).toHaveLength(5);
    const rows = await events(t.user.id);
    expect(rows.map((e) => [e.kind, e.day])).toEqual(Array(5).fill(["upload", TODAY]));
    expect(new Set(rows.map((e) => e.receiptId)).size).toBe(5);
  });

  it("never exceeds the limit with parallel uploads, all in flight at once", async () => {
    const t = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.google.set(UPLOAD_URL, async () => (await gate, uploadOk()));
    const all = Array.from({ length: 12 }, () => t.upload(jpeg()));
    await until(() => t.google.callsTo(UPLOAD_URL).length === 5);
    release();
    expect(statuses(await Promise.all(all))).toEqual([...Array(5).fill(202), ...Array(7).fill(429)]);
    expect(t.google.callsTo(UPLOAD_URL)).toHaveLength(5);
    expect(await events(t.user.id)).toHaveLength(5);
  });

  it("gives the last slot to one of many different files", async () => {
    const t = await setup();
    await addEvents(t.user.id, 4);
    expect(statuses(await Promise.all(Array.from({ length: 6 }, () => t.upload(jpeg()))))).toEqual([202, ...Array(5).fill(429)]);
    expect(await events(t.user.id)).toHaveLength(5);
  });

  it("uses one slot for the same file sent many times at once", async () => {
    const t = await setup();
    const bytes = jpeg();
    expect(statuses(await Promise.all(Array.from({ length: 6 }, () => t.upload(bytes))))).toEqual([202, ...Array(5).fill(409)]);
    expect(await events(t.user.id)).toHaveLength(1);
  });

  it("uses no slot for a failed Drive upload, and lets the same file be uploaded again as an upload", async () => {
    const t = await setup();
    await addEvents(t.user.id, 4);
    t.google.set(UPLOAD_URL, drive503);
    const bytes = jpeg();
    for (let i = 0; i < 5; i++) {
      expect((await t.upload(bytes)).status).toBe(502);
      pass();
    }
    expect(await events(t.user.id)).toHaveLength(4);
    t.google.set(UPLOAD_URL, uploadOk);
    const res = await t.upload(bytes);
    expect(res.status).toBe(202);
    const id = await receiptId(res);
    expect((await events(t.user.id)).filter((e) => e.receiptId === id).map((e) => e.kind)).toEqual(["upload"]);
    await expectLimit(await t.upload(jpeg()));
  });

  it("refuses to restart a failed upload with no slot left, leaving the receipt as it was", async () => {
    const t = await setup();
    t.google.set(UPLOAD_URL, drive503);
    const bytes = jpeg();
    await t.upload(bytes);
    await addEvents(t.user.id, 5);
    const before = await receiptsOf(t.user.id);
    await expectLimit(await t.upload(bytes));
    expect(await receiptsOf(t.user.id)).toEqual(before);
  });

  it("holds the last slot for parallel restarts of different failed uploads", async () => {
    const t = await setup();
    t.google.set(UPLOAD_URL, drive503);
    const all = [jpeg(), jpeg(), jpeg()];
    for (const b of all) await t.upload(b);
    await addEvents(t.user.id, 4);
    t.google.set(UPLOAD_URL, uploadOk);
    expect(statuses(await Promise.all(all.map((b) => t.upload(b))))).toEqual([202, 429, 429]);
  });

  it("frees a crashed upload's slot once it is stale", async () => {
    const t = await setup();
    await addEvents(t.user.id, 4);
    const stuck = (createdAt: string) => db().insert(receipts).values({ id: crypto.randomUUID(), userId: t.user.id, mimeType: "image/jpeg", sizeBytes: 1, sha256: crypto.randomUUID(), status: "uploading", createdAt });
    await stuck(new Date(NOW.getTime() - STALE_UPLOAD_MS).toISOString()); // exactly at the limit: still in flight
    await expectLimit(await t.upload(jpeg()));
    vi.setSystemTime(NOW.getTime() + 1);
    expect((await t.upload(jpeg())).status).toBe(202);
  });

  it("writes no event when queueing fails, so a crash at that point uses no slot", async () => {
    const t = await setup();
    const DB = d1WithHook(/^insert into "usage_events"/i, async () => { throw new Error("D1_ERROR: simulated"); });
    expect((await t.upload(jpeg(), t.user.cookie, requestWithEnv(t.app, { ...t.env, DB }))).status).toBe(500);
    expect(await events(t.user.id)).toHaveLength(0);
    expect(await receiptsOf(t.user.id)).toMatchObject([{ status: "uploading", driveFileId: null }]);
    expect(t.queue.sent).toHaveLength(0);
  });

  it("records one slot when a slow upload is overtaken by a restart of the same file", async () => {
    const t = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.google.set(UPLOAD_URL, [async () => (await gate, uploadOk()), uploadOk]);
    const bytes = jpeg();
    const slow = t.upload(bytes);
    await until(() => t.google.callsTo(UPLOAD_URL).length === 1);
    vi.setSystemTime(NOW.getTime() + STALE_UPLOAD_MS + 1);
    expect((await t.upload(bytes)).status).toBe(202);
    const before = await receiptsOf(t.user.id);
    release();
    const late = await slow;
    expect(late.status).toBe(409);
    expect(((await late.json()) as { error: string }).error).toBe("duplicate_receipt");
    expect(await receiptsOf(t.user.id)).toEqual(before);
    expect(await events(t.user.id)).toHaveLength(1);
    expect(t.queue.sent).toHaveLength(1);
  });

  it("does not let an overtaken upload's failure end the restart, or free its slot", async () => {
    const t = await setup();
    await addEvents(t.user.id, 4);
    const gates: (() => void)[] = [];
    const gated = (then: Handler) => async () => (await new Promise<void>((r) => gates.push(r)), then());
    t.google.set(UPLOAD_URL, [gated(drive503), gated(uploadOk)]);
    const bytes = jpeg();
    const slow = t.upload(bytes);
    await until(() => gates.length === 1);
    vi.setSystemTime(NOW.getTime() + STALE_UPLOAD_MS + 1);
    const restart = t.upload(bytes);
    await until(() => gates.length === 2);
    gates[0]!();
    expect((await slow).status).toBe(502);
    expect(await receiptsOf(t.user.id)).toMatchObject([{ status: "uploading" }]);
    await expectLimit(await t.upload(jpeg()));
    gates[1]!();
    expect((await restart).status).toBe(202);
    expect(await events(t.user.id)).toHaveLength(5);
  });

  it("still reports a duplicate at the limit, which uses no slot", async () => {
    const t = await setup();
    const bytes = jpeg();
    const id = await receiptId(await t.upload(bytes));
    await t.uploadMany(4);
    const dup = await t.upload(bytes);
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "duplicate_receipt", receiptId: id });
    expect(await events(t.user.id)).toHaveLength(5);
  });

  it("reports a duplicate at the limit when the identical upload lands after the duplicate check", async () => {
    const t = await setup();
    const bytes = jpeg();
    await addEvents(t.user.id, 4);
    let raced = false;
    const DB = d1WithHook(/^insert into "receipts"/i, async () => {
      if (raced) return;
      raced = true;
      expect((await t.upload(bytes)).status).toBe(202);
    });
    const res = await t.upload(bytes, t.user.cookie, requestWithEnv(t.app, { ...t.env, DB }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("duplicate_receipt");
    expect(await events(t.user.id)).toHaveLength(5);
  });

  it("counts a re-upload after drive_file_missing as a retry, at most 3 times", async () => {
    const t = await setup({ email: OWNER }); // no daily limit, so only the cap is under test
    const bytes = jpeg();
    const id = await receiptId(await t.upload(bytes));
    for (let i = 0; i < 3; i++) {
      pass();
      await fail(id, "drive_file_missing");
      expect((await t.upload(bytes)).status).toBe(202);
    }
    expect((await events(t.user.id)).map((e) => e.kind)).toEqual(["upload", "retry", "retry", "retry"]);
    await fail(id, "drive_file_missing");
    const before = await receiptsOf(t.user.id);
    await expectRetryLimit(await t.upload(bytes), id);
    expect(await receiptsOf(t.user.id)).toEqual(before);
    expect(t.google.callsTo(UPLOAD_URL)).toHaveLength(4);
  });

  it("uses a slot for a drive_file_missing re-upload, and none if that upload fails", async () => {
    const t = await setup();
    const bytes = jpeg();
    const id = await receiptId(await t.upload(bytes));
    await addEvents(t.user.id, 3);
    await fail(id, "drive_file_missing");
    t.google.set(UPLOAD_URL, drive503);
    pass();
    expect((await t.upload(bytes)).status).toBe(502);
    expect(await events(t.user.id)).toHaveLength(4);
    t.google.set(UPLOAD_URL, uploadOk);
    expect((await t.upload(bytes)).status).toBe(202);
    expect((await events(t.user.id)).filter((e) => e.kind === "retry")).toMatchObject([{ receiptId: id, day: TODAY }]);
    await fail(id, "drive_file_missing");
    await expectLimit(await t.upload(bytes));
  });

  it("restores no slot when the entry is deleted", async () => {
    const t = await setup();
    const id = await receiptId(await t.upload(jpeg()));
    await t.uploadMany(4);
    const entryId = crypto.randomUUID(), stamp = NOW.toISOString();
    await db().update(receipts).set({ status: "done" }).where(eq(receipts.id, id));
    await db().insert(ledgerEntries).values({ id: entryId, userId: t.user.id, receiptId: id, categoryId: "sys_other", merchant: "M", txnDate: TODAY, currency: "SGD", totalMinor: 1, source: "ai", createdAt: stamp, updatedAt: stamp });
    const res = await t.request(`/api/ledger/${entryId}`, { method: "DELETE", body: JSON.stringify({ expected_updated_at: stamp }), headers: { Cookie: t.user.cookie, Origin: ORIGIN, "Content-Type": "application/json" } });
    expect(res.status).toBe(204);
    await expectLimit(await t.upload(jpeg()));
  });

  it("resets at midnight in Singapore, not at the AI quota's reset", async () => {
    const t = await setup();
    await t.uploadMany(5);
    vi.setSystemTime(new Date("2026-12-01T15:59:59.999Z"));
    await expectLimit(await t.upload(jpeg()));
    vi.setSystemTime(new Date("2026-12-01T16:00:00.000Z"));
    await t.uploadMany(5);
    vi.setSystemTime(new Date("2026-12-02T00:00:00.000Z")); // 08:00 SGT
    await expectLimit(await t.upload(jpeg()), "2026-12-02T16:00:00.000Z");
    expect((await events(t.user.id)).map((e) => e.day)).toEqual([...Array(5).fill("2026-12-01"), ...Array(5).fill("2026-12-02")]);
  });

  it("counts an upload that crosses midnight on the new day only", async () => {
    const t = await setup();
    await addEvents(t.user.id, 4);
    vi.setSystemTime(new Date("2026-12-01T15:59:59.999Z"));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.google.set(UPLOAD_URL, [async () => (await gate, uploadOk()), uploadOk]);
    const crossing = t.upload(jpeg());
    await until(() => t.google.callsTo(UPLOAD_URL).length === 1);
    vi.setSystemTime(new Date("2026-12-01T16:00:01.000Z"));
    await t.uploadMany(4);
    await expectLimit(await t.upload(jpeg()), "2026-12-02T16:00:00.000Z"); // the crossing upload holds the fifth slot
    release();
    expect((await crossing).status).toBe(202);
    expect((await events(t.user.id)).filter((e) => e.day === "2026-12-02")).toHaveLength(5);
  });

  it("does not limit the owner, but records their events", async () => {
    const t = await setup({ email: "Owner@Example.com" });
    await t.uploadMany(7);
    expect(await events(t.user.id)).toHaveLength(7);
  });

  it.each([undefined, "", "0", "five", "-1", "5.0", "1e3"])("allows only the owner's uploads when the limit is %j", async (limit) => {
    const env = { DAILY_UPLOAD_LIMIT: limit };
    const t = await setup({ env });
    await expectLimit(await t.upload(jpeg()));
    expect(t.google.calls).toHaveLength(0);
    expect(await receiptsOf(t.user.id)).toHaveLength(0);
    expect((await (await setup({ email: OWNER, env })).upload(jpeg())).status).toBe(202);
  });

  it("counts each user's slots separately", async () => {
    const a = await setup();
    const b = await setup({ email: "bob@example.com" });
    await db().insert(receipts).values({ id: crypto.randomUUID(), userId: b.user.id, mimeType: "image/jpeg", sizeBytes: 1, sha256: "x", status: "uploading", createdAt: NOW.toISOString() });
    await addEvents(b.user.id, 4);
    await a.uploadMany(5);
    await expectLimit(await b.upload(jpeg()));
    expect(await events(a.user.id)).toHaveLength(5);
  });

  it("keeps blocking ahead of the allowance, for the owner too", async () => {
    const t = await setup({ email: OWNER, env: { BLOCKED_EMAILS: OWNER } });
    expect((await t.upload(jpeg())).status).toBe(401);
    expect(await events(t.user.id)).toHaveLength(0);
  });

  it("keeps usage with the account only", async () => {
    const t = await setup();
    await t.uploadMany(1);
    await db().delete(users).where(eq(users.id, t.user.id));
    expect(await events(t.user.id)).toHaveLength(0);
    expect(singaporeDay(NOW)).toBe(TODAY);
    expect(nextSingaporeMidnight(NOW)).toBe(RESETS_AT);
  });
});
