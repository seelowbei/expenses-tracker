// DELETE /api/me and the same-day block on signing up again (spec, "Account deletion"), against real D1.
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessPolicy } from "../src/auth/access-policy";
import { decryptToken, deletedAccountHash, encryptToken, signValue } from "../src/auth/crypto";
import { createSession, SESSION_COOKIE, validateSession } from "../src/auth/session";
import { aiUsage, blockedEmails, categories, deletedAccounts, formatRuleContributions, reviewReasonStreaks, formatRules, ledgerEntries, receipts, recurringExpenses, sessions, usageEvents, users } from "../src/db/schema";
import { cacheAccessToken, clearAccessTokenCache, withDrive } from "../src/drive/access";
import type { Bindings } from "../src/env";
import worker from "../src/index";
import { runDailyCron } from "../src/pipeline/cron";
import { bindings, blockEmails, d1WithHook, db, deleteAccountAs, dumpDatabase, fakeGoogle, fakeQueue, FOLDER_URL, json, makeApp, ORIGIN, requestWithEnv, REVOKE_URL, seedUser, setCookies, signIn, tablesWithUserId, TOKEN_URL, tokenResponse } from "./helpers";

// 23:30 in Singapore, 15:30 UTC.
const NOW = new Date("2026-12-01T15:30:00.000Z");
const MIDNIGHT = "2026-12-01T16:00:00.000Z";

beforeEach(async () => {
  clearAccessTokenCache();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  await db().delete(users);
  await db().delete(deletedAccounts);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const revokeOk = () => new Response(null, { status: 200 });
const google = (revoke: (req: Request) => Response | Promise<Response> = revokeOk) => fakeGoogle({ [REVOKE_URL]: revoke });
const revokedTokens = (g: ReturnType<typeof fakeGoogle>) => g.callsTo(REVOKE_URL).map((c) => new URLSearchParams(c.body).get("token"));
const hashOf = (userId: string) => deletedAccountHash(env.SESSION_SECRET, `sub-${userId}`);
const blocks = () => db().select().from(deletedAccounts);
const userRow = (id: string) => db().select().from(users).where(eq(users.id, id)).get();

function remove(g: ReturnType<typeof fakeGoogle>, cookie: string | null, opts: { env?: Partial<Bindings>; body?: string; origin?: string | null } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cookie) headers.Cookie = cookie;
  if (opts.origin !== null) headers.Origin = opts.origin ?? ORIGIN;
  return requestWithEnv(makeApp(g).app, opts.env ?? {})("/api/me", { method: "DELETE", headers, body: opts.body ?? JSON.stringify({ confirm: "DELETE" }) });
}

/** A row in every table that has a user_id, linked to one another the way real data is. */
async function fill(userId: string, mark: string) {
  const stamp = NOW.toISOString();
  const [receiptId, categoryId] = [crypto.randomUUID(), crypto.randomUUID()];
  await createSession(db(), userId);
  await db().insert(categories).values({ id: categoryId, userId, slug: `c-${mark}`, name: `Custom ${mark}` });
  await db().insert(receipts).values({ id: receiptId, userId, driveFileId: `file-${mark}`, mimeType: "image/png", sizeBytes: 1, sha256: `sha-${mark}`, status: "done", createdAt: stamp });
  // The entry uses the user's own category: that foreign key does not cascade.
  await db().insert(ledgerEntries).values({ id: crypto.randomUUID(), userId, receiptId, categoryId, merchant: `Shop ${mark}`, txnDate: "2026-12-01", currency: "SGD", totalMinor: 1, source: "ai", createdAt: stamp, updatedAt: stamp });
  const ruleId = crypto.randomUUID();
  await db().insert(recurringExpenses).values({ id: ruleId, userId, categoryId, merchant: `Insurer ${mark}`, currency: "SGD", totalMinor: 1,
    frequency: "monthly", dayOfMonth: 1, startDate: "2026-12-01", nextDueDate: "2027-01-01", createdAt: stamp, updatedAt: stamp });
  await db().insert(ledgerEntries).values({ id: crypto.randomUUID(), userId, categoryId, merchant: `Insurer ${mark}`, txnDate: "2026-12-01", currency: "SGD", totalMinor: 1, source: "recurring", recurringId: ruleId, createdAt: stamp, updatedAt: stamp });
  await db().insert(aiUsage).values({ id: crypto.randomUUID(), userId, receiptId, attempt: 1, kind: "extract", model: "m", latencyMs: 1, outcome: "ok", createdAt: stamp });
  // A rule only this user taught (deleted with them), and one both users taught (kept for the other).
  const ownRule = crypto.randomUUID();
  await db().insert(formatRules).values({ id: ownRule, merchantKey: `shop ${mark}`, mimeType: "image/png", currency: "SGD", kind: "total_wrong_line", evidence: "nett total", createdAt: stamp });
  await db().insert(formatRules).values({ id: "shared-rule", merchantKey: "kopitiam", mimeType: "image/png", currency: "SGD", kind: "total_tax_added", evidence: "", createdAt: stamp }).onConflictDoNothing();
  await db().insert(formatRuleContributions).values([ownRule, "shared-rule"].map((ruleId) => ({ ruleId, receiptId, userId, isOwner: false, outcome: "correction" as const, createdAt: stamp })));
  await db().insert(reviewReasonStreaks).values({ userId, merchantKey: `shop ${mark}`, mimeType: "image/png", currency: "SGD", reason: "total_unverified", streak: 2, updatedAt: stamp });
  await db().insert(usageEvents).values([
    { id: crypto.randomUUID(), userId, receiptId, kind: "upload", day: "2026-12-01", createdAt: stamp },
    { id: crypto.randomUUID(), userId, receiptId: null, kind: "retry", day: "2026-12-01", createdAt: stamp },
  ]);
}

async function rowsPerTable(userId: string) {
  const out: Record<string, unknown[]> = {};
  for (const table of await tablesWithUserId()) {
    out[table] = (await env.DB.prepare(`SELECT * FROM "${table}" WHERE user_id = ? ORDER BY rowid`).bind(userId).all()).results;
  }
  return out;
}

describe("DELETE /api/me: the deletion", () => {
  it("leaves no row of the user in any table, and another user's rows untouched", async () => {
    const user = await seedUser({ email: "leaver@example.com" });
    const other = await seedUser({ email: "stayer@example.com" });
    await fill(user.id, "leaver");
    await fill(other.id, "stayer");
    const othersRow = await userRow(other.id);
    const othersBefore = await rowsPerTable(other.id);
    // Guards the test itself: a table added later must be filled above before its deletion can be proven.
    const before = await rowsPerTable(user.id);
    expect(Object.keys(before)).toEqual(expect.arrayContaining(["ai_usage", "categories", "format_rule_contributions", "ledger_entries", "receipts", "recurring_expenses", "sessions", "usage_events"]));
    for (const [table, rows] of Object.entries(before)) expect(rows.length, table).toBeGreaterThan(0);

    const g = google();
    const res = await remove(g, user.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ googleRevoked: true });

    for (const [table, rows] of Object.entries(await rowsPerTable(user.id))) expect(rows, table).toEqual([]);
    expect(await userRow(user.id)).toBeUndefined();
    const everything = await dumpDatabase();
    expect(everything).toContain("stayer");
    for (const trace of [user.id, "leaver"]) expect(everything).not.toContain(trace);

    expect(await rowsPerTable(other.id)).toEqual(othersBefore);
    expect((await db().select({ key: formatRules.merchantKey }).from(formatRules)).map((r) => r.key).sort()).toEqual(["kopitiam", "shop stayer"]);
    expect(await userRow(other.id)).toEqual(othersRow);
    expect((await makeApp().request("/api/me", { headers: { Cookie: other.cookie } })).status).toBe(200);
  });

  it("every foreign key to users cascades", async () => {
    const tables = await tablesWithUserId();
    expect(tables.length).toBeGreaterThan(0);
    for (const table of tables) {
      const { results } = await env.DB.prepare(`PRAGMA foreign_key_list("${table}")`).all<{ table: string; from: string; on_delete: string }>();
      expect(results.filter((f) => f.from === "user_id").map((f) => [f.table, f.on_delete]), table).toEqual([["users", "CASCADE"]]);
    }
  });

  it("ends every session, clears the cookie and the cached access token, and calls nothing but Google's revoke", async () => {
    const user = await seedUser({ refreshToken: "rt-mine" });
    const second = await createSession(db(), user.id);
    cacheAccessToken(user.id, "at-cached", 3600);
    const g = google();
    const row = (await userRow(user.id))!;
    const res = await remove(g, user.cookie);
    expect(setCookies(res).get(SESSION_COOKIE)).toMatch(/Max-Age=0/);
    for (const token of [user.token, second.token]) expect(await validateSession(db(), token)).toBeNull();
    expect(g.calls.map((c) => c.key)).toEqual([REVOKE_URL]);
    expect(g.calls[0]!.url.search).toBe("");
    expect(revokedTokens(g)).toEqual(["rt-mine"]);
    // A cached token would be used as is; its absence shows as a refresh.
    const after = fakeGoogle({ [TOKEN_URL]: () => json({ error: "invalid_grant" }, 400) });
    await expect(withDrive(bindings(), { fetch: after.fetch }, db(), row, async () => "used cached token")).rejects.toThrow();
    expect(after.callsTo(TOKEN_URL)).toHaveLength(1);
  });

  it("ends up with the cookie cleared when the session was due for renewal", async () => {
    const user = await seedUser();
    await db().update(sessions).set({ expiresAt: new Date(NOW.getTime() + 60_000).toISOString() }).where(eq(sessions.userId, user.id));
    const res = await remove(google(), user.cookie);
    expect(res.headers.getSetCookie().filter((c) => c.startsWith(SESSION_COOKIE)).at(-1)).toMatch(/Max-Age=0/);
  });

  it("takes only the exact body", async () => {
    const user = await seedUser();
    const g = google();
    const bad: [string, number, string][] = [
      ["", 400, "invalid_json"], ["DELETE", 400, "invalid_json"], ["null", 400, "invalid_body"], ["{}", 400, "invalid_body"],
      ['{"confirm":"delete"}', 400, "invalid_body"], ['{"confirm":"DELETE "}', 400, "invalid_body"], ['{"confirm":true}', 400, "invalid_body"],
      ['{"confirm":["DELETE"]}', 400, "invalid_body"], [`{"confirm":"DELETE","user_id":"x"}`, 400, "invalid_body"],
      [JSON.stringify({ confirm: "x".repeat(40_000) }), 413, "body_too_large"],
    ];
    for (const [body, status, error] of bad) {
      const res = await remove(g, user.cookie, { body });
      expect([res.status, await res.json()], body.slice(0, 40)).toEqual([status, { error }]);
      expect(setCookies(res).size).toBe(0);
    }
    expect(await userRow(user.id)).toBeDefined();
    expect(await blocks()).toEqual([]);
    expect(g.calls).toEqual([]);
  });

  it.each([["another site's", "https://evil.example"], ["no", null]])("refuses %s Origin", async (_, origin) => {
    const user = await seedUser();
    const res = await remove(google(), user.cookie, { origin });
    expect([res.status, await res.json()]).toEqual([403, { error: "bad_origin" }]);
    expect(await userRow(user.id)).toBeDefined();
  });

  it("needs a session", async () => {
    await seedUser();
    for (const cookie of [null, `${SESSION_COOKIE}=bogus`]) expect((await remove(google(), cookie)).status).toBe(401);
    expect(await blocks()).toEqual([]);
  });

  it("is out of reach of a blocked account, the owner included", async () => {
    const user = await seedUser({ email: "blocked@example.com" });
    const g = google();
    await blockEmails("blocked@example.com");
    const res = await remove(g, user.cookie, { env: { OWNER_EMAIL: "blocked@example.com" } });
    expect([res.status, await res.json()]).toEqual([401, { error: "account_blocked" }]);
    expect(await userRow(user.id)).toBeDefined();
    expect(await blocks()).toEqual([]);
    expect(g.calls).toEqual([]);
  });

  it("leaves everything in place when the hash cannot be written", async () => {
    const user = await seedUser();
    await fill(user.id, "kept");
    const before = await rowsPerTable(user.id);
    const g = google();
    const DB = d1WithHook(/^insert into "deleted_accounts"/i, async () => { throw new Error("D1 down"); });
    expect((await remove(g, user.cookie, { env: { DB } })).status).toBe(500);
    expect(await rowsPerTable(user.id)).toEqual(before);
    expect(g.calls).toEqual([]);
  });

  it("rolls the hash back when the delete fails", async () => {
    const user = await seedUser();
    await env.DB.exec("CREATE TRIGGER refuse_delete BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'no'); END");
    try {
      const g = google();
      expect((await remove(g, user.cookie)).status).toBe(500);
      expect(await blocks()).toEqual([]);
      expect(await userRow(user.id)).toBeDefined();
      expect(g.calls).toEqual([]);
    } finally {
      await env.DB.exec("DROP TRIGGER refuse_delete");
    }
  });
});

describe("DELETE /api/me: revoking", () => {
  const hang = (req: Request) => new Promise<Response>((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
  it.each([
    ["answers an error", () => json({ error: "invalid_token" }, 400)],
    ["is down", () => new Response("busy", { status: 503 })],
    ["cannot be reached", () => { throw new Error("network"); }],
    ["hangs", hang],
  ])("still deletes, and says so, when Google %s", async (_, revoke) => {
    const user = await seedUser();
    const res = await remove(google(revoke), user.cookie);
    expect([res.status, await res.json()]).toEqual([200, { googleRevoked: false }]);
    expect(await userRow(user.id)).toBeUndefined();
    expect(await blocks()).toHaveLength(1);
  });

  it("revokes only after the deletion is committed", async () => {
    const user = await seedUser();
    let gone: boolean | undefined;
    await remove(google(async () => { gone = (await userRow(user.id)) === undefined; return revokeOk(); }), user.cookie);
    expect(gone).toBe(true);
  });

  it.each([["is missing", null], ["is malformed", "garbage"], ["was encrypted with another key", "v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAA"]])(
    "deletes when the refresh token %s", async (_, refreshTokenEnc) => {
      const user = await seedUser();
      await db().update(users).set({ refreshTokenEnc }).where(eq(users.id, user.id));
      const g = google();
      const res = await remove(g, user.cookie);
      expect([res.status, await res.json()]).toEqual([200, { googleRevoked: false }]);
      expect(await userRow(user.id)).toBeUndefined();
      expect(g.calls).toEqual([]);
    });

  it("deletes even when TOKEN_ENC_KEY itself is broken", async () => {
    const user = await seedUser();
    const res = await remove(google(), user.cookie, { env: { TOKEN_ENC_KEY: "not a key" } });
    expect([res.status, await res.json()]).toEqual([200, { googleRevoked: false }]);
    expect(await userRow(user.id)).toBeUndefined();
  });

  it("revokes the token a sign-in stored after the session check", async () => {
    const user = await seedUser({ refreshToken: "rt-old" });
    const newer = await encryptToken(env.TOKEN_ENC_KEY, "rt-new");
    const DB = d1WithHook(/^insert into "deleted_accounts"/i, async () => { await db().update(users).set({ refreshTokenEnc: newer }).where(eq(users.id, user.id)); });
    const g = google();
    await remove(g, user.cookie, { env: { DB } });
    expect(revokedTokens(g)).toEqual(["rt-new"]);
  });

  it("logs no token, address, subject or id", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const user = await seedUser({ email: "quiet@example.com", refreshToken: "rt-secret" });
    await remove(google(() => new Response("busy", { status: 503 })), user.cookie);
    const output = logged.mock.calls.flat().join("\n");
    expect(output).toContain("account_deleted");
    for (const secret of ["rt-secret", "quiet@", user.id, await hashOf(user.id)]) expect(output).not.toContain(secret);
  });
});

describe("deleted_accounts", () => {
  it("holds only a keyed hash and the next Singapore midnight", async () => {
    const user = await seedUser();
    await remove(google(), user.cookie);
    expect(await blocks()).toEqual([{ subHash: await hashOf(user.id), expiresAt: MIDNIGHT }]);
    expect(await hashOf(user.id)).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([["2026-12-01T15:59:59.999Z", MIDNIGHT], [MIDNIGHT, "2026-12-02T16:00:00.000Z"]])("deleted at %s, expires at %s", async (at, expiresAt) => {
    vi.setSystemTime(new Date(at));
    const user = await seedUser();
    await remove(google(), user.cookie);
    expect((await blocks())[0]!.expiresAt).toBe(expiresAt);
  });

  it("uses a key of its own: another secret, or the cookie signature, gives a different value", async () => {
    const other = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
    const hash = await deletedAccountHash(env.SESSION_SECRET, "sub");
    expect(await deletedAccountHash(env.SESSION_SECRET, "sub")).toBe(hash);
    expect(await deletedAccountHash(env.SESSION_SECRET, "sub2")).not.toBe(hash);
    expect(await deletedAccountHash(other, "sub")).not.toBe(hash);
    const signature = (await signValue(env.SESSION_SECRET, "sub")).split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    expect([...atob(signature)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("")).not.toBe(hash);
  });

  it("accepts a later deletion of the same Google account before the first hash is purged", async () => {
    const first = await seedUser();
    const googleSub = `sub-${first.id}`;
    await remove(google(), first.cookie);
    vi.setSystemTime(new Date("2026-12-02T01:00:00.000Z"));
    const again = await seedUser();
    await db().update(users).set({ googleSub }).where(eq(users.id, again.id));
    expect((await remove(google(), again.cookie)).status).toBe(200);
    expect(await blocks()).toEqual([{ subHash: await hashOf(first.id), expiresAt: "2026-12-02T16:00:00.000Z" }]);
  });

  it("gives two simultaneous deletions one revoke, and records nothing for the one that came second", async () => {
    const user = await seedUser();
    let first: number | undefined;
    const DB = d1WithHook(/^insert into "deleted_accounts"/i, async () => {
      first = await deleteAccountAs(user.cookie);
      await db().delete(deletedAccounts);
    });
    const g = google();
    const res = await remove(g, user.cookie, { env: { DB } });
    expect(first).toBe(200);
    expect([res.status, await res.json()]).toEqual([401, { error: "account_deleted" }]);
    expect(setCookies(res).get(SESSION_COOKIE)).toMatch(/Max-Age=0/);
    expect(await blocks()).toEqual([]);
    expect(g.calls).toEqual([]);
  });

  it("is purged by the daily cron once expired, and not before", async () => {
    await db().insert(deletedAccounts).values([
      { subHash: "past", expiresAt: "2026-11-30T16:00:00.000Z" }, { subHash: "now", expiresAt: MIDNIGHT }, { subHash: "future", expiresAt: "2026-12-02T16:00:00.000Z" },
    ]);
    await runDailyCron(db(), fakeQueue().queue, accessPolicy({}, db()), new Date(MIDNIGHT));
    expect((await blocks()).map((b) => b.subHash)).toEqual(["future"]);
    vi.setSystemTime(new Date("2026-12-03T00:05:00.000Z"));
    await worker.scheduled({} as ScheduledController, bindings({ RECEIPT_QUEUE: fakeQueue().queue }));
    expect(await blocks()).toEqual([]);
  });

  it("does not keep receipts waiting when the purge fails", async () => {
    const user = await seedUser();
    await db().insert(receipts).values({ id: "parked", userId: user.id, driveFileId: "f", mimeType: "image/png", sizeBytes: 1, sha256: "s", status: "queued", retryAfter: NOW.toISOString(), createdAt: NOW.toISOString() });
    const { getDb } = await import("../src/db/client");
    const broken = getDb(d1WithHook(/^delete from "deleted_accounts"/i, async () => { throw new Error("D1 down"); }));
    const queue = fakeQueue();
    expect((await runDailyCron(broken, queue.queue, accessPolicy({}, broken), NOW)).resent).toBe(1);
    expect(queue.sent).toHaveLength(1);
  });
});

describe("signing up again", () => {
  const signInAs = (sub: string, over: { env?: Partial<Bindings>; refreshToken?: string | null; email?: string; scope?: string; revoke?: () => Response } = {}) => {
    const g = fakeGoogle({
      [TOKEN_URL]: () => tokenResponse({ sub, email: over.email ?? "alice@example.com", scope: over.scope, refreshToken: over.refreshToken === null ? undefined : (over.refreshToken ?? "rt-again") }),
      [FOLDER_URL]: () => json({ id: "folder-new" }),
      [REVOKE_URL]: over.revoke ?? revokeOk,
    });
    return signIn(g, "/auth/google", over.env).then(({ res }) => ({ g, res, location: res.headers.get("Location"), session: setCookies(res).get(SESSION_COOKIE) }));
  };
  const expectNothingLeft = async (sub: string) => {
    expect(await db().select().from(users).where(eq(users.googleSub, sub)).get()).toBeUndefined();
    expect(await db().select().from(sessions)).toEqual([]);
  };
  const deleted = async () => {
    const user = await seedUser();
    expect(await deleteAccountAs(user.cookie)).toBe(200);
    return `sub-${user.id}`;
  };

  it("is refused until midnight in Singapore, storing nothing and revoking the new grant, then allowed", async () => {
    const sub = await deleted();
    for (const at of [NOW.toISOString(), "2026-12-01T15:59:59.999Z"]) {
      vi.setSystemTime(new Date(at));
      const { location, session, g } = await signInAs(sub);
      expect(location).toBe("/?error=account_recently_deleted");
      expect(session).toBeUndefined();
      expect(g.calls.map((c) => c.key)).toEqual([TOKEN_URL, REVOKE_URL]);
      expect(revokedTokens(g)).toEqual(["rt-again"]);
      await expectNothingLeft(sub);
    }
    vi.setSystemTime(new Date(MIDNIGHT)); // the hash is still stored: the cron has not run
    expect((await signInAs(sub)).location).toBe("/");
    const user = await db().select().from(users).where(eq(users.googleSub, sub)).get();
    expect(await decryptToken(env.TOKEN_ENC_KEY, user!.refreshTokenEnc!)).toBe("rt-again");
  });

  it("is refused without another trip to Google's consent screen, revoking the access token", async () => {
    const { location, g } = await signInAs(await deleted(), { refreshToken: null });
    expect(location).toBe("/?error=account_recently_deleted");
    expect(revokedTokens(g)).toHaveLength(1);
    expect(revokedTokens(g)[0]).toBeTruthy();
  });

  it.each([
    ["fails", () => new Response(null, { status: 503 })],
    ["cannot be reached", () => { throw new TypeError("fetch failed"); }],
  ])("is still refused when the revoke %s", async (_, revoke) => {
    const sub = await deleted();
    const { location, g } = await signInAs(sub, { revoke });
    expect(location).toBe("/?error=account_recently_deleted");
    expect(revokedTokens(g)).toEqual(["rt-again"]);
    await expectNothingLeft(sub);
  });

  it("does not revoke when a parallel sign-in has registered the account meanwhile", async () => {
    const sub = await deleted();
    let reads = 0;
    const hook = async () => {
      // The second lookup is the one just before the revoke.
      if (++reads === 2) await db().insert(users).values({ id: crypto.randomUUID(), googleSub: sub, email: "alice@example.com", createdAt: NOW.toISOString() });
    };
    const { location, g } = await signInAs(sub, { env: { DB: d1WithHook(/^select .* from "users" where "users"."google_sub"/i, hook) } });
    expect(reads).toBe(2);
    expect(location).toBe("/?error=account_recently_deleted");
    expect(revokedTokens(g)).toEqual([]);
  });

  it("is refused whatever address the Google account has now, and does not touch other people", async () => {
    const sub = await deleted();
    expect((await signInAs(sub, { email: "renamed@example.com" })).location).toBe("/?error=account_recently_deleted");
    expect((await signInAs("sub-someone-else", { email: "alice@example.com" })).location).toBe("/");
  });

  it("still reports a block first, and a full beta to everyone else", async () => {
    const sub = await deleted();
    await blockEmails("alice@example.com");
    expect((await signInAs(sub)).location).toBe("/?error=account_blocked");
    await db().delete(blockedEmails);
    expect((await signInAs(sub, { env: { MAX_USERS: "0" } })).location).toBe("/?error=account_recently_deleted");
    expect((await signInAs("sub-newcomer", { env: { MAX_USERS: "0" } })).location).toBe("/?error=signup_full");
  });

  it("applies to the owner too", async () => {
    expect((await signInAs(await deleted(), { env: { OWNER_EMAIL: "alice@example.com" } })).location).toBe("/?error=account_recently_deleted");
  });

  it("leaves the freed place to others", async () => {
    const leaver = await seedUser();
    await seedUser({ email: "bob@example.com" });
    expect((await signInAs("sub-waiting", { env: { MAX_USERS: "2" } })).location).toBe("/?error=signup_full");
    await deleteAccountAs(leaver.cookie);
    expect((await signInAs("sub-waiting", { env: { MAX_USERS: "2" } })).location).toBe("/");
  });

  describe("racing a deletion", () => {
    // Where the deletion lands in a sign-in by the existing account.
    const points: [string, RegExp][] = [
      ["before the account is looked up", /^select .* from "users" where "users"."google_sub"/i],
      ["before the profile update", /^update "users"/i],
      ["before the session is created", /^insert into "sessions"/i],
    ];
    it.each(points)("leaves no account or session when it happens %s", async (_, sql) => {
      const user = await seedUser();
      const sub = `sub-${user.id}`;
      let status: number | undefined;
      const hook = async () => { status ??= await deleteAccountAs(user.cookie); };
      const { location, session, g } = await signInAs(sub, { env: { DB: d1WithHook(sql, hook) } });
      expect(revokedTokens(g)).toEqual(["rt-again"]);
      expect(status).toBe(200);
      expect(location).toBe("/?error=account_recently_deleted");
      expect(session).toBeUndefined();
      await expectNothingLeft(sub);
    });

    it("is refused inside the insert, when a new sign-in passed the earlier check first", async () => {
      // Both checks before the insert see no hash; the deletion commits just before the insert itself runs.
      const sub = "sub-racer";
      const hook = async () => { await db().insert(deletedAccounts).values({ subHash: await deletedAccountHash(env.SESSION_SECRET, sub), expiresAt: MIDNIGHT }); };
      const { location, g } = await signInAs(sub, { env: { DB: d1WithHook(/^insert into "users"/i, hook) } });
      expect(revokedTokens(g)).toEqual(["rt-again"]);
      expect(location).toBe("/?error=account_recently_deleted");
      await expectNothingLeft(sub);
    });

    it("says so when the account vanished mid-sign-in and Google sent no refresh token", async () => {
      const user = await seedUser();
      const DB = d1WithHook(/^update "users"/i, async () => { await deleteAccountAs(user.cookie); });
      const { location, g } = await signInAs(`sub-${user.id}`, { refreshToken: null, env: { DB } });
      expect(location).toBe("/?error=account_recently_deleted");
      expect(revokedTokens(g)).toHaveLength(1);
      await expectNothingLeft(`sub-${user.id}`);
    });

    it("leaves only a dead cookie when it happens after the session was created", async () => {
      const user = await seedUser();
      const { location, session } = await signInAs(`sub-${user.id}`);
      expect(location).toBe("/");
      await deleteAccountAs(user.cookie);
      expect(await validateSession(db(), session!.split(";")[0]!.split("=")[1]!)).toBeNull();
      await expectNothingLeft(`sub-${user.id}`);
    });

    it("never leaves an account behind when both run in parallel", async () => {
      for (let i = 0; i < 10; i++) {
        const user = await seedUser();
        await Promise.all([signInAs(`sub-${user.id}`), deleteAccountAs(user.cookie)]);
        await expectNothingLeft(`sub-${user.id}`);
      }
    });
  });
});
