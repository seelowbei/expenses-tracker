import { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { AccountDelete, type AccountDeleted } from "../contracts/account";
import { accessPolicy } from "../auth/access-policy";
import type { UploadsDto } from "../contracts/uploads";
import { deleteUserAccount } from "../auth/delete-account";
import { clearSessionCookie } from "../auth/session";
import { countUsedSlots } from "../db/allowance";
import { folderLink } from "../drive/client";
import { nextSingaporeMidnight } from "../lib/singapore-day";
import { readJsonBody } from "./json-body";

export const meRoutes = new Hono<AppEnv>();

meRoutes.get("/", async (c) => {
  const u = c.var.user;
  const now = new Date();
  const uploads: UploadsDto = {
    limit: accessPolicy(c.env, c.var.db).dailyLimit(u.email),
    used: await countUsedSlots(c.var.db, u.id, now),
    resetsAt: nextSingaporeMidnight(now),
  };
  return c.json({
    name: u.name,
    email: u.email,
    defaultCurrency: u.defaultCurrency,
    driveStatus: u.driveStatus,
    driveFolderLink: u.driveFolderId ? folderLink(u.driveFolderId) : null,
    uploads,
  });
});

meRoutes.delete("/", async (c) => {
  const read = await readJsonBody(c.req.raw);
  if (!read.ok) return c.json({ error: read.error }, read.status);
  if (!AccountDelete.safeParse(read.body).success) return c.json({ error: "invalid_body" }, 400);
  const result: AccountDeleted | null = await deleteUserAccount(c.env, c.var.deps, c.var.db, c.var.user);
  clearSessionCookie(c);
  return result ? c.json(result) : c.json({ error: "account_deleted" }, 401);
});
