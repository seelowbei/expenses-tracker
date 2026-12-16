import { z } from "zod";

export const ReceiptMessage = z.object({ receiptId: z.string().min(1), userId: z.string().min(1) });
export type ReceiptMessage = z.infer<typeof ReceiptMessage>;
