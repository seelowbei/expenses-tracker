import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

it("0004 backfills one upload event per accepted receipt, on its Singapore day, and changes no other row", async () => {
  const d1 = env.MIGRATION_DB;
  const at = env.TEST_MIGRATIONS.findIndex((m) => m.name.startsWith("0004_"));
  expect(at).toBe(4);
  await applyD1Migrations(d1, env.TEST_MIGRATIONS.slice(0, at));

  for (const user of ["a", "b"]) {
    await d1.prepare("INSERT INTO users (id, google_sub, email, created_at) VALUES (?, ?, ?, '2026-11-01T00:00:00.000Z')").bind(user, `sub-${user}`, `${user}@example.com`).run();
  }
  const receipt = (id: string, user: string, status: string, file: string | null, error: string | null, createdAt: string) =>
    d1.prepare("INSERT INTO receipts (id, user_id, drive_file_id, mime_type, size_bytes, sha256, status, error, created_at) VALUES (?, ?, ?, 'image/jpeg', 1, ?, ?, ?, ?)")
      .bind(id, user, file, `sha-${id}`, status, error, createdAt);
  await d1.batch([
    receipt("before-midnight", "a", "done", "f1", null, "2026-11-30T15:59:59.999Z"),
    receipt("at-midnight", "a", "needs_review", "f2", "invalid_output", "2026-11-30T16:00:00.000Z"),
    receipt("new-year", "b", "queued", "f3", "ai_quota", "2026-12-31T16:00:00.000Z"),
    receipt("failed-with-file", "b", "failed", "f4", "ai_error", "2026-11-30T00:00:00.000Z"),
    receipt("missing-no-id", "b", "failed", null, "drive_file_missing", "2026-11-30T00:00:00.000Z"),
    receipt("missing-with-id", "b", "failed", "f5", "drive_file_missing", "2026-11-30T00:00:00.000Z"),
    receipt("upload-failed", "a", "failed", null, "drive_unavailable", "2026-11-30T00:00:00.000Z"),
    receipt("no-error", "a", "failed", null, null, "2026-11-30T00:00:00.000Z"),
    receipt("uploading", "a", "uploading", null, null, "2026-11-30T00:00:00.000Z"),
  ]);
  const snapshot = async () => (await d1.prepare("SELECT * FROM receipts ORDER BY id").all()).results;
  const before = await snapshot();

  await applyD1Migrations(d1, env.TEST_MIGRATIONS);
  await applyD1Migrations(d1, env.TEST_MIGRATIONS); // recorded: never backfills twice

  const { results } = await d1.prepare("SELECT receipt_id, user_id, kind, day, created_at FROM usage_events ORDER BY receipt_id").all();
  const event = (receipt_id: string, user_id: string, day: string, created_at: string) => ({ receipt_id, user_id, kind: "upload", day, created_at });
  expect(results).toEqual([
    event("at-midnight", "a", "2026-12-01", "2026-11-30T16:00:00.000Z"),
    event("before-midnight", "a", "2026-11-30", "2026-11-30T15:59:59.999Z"),
    event("failed-with-file", "b", "2026-11-30", "2026-11-30T00:00:00.000Z"),
    event("missing-no-id", "b", "2026-11-30", "2026-11-30T00:00:00.000Z"),
    event("missing-with-id", "b", "2026-11-30", "2026-11-30T00:00:00.000Z"),
    event("new-year", "b", "2027-01-01", "2026-12-31T16:00:00.000Z"),
  ]);
  expect(await d1.prepare("SELECT count(DISTINCT id) AS n FROM usage_events WHERE length(id) = 32").first("n")).toBe(6);
  // Later migrations add columns; the rows must be unchanged in the columns they had before.
  const columns = Object.keys(before[0]!);
  const after = (await snapshot()).map((row) => Object.fromEntries(columns.map((c) => [c, (row as Record<string, unknown>)[c]])));
  expect(after).toEqual(before);

  // Usage outlives the receipt, but not the account.
  await d1.prepare("DELETE FROM receipts WHERE id = 'at-midnight'").run();
  expect(await d1.prepare("SELECT count(*) AS n FROM usage_events WHERE user_id = 'a' AND receipt_id IS NULL").first("n")).toBe(1);
  await d1.prepare("DELETE FROM users WHERE id = 'a'").run();
  expect(await d1.prepare("SELECT group_concat(DISTINCT user_id) AS ids FROM usage_events").first("ids")).toBe("b");
  const indexes = await d1.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_usage_events%' ORDER BY name").all();
  expect(indexes.results.map((r) => r.name)).toEqual(["idx_usage_events_receipt_kind", "idx_usage_events_user_day"]);
});
