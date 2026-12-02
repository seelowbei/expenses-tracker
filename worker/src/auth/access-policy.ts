// Who may use the app (spec, "Public beta"). The owner and block checks for every entry point go through here.
import { inArray } from "drizzle-orm";
import { normalizeEmail, parseBetaConfig, type BetaBindings } from "../config/beta";
import type { Db } from "../db/client";
import { blockedEmails } from "../db/schema";

export interface AccessPolicy {
  /** Blocking wins over ownership, so a compromised owner account can be shut out too. */
  isBlocked(email: string): Promise<boolean>;
  /** The addresses among `emails` that are blocked, in one D1 query. */
  blockedAmong(emails: readonly string[]): Promise<Set<string>>;
  isOwner(email: string): boolean;
  /** Accounts that may exist before this new one is refused; null: never refused (the owner). */
  signupCap(email: string): number | null;
  /** Upload and retry slots per Singapore day; null: no daily limit (the owner). */
  dailyLimit(email: string): number | null;
}

/** D1 binds at most 100 parameters per query. */
const CHUNK = 90;

/** Blocked when listed in the `blocked_emails` table or in the optional `BLOCKED_EMAILS` binding. */
export function accessPolicy(env: BetaBindings, db: Db): AccessPolicy {
  const config = parseBetaConfig(env);
  const blockedAmong = async (emails: readonly string[]) => {
    const candidates = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
    const listed = new Set<string>();
    for (let i = 0; i < candidates.length; i += CHUNK) {
      const rows = await db.select({ email: blockedEmails.email }).from(blockedEmails).where(inArray(blockedEmails.email, candidates.slice(i, i + CHUNK)));
      for (const row of rows) listed.add(row.email);
    }
    return new Set(emails.filter((email) => config.isBlocked(email) || listed.has(normalizeEmail(email))));
  };
  return {
    isBlocked: async (email) => (await blockedAmong([email])).size > 0,
    blockedAmong,
    isOwner: config.isOwner,
    signupCap: (email) => (config.isOwner(email) ? null : config.maxUsers),
    dailyLimit: (email) => (config.isOwner(email) ? null : config.dailyUploadLimit),
  };
}
