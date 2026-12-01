// Who may use the app (spec, "Public beta"). The owner and block checks for every entry point go through here.
import { parseBetaConfig, type BetaBindings } from "../config/beta";

export interface AccessPolicy {
  /** Blocking wins over ownership, so a compromised owner account can be shut out too. */
  isBlocked(email: string): boolean;
  isOwner(email: string): boolean;
  /** Accounts that may exist before this new one is refused; null: never refused (the owner). */
  signupCap(email: string): number | null;
}

export function accessPolicy(env: BetaBindings): AccessPolicy {
  const { isBlocked, isOwner, maxUsers } = parseBetaConfig(env);
  return { isBlocked, isOwner, signupCap: (email) => (isOwner(email) ? null : maxUsers) };
}
