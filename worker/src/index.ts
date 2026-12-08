import { Hono } from "hono";
import { aiClient } from "./agent/extract";
import { meRoutes } from "./api/me";
import { categoryRoutes } from "./api/categories";
import { ledgerRoutes } from "./api/ledger";
import { receiptRoutes } from "./api/receipts";
import { recurringRoutes } from "./api/recurring";
import type { AppDeps, AppEnv } from "./app-env";
import { accessPolicy } from "./auth/access-policy";
import { checkOrigin, requireUser } from "./auth/middleware";
import { parseLegalConfig } from "./config/legal";
import { authRoutes } from "./auth/routes";
import { getDb } from "./db/client";
import { devRoutes } from "./dev/routes";
import { securityHeaders } from "./lib/security-headers";
import type { Bindings } from "./env";
import type { ReceiptMessage } from "./pipeline/message";
import { runDailyCron } from "./pipeline/cron";
import { handleQueue } from "./pipeline/queue";

const defaultDeps: AppDeps = { fetch: (input, init) => fetch(input, init) };

/** Tests pass fake deps (Google fetch); production uses the global fetch. */
export function createApp(deps: AppDeps = defaultDeps) {
  const app = new Hono<AppEnv>();

  app.use("*", securityHeaders);
  app.use("*", async (c, next) => {
    c.set("deps", deps);
    c.set("db", getDb(c.env.DB));
    await next();
  });

  app.get("/api/health", (c) => c.json({ ok: true }));
  // Public: the links on every page, the sign-in page included.
  app.get("/api/legal", (c) => {
    const legal = parseLegalConfig(c.env);
    c.header("Cache-Control", "public, max-age=300");
    return legal ? c.json(legal) : c.json({ error: "legal_unavailable" }, 503);
  });
  // The documents moved to the operator's site; old links (Google's consent screen, bookmarks) still work.
  for (const page of ["privacy", "terms"] as const) {
    app.get(`/${page}`, (c) => {
      const legal = parseLegalConfig(c.env);
      return legal ? c.redirect(page === "privacy" ? legal.privacyUrl : legal.termsUrl, 302) : c.text("Not found", 404);
    });
  }
  app.route("/api/dev", devRoutes);
  app.route("/auth", authRoutes);

  // Everything else under /api needs a session; state-changing routes also need our Origin.
  app.use("/api/*", checkOrigin, requireUser);
  app.route("/api/me", meRoutes);
  app.route("/api/categories", categoryRoutes);
  app.route("/api/ledger", ledgerRoutes);
  app.route("/api/receipts", receiptRoutes);
  app.route("/api/recurring", recurringRoutes);
  app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));

  app.onError((err, c) => {
    console.log(JSON.stringify({ event: "unhandled_error", name: err.name }));
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}

export const app = createApp();

export default {
  fetch: app.fetch,

  async queue(batch: MessageBatch<ReceiptMessage>, env: Bindings): Promise<void> {
    await handleQueue(batch, env, { app: defaultDeps, ai: aiClient(env.AI) });
  },

  async scheduled(_controller: ScheduledController, env: Bindings): Promise<void> {
    const db = getDb(env.DB);
    await runDailyCron(db, env.RECEIPT_QUEUE, accessPolicy(env, db));
  },
} satisfies ExportedHandler<Bindings, ReceiptMessage>;
