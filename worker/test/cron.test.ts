import { env } from "cloudflare:workers";
import { eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { blockedEmails, receipts, sessions } from "../src/db/schema";
import { accessPolicy } from "../src/auth/access-policy";
import { getDb } from "../src/db/client";
import { runDailyCron, runParkCron } from "../src/pipeline/cron";
import { nextParkTime, retryDelaySeconds } from "../src/pipeline/timing";
import { blockEmails, d1WithQueryLimit, db, fakeQueue, seedUser } from "./helpers";

const OPEN = accessPolicy({}, db());
const NOW = new Date("2026-11-12T00:05:00.000Z");

function receiptValues(userId: string, set: Partial<typeof receipts.$inferInsert>) {
  const id = crypto.randomUUID();
  return {
    id, userId, driveFileId: `f-${id}`, mimeType: "image/jpeg", sizeBytes: 1, sha256: `s-${id}`,
    status: "queued", createdAt: "2026-11-11T09:00:00.000Z", ...set,
  } satisfies typeof receipts.$inferInsert;
}
async function receipt(userId: string, set: Partial<typeof receipts.$inferInsert>) {
  const values = receiptValues(userId, set);
  await db().insert(receipts).values(values);
  return values.id;
}
const row = (id: string) => db().select().from(receipts).where(eq(receipts.id, id)).get();

describe("timing", () => {
  it("parks until the next 00:05 UTC", () => {
    expect(nextParkTime(new Date("2026-11-11T10:00:00Z"))).toBe("2026-11-12T00:05:00.000Z");
    expect(nextParkTime(new Date("2026-11-11T00:04:59Z"))).toBe("2026-11-11T00:05:00.000Z");
    expect(nextParkTime(new Date("2026-11-11T00:05:00Z"))).toBe("2026-11-12T00:05:00.000Z");
    expect(nextParkTime(new Date("2026-12-31T23:00:00Z"))).toBe("2027-01-01T00:05:00.000Z");
  });

  it("backs off 30 s, 2 min, 10 min", () => {
    expect([1, 2, 3, 4].map(retryDelaySeconds)).toEqual([30, 120, 600, 600]);
  });
});

describe("runDailyCron", () => {
  it("removes ended sessions only", async () => {
    const a = await seedUser();
    const until = async (id: string, expiresAt: string) => { await db().insert(sessions).values({ id, userId: a.id, expiresAt }); };
    await until("ended", "2026-11-12T00:04:59.999Z");
    await until("ending", NOW.toISOString());
    await until("live", "2026-11-12T00:05:00.001Z");
    await runDailyCron(db(), fakeQueue().queue, OPEN, NOW);
    expect((await db().select({ id: sessions.id }).from(sessions).where(inArray(sessions.id, ["ended", "ending", "live"]))).map((s) => s.id)).toEqual(["live"]);
  });
});

describe("runParkCron", () => {
  it("re-sends due parked receipts for every user and unparks them; leaves the rest", async () => {
    const a = await seedUser();
    const b = await seedUser({ email: "bob@example.com" });
    const dueA = await receipt(a.id, { retryAfter: "2026-11-12T00:05:00.000Z", error: "ai_quota" });
    const dueB = await receipt(b.id, { retryAfter: "2026-11-11T00:05:00.000Z", error: "queue_unavailable" });
    const later = await receipt(a.id, { retryAfter: "2026-11-13T00:05:00.000Z", error: "ai_quota" });
    const plain = await receipt(a.id, {});
    const q = fakeQueue();

    const result = await runParkCron(db(), q.queue, OPEN, NOW);
    expect(q.sent).toEqual(expect.arrayContaining([{ receiptId: dueA, userId: a.id }, { receiptId: dueB, userId: b.id }]));
    expect(q.sent.map((m) => m.receiptId)).not.toContain(later);
    expect(q.sent.map((m) => m.receiptId)).not.toContain(plain);
    expect(result.resent).toBeGreaterThanOrEqual(2);
    expect(await row(dueA)).toMatchObject({ status: "queued", retryAfter: null, error: null });
    expect(await row(later)).toMatchObject({ retryAfter: "2026-11-13T00:05:00.000Z" });
  });

  it("re-parks for tomorrow when the queue refuses the batch", async () => {
    const a = await seedUser();
    const due = await receipt(a.id, { retryAfter: "2026-11-12T00:00:00.000Z", error: "ai_quota" });
    const q = fakeQueue();
    q.state.failing = true;
    const result = await runParkCron(db(), q.queue, OPEN, NOW);
    expect(result.resent).toBe(0);
    expect(await row(due)).toMatchObject({ status: "queued", retryAfter: "2026-11-13T00:05:00.000Z", error: "queue_unavailable" });
  });

  it("fails receipts stuck in processing for over an hour, before re-sending", async () => {
    const a = await seedUser();
    const stuck = await receipt(a.id, { status: "processing", createdAt: "2026-11-11T22:00:00.000Z" });
    const fresh = await receipt(a.id, { status: "processing", createdAt: "2026-11-12T00:00:00.000Z" });
    const result = await runParkCron(db(), fakeQueue().queue, OPEN, NOW);
    expect(result.timedOut).toBeGreaterThanOrEqual(1);
    expect(await row(stuck)).toMatchObject({ status: "failed", error: "processing_timeout" });
    expect(await row(fresh)).toMatchObject({ status: "processing" });
  });

  it("re-sends orphaned receipts queued for longer than the queue keeps messages", async () => {
    const a = await seedUser();
    const orphan = await receipt(a.id, { createdAt: "2026-11-10T23:00:00.000Z" });
    const recent = await receipt(a.id, { createdAt: "2026-11-11T09:00:00.000Z" });
    const noFile = await receipt(a.id, { createdAt: "2026-11-01T00:00:00.000Z", driveFileId: null });
    const q = fakeQueue();
    await runParkCron(db(), q.queue, OPEN, NOW);
    const ids = q.sent.map((m) => m.receiptId);
    expect(ids).toContain(orphan);
    expect(ids).not.toContain(recent);
    expect(ids).not.toContain(noFile);
  });

  it("leaves a blocked user's parked and orphaned receipts alone every day, and sends them once unblocked", async () => {
    const blocked = await seedUser({ email: "cron-blocked@example.com" });
    const other = await seedUser({ email: "cron-other@example.com" });
    const parked = await receipt(blocked.id, { retryAfter: "2026-11-12T00:05:00.000Z", error: "account_blocked" });
    const quota = await receipt(blocked.id, { retryAfter: "2026-11-12T00:00:00.000Z", error: "ai_quota" });
    const orphan = await receipt(blocked.id, { createdAt: "2026-11-01T00:00:00.000Z" });
    const free = await receipt(other.id, { retryAfter: "2026-11-12T00:05:00.000Z", error: "ai_quota" });
    await blockEmails("Cron-Blocked@example.com");
    const before = await Promise.all([parked, quota, orphan].map(row));

    const sent: string[] = [];
    for (const day of ["2026-11-12", "2026-11-13", "2026-11-14"]) {
      const q = fakeQueue();
      await runParkCron(db(), q.queue, OPEN, new Date(`${day}T00:05:00.000Z`));
      sent.push(...q.sent.map((m) => m.receiptId));
    }
    expect(sent).toContain(free);
    for (const id of [parked, quota, orphan]) expect(sent).not.toContain(id);
    expect(await Promise.all([parked, quota, orphan].map(row))).toEqual(before);

    await db().delete(blockedEmails);
    const q = fakeQueue();
    await runParkCron(db(), q.queue, OPEN, new Date("2026-11-15T00:05:00.000Z"));
    expect(q.sent.map((m) => m.receiptId)).toEqual(expect.arrayContaining([parked, quota, orphan]));
    expect(await row(parked)).toMatchObject({ status: "queued", retryAfter: null, error: null });
  });

  it("leaves the receipts of a user in the blocked_emails table alone", async () => {
    const blocked = await seedUser({ email: "cron-table@example.com" });
    const parked = await receipt(blocked.id, { retryAfter: "2026-11-12T00:05:00.000Z", error: "account_blocked" });
    await blockEmails("cron-table@example.com");
    const q = fakeQueue();
    await runParkCron(db(), q.queue, OPEN, NOW);
    expect(q.sent.map((m) => m.receiptId)).not.toContain(parked);
  });

  describe("with receipts from many users", () => {
    const DUE = "2026-11-12T00:05:00.000Z";

    async function parkInterleaved(userCount: number, perUser: number): Promise<string[]> {
      await db().delete(receipts);
      const userIds: string[] = [];
      for (let i = 0; i < userCount; i++) userIds.push((await seedUser({ email: `cron-many-${i}@example.com` })).id);
      const rows = Array.from({ length: perUser }, () => userIds.map((id) => receiptValues(id, { retryAfter: DUE, error: "ai_quota" }))).flat();
      const [first, ...rest] = rows.map((r) => db().insert(receipts).values(r));
      if (first) await db().batch([first, ...rest]);
      return rows.map((r) => r.id);
    }

    it.each([["fifty users", 50, 5, 250], ["five users and the run's maximum", 5, 210, 1000]])(
      "stays inside D1's 50 queries per invocation: %s", async (_, userCount, perUser, expected) => {
        await parkInterleaved(userCount, perUser);
        const { d1, usage } = d1WithQueryLimit(50);
        const q = fakeQueue();
        const result = await runDailyCron(getDb(d1), q.queue, OPEN, NOW);
        expect(result.resent).toBe(expected);
        expect(new Set(q.sent.map((m) => m.receiptId)).size).toBe(expected);
        // Two purges; users and due rules for recurring entries (no rule due, so no batch);
        // sweep, users and due receipts, then one batch per chunk of 50.
        expect(usage.queries).toBe(7 + expected / 50);
      },
    );

    it("re-parks a whole chunk of many users in one query when the queue refuses it", async () => {
      await parkInterleaved(50, 1);
      const { d1, usage } = d1WithQueryLimit(50);
      const q = fakeQueue();
      q.state.failing = true;
      expect((await runDailyCron(getDb(d1), q.queue, OPEN, NOW)).resent).toBe(0);
      expect(usage.queries).toBe(9);
      const rows = await db().select().from(receipts);
      expect(rows).toHaveLength(50);
      for (const r of rows) expect(r).toMatchObject({ status: "queued", retryAfter: "2026-11-13T00:05:00.000Z", error: "queue_unavailable" });
    });

    it("unparks a chunk together or not at all: when one user's update fails, nothing is sent", async () => {
      const ids = await parkInterleaved(3, 1);
      await env.DB.prepare(`CREATE TRIGGER fail_unpark BEFORE UPDATE ON receipts WHEN OLD.id = '${ids[1]}' BEGIN SELECT RAISE(ABORT, 'test'); END`).run();
      const q = fakeQueue();
      try {
        await expect(runParkCron(db(), q.queue, OPEN, NOW)).rejects.toThrow();
      } finally {
        await env.DB.prepare("DROP TRIGGER fail_unpark").run();
      }
      expect(q.sent).toEqual([]);
      const rows = await db().select().from(receipts).where(inArray(receipts.id, ids));
      expect(rows.map((r) => r.retryAfter)).toEqual([DUE, DUE, DUE]);

      expect((await runParkCron(db(), q.queue, OPEN, NOW)).resent).toBe(3);
    });
  });
});
