// Format rules and their contributions (spec, "Learning from corrections", L2).
import { notExists, sql } from "drizzle-orm";
import type { Db } from "./client";
import { formatRuleContributions, formatRules } from "./schema";

/**
 * Deletes every rule no contribution is left for. A rule only exists through its contributions, which cascade with
 * their account, so this runs in the account deletion batch: the merchant key goes with the last contributor.
 */
export const deleteOrphanFormatRules = (db: Db) =>
  db.delete(formatRules).where(notExists(
    db.select({ one: sql`1` }).from(formatRuleContributions).where(sql`${formatRuleContributions.ruleId} = ${formatRules.id}`),
  ));
