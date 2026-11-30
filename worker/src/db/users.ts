// Account creation under the user cap (spec, "Public beta").
import { sql } from "drizzle-orm";
import type { Db } from "./client";
import { users, type User } from "./schema";

export interface NewUser {
  id: string;
  googleSub: string;
  email: string;
  name: string | null;
  defaultCurrency: string;
  refreshTokenEnc: string;
  createdAt: string;
}

/**
 * Creates the account if fewer than `cap` exist (`null`: always); undefined when full. Counts every user: the
 * cap is system-wide. One statement, so concurrent sign-ins cannot both take the last place. When a parallel
 * sign-in of the same Google account has just taken it, this one joins that row instead of being refused.
 */
export async function createUser(db: Db, user: NewUser, cap: number | null): Promise<User | undefined> {
  const allowed =
    cap === null
      ? sql`1`
      : sql`(SELECT count(*) FROM ${users}) < ${cap} OR EXISTS (SELECT 1 FROM ${users} WHERE google_sub = ${user.googleSub})`;
  // Raw SELECT: Drizzle needs a table to select from. Columns follow the schema order.
  return db
    .insert(users)
    .select(sql`SELECT ${user.id}, ${user.googleSub}, ${user.email}, ${user.name}, ${user.defaultCurrency}, NULL, ${user.refreshTokenEnc}, 'connected', ${user.createdAt} WHERE ${allowed}`)
    .onConflictDoUpdate({
      target: users.googleSub,
      set: { email: user.email, name: user.name, refreshTokenEnc: user.refreshTokenEnc, driveStatus: "connected" },
    })
    .returning()
    .get();
}
