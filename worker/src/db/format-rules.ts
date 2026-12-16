// Format rules and their contributions (spec, "Learning from corrections", L2).
import { and, eq, notExists, sql } from "drizzle-orm";
import { classifyCorrection, labelSignature, merchantKey, type CorrectionKind, type SavedFields } from "../agent/format";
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
  receipt: Pick<Receipt, "id" | "mimeType" | "rawExtraction">;
  saved: SavedFields;
  now: Date;
}

const MAX_STORED_EXTRACTION = 65536;

function storedExtraction(raw: string | null): Extraction | null {
  if (!raw || raw.length > MAX_STORED_EXTRACTION) return null;
  try {
    // Extractions stored before L2a have no amounts_seen: they still teach date, tax and currency corrections.
    const parsed = Extraction.safeParse({ amounts_seen: [], ...JSON.parse(raw) });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * L2b: records each correction the user made to the model's extraction as a contribution to the rule for this
 * receipt's format, creating the rule when it is new. A partial or unreadable extraction, or a receipt with no
 * merchant key, teaches nothing. Returns the kinds recorded. One batch; the caller treats failures as best effort.
 */
export async function learnFromReview(db: Db, lesson: ReviewLesson): Promise<CorrectionKind[]> {
  const raw = storedExtraction(lesson.receipt.rawExtraction);
  if (!raw) return [];
  const key = merchantKey(raw.merchant);
  if (!key) return [];
  const corrections = classifyCorrection(raw, lesson.saved);
  if (!corrections.length) return [];
  const signature = await labelSignature(raw.amounts_seen);
  const createdAt = lesson.now.toISOString();
  const statements = corrections.flatMap(({ kind, evidence }) => {
    const format = and(eq(formatRules.merchantKey, key), eq(formatRules.mimeType, lesson.receipt.mimeType),
      eq(formatRules.currency, raw.currency), eq(formatRules.kind, kind), eq(formatRules.evidence, evidence));
    return [
      db.insert(formatRules).values({ id: crypto.randomUUID(), merchantKey: key, mimeType: lesson.receipt.mimeType, currency: raw.currency,
        kind, evidence, createdAt }).onConflictDoNothing(),
      // Raw SELECT: columns follow the schema order. The primary key keeps one contribution per receipt and rule.
      db.insert(formatRuleContributions).select(sql`SELECT ${formatRules.id}, ${lesson.receipt.id}, ${lesson.userId},
        ${lesson.isOwner ? 1 : 0}, 'correction', ${signature}, ${createdAt} FROM ${formatRules} WHERE ${format}`).onConflictDoNothing(),
    ];
  });
  const [first, ...rest] = statements;
  await db.batch([first!, ...rest]);
  return corrections.map((c) => c.kind);
}
