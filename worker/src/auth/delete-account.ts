// DELETE /api/me (spec, "Account deletion"). The D1 deletion is what counts: nothing after it can undo it.
import type { AppDeps } from "../app-env";
import type { Db } from "../db/client";
import { deleteAccount } from "../db/deleted-accounts";
import type { User } from "../db/schema";
import { clearAccessToken } from "../drive/access";
import type { Bindings } from "../env";
import { log } from "../lib/log";
import { decryptToken, deletedAccountHash } from "./crypto";
import { revokeToken } from "./google";

async function readToken(env: Bindings, stored: string | null): Promise<string | null> {
  if (!stored) return null;
  try {
    return await decryptToken(env.TOKEN_ENC_KEY, stored);
  } catch {
    // Any reason, a bad TOKEN_ENC_KEY included: an unreadable token must not keep someone from deleting their data.
    log("refresh_token_unreadable", { code: "account_deletion" });
    return null;
  }
}

/** Null when another request had already deleted the account. That one revokes; this one must not. */
export async function deleteUserAccount(env: Bindings, deps: AppDeps, db: Db, user: User, now = new Date()): Promise<{ googleRevoked: boolean } | null> {
  let token = await readToken(env, user.refreshTokenEnc);
  const deleted = await deleteAccount(db, user.id, await deletedAccountHash(env.SESSION_SECRET, user.googleSub), now);
  clearAccessToken(user.id);
  if (!deleted) return null;
  // A sign-in stored a newer token after the session check read the user.
  if (deleted.refreshTokenEnc !== user.refreshTokenEnc) token = await readToken(env, deleted.refreshTokenEnc) ?? token;
  const googleRevoked = token !== null && (await revokeToken(deps, token));
  log("account_deleted", { googleRevoked });
  return { googleRevoked };
}
