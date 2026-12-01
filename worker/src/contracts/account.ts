import { z } from "zod";

export const AccountDelete = z.strictObject({ confirm: z.literal("DELETE") });
export type AccountDelete = z.infer<typeof AccountDelete>;

/** `googleRevoked: false`: the account is deleted, but Google did not confirm that the app's access is gone. */
export interface AccountDeleted {
  googleRevoked: boolean;
}
