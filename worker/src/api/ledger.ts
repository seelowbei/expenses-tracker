import { ledgerDetailResponse } from "./ledger-detail";
import { readJsonBody } from "./json-body";
import { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { type LedgerPage } from "../contracts/ledger";
import { readLedger } from "../db/ledger";
import { categoryVisible } from "./ledger-category";
import { ledgerExportResponse } from "./ledger-export";
import { ledgerInsightsResponse } from "./ledger-insights";
import { LedgerDelete, LedgerFields, LedgerPatch } from "../contracts/ledger-write";
import { createManualEntry } from "../db/recurring";
import { deleteLedgerEntry } from "../db/ledger-delete";
import { saveLedgerEntry } from "../db/ledger-write";
import { learnFromReview } from "../db/format-rules";
import { learnReviewStreaks, resetQuietedStreaks } from "../db/review-streaks";
import { accessPolicy } from "../auth/access-policy";
import { log } from "../lib/log";
import { ledgerCursor, parseLedgerQuery } from "./ledger-query";

export const ledgerRoutes = new Hono<AppEnv>();

ledgerRoutes.get("/", async (c) => {
  const q = parseLedgerQuery(c.req.query());
  if (!q) return c.json({ error: "invalid_filters" }, 400);
  const { db, user } = c.var;
  if (q.category && !(await categoryVisible(db, user.id, q.category))) return c.json({ error: "not_found" }, 404);
  const [rows, sums] = await readLedger(db, user.id, q);
  const entries = rows.slice(0, q.limit);
  const totals = sums.map(({ total_text, ...rest }) => ({ ...rest, total_minor: Number(total_text) }));
  if (rows.some((e) => !Number.isSafeInteger(e.total_minor)) || totals.some((t) => !Number.isSafeInteger(t.total_minor))) {
    return c.json({ error: "amount_out_of_range" }, 422);
  }
  const body: LedgerPage = {
    entries, totals,
    nextCursor: rows.length > q.limit ? ledgerCursor(q, entries[entries.length - 1]!) : null,
  };
  return c.json(body);
});

/** An entry with no receipt, typed by hand (spec, "Manual and recurring entries"). No Drive or AI call, no daily slot. */
ledgerRoutes.post("/", async (c) => {
  const read = await readJsonBody(c.req.raw);
  if (!read.ok) return c.json({ error: read.error }, read.status);
  const parsed = LedgerFields.safeParse(read.body);
  if (!parsed.success) return c.json({ error: "invalid_body", fields: [...new Set(parsed.error.issues.map((i) => i.path.join(".")))] }, 400);
  const id = await createManualEntry(c.var.db, c.var.user.id, parsed.data);
  if (!id) return c.json({ error: "not_found" }, 404);
  return ledgerDetailResponse(c, id, 201);
});

// Registered before "/:id" so "export" and "insights" are never read as entry IDs.
ledgerRoutes.get("/export", ledgerExportResponse);
ledgerRoutes.get("/insights", ledgerInsightsResponse);

ledgerRoutes.get("/:id", (c) => ledgerDetailResponse(c, c.req.param("id")));

ledgerRoutes.patch("/:id", async (c) => {
  const read = await readJsonBody(c.req.raw);
  if (!read.ok) return c.json({ error: read.error }, read.status);
  const parsed = LedgerPatch.safeParse(read.body);
  if (!parsed.success) return c.json({ error: "invalid_body", fields: [...new Set(parsed.error.issues.map((i) => i.path.join(".")))] }, 400);
  const user = c.var.user;
  const result = await saveLedgerEntry(c.var.db, user.id, c.req.param("id"), parsed.data, async ({ receipt, saved, firstReview, coreChanged }) => {
    // Best effort: the entry is saved; a lost lesson only means a rule or a streak learns one receipt later.
    const now = new Date();
    if (firstReview) {
      try {
        await learnFromReview(c.var.db, { userId: user.id, isOwner: accessPolicy(c.env, c.var.db).isOwner(user.email), receipt, saved, now });
      } catch (e) {
        log("format_learning_failed", { receiptId: receipt.id, code: e instanceof Error ? e.name : "unknown" });
      }
    }
    try {
      if (firstReview) await learnReviewStreaks(c.var.db, { userId: user.id, receipt, saved, now });
      else if (coreChanged) await resetQuietedStreaks(c.var.db, user.id, receipt, now);
    } catch (e) {
      log("review_streaks_failed", { receiptId: receipt.id, code: e instanceof Error ? e.name : "unknown" });
    }
  });
  if (result === "not_found") return c.json({ error: result }, 404);
  if (result === "entry_changed" || result === "receipt_busy") return c.json({ error: result }, 409);
  if (result === "currency_confirmation_required" || result === "invalid_body") return c.json({ error: result }, 400);
  if (result === "invalid_stored_entry") return c.json({ error: result }, 422);
  return ledgerDetailResponse(c, c.req.param("id"));
});

ledgerRoutes.delete("/:id", async (c) => {
  const read = await readJsonBody(c.req.raw);
  if (!read.ok) return c.json({ error: read.error }, read.status);
  const parsed = LedgerDelete.safeParse(read.body);
  if (!parsed.success) return c.json({ error: "invalid_body", fields: [...new Set(parsed.error.issues.map((i) => i.path.join(".")))] }, 400);
  const result = await deleteLedgerEntry(c.var.db, c.var.user.id, c.req.param("id"), parsed.data.expected_updated_at);
  if (result === "not_found") return c.json({ error: result }, 404);
  if (result === "entry_changed" || result === "receipt_busy") return c.json({ error: result }, 409);
  return c.body(null, 204);
});
