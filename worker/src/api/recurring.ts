import { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { RecurringCreate, RecurringDelete, RecurringPatch } from "../contracts/recurring";
import { createRule, deleteRule, listRules, patchRule } from "../db/recurring";
import { log } from "../lib/log";
import { earliestStart } from "../lib/recurrence";
import { singaporeDay } from "../lib/singapore-day";
import { readJsonBody } from "./json-body";

export const recurringRoutes = new Hono<AppEnv>();

const fields = (issues: { path: PropertyKey[] }[]) => [...new Set(issues.map((i) => i.path.join(".")))];

recurringRoutes.get("/", async (c) => c.json({ rules: await listRules(c.var.db, c.var.user.id) }));

recurringRoutes.post("/", async (c) => {
  const read = await readJsonBody(c.req.raw);
  if (!read.ok) return c.json({ error: read.error }, read.status);
  const parsed = RecurringCreate.safeParse(read.body);
  if (!parsed.success) return c.json({ error: "invalid_body", fields: fields(parsed.error.issues) }, 400);
  const today = singaporeDay(new Date());
  if (parsed.data.start_date < earliestStart(today)) return c.json({ error: "invalid_body", fields: ["start_date"] }, 400);
  const result = await createRule(c.var.db, c.var.user.id, parsed.data, today);
  if ("error" in result) return c.json({ error: result.error }, result.error === "not_found" ? 404 : 409);
  log("recurring_created", { ruleId: result.rule.id, entriesPosted: result.entriesPosted });
  return c.json({ rule: result.rule, entries_posted: result.entriesPosted }, 201);
});

recurringRoutes.patch("/:id", async (c) => {
  const read = await readJsonBody(c.req.raw);
  if (!read.ok) return c.json({ error: read.error }, read.status);
  const parsed = RecurringPatch.safeParse(read.body);
  if (!parsed.success) return c.json({ error: "invalid_body", fields: fields(parsed.error.issues) }, 400);
  const result = await patchRule(c.var.db, c.var.user.id, c.req.param("id"), parsed.data);
  if (result === "not_found") return c.json({ error: result }, 404);
  if (result === "rule_changed" || result === "rule_ended") return c.json({ error: result }, 409);
  if (result === "invalid_end_date") return c.json({ error: "invalid_body", fields: ["end_date"] }, 400);
  return c.json({ rule: result });
});

recurringRoutes.delete("/:id", async (c) => {
  const read = await readJsonBody(c.req.raw);
  if (!read.ok) return c.json({ error: read.error }, read.status);
  const parsed = RecurringDelete.safeParse(read.body);
  if (!parsed.success) return c.json({ error: "invalid_body", fields: fields(parsed.error.issues) }, 400);
  const result = await deleteRule(c.var.db, c.var.user.id, c.req.param("id"), parsed.data.expected_updated_at);
  if (result === "not_found") return c.json({ error: result }, 404);
  if (result === "rule_changed") return c.json({ error: result }, 409);
  return c.body(null, 204);
});
