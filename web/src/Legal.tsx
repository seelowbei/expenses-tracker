// The privacy policy and terms, hosted on the operator's site (spec, "Privacy and terms"). Signing in agrees to them.
import { useQuery } from "@tanstack/react-query";
import { getLegal } from "./api";

export const useLegal = () => useQuery({ queryKey: ["legal"], queryFn: ({ signal }) => getLegal(signal), staleTime: Infinity });

/** Footer for signed-in pages. A new tab keeps an upload or edit in progress. */
export function LegalLinks() {
  const legal = useLegal();
  if (!legal.data) return null;
  const target = { target: "_blank" };
  return (
    <footer className="mx-auto flex w-full max-w-6xl flex-wrap justify-center gap-x-5 px-4 pb-4 text-sm">
      <a href={legal.data.privacyUrl} className="link inline-flex min-h-11 items-center" rel="noreferrer" {...target}>Privacy</a>
      <a href={legal.data.termsUrl} className="link inline-flex min-h-11 items-center" rel="noreferrer" {...target}>Terms</a>
    </footer>
  );
}

/** Under the sign-in button. Falls back to the app's own paths, which redirect to the hosted documents. */
export function SignInNotice() {
  const legal = useLegal();
  const terms = legal.data?.termsUrl ?? "/terms";
  const privacy = legal.data?.privacyUrl ?? "/privacy";
  return (
    <p className="muted max-w-md text-center text-xs">
      By signing in, you confirm that you are 18 or over and agree to the{" "}
      <a href={terms} className="link" target="_blank" rel="noreferrer">Terms of use</a> and the{" "}
      <a href={privacy} className="link" target="_blank" rel="noreferrer">Privacy policy</a>, including your data being stored and
      processed outside Singapore by Google and Cloudflare.
    </p>
  );
}

/** After a refusal (blocked, beta full): the privacy policy has the private contact. */
export function ContactLink() {
  const legal = useLegal();
  const privacy = legal.data?.privacyUrl ?? "/privacy";
  return (
    <>
      {" "}Questions? The contact address is in the{" "}
      <a href={privacy} className="link" target="_blank" rel="noreferrer">Privacy policy</a>.
    </>
  );
}
