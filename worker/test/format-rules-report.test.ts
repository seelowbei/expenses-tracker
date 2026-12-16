// The operator's format rules report (spec, "Learning from corrections", L2): run the SQL file against seeded
// rules so it cannot silently break when the schema grows.
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { formatRuleContributions, formatRules, receipts } from "../src/db/schema";
import { db, seedUser } from "./helpers";

declare global {
  interface ImportMeta {
    glob(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

const REPORT = Object.values(import.meta.glob("../scripts/format-rules.sql", { query: "?raw", import: "default", eager: true }))[0] ?? "";

it("is one statement the operator can pass as --command", () => {
  expect(REPORT.startsWith("--")).toBe(true);
  expect(REPORT).not.toContain(";");
});

it("lists each rule with its users, outcomes and layouts, most taught first and other last", async () => {
  const [owner, bob] = [await seedUser({ email: "owner@example.com" }), await seedUser({ email: "bob@example.com" })];
  const stamp = (d: number) => `2026-12-${String(d).padStart(2, "0")}T00:00:00.000Z`;
  const receipt = async (userId: string) => {
    const id = crypto.randomUUID();
    await db().insert(receipts).values({ id, userId, mimeType: "image/jpeg", sizeBytes: 1, sha256: id, status: "done", createdAt: stamp(1) });
    return id;
  };
  const rule = async (id: string, kind: "total_wrong_line" | "date_day_month_swapped" | "other", evidence = "", extra: { approvedAt?: string; disabledAt?: string } = {}) =>
    db().insert(formatRules).values({ id, merchantKey: `shop ${id}`, mimeType: "image/jpeg", currency: "SGD", kind, evidence, createdAt: stamp(1), ...extra });
  await rule("a", "total_wrong_line", "nett total");
  await rule("b", "date_day_month_swapped", "", { approvedAt: stamp(5) });
  await rule("c", "other");
  const add = async (ruleId: string, userId: string, isOwner: boolean, outcome: "correction" | "confirmed" | "rejected", day: number, labelSignature: string | null = "sig1") =>
    db().insert(formatRuleContributions).values({ ruleId, receiptId: await receipt(userId), userId, isOwner, outcome, labelSignature, createdAt: stamp(day) });
  await add("a", owner.id, true, "correction", 2);
  await add("a", bob.id, false, "confirmed", 3, "sig2");
  await add("a", bob.id, false, "rejected", 4);
  await add("b", owner.id, true, "correction", 2, null);
  await add("c", owner.id, true, "correction", 2);
  await add("c", bob.id, false, "correction", 3);

  const { results } = await env.DB.prepare(REPORT).all<Record<string, unknown>>();
  expect(results.map((r) => r.rule_id)).toEqual(["a", "b", "c"]);
  expect(results[0]).toMatchObject({ merchant_key: "shop a", kind: "total_wrong_line", evidence: "nett total", approved: 0, disabled: 0,
    teaching_users: 2, owner_only: 0, corrections: 1, confirmed: 1, rejected: 1, label_signatures: 2, first_seen: stamp(2), last_seen: stamp(4) });
  expect(results[1]).toMatchObject({ approved: 1, teaching_users: 1, owner_only: 1, label_signatures: 0 });
  expect(results[2]).toMatchObject({ kind: "other", teaching_users: 2 });
});
