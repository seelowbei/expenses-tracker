// Public beta settings (spec, "Public beta"). Pure parsing: a missing or malformed value restricts the app.

export type BetaBindings = {
  OWNER_EMAIL?: string;
  BLOCKED_EMAILS?: string;
  MAX_USERS?: string;
  DAILY_UPLOAD_LIMIT?: string;
};

export type BetaConfig = {
  isOwner(email: string): boolean;
  isBlocked(email: string): boolean;
  /** 0: no new accounts. */
  maxUsers: number;
  /** 0: no uploads except the owner's. */
  dailyUploadLimit: number;
};

// One whole address: a list, display name or stray text must not make anyone the owner.
const SINGLE_ADDRESS = /^[^\s@,;:<>()"]+@[^\s@,;:<>()"]+$/;

// ASCII-only lowercasing: toLowerCase() also folds some non-ASCII letters into ASCII (the Kelvin sign
// becomes "k"), which would let a different address match. Stored addresses use this too, so a check never
// sees an address that was folded differently.
export function normalizeEmail(email: string): string {
  return email.trim().replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

function parseLimit(value: string | undefined): number {
  if (value === undefined || !/^[0-9]+$/.test(value)) return 0;
  const limit = Number(value);
  return Number.isSafeInteger(limit) ? limit : 0;
}

export function parseBetaConfig(env: BetaBindings): BetaConfig {
  const owner = normalizeEmail(env.OWNER_EMAIL ?? "");
  const hasOwner = SINGLE_ADDRESS.test(owner);
  const blocked = new Set((env.BLOCKED_EMAILS ?? "").split(",").map(normalizeEmail).filter(Boolean));
  return {
    isOwner: (email) => hasOwner && normalizeEmail(email) === owner,
    isBlocked: (email) => blocked.has(normalizeEmail(email)),
    maxUsers: parseLimit(env.MAX_USERS),
    dailyUploadLimit: parseLimit(env.DAILY_UPLOAD_LIMIT),
  };
}
