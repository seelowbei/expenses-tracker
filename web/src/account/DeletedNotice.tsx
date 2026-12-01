import { useEffect, useRef } from "react";
import { PERMISSIONS_URL, type DeletionResult } from "./deletion";

export function DeletedNotice({ result }: { result: Extract<DeletionResult, { kind: "deleted" | "unconfirmed" }> }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const deleted = result.kind === "deleted";
  const revoked = deleted && result.googleRevoked;
  return <section aria-labelledby="deleted-heading" className="card mb-5 space-y-2 text-sm">
    <h2 ref={heading} id="deleted-heading" tabIndex={-1} className="font-semibold focus:outline-none">{deleted ? "Your account was deleted" : "Your account was probably deleted"}</h2>
    {deleted ? <p>Your ledger and account data are gone. Your receipt files are still in your Google Drive.</p>
      : <p>You're signed out, but the connection was lost before the deletion was confirmed. To check, sign in before midnight Singapore time: if it went through, you'll be told that the account was deleted today.</p>}
    {revoked ? <p>The app no longer has access to your Google account.</p> : <p>
      {deleted && result.googleRevoked === false ? "Google didn't confirm that the app's access was removed." : "We can't tell whether the app's access to your Google account was removed."}{" "}
      <a href={PERMISSIONS_URL} target="_blank" rel="noreferrer" className="link">Check it in your Google account</a> and remove it there if it's still listed.
    </p>}
    {deleted && <p className="muted">You can sign up again after midnight Singapore time, if the beta has a place free.</p>}
  </section>;
}
