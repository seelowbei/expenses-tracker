// What a Delete account attempt came to. Deletion cannot be undone, so nothing here ever guesses.
import type { AccountDeleted } from "../../../worker/src/contracts/account";
import type { ApiError } from "../api-error";
import { isSignedOut } from "../session-notice";

export const PERMISSIONS_URL = "https://myaccount.google.com/permissions";
export const CONFIRM_WORD = "DELETE";

export type DeletionResult =
  /** `googleRevoked` null: another tab's request deleted it, so only that one knows. */
  | { kind: "deleted"; googleRevoked: boolean | null }
  /** No answer arrived, and the session is gone: probably deleted. */
  | { kind: "unconfirmed" }
  /** The session had already ended, so this request deleted nothing. */
  | { kind: "signed_out"; error: ApiError | null }
  | { kind: "failed"; message: string };

interface Calls {
  getMe: () => Promise<{ email: string } | null>;
  deleteAccount: () => Promise<AccountDeleted>;
}

const OTHER_ACCOUNT = "A different account is signed in now, so nothing was deleted. Reload the page.";
const NOT_DELETED = "Your account was not deleted. Please try again.";
const NOT_COMPLETED = "The deletion didn't go through. Please try again.";
const UNKNOWN = "We couldn't confirm whether your account was deleted. Check your connection and try again.";

export async function runDeletion(email: string, { getMe, deleteAccount }: Calls): Promise<DeletionResult> {
  // Another tab may have signed in as someone else since the dialog opened: the cookie is shared, and the request
  // below would delete that account.
  try {
    const me = await getMe();
    if (!me) return { kind: "signed_out", error: null };
    if (me.email !== email) return { kind: "failed", message: OTHER_ACCOUNT };
  } catch (e) {
    return isSignedOut(e) ? { kind: "signed_out", error: e } : { kind: "failed", message: NOT_DELETED };
  }

  try {
    const { googleRevoked } = await deleteAccount();
    return { kind: "deleted", googleRevoked: googleRevoked === true };
  } catch (e) {
    if (isSignedOut(e)) return e.code === "account_deleted" ? { kind: "deleted", googleRevoked: null } : { kind: "signed_out", error: e };
    if (isRefusal(e)) return { kind: "failed", message: NOT_DELETED };
  }

  // A server error or a lost connection: the deletion may still have gone through.
  try {
    const me = await getMe();
    if (!me) return { kind: "unconfirmed" };
    return { kind: "failed", message: me.email === email ? NOT_COMPLETED : OTHER_ACCOUNT };
  } catch (e) {
    return isSignedOut(e) ? { kind: "signed_out", error: e } : { kind: "failed", message: UNKNOWN };
  }
}

const isRefusal = (e: unknown): boolean => e instanceof Error && "status" in e && typeof e.status === "number" && e.status >= 400 && e.status < 500;
