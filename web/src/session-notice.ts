// What to tell the user when a sign-in is refused or a session ends.
import { ApiError } from "./api-error";

const MESSAGES: Record<string, string> = {
  access_denied: "Sign-in was cancelled.",
  drive_scope_missing: "Google Drive access is needed to store receipts. Sign in again and keep the Drive box ticked.",
  no_refresh_token: "Google didn't grant offline access. Remove the app at myaccount.google.com/permissions and sign in again.",
  auth_expired: "The sign-in took too long. Please try again.",
  drive_disconnected: "Google Drive was disconnected. Sign in again to reconnect.",
  signup_full: "The beta is full, so no account was created. Please try again later.",
  account_blocked: "This account can no longer use Expense Tracker.",
  account_deleted: "This account was deleted. Your receipt files are still in your Google Drive.",
  account_recently_deleted: "This account was deleted today. You can sign up again after midnight Singapore time.",
};

export const DELETE_SIGNED_OUT = "You were signed out before your account could be deleted from this tab. If you still want to delete it, sign in again.";

const SESSION_ENDED = "You were signed out. Please sign in again.";

/** Refusals a person may want to ask about: the hosted privacy policy holds the private contact (beta plan, B5.7). */
const CONTACT_NOTICES = new Set([MESSAGES.signup_full, MESSAGES.account_blocked]);
export const needsContact = (notice: string): boolean => CONTACT_NOTICES.has(notice);

const message = (code: string): string | undefined => (Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined);

export const isSignedOut = (error: unknown): error is ApiError => error instanceof ApiError && error.status === 401;

/** For `?error=` on the sign-in redirect. */
export const signInNotice = (code: string): string => message(code) ?? "Sign-in failed. Please try again.";

/** For a 401 from the API; null when there is nothing to explain (not a 401, or simply not signed in). */
export function sessionNotice(error: unknown): string | null {
  if (!isSignedOut(error) || error.code === "unauthenticated") return null;
  return message(error.code) ?? SESSION_ENDED;
}

/** An upload was interrupted, so even a plain 401 is explained. */
export const uploadNotice = (error: ApiError): string => sessionNotice(error) ?? SESSION_ENDED;

/** For the profile request: null when simply not signed in; any other failure, refusals included, is thrown. */
export async function nullIfSignedOut<T>(profile: Promise<T>): Promise<T | null> {
  try {
    return await profile;
  } catch (e) {
    if (isSignedOut(e) && e.code === "unauthenticated") return null;
    throw e;
  }
}
