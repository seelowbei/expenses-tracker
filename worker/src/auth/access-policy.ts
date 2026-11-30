// Who may use the app (spec, "Public beta"). The owner and block checks for every entry point go through here.
import { parseBetaConfig, type BetaBindings } from "../config/beta";

export interface AccessPolicy {
  /** Blocking wins over ownership, so a compromised owner account can be shut out too. */
  isBlocked(email: string): boolean;
  isOwner(email: string): boolean;
}

export function accessPolicy(env: BetaBindings): AccessPolicy {
  const { isBlocked, isOwner } = parseBetaConfig(env);
  return { isBlocked, isOwner };
}
