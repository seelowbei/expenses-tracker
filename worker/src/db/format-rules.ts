// Format rules and their contributions (spec, "Learning from corrections", L2).
import { and, eq, inArray, isNull, ne, notExists, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  classifyCorrection, fixValue, FORMAT_RULE_MAX_REJECTIONS, FORMAT_RULE_MIN_USERS, labelSignature, merchantKey, ruleField,
  type CorrectionKind, type RuleRef, type RuleStats, type SavedFields,
} from "../agent/format";
import { isCurrencyCode, toMinor } from "../agent/money";
import type { RuleChange } from "../contracts/ledger";
import { Extraction } from "../agent/schema";
import type { Db } from "./client";
import { formatRuleContributions, formatRules, type Receipt } from "./schema";

/**
 * Deletes every rule no contribution is left for. A rule only exists through its contributions, which cascade with
 * their account, so this runs in the account deletion batch: the merchant key goes with the last contributor.
 */
export const deleteOrphanFormatRules = (db: Db) =>
  db.delete(formatRules).where(notExists(
    db.select({ one: sql`1` }).from(formatRuleContributions).where(sql`${formatRuleContributions.ruleId} = ${formatRules.id}`),
  ));

/** What the first reviewed save of an AI entry teaches: the receipt as extracted and the values the user kept. */
export interface ReviewLesson {
  userId: string;
  isOwner: boolean;
  receipt: Pick<Receipt, "id" | "mimeType" | "rawExtraction" | "appliedRuleIds">;
  saved: SavedFields;
  now: Date;
}

/** What a review taught: new corrections, and the applied rules the user kept or changed. */
export interface ReviewOutcome {
  corrections: CorrectionKind[];
  confirmed: string[];
  rejected: string[];
}

const MAX_STORED_EXTRACTION = 65536;
const NOTHING: ReviewOutcome = { corrections: [], confirmed: [], rejected: [] };

export function storedExtraction(raw: string | null): Extraction | null {
  if (!raw || raw.length > MAX_STORED_EXTRACTION) return null;
  try {
    // Extractions stored before L2a have no amounts_seen: they still teach date, tax and currency corrections.
    const parsed = Extraction.safeParse({ amounts_seen: [], ...JSON.parse(raw) });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const AppliedRuleIds = z.array(z.string().max(64)).max(3);

function appliedRuleIds(stored: string | null): string[] {
  if (!stored || stored.length > 1024) return [];
  try {
    const parsed = AppliedRuleIds.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/** Whether the saved field still holds the value the rule gave, in stored form. */
function keptFix(raw: Extraction, rule: RuleRef, saved: SavedFields, today: string): boolean | null {
  const value = fixValue(raw, rule, today);
  if (value === null) return null;
  switch (ruleField(rule.kind)) {
    case "txn_date": return saved.txn_date === value;
    case "currency": return saved.currency === value;
    case "total": return isCurrencyCode(saved.currency) && toMinor(value as number, saved.currency) === saved.total_minor;
    default: return null;
  }
}

/**
 * L2b and L2c: on the first reviewed save, each rule the consumer applied is `confirmed` if the user kept its value,
 * `rejected` if they changed it; every other correction to the model's extraction becomes a contribution to the rule
 * for the receipt's format, created when new. A kept fix is not counted again as a correction. A rule rejected
 * twice by the owner, or twice each by 2 users, is disabled for everyone. A partial or unreadable extraction, or a
 * receipt with no merchant key, teaches nothing. One batch; the caller treats failures as best effort.
 */
export async function learnFromReview(db: Db, lesson: ReviewLesson): Promise<ReviewOutcome> {
  const raw = storedExtraction(lesson.receipt.rawExtraction);
  if (!raw) return NOTHING;
  const key = merchantKey(raw.merchant);
  if (!key) return NOTHING;
  const today = lesson.now.toISOString().slice(0, 10);
  const createdAt = lesson.now.toISOString();
  const signature = await labelSignature(raw.amounts_seen);
  const contribution = (ruleId: string, outcome: "confirmed" | "rejected") => ({ ruleId, receiptId: lesson.receipt.id, userId: lesson.userId,
    isOwner: lesson.isOwner, outcome, labelSignature: signature, createdAt });

  const ids = appliedRuleIds(lesson.receipt.appliedRuleIds);
  const applied = ids.length ? await db.select({ id: formatRules.id, kind: formatRules.kind, evidence: formatRules.evidence })
    .from(formatRules).where(inArray(formatRules.id, ids)) : [];
  const outcome: ReviewOutcome = { corrections: [], confirmed: [], rejected: [] };
  const keptFields = new Set<string>();
  for (const rule of applied) {
    const kept = keptFix(raw, rule, lesson.saved, today);
    if (kept === null) continue;
    (kept ? outcome.confirmed : outcome.rejected).push(rule.id);
    if (kept) keptFields.add(ruleField(rule.kind)!);
  }
  const corrections = classifyCorrection(raw, lesson.saved).filter((c) => !keptFields.has(ruleField(c.kind) ?? ""));
  outcome.corrections = corrections.map((c) => c.kind);

  const c = formatRuleContributions;
  const statements = [
    ...outcome.confirmed.map((id) => db.insert(c).values(contribution(id, "confirmed")).onConflictDoNothing()),
    ...outcome.rejected.map((id) => db.insert(c).values(contribution(id, "rejected")).onConflictDoNothing()),
    ...corrections.flatMap(({ kind, evidence }) => {
      const format = and(eq(formatRules.merchantKey, key), eq(formatRules.mimeType, lesson.receipt.mimeType),
        eq(formatRules.currency, raw.currency), eq(formatRules.kind, kind), eq(formatRules.evidence, evidence));
      return [
        db.insert(formatRules).values({ id: crypto.randomUUID(), merchantKey: key, mimeType: lesson.receipt.mimeType, currency: raw.currency,
          kind, evidence, createdAt }).onConflictDoNothing(),
        // Raw SELECT: columns follow the schema order. The primary key keeps one contribution per receipt and rule.
        db.insert(c).select(sql`SELECT ${formatRules.id}, ${lesson.receipt.id}, ${lesson.userId},
          ${lesson.isOwner ? 1 : 0}, 'correction', ${signature}, ${createdAt} FROM ${formatRules} WHERE ${format}`).onConflictDoNothing(),
      ];
    }),
    ...outcome.rejected.map((id) => {
      const rejections = (extra: SQL) => sql`(SELECT COUNT(*) FROM ${c} WHERE ${c.ruleId} = ${id} AND ${c.outcome} = 'rejected' AND ${extra})`;
      const usersOff = sql`(SELECT COUNT(*) FROM (SELECT ${c.userId} FROM ${c} WHERE ${c.ruleId} = ${id} AND ${c.outcome} = 'rejected'
        GROUP BY ${c.userId} HAVING COUNT(*) >= ${FORMAT_RULE_MAX_REJECTIONS}))`;
      return db.update(formatRules).set({ disabledAt: createdAt }).where(and(eq(formatRules.id, id), isNull(formatRules.disabledAt),
        sql`(${rejections(sql`${c.isOwner} = 1`)} >= ${FORMAT_RULE_MAX_REJECTIONS} OR ${usersOff} >= ${FORMAT_RULE_MIN_USERS})`));
    }),
  ];
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return outcome;
}

/**
 * L2c: the fields the applied rules changed, each with the model's own reading (minor units for the total). A rule
 * deleted since, or an unreadable extraction, shows no change; the entry's values are unaffected.
 */
export async function ruleChanges(db: Db, rawExtraction: string | null, storedIds: string | null): Promise<RuleChange[]> {
  const ids = appliedRuleIds(storedIds);
  const raw = ids.length ? storedExtraction(rawExtraction) : null;
  if (!raw) return [];
  const rules = await db.select({ kind: formatRules.kind }).from(formatRules).where(inArray(formatRules.id, ids));
  const fields = new Set(rules.map((r) => ruleField(r.kind)));
  const out: RuleChange[] = [];
  if (fields.has("txn_date")) out.push({ field: "txn_date", extracted: raw.txn_date });
  if (fields.has("currency")) out.push({ field: "currency", extracted: raw.currency });
  if (fields.has("total") && isCurrencyCode(raw.currency)) out.push({ field: "total", extracted: toMinor(raw.total, raw.currency) });
  return out;
}

export interface ReceiptFormat { merchantKey: string; mimeType: string; currency: string }

/**
 * L2c: the usable rules for a format with their contribution counts as `userId` sees them, in one indexed read
 * (the unique index starts with the format). Disabled and `other` rules are left out.
 */
export async function ruleStatsFor(db: Db, userId: string, format: ReceiptFormat): Promise<RuleStats[]> {
  const c = formatRuleContributions;
  const teaching = sql`${c.outcome} IN ('correction', 'confirmed')`;
  const rows = await db.select({
    id: formatRules.id,
    kind: formatRules.kind,
    evidence: formatRules.evidence,
    approved: sql<number>`${formatRules.approvedAt} IS NOT NULL`,
    teachingUsers: sql<number>`COUNT(DISTINCT CASE WHEN ${teaching} THEN ${c.userId} END)`,
    teaching: sql<number>`COALESCE(SUM(${teaching}), 0)`,
    ownerOnly: sql<number>`COALESCE(MIN(${c.isOwner}), 0)`,
    ownTeaching: sql<number>`COALESCE(SUM(${c.userId} = ${userId} AND ${teaching}), 0)`,
    ownRejected: sql<number>`COALESCE(SUM(${c.userId} = ${userId} AND ${c.outcome} = 'rejected'), 0)`,
  }).from(formatRules)
    .leftJoin(c, eq(c.ruleId, formatRules.id))
    .where(and(eq(formatRules.merchantKey, format.merchantKey), eq(formatRules.mimeType, format.mimeType),
      eq(formatRules.currency, format.currency), ne(formatRules.kind, "other"), isNull(formatRules.disabledAt)))
    .groupBy(formatRules.id);
  return rows.map((r) => ({ ...r, approved: r.approved === 1, ownerOnly: r.ownerOnly === 1 }));
}
