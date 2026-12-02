// /auth/*: Google sign-in (spec "Key flows" 1) and logout.
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { normalizeEmail } from "../config/beta";
import { nowIso } from "../db/client";
import { recentlyDeleted } from "../db/deleted-accounts";
import { users, type User } from "../db/schema";
import { createUser } from "../db/users";
import { cacheAccessToken, clearAccessToken, ensureFolder, googleConfig } from "../drive/access";
import { DriveError, driveApi } from "../drive/client";
import { log } from "../lib/log";
import { accessPolicy } from "./access-policy";
import { deletedAccountHash, encryptToken, signValue, verifySignedValue } from "./crypto";
import { authorizationUrl, DRIVE_FILE_SCOPE, exchangeCode, GoogleAuthError, newAuthRequest, revokeToken } from "./google";
import { checkOrigin } from "./middleware";
import { AccountGoneError, clearSessionCookie, createSession, deleteUserSessions, readSessionCookie, setSessionCookie, validateSession } from "./session";

// `__Host-` requires Path=/ (see SESSION_COOKIE).
export const STATE_COOKIE = "__Host-oauth_state";
const STATE_TTL_SEC = 600;

const StatePayload = z.object({
  state: z.string(),
  codeVerifier: z.string(),
  consent: z.boolean(),
  exp: z.number(),
});

export const authRoutes = new Hono<AppEnv>();

authRoutes.get("/google", async (c) => {
  const consent = c.req.query("consent") === "1";
  const req = newAuthRequest();
  const payload = JSON.stringify({ ...req, consent, exp: Date.now() + STATE_TTL_SEC * 1000 } satisfies z.infer<typeof StatePayload>);
  setCookie(c, STATE_COOKIE, await signValue(c.env.SESSION_SECRET, payload), {
    httpOnly: true,
    secure: true,
    sameSite: "Lax", // must survive the top-level redirect back from Google
    path: "/",
    maxAge: STATE_TTL_SEC,
  });
  const url = await authorizationUrl(googleConfig(c.env, c.var.deps), { ...req, consent });
  return c.redirect(url.toString(), 302);
});

authRoutes.get("/google/callback", async (c) => {
  const fail = (code: string) => {
    log("auth_failed", { code });
    return c.redirect(`/?error=${encodeURIComponent(code)}`, 302);
  };

  const signed = getCookie(c, STATE_COOKIE);
  deleteCookie(c, STATE_COOKIE, { path: "/", secure: true, httpOnly: true, sameSite: "Lax" });
  const raw = signed ? await verifySignedValue(c.env.SESSION_SECRET, signed) : null;
  let parsed: z.infer<typeof StatePayload> | null = null;
  try {
    const r = raw ? StatePayload.safeParse(JSON.parse(raw)) : null;
    parsed = r?.success ? r.data : null;
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.exp < Date.now()) return fail("auth_expired");

  const cfg = googleConfig(c.env, c.var.deps);
  let result;
  try {
    result = await exchangeCode(cfg, new URL(c.req.url), parsed);
  } catch (e) {
    return fail(e instanceof GoogleAuthError ? e.code : "auth_failed");
  }

  const db = c.var.db;
  const email = normalizeEmail(result.claims.email);
  const policy = accessPolicy(c.env, db);
  const existing = await db.select().from(users).where(eq(users.googleSub, result.claims.sub)).get();
  /** Refuses a sign-in that has no account: the grant it has just received is handed back, best effort. */
  const refuseNew = async (code: string) => {
    // Read again: a parallel sign-in may have registered this Google account, and revoking would disconnect it.
    const registered = await db.select({ id: users.id }).from(users).where(eq(users.googleSub, result.claims.sub)).get();
    if (!registered) log("grant_revoked", { code, revoked: await revokeToken(cfg, result.refreshToken ?? result.accessToken) });
    return fail(code);
  };

  // The stored address is checked too: changing the Google address must not lift a block.
  if ((await policy.blockedAmong(existing ? [email, existing.email] : [email])).size > 0) {
    if (!existing) return refuseNew("account_blocked");
    await deleteUserSessions(db, existing.id);
    return fail("account_blocked");
  }

  // Before the consent redirect below: being sent back to Google only to be refused would be pointless.
  const subHash = await deletedAccountHash(c.env.SESSION_SECRET, result.claims.sub);
  const deletedToday = () => recentlyDeleted(db, subHash, new Date());
  if (!existing && (await deletedToday())) return refuseNew("account_recently_deleted");

  // Google's granular consent lets the user untick Drive access.
  if (!result.grantedScopes.includes(DRIVE_FILE_SCOPE)) return fail("drive_scope_missing");

  const hasStoredToken = !!existing?.refreshTokenEnc && existing.driveStatus === "connected";
  if (!result.refreshToken && !hasStoredToken) {
    // Google only returns a refresh token with the consent screen. Ask once more with prompt=consent.
    if (!parsed.consent) return c.redirect("/auth/google?consent=1", 302);
    return fail("no_refresh_token");
  }

  const refreshTokenEnc = result.refreshToken ? await encryptToken(c.env.TOKEN_ENC_KEY, result.refreshToken) : undefined;
  const name = result.claims.name ?? null;
  // Signing in agrees to the privacy policy and terms in force now (spec, "Privacy and terms").
  const legalAcceptedAt = nowIso();
  const profile = { email, name, legalAcceptedAt, ...(refreshTokenEnc ? { refreshTokenEnc, driveStatus: "connected" as const } : {}) };
  let user: User | undefined;
  if (existing) user = await db.update(users).set(profile).where(eq(users.id, existing.id)).returning().get();
  if (!user) {
    // New, or deleted since the read above. Without a refresh token (that second case) a new account is useless.
    if (!refreshTokenEnc) return (await deletedToday()) ? refuseNew("account_recently_deleted") : fail("auth_expired");
    user = await createUser(
      db,
      { id: crypto.randomUUID(), googleSub: result.claims.sub, email, name, defaultCurrency: c.env.DEFAULT_CURRENCY || "SGD", refreshTokenEnc, createdAt: legalAcceptedAt, legalAcceptedAt },
      subHash,
      policy.signupCap(email),
    );
    if (!user) return refuseNew((await deletedToday()) ? "account_recently_deleted" : "signup_full");
  }

  cacheAccessToken(user.id, result.accessToken, result.expiresIn);
  try {
    await ensureFolder(db, user, driveApi(result.accessToken, c.var.deps.fetch), c.env.DRIVE_FOLDER_NAME);
  } catch (e) {
    // Not fatal: the upload path creates the folder if it is still missing.
    log("drive_folder_failed", { code: e instanceof DriveError ? e.message : "unknown" });
  }

  let session;
  try {
    session = await createSession(db, user.id);
  } catch (e) {
    if (!(e instanceof AccountGoneError)) throw e;
    clearAccessToken(user.id);
    return (await deletedToday()) ? refuseNew("account_recently_deleted") : fail("auth_expired");
  }
  setSessionCookie(c, session.token, session.expiresAt);
  log("signed_in", {});
  return c.redirect("/", 302);
});

/** Deletes all of the user's sessions (spec "Security & privacy"). */
authRoutes.post("/logout", checkOrigin, async (c) => {
  const token = readSessionCookie(c);
  const session = token ? await validateSession(c.var.db, token) : null;
  if (session) await deleteUserSessions(c.var.db, session.user.id);
  clearSessionCookie(c);
  return c.body(null, 204);
});
