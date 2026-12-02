/**
 * Where a mistyped link to the privacy policy or terms should go, such as /Privacy: only the exact paths run the
 * Worker, which redirects them to the hosted documents, so Cloudflare serves the SPA for this one. Null for every other
 * path, and for the exact ones, so it can never redirect to itself.
 */
export function legalPath(pathname: string): string | null {
  const page = /^\/(privacy|terms)(?:\.html)?\/*$/i.exec(pathname)?.[1]?.toLowerCase();
  return page && pathname !== `/${page}` ? `/${page}` : null;
}
