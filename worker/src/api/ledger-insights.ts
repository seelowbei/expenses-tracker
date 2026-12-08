import type { Context } from "hono";
import type { AppEnv } from "../app-env";
import type { LedgerInsights } from "../contracts/ledger";
import { readLedgerInsights } from "../db/ledger";
import { categoryVisible } from "./ledger-category";
import { parseLedgerQuery } from "./ledger-query";

/**
 * Range aggregates for the ledger insights. The browser also asks for the previous period, and a rolling
 * window of up to 366 days can touch 13 calendar months, so this route allows one more month than the list.
 */
export async function ledgerInsightsResponse(c: Context<AppEnv>) {
  const input = c.req.query();
  if ("cursor" in input || "limit" in input) return c.json({ error: "invalid_filters" }, 400);
  const q = parseLedgerQuery(input, undefined, 12);
  if (!q) return c.json({ error: "invalid_filters" }, 400);
  const { db, user } = c.var;
  if (q.category && !(await categoryVisible(db, user.id, q.category))) return c.json({ error: "not_found" }, 404);
  const [days, methods] = await readLedgerInsights(db, user.id, q);
  const body: LedgerInsights = {
    daily: days.map(({ total_text, ...rest }) => ({ ...rest, total_minor: Number(total_text) })),
    payment_methods: methods.map(({ total_text, ...rest }) => ({ ...rest, total_minor: Number(total_text) })),
  };
  if ([...body.daily, ...body.payment_methods].some((r) => !Number.isSafeInteger(r.total_minor))) {
    return c.json({ error: "amount_out_of_range" }, 422);
  }
  return c.json(body);
}
