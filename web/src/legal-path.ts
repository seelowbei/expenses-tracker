/**
 * Where a mistyped link to a static page should go, such as /Privacy: asset paths are case-sensitive, so Cloudflare
 * serves the SPA for it. Null for every other path, and for the exact ones, so it can never redirect to itself.
 */
export function legalPath(pathname: string): string | null {
  const page = /^\/(privacy|terms)(?:\.html)?\/*$/i.exec(pathname)?.[1]?.toLowerCase();
  return page && pathname !== `/${page}` ? `/${page}` : null;
}
