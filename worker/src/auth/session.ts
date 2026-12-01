// Opaque session tokens: the cookie holds 32 random bytes, D1 stores only their SHA-256.
import { eq, lte, sql } from "drizzle-orm";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Db } from "../db/client";
import { sessions, users, type User } from "../db/schema";
import { randomBytes, sha256Hex, toBase64Url } from "../lib/encoding";

/** `__Host-`: browsers only accept it Secure, Path=/ and without Domain, so no sibling subdomain can set or shadow it. */
export const SESSION_COOKIE = "__Host-session";
/** Name before the prefix. Cleared on sign-out; never read, so signing in again is required once. */
const LEGACY_SESSION_COOKIE = "session";
const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 30 * DAY_MS;
/** Sliding renewal only when less than this remains, so ordinary requests do no D1 write. */
export const SESSION_RENEW_BELOW_MS = 15 * DAY_MS;

/** The account was deleted while its sign-in was still running. */
export class AccountGoneError extends Error {
  readonly code = "account_deleted";
}

/** Throws AccountGoneError, storing nothing, when the user no longer exists. */
export async function createSession(db: Db, userId: string, now = new Date()): Promise<{ token: string; expiresAt: Date }> {
  const token = toBase64Url(randomBytes(32));
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const id = await sha256Hex(token);
  const created = await db.insert(sessions).select(
    db.select({ id: sql`${id}`.as("id"), userId: users.id, expiresAt: sql`${expiresAt.toISOString()}`.as("expires_at") }).from(users).where(eq(users.id, userId)),
  ).returning({ userId: sessions.userId });
  if (!created.length) throw new AccountGoneError();
  return { token, expiresAt };
}

export interface ValidSession {
  user: User;
  sessionId: string;
  /** Set when the session was renewed; the cookie must be re-issued with this expiry. */
  renewedUntil?: Date;
}

export async function validateSession(db: Db, token: string, now = new Date()): Promise<ValidSession | null> {
  if (!token || token.length > 128) return null;
  const sessionId = await sha256Hex(token);
  const row = await db
    .select({ user: users, expiresAt: sessions.expiresAt })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(eq(sessions.id, sessionId))
    .get();
  if (!row) return null;

  const expiresAt = Date.parse(row.expiresAt);
  if (!(expiresAt > now.getTime())) {
    await db.delete(sessions).where(eq(sessions.id, sessionId));
    return null;
  }
  if (expiresAt - now.getTime() < SESSION_RENEW_BELOW_MS) {
    const renewedUntil = new Date(now.getTime() + SESSION_TTL_MS);
    await db.update(sessions).set({ expiresAt: renewedUntil.toISOString() }).where(eq(sessions.id, sessionId));
    return { user: row.user, sessionId, renewedUntil };
  }
  return { user: row.user, sessionId };
}

export async function deleteUserSessions(db: Db, userId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.userId, userId));
}

/** A system job: removes every session that has ended. Returns how many. */
export async function purgeExpiredSessions(db: Db, now: Date): Promise<number> {
  const purged = await db.delete(sessions).where(lte(sessions.expiresAt, now.toISOString())).returning({ expiresAt: sessions.expiresAt });
  return purged.length;
}

export function setSessionCookie(c: Context, token: string, expiresAt: Date): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    expires: expiresAt,
  });
}

export function readSessionCookie(c: Context): string | undefined {
  return getCookie(c, SESSION_COOKIE);
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true, httpOnly: true, sameSite: "Lax" });
  if (getCookie(c, LEGACY_SESSION_COOKIE) !== undefined) {
    deleteCookie(c, LEGACY_SESSION_COOKIE, { path: "/", secure: true, httpOnly: true, sameSite: "Lax" });
  }
}
