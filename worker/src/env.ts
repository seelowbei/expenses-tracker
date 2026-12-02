import type { BetaBindings } from "./config/beta";
import type { LegalBindings } from "./config/legal";
import type { ReceiptMessage } from "./pipeline/message";

// Generated `Env` (worker-configuration.d.ts) marks AI/RECEIPT_QUEUE optional because the
// staging/production wrangler env blocks only declare DB. Deployed Workers always get them from Pulumi.
// DRIVE_FOLDER_NAME, the beta settings and the legal settings are omitted so they are optional plain strings: the generated types
// are the local literals, or required strings for the .dev.vars keys.
export type Bindings = Omit<Env, "DRIVE_FOLDER_NAME" | keyof BetaBindings | keyof LegalBindings> & BetaBindings & LegalBindings & {
  AI: Ai;
  RECEIPT_QUEUE: Queue<ReceiptMessage>;
  APP_ORIGIN: string;
  DEFAULT_CURRENCY: string;
  /** Name for newly created Drive folders, so each environment's folder is distinguishable. Defaults to FOLDER_NAME. */
  DRIVE_FOLDER_NAME?: string;
  /** "true" only in local wrangler vars. Never set by infrastructure/services. */
  DEV_ROUTES?: string;
};
