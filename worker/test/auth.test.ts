import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptToken } from "../src/auth/crypto";
import { normalizeEmail } from "../src/config/beta";
import { revokeToken } from "../src/auth/google";
import { STATE_COOKIE } from "../src/auth/routes";
import { createSession, SESSION_COOKIE, validateSession } from "../src/auth/session";
import { sessions, users } from "../src/db/schema";
import type { Bindings } from "../src/env";
import { clearAccessTokenCache } from "../src/drive/access";
import { ALL_SCOPES, blockEmails, cookieValue, d1WithHook, db, FOLDER_URL, fakeGoogle, idToken, json, makeApp, ORIGIN, requestWithEnv, REVOKE_URL, seedUser, setCookies, signIn, TOKEN_URL, tokenResponse } from "./helpers";

beforeEach(() => clearAccessTokenCache());

describe("GET /auth/google", () => {
  it("redirects to Google with exact scopes, PKCE S256 and offline access", async () => {
    const { request } = makeApp();
    const res = await request("/auth/google");
    const url = new URL(res.headers.get("Location")!);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")).toBe("openid email profile https://www.googleapis.com/auth/drive.file");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/google/callback`);
    expect(url.searchParams.get("client_id")).toBe(env.GOOGLE_CLIENT_ID);
    expect(url.searchParams.has("prompt")).toBe(false);

    expect(STATE_COOKIE).toBe("__Host-oauth_state");
    const cookie = setCookies(res).get(STATE_COOKIE)!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    // __Host- cookies are dropped by browsers unless Path=/ and no Domain.
    expect(cookie).toMatch(/Path=\/(;|$)/);
    expect(cookie).not.toMatch(/Domain=/i);
  });

  it("adds prompt=consent when asked", async () => {
    const { request } = makeApp();
    const res = await request("/auth/google?consent=1");
    expect(new URL(res.headers.get("Location")!).searchParams.get("prompt")).toBe("consent");
  });
});

describe("GET /auth/google/callback", () => {
  it("creates the user, encrypts the refresh token, creates the Drive folder and a session", async () => {
    const sub = `sub-${crypto.randomUUID()}`;
    const google = fakeGoogle({
      [TOKEN_URL]: () => tokenResponse({ sub, email: "Alice@Example.com", refreshToken: "1//rt-new" }),
      [FOLDER_URL]: () => json({ id: "folder-123" }),
    });
    const { res } = await signIn(google);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/");

    const token = google.callsTo(TOKEN_URL)[0]!;
    const form = new URLSearchParams(token.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("c0de");
    expect(form.get("code_verifier")).toMatch(/^[\w-]{43,}$/);

    const folder = google.callsTo(FOLDER_URL)[0]!;
    expect(folder.headers.get("Authorization")).toBe(`Bearer at-${sub}`);
    expect(JSON.parse(folder.body)).toEqual({ name: "Expense Receipts", mimeType: "application/vnd.google-apps.folder" });

    const user = await db().select().from(users).where(eq(users.googleSub, sub)).get();
    expect(user?.email).toBe("alice@example.com");
    expect(user?.driveFolderId).toBe("folder-123");
    expect(user?.driveStatus).toBe("connected");
    expect(user?.refreshTokenEnc).toMatch(/^v1:/);
    expect(await decryptToken(env.TOKEN_ENC_KEY, user!.refreshTokenEnc!)).toBe("1//rt-new");

    expect(SESSION_COOKIE).toBe("__Host-session");
    const session = setCookies(res).get(SESSION_COOKIE)!;
    expect(session).toMatch(/Path=\/(;|$)/);
    expect(session).not.toMatch(/Domain=/i);
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/Secure/);
    expect(session).toMatch(/SameSite=Lax/);
    expect((await validateSession(db(), cookieValue(session)))?.user.id).toBe(user!.id);
  });

  it("names the new Drive folder from DRIVE_FOLDER_NAME", async () => {
    const sub = `sub-${crypto.randomUUID()}`;
    const google = fakeGoogle({
      [TOKEN_URL]: () => tokenResponse({ sub, email: `${sub}@example.com`, refreshToken: "1//rt" }),
      [FOLDER_URL]: () => json({ id: "folder-staging" }),
    });
    const { res } = await signIn(google, "/auth/google", { DRIVE_FOLDER_NAME: "Expense Receipts (staging)" });
    expect(res.headers.get("Location")).toBe("/");
    expect(JSON.parse(google.callsTo(FOLDER_URL)[0]!.body).name).toBe("Expense Receipts (staging)");
  });

  it("rejects unverified emails and a missing Drive scope", async () => {
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: "s1", email: "alice@example.com", refreshToken: "rt", emailVerified: false }) });
    expect((await signIn(google)).res.headers.get("Location")).toBe("/?error=id_token_claims");

    google.set(TOKEN_URL, () => tokenResponse({ sub: "s2", email: "alice@example.com", refreshToken: "rt", scope: "openid email profile" }));
    expect((await signIn(google)).res.headers.get("Location")).toBe("/?error=drive_scope_missing");
  });

  it("rejects an ID token issued for another client or issuer, or already expired", async () => {
    const bad = (claims: Record<string, unknown>) => () =>
      json({ access_token: "at", expires_in: 3599, token_type: "Bearer", scope: ALL_SCOPES, refresh_token: "rt", id_token: idToken({ sub: "x", email: "alice@example.com", email_verified: true, ...claims }) });
    for (const claims of [{ aud: "someone-else" }, { iss: "https://evil.example" }, { exp: Math.floor(Date.now() / 1000) - 3600 }]) {
      const { res } = await signIn(fakeGoogle({ [TOKEN_URL]: bad(claims) }));
      expect(res.headers.get("Location")).toBe("/?error=token_exchange_failed");
      expect(setCookies(res).has(SESSION_COOKIE)).toBe(false);
    }
  });

  it("asks for consent once when a new user gets no refresh token, then gives up", async () => {
    const sub = `sub-${crypto.randomUUID()}`;
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub, email: "bob@example.com" }) });
    expect((await signIn(google)).res.headers.get("Location")).toBe("/auth/google?consent=1");
    expect((await signIn(google, "/auth/google?consent=1")).res.headers.get("Location")).toBe("/?error=no_refresh_token");
  });

  it("keeps the stored refresh token and folder for a returning user", async () => {
    const seeded = await seedUser({ refreshToken: "rt-old", driveFolderId: "folder-old" });
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: `sub-${seeded.id}`, email: "alice@example.com" }) });
    const { res } = await signIn(google);
    expect(res.headers.get("Location")).toBe("/");
    expect(google.callsTo(FOLDER_URL)).toHaveLength(0);
    const user = await db().select().from(users).where(eq(users.id, seeded.id)).get();
    expect(await decryptToken(env.TOKEN_ENC_KEY, user!.refreshTokenEnc!)).toBe("rt-old");
  });

  it("reconnects a disconnected user when Google returns a new refresh token", async () => {
    const seeded = await seedUser({ driveStatus: "disconnected" });
    const sub = `sub-${seeded.id}`;
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub, email: "alice@example.com" }) });
    // No refresh token and the stored one is dead: force consent.
    expect((await signIn(google)).res.headers.get("Location")).toBe("/auth/google?consent=1");

    google.set(TOKEN_URL, () => tokenResponse({ sub, email: "alice@example.com", refreshToken: "rt-fresh" }));
    expect((await signIn(google, "/auth/google?consent=1")).res.headers.get("Location")).toBe("/");
    const user = await db().select().from(users).where(eq(users.id, seeded.id)).get();
    expect(user?.driveStatus).toBe("connected");
    expect(await decryptToken(env.TOKEN_ENC_KEY, user!.refreshTokenEnc!)).toBe("rt-fresh");
  });

  it("still signs in when folder creation fails", async () => {
    const sub = `sub-${crypto.randomUUID()}`;
    const google = fakeGoogle({
      [TOKEN_URL]: () => tokenResponse({ sub, email: "alice@example.com", refreshToken: "rt" }),
      [FOLDER_URL]: () => new Response("busy", { status: 503 }),
    });
    const { res } = await signIn(google);
    expect(res.headers.get("Location")).toBe("/");
    expect((await db().select().from(users).where(eq(users.googleSub, sub)).get())?.driveFolderId).toBeNull();
  });

  it("fails without a valid state cookie, on state mismatch and on access_denied", async () => {
    const { request } = makeApp();
    expect((await request("/auth/google/callback?code=x&state=y")).headers.get("Location")).toBe("/?error=auth_expired");
    expect(
      (await request("/auth/google/callback?code=x&state=y", { headers: { Cookie: `${STATE_COOKIE}=forged.value` } })).headers.get("Location"),
    ).toBe("/?error=auth_expired");

    const res1 = await request("/auth/google");
    const cookie = `${STATE_COOKIE}=${cookieValue(setCookies(res1).get(STATE_COOKIE)!)}`;
    expect((await request("/auth/google/callback?code=x&state=wrong", { headers: { Cookie: cookie } })).headers.get("Location")).toBe("/?error=bad_callback");

    const state = new URL(res1.headers.get("Location")!).searchParams.get("state");
    expect(
      (await request(`/auth/google/callback?error=access_denied&state=${state}`, { headers: { Cookie: cookie } })).headers.get("Location"),
    ).toBe("/?error=access_denied");
  });
});

describe("POST /auth/logout", () => {
  it("requires our Origin", async () => {
    const { cookie } = await seedUser();
    const { request } = makeApp();
    const res = await request("/auth/logout", { method: "POST", headers: { Cookie: cookie, Origin: "https://evil.example" } });
    expect(res.status).toBe(403);
  });

  it("ignores a session token sent under the old unprefixed name, and logout clears that cookie", async () => {
    const { token } = await seedUser();
    const { request } = makeApp();
    expect((await request("/api/me", { headers: { Cookie: `session=${token}` } })).status).toBe(401);
    const res = await request("/auth/logout", { method: "POST", headers: { Cookie: `session=${token}`, Origin: ORIGIN } });
    expect(res.status).toBe(204);
    expect(setCookies(res).get("session")).toMatch(/Max-Age=0/);
    expect(setCookies(res).get(SESSION_COOKIE)).toMatch(/Max-Age=0/);
  });

  it("deletes all of the user's sessions and clears the cookie", async () => {
    const { cookie, token } = await seedUser();
    const { request } = makeApp();
    const res = await request("/auth/logout", { method: "POST", headers: { Cookie: cookie, Origin: ORIGIN } });
    expect(res.status).toBe(204);
    expect(setCookies(res).get(SESSION_COOKIE)).toMatch(/Max-Age=0/);
    expect(await validateSession(db(), token)).toBeNull();
  });
});

describe("GET /api/me", () => {
  it("returns the profile and Drive status for the session user", async () => {
    const { cookie, id } = await seedUser({ driveFolderId: "f1" });
    const { request } = makeApp();
    const res = await request("/api/me", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      name: "Alice",
      email: "alice@example.com",
      defaultCurrency: "SGD",
      driveStatus: "connected",
      driveFolderLink: "https://drive.google.com/drive/folders/f1",
      uploads: { limit: 5, used: 0, resetsAt: expect.stringMatching(/T16:00:00\.000Z$/) },
    });
    expect(id).toBeTruthy();
  });

  it("is 401 without a session", async () => {
    const { request } = makeApp();
    expect((await request("/api/me")).status).toBe(401);
    expect((await request("/api/me", { headers: { Cookie: `${SESSION_COOKIE}=bogus` } })).status).toBe(401);
  });
});

describe("blocked accounts", () => {
  const block = async (email: string) => {
    await blockEmails("someone-else@example.com", email);
    return {};
  };

  it("refuses a new sign-in, storing nothing and creating no folder", async () => {
    const sub = `sub-${crypto.randomUUID()}`;
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub, email: "Blocked@Example.com", refreshToken: "rt" }) });
    const { res } = await signIn(google, "/auth/google", await block("bLOCKED@example.com"));
    expect(res.headers.get("Location")).toBe("/?error=account_blocked");
    expect(setCookies(res).has(SESSION_COOKIE)).toBe(false);
    expect(google.callsTo(FOLDER_URL)).toEqual([]);
    expect(await db().select().from(users).where(eq(users.googleSub, sub)).get()).toBeUndefined();
  });

  it("says so even when Drive access was not granted or no refresh token came back", async () => {
    for (const over of [{ scope: "openid email profile", refreshToken: "rt" }, {}]) {
      const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: "s-blocked", email: "blocked@example.com", ...over }) });
      const { res } = await signIn(google, "/auth/google", await block("blocked@example.com"));
      expect(res.headers.get("Location")).toBe("/?error=account_blocked");
    }
  });

  it.each([
    ["the stored address is blocked and Google's has changed", "old-blocked@example.com", "renamed@example.com", "old-blocked@example.com"],
    ["Google's new address is blocked", "old@example.com", "now-blocked@example.com", "now-blocked@example.com"],
  ])("refuses an existing user, unchanged, when %s", async (_, stored, current, blocked) => {
    const seeded = await seedUser({ email: stored });
    const before = await db().select().from(users).where(eq(users.id, seeded.id)).get();
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: `sub-${seeded.id}`, email: current, refreshToken: "rt-2" }) });
    const { res } = await signIn(google, "/auth/google", await block(blocked));
    expect(res.headers.get("Location")).toBe("/?error=account_blocked");
    expect(await db().select().from(users).where(eq(users.id, seeded.id)).get()).toEqual(before);
    expect(await validateSession(db(), seeded.token)).toBeNull();
  });

  it("blocks the owner too", async () => {
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: "s-owner", email: "owner@example.com", refreshToken: "rt" }) });
    const { res } = await signIn(google, "/auth/google", { OWNER_EMAIL: "owner@example.com", ...(await block("owner@example.com")) });
    expect(res.headers.get("Location")).toBe("/?error=account_blocked");
  });

  it("answers 401 account_blocked on every /api route, ends all their sessions and leaves other users alone", async () => {
    const paths: [string, string][] = [
      ["GET", "/api/me"], ["GET", "/api/receipts"], ["POST", "/api/receipts"], ["POST", "/api/receipts/x/retry"], ["GET", "/api/receipts/x/file"],
      ["GET", "/api/ledger"], ["PATCH", "/api/ledger/x"], ["DELETE", "/api/ledger/x"], ["GET", "/api/ledger/export"],
      ["GET", "/api/categories"], ["POST", "/api/categories"], ["GET", "/api/unknown"],
    ];
    const other = await seedUser({ email: "free@example.com" });
    for (const [method, path] of paths) {
      const email = `api-${crypto.randomUUID()}@example.com`;
      const { cookie, token, id } = await seedUser({ email });
      const second = await createSession(db(), id);
      const { app, fake } = makeApp();
      const request = requestWithEnv(app, await block(email));
      const res = await request(path, { method, headers: { Cookie: cookie, Origin: ORIGIN } });
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(await res.json()).toEqual({ error: "account_blocked" });
      expect(setCookies(res).get(SESSION_COOKIE)).toMatch(/Max-Age=0/);
      expect(await validateSession(db(), token)).toBeNull();
      expect(await validateSession(db(), second.token)).toBeNull();
      expect(fake.calls).toEqual([]);
      expect((await request("/api/me", { headers: { Cookie: other.cookie } })).status).toBe(200);
    }
  });

  it("uses the blocked_emails table: refuses sign-in and ends a session on the next request", async () => {
    const { cookie, token, id } = await seedUser({ email: "table-blocked@example.com" });
    await blockEmails("table-blocked@example.com");
    const res = await requestWithEnv(makeApp().app, {})("/api/me", { headers: { Cookie: cookie } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "account_blocked" });
    expect(await validateSession(db(), token)).toBeNull();

    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: `sub-${id}`, email: "Table-Blocked@example.com", refreshToken: "rt" }) });
    const signedIn = await signIn(google, "/auth/google", {});
    expect(signedIn.res.headers.get("Location")).toBe("/?error=account_blocked");
  });

  it("does not re-issue the cookie when the session was due for renewal", async () => {
    const { cookie, id } = await seedUser({ email: "renew@example.com" });
    await db().update(sessions).set({ expiresAt: new Date(Date.now() + 60_000).toISOString() }).where(eq(sessions.userId, id));
    const res = await requestWithEnv(makeApp().app, await block("renew@example.com"))("/api/me", { headers: { Cookie: cookie } });
    expect(res.headers.getSetCookie().filter((c) => c.startsWith(SESSION_COOKIE))).toHaveLength(1);
    expect(setCookies(res).get(SESSION_COOKIE)).toMatch(/Max-Age=0/);
  });
});

describe("address normalization", () => {
  const KELVIN = "\u212a"; // toLowerCase() turns it into "k"

  it("stores and checks the same form, folding ASCII letters only", () => {
    expect(normalizeEmail("Ke@Example.COM")).toBe("ke@example.com");
    expect(normalizeEmail(`${KELVIN}e@example.com`)).toBe(`${KELVIN}e@example.com`);
  });

  it("never lets a look-alike address act as the one it folds to", async () => {
    const sub = `sub-${crypto.randomUUID()}`;
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub, email: `${KELVIN}e@example.com`, refreshToken: "rt" }) });
    const { res } = await signIn(google, "/auth/google", { OWNER_EMAIL: "ke@example.com", MAX_USERS: "0" });
    expect(res.headers.get("Location")).toMatch(/^\/\?error=/);
    expect(setCookies(res).has(SESSION_COOKIE)).toBe(false);
    expect(await db().select().from(users).where(eq(users.googleSub, sub)).get()).toBeUndefined();
  });
});

describe("user cap", () => {
  const userCount = async () => (await db().select({ id: users.id }).from(users)).length;
  const bySub = (sub: string) => db().select().from(users).where(eq(users.googleSub, sub)).get();
  const newcomer = (over: Partial<Parameters<typeof tokenResponse>[0]> = {}) => {
    const sub = `sub-${crypto.randomUUID()}`;
    const google = fakeGoogle({
      [TOKEN_URL]: () => tokenResponse({ sub, email: `${sub}@example.com`, refreshToken: `rt-${sub}`, ...over }),
      [FOLDER_URL]: () => json({ id: `folder-${sub}` }),
    });
    return { sub, google, signIn: (env: Partial<Bindings>) => signIn(google, "/auth/google", env) };
  };
  const expectRefused = async (n: ReturnType<typeof newcomer>, env: Partial<Bindings>) => {
    const { res } = await n.signIn(env);
    expect(res.headers.get("Location")).toBe("/?error=signup_full");
    expect(setCookies(res).has(SESSION_COOKIE)).toBe(false);
    expect(n.google.callsTo(FOLDER_URL)).toEqual([]);
    expect(await bySub(n.sub)).toBeUndefined();
  };

  beforeEach(async () => { await db().delete(users); });

  it("goes from 49 to 50, then refuses", async () => {
    for (let i = 0; i < 49; i++) await seedUser({ email: `u${i}@example.com`, refreshToken: null });
    const last = newcomer();
    expect((await last.signIn({ MAX_USERS: "50" })).res.headers.get("Location")).toBe("/");
    expect(await userCount()).toBe(50);
    await expectRefused(newcomer(), { MAX_USERS: "50" });
    expect(await userCount()).toBe(50);

    // The cap counts current accounts, so a deleted one frees its place.
    await db().delete(users).where(eq(users.googleSub, last.sub));
    expect((await newcomer().signIn({ MAX_USERS: "50" })).res.headers.get("Location")).toBe("/");
  });

  it("gives the last place to one of two sign-ins that both read before either writes", async () => {
    await seedUser();
    const a = newcomer();
    const b = newcomer();
    // B completes its whole sign-in just before A's insert runs.
    let raced: string | null | undefined;
    const DB = d1WithHook(/^insert into "users"/i, async () => {
      raced = (await b.signIn({ MAX_USERS: "2" })).res.headers.get("Location");
    });
    await expectRefused(a, { MAX_USERS: "2", DB });
    expect(raced).toBe("/");
    expect(await userCount()).toBe(2);
  });

  it("never exceeds the cap under parallel sign-ins", async () => {
    await seedUser();
    const all = Array.from({ length: 6 }, () => newcomer());
    const results = await Promise.all(all.map((n) => n.signIn({ MAX_USERS: "2" })));
    const locations = results.map((r) => r.res.headers.get("Location"));
    expect(locations.filter((l) => l === "/")).toHaveLength(1);
    expect(locations.filter((l) => l === "/?error=signup_full")).toHaveLength(5);
    expect(await userCount()).toBe(2);
  });

  it("lets two parallel sign-ins of the same new account share the last place", async () => {
    const n = newcomer();
    let raced: string | null | undefined;
    const DB = d1WithHook(/^insert into "users"/i, async () => {
      raced = (await n.signIn({ MAX_USERS: "1" })).res.headers.get("Location");
    });
    expect((await n.signIn({ MAX_USERS: "1", DB })).res.headers.get("Location")).toBe("/");
    expect(raced).toBe("/");
    expect(await userCount()).toBe(1);
  });

  it("always lets an existing user sign in, updating the profile and keeping the stored token and folder", async () => {
    const seeded = await seedUser({ email: "before@example.com", refreshToken: "rt-old", driveFolderId: "folder-old" });
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: `sub-${seeded.id}`, email: "After@example.com" }) });
    const { res } = await signIn(google, "/auth/google", { MAX_USERS: "0" });
    expect(res.headers.get("Location")).toBe("/");
    const user = await bySub(`sub-${seeded.id}`);
    expect(user).toMatchObject({ id: seeded.id, email: "after@example.com", name: "Test User", driveFolderId: "folder-old", driveStatus: "connected" });
    expect(await decryptToken(env.TOKEN_ENC_KEY, user!.refreshTokenEnc!)).toBe("rt-old");
  });

  it("reconnects an existing disconnected user when full, only with a new token", async () => {
    const seeded = await seedUser({ driveStatus: "disconnected" });
    const sub = `sub-${seeded.id}`;
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub, email: "alice@example.com" }) });
    expect((await signIn(google, "/auth/google", { MAX_USERS: "0" })).res.headers.get("Location")).toBe("/auth/google?consent=1");
    expect((await bySub(sub))?.driveStatus).toBe("disconnected");
    google.set(TOKEN_URL, () => tokenResponse({ sub, email: "alice@example.com", refreshToken: "rt-2" }));
    expect((await signIn(google, "/auth/google?consent=1", { MAX_USERS: "0" })).res.headers.get("Location")).toBe("/");
    expect((await bySub(sub))?.driveStatus).toBe("connected");
  });

  it("never refuses the owner, who still takes a place", async () => {
    await seedUser();
    const owner = newcomer({ email: "Owner@example.com" });
    expect((await owner.signIn({ MAX_USERS: "1", OWNER_EMAIL: "owner@example.com" })).res.headers.get("Location")).toBe("/");
    expect(await userCount()).toBe(2);
    await expectRefused(newcomer(), { MAX_USERS: "2", OWNER_EMAIL: "owner@example.com" });
  });

  it.each([["0", "0"], ["missing", undefined], ["empty", ""], ["negative", "-1"], ["malformed", "50 users"], ["fractional", "1.5"]])(
    "opens nothing when MAX_USERS is %s", async (_, value) => {
      await expectRefused(newcomer(), { MAX_USERS: value });
      expect(await userCount()).toBe(0);
    });

  it("creates the account after the consent redirect, when the first answer had no refresh token", async () => {
    const n = newcomer({ refreshToken: undefined });
    expect((await n.signIn({ MAX_USERS: "1" })).res.headers.get("Location")).toBe("/auth/google?consent=1");
    expect(await userCount()).toBe(0);
    n.google.set(TOKEN_URL, () => tokenResponse({ sub: n.sub, email: `${n.sub}@example.com`, refreshToken: "rt" }));
    const { res } = await signIn(n.google, "/auth/google?consent=1", { MAX_USERS: "1" });
    expect(res.headers.get("Location")).toBe("/");
    expect(await bySub(n.sub)).toMatchObject({ driveStatus: "connected", defaultCurrency: "SGD", driveFolderId: `folder-${n.sub}` });
  });

  it("does not recreate an account deleted mid-sign-in without a refresh token", async () => {
    const seeded = await seedUser();
    const DB = d1WithHook(/^update "users"/i, async () => { await db().delete(users).where(eq(users.id, seeded.id)); });
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: `sub-${seeded.id}`, email: "alice@example.com" }) });
    const { res } = await signIn(google, "/auth/google", { DB });
    expect(res.headers.get("Location")).toBe("/?error=auth_expired");
    expect(await userCount()).toBe(0);
  });
});

describe("revokeToken", () => {
  const SECRET = "1//secret+token/with=chars&more";
  const hang = (req: Request) => new Promise<Response>((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));

  it("posts the token in a form body, with nothing in the URL or headers", async () => {
    const google = fakeGoogle({ [REVOKE_URL]: () => new Response(null, { status: 200 }) });
    expect(await revokeToken(google, SECRET)).toBe(true);
    const [call, ...more] = google.calls;
    expect(more).toEqual([]);
    expect(call!.url.href).toBe("https://oauth2.googleapis.com/revoke");
    expect(call!.headers.get("Content-Type")).toMatch(/^application\/x-www-form-urlencoded/);
    expect([...new URLSearchParams(call!.body)]).toEqual([["token", SECRET]]);
    expect(JSON.stringify([...call!.headers])).not.toContain("secret");
  });

  it.each([
    ["an error status", () => json({ error: "invalid_token" }, 400)],
    ["a server error", () => new Response("busy", { status: 503 })],
    ["a redirect", () => new Response(null, { status: 307, headers: { Location: "https://evil.example/" } })],
    ["a network failure", () => { throw new Error(`network ${SECRET}`); }],
  ])("reports failure on %s without throwing", async (_, handler) => {
    const google = fakeGoogle({ [REVOKE_URL]: handler });
    expect(await revokeToken(google, SECRET)).toBe(false);
    expect(google.calls).toHaveLength(1);
  });

  it("does not let fetch follow a redirect, which would resend the token elsewhere", async () => {
    const inits: (RequestInit | undefined)[] = [];
    await revokeToken({ fetch: async (_, init) => { inits.push(init); return new Response(null, { status: 200 }); } }, SECRET);
    expect(inits.map((i) => i?.redirect)).toEqual(["manual"]);
  });

  it("gives up after the timeout", async () => {
    expect(await revokeToken(fakeGoogle({ [REVOKE_URL]: hang }), SECRET, 20)).toBe(false);
  });

  describe("on a refused sign-in", () => {
    afterEach(() => vi.restoreAllMocks());
    const full = { MAX_USERS: "0" };
    const blocked = {};
    const blockRefused = () => blockEmails("refused@example.com");
    const refused = (refreshToken?: string, revoke: (req: Request) => Response | Promise<Response> = () => new Response(null, { status: 200 })) => {
      const sub = `sub-${crypto.randomUUID()}`;
      return {
        sub,
        google: fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub, email: "refused@example.com", refreshToken }), [REVOKE_URL]: revoke }),
      };
    };
    const revoked = (google: ReturnType<typeof fakeGoogle>) => google.callsTo(REVOKE_URL).map((c) => new URLSearchParams(c.body).get("token"));

    it.each([["signup_full", full], ["account_blocked", blocked]])("revokes the refresh token on %s, logging neither token nor address", async (code, env) => {
      if (env === blocked) await blockRefused();
      const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const { google, sub } = refused(SECRET);
      const { res } = await signIn(google, "/auth/google", env);
      expect(res.headers.get("Location")).toBe(`/?error=${code}`);
      expect(revoked(google)).toEqual([SECRET]);
      expect(google.callsTo(FOLDER_URL)).toEqual([]);
      const output = logged.mock.calls.flat().join("\n");
      expect(output).toContain(code);
      for (const secret of ["secret", `at-${sub}`, "refused@", sub]) expect(output).not.toContain(secret);
    });

    it("revokes the access token when there is no refresh token", async () => {
      const { google, sub } = refused();
      await blockRefused();
      await signIn(google, "/auth/google", blocked);
      expect(revoked(google)).toEqual([`at-${sub}`]);
    });

    it.each([["fails", () => new Response("busy", { status: 503 })], ["throws", () => { throw new Error("network"); }], ["hangs", hang]])(
      "still shows the refusal when the revoke %s", async (_, revoke) => {
        const { res } = await signIn(refused(SECRET, revoke).google, "/auth/google", full);
        expect(res.headers.get("Location")).toBe("/?error=signup_full");
      });

    it("revokes nothing for a blocked account that stays registered", async () => {
      const seeded = await seedUser({ email: "refused@example.com" });
      await blockRefused();
      const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: `sub-${seeded.id}`, email: "refused@example.com", refreshToken: SECRET }) });
      expect((await signIn(google, "/auth/google", blocked)).res.headers.get("Location")).toBe("/?error=account_blocked");
      expect(revoked(google)).toEqual([]);
    });

    it("revokes nothing when a parallel sign-in has just registered the account", async () => {
      const { google, sub } = refused(SECRET);
      const insert = async () => {
        await db().insert(users).values({ id: crypto.randomUUID(), googleSub: sub, email: "refused@example.com", createdAt: new Date().toISOString() });
      };
      // Runs just before refuseNew's own read of this account.
      const DB = d1WithHook(/^select "id" from "users"/i, insert);
      expect((await signIn(google, "/auth/google", { ...full, DB })).res.headers.get("Location")).toBe("/?error=signup_full");
      expect(revoked(google)).toEqual([]);
    });

    it("revokes nothing on an accepted sign-in or any other failure", async () => {
      const { google, sub } = refused(SECRET);
      google.set(FOLDER_URL, () => json({ id: "folder" }));
      expect((await signIn(google, "/auth/google", { MAX_USERS: "1000" })).res.headers.get("Location")).toBe("/");
      google.set(TOKEN_URL, () => tokenResponse({ sub, email: "refused@example.com", scope: "openid email profile", refreshToken: SECRET }));
      expect((await signIn(google)).res.headers.get("Location")).toBe("/?error=drive_scope_missing");
      expect(revoked(google)).toEqual([]);
    });
  });
});
