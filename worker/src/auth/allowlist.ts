// ALLOWED_EMAILS: the Google accounts that may use the app (spec "Security & privacy", "Who can sign in").

/** Fails closed: an unset or empty list allows nobody. */
export function isAllowedEmail(raw: string | undefined, email: string): boolean {
  const wanted = email.trim().toLowerCase();
  return wanted !== "" && (raw ?? "").split(",").some((e) => e.trim().toLowerCase() === wanted);
}
