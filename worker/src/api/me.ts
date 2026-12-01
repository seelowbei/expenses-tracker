import { Hono } from "hono";
import type { AppEnv } from "../app-env";
import { accessPolicy } from "../auth/access-policy";
import type { UploadsDto } from "../contracts/uploads";
import { countUsedSlots } from "../db/allowance";
import { folderLink } from "../drive/client";
import { nextSingaporeMidnight } from "../lib/singapore-day";

export const meRoutes = new Hono<AppEnv>();

meRoutes.get("/", async (c) => {
  const u = c.var.user;
  const now = new Date();
  const uploads: UploadsDto = {
    limit: accessPolicy(c.env).dailyLimit(u.email),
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
