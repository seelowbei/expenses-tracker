// Account lookup, and creation under the user cap (spec, "Public beta").
import { eq, sql } from "drizzle-orm";
import { notRecentlyDeleted } from "./deleted-accounts";
import type { Db } from "./client";
import { users, type User } from "./schema";

/** False once the account has been deleted, whatever a request read earlier. */
export async function userExists(db: Db, userId: string): Promise<boolean> {
  return (await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get()) !== undefined;
}

export interface NewUser {
  id: string;
  googleSub: string;
  email: string;
  name: string | null;
  defaultCurrency: string;
  refreshTokenEnc: string;
  createdAt: string;
  /** Signing in agrees to the privacy policy and terms (spec, "Privacy and terms"). */
  legalAcceptedAt: string;
}

/**
 * Creates the account if fewer than `cap` exist (`null`: any number) and it was not deleted today (`subHash`);
 * undefined otherwise. Counts every user: the cap is system-wide. One statement, so concurrent sign-ins cannot both take the last place. When a parallel
 * sign-in of the same Google account has just taken it, this one joins that row instead of being refused. A
 * sign-in that began before a deletion and inserts after it is refused too: both conditions are in the insert.
 */
export async function createUser(db: Db, user: NewUser, subHash: string, cap: number | null): Promise<User | undefined> {
  const allowed =
    cap === null
      ? sql`1`
      : sql`(SELECT count(*) FROM ${users}) < ${cap} OR EXISTS (SELECT 1 FROM ${users} WHERE google_sub = ${user.googleSub})`;
  // Raw SELECT: Drizzle needs a table to select from. Columns follow the schema order.
  return db
    .insert(users)
    .select(sql`SELECT ${user.id}, ${user.googleSub}, ${user.email}, ${user.name}, ${user.defaultCurrency}, NULL, ${user.refreshTokenEnc}, 'connected', ${user.createdAt}, ${user.legalAcceptedAt} WHERE (${allowed}) AND ${notRecentlyDeleted(db, subHash, new Date())}`)
    .onConflictDoUpdate({
      target: users.googleSub,
      set: {
        email: user.email, name: user.name, refreshTokenEnc: user.refreshTokenEnc, driveStatus: "connected",
        legalAcceptedAt: user.legalAcceptedAt,
      },
    })
    .returning()
    .get();
}
