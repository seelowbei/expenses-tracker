import type { LegalDto } from "../contracts/legal";

export type LegalBindings = {
  LEGAL_BASE_URL?: string;
};

export function parseLegalConfig(env: LegalBindings): LegalDto | null {
  let base: URL;
  try {
    base = new URL(env.LEGAL_BASE_URL?.trim() ?? "");
  } catch {
    return null;
  }
  if (base.protocol !== "https:" || base.search || base.hash || base.username || base.password) return null;
  const folder = base.href.replace(/\/+$/, "");
  return { privacyUrl: `${folder}/privacy`, termsUrl: `${folder}/terms` };
}
