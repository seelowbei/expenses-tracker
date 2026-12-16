// Account deletion, and the block on signing up again the same Singapore day (spec, "Account deletion").
import { and, eq, exists, gt, lte, notExists, sql, type SQL } from "drizzle-orm";
import { nextSingaporeMidnight } from "../lib/singapore-day";
import type { Db } from "./client";
import { deleteOrphanFormatRules } from "./format-rules";
import { deletedAccounts, users } from "./schema";

const active = (db: Db, subHash: string, now: Date) =>
  db.select({ one: sql`1` }).from(deletedAccounts)
    .where(and(eq(deletedAccounts.subHash, subHash), gt(deletedAccounts.expiresAt, now.toISOString())));

/** For use inside the insert that creates an account. */
export const notRecentlyDeleted = (db: Db, subHash: string, now: Date): SQL => notExists(active(db, subHash, now));

export async function recentlyDeleted(db: Db, subHash: string, now: Date): Promise<boolean> {
  return (await active(db, subHash, now).get()) !== undefined;
}

/**
 * Deletes the user, whose rows in every other table cascade, then the format rules only they had taught, and records
 * the hash, together. Returns the refresh
 * token the row held at that moment; null when the account was already gone, and then nothing is recorded.
 */
export async function deleteAccount(db: Db, userId: string, subHash: string, now: Date): Promise<{ refreshTokenEnc: string | null } | null> {
  const expiresAt = nextSingaporeMidnight(now);
  const account = db.select({ id: users.id }).from(users).where(eq(users.id, userId));
  const [, deleted] = await db.batch([
    db.insert(deletedAccounts)
      .select(sql`SELECT ${subHash}, ${expiresAt} WHERE ${exists(account)}`)
      // Still there from an earlier deletion until the cron purges it.
      .onConflictDoUpdate({ target: deletedAccounts.subHash, set: { expiresAt } }),
    db.delete(users).where(eq(users.id, userId)).returning({ refreshTokenEnc: users.refreshTokenEnc }),
    deleteOrphanFormatRules(db),
  ]);
  return deleted[0] ?? null;
}

/** A system job: removes every hash whose block has ended. Returns how many. */
export async function purgeDeletedAccounts(db: Db, now: Date): Promise<number> {
  const purged = await db.delete(deletedAccounts).where(lte(deletedAccounts.expiresAt, now.toISOString())).returning({ expiresAt: deletedAccounts.expiresAt });
  return purged.length;
}
