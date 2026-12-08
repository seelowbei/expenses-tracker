import { z } from "zod";
import { FREQUENCIES, type Frequency } from "../lib/recurrence";
import { LedgerDelete, LedgerFields } from "./ledger-write";

// Spec, "Manual and recurring entries". The money and text fields share LedgerFields' limits.
const ruleFields = LedgerFields.pick({ merchant: true, category_id: true, currency: true, total_minor: true, payment_method: true, notes: true });

export const RecurringCreate = ruleFields.extend({
  frequency: z.enum(FREQUENCIES),
  start_date: z.iso.date(),
  end_date: z.iso.date().nullable().optional(),
}).strict().refine((v) => v.end_date == null || v.end_date >= v.start_date, { path: ["end_date"] });
export type RecurringCreate = z.infer<typeof RecurringCreate>;

const editable = ruleFields.pick({ merchant: true, category_id: true, total_minor: true, payment_method: true, notes: true })
  .extend({ end_date: z.iso.date().nullable() }).partial();
export const RecurringPatch = editable.extend(LedgerDelete.shape).strict()
  .refine((v) => Object.keys(editable.shape).some((key) => key in v));
export type RecurringPatch = z.infer<typeof RecurringPatch>;

export interface RecurringRule {
  id: string;
  merchant: string;
  category_id: string;
  category_name: string;
  currency: string;
  total_minor: number;
  payment_method: string | null;
  notes: string | null;
  frequency: Frequency;
  day_of_month: number;
  start_date: string;
  end_date: string | null;
  /** Null once the rule has ended. */
  next_due_date: string | null;
  created_at: string;
  updated_at: string;
}

/** Rules a user may have that have not ended. */
export const MAX_ACTIVE_RULES = 20;
