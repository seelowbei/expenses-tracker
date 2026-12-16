// L2c: the counts the consumer reads to choose which format rules apply to a user.
import { describe, expect, it } from "vitest";
import { ruleStatsFor } from "../src/db/format-rules";
import { formatRuleContributions, formatRules, receipts } from "../src/db/schema";
import { db, seedUser } from "./helpers";

const stamp = "2026-12-16T00:00:00.000Z";
const format = { merchantKey: "lantern lane cafe", mimeType: "application/pdf", currency: "SGD" };

async function rule(id: string, over: Partial<typeof formatRules.$inferInsert> = {}) {
  await db().insert(formatRules).values({ id, ...format, kind: "total_wrong_line", evidence: "sub total", createdAt: stamp, ...over });
}
async function contribute(ruleId: string, userId: string, outcome: "correction" | "confirmed" | "rejected", isOwner = false) {
  const receiptId = crypto.randomUUID();
  await db().insert(receipts).values({ id: receiptId, userId, mimeType: format.mimeType, sizeBytes: 1, sha256: receiptId, status: "done", createdAt: stamp });
  await db().insert(formatRuleContributions).values({ ruleId, receiptId, userId, isOwner, outcome, createdAt: stamp });
}

describe("ruleStatsFor", () => {
  it("counts teaching users, the user's own contributions and rejections", async () => {
    const [me, bob] = [await seedUser(), await seedUser({ email: "bob@example.com" })];
    await rule("a");
    await contribute("a", me.id, "correction");
    await contribute("a", me.id, "confirmed");
    await contribute("a", bob.id, "correction");
    await contribute("a", bob.id, "rejected");
    await contribute("a", me.id, "rejected");
    expect(await ruleStatsFor(db(), me.id, format)).toEqual([{ id: "a", kind: "total_wrong_line", evidence: "sub total", approved: false,
      teachingUsers: 2, teaching: 3, ownerOnly: false, ownTeaching: 2, ownRejected: 1 }]);
    expect((await ruleStatsFor(db(), bob.id, format))[0]).toMatchObject({ ownTeaching: 1, ownRejected: 1 });
  });

  it("marks owner-only and approved rules, and leaves out disabled, other and other formats' rules", async () => {
    const me = await seedUser();
    await rule("owner");
    await contribute("owner", me.id, "correction", true);
    await rule("approved", { kind: "date_day_month_swapped", evidence: "", approvedAt: stamp });
    await rule("disabled", { kind: "total_tax_added", evidence: "", disabledAt: stamp });
    await rule("other", { kind: "other", evidence: "" });
    await rule("elsewhere", { merchantKey: "another cafe" });
    const rows = await ruleStatsFor(db(), me.id, format);
    expect(rows.map((r) => [r.id, r.ownerOnly, r.approved, r.teachingUsers]).sort()).toEqual([
      ["approved", false, true, 0],
      ["owner", true, false, 1],
    ]);
  });
});
