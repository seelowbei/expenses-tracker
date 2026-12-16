import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach } from "vitest";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      MIGRATION_DB: D1Database;
    }
  }
}

// Idempotent: applyD1Migrations skips migrations already recorded in d1_migrations.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// Blocks match addresses, which tests reuse freely: a block must never outlive the test that added it.
// Format rules are shared by all users, so one test's rules would meet another's (contributions cascade).
afterEach(async () => {
  await env.DB.exec("DELETE FROM blocked_emails");
  await env.DB.exec("DELETE FROM format_rules");
  await env.DB.exec("DELETE FROM review_reason_streaks");
});
