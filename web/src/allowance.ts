// What to tell the user about the daily slots and the retry cap. Slots reset at midnight in Singapore; the AI
// quota resets separately at 08:00 there, and is never mentioned here.
import type { UploadsDto } from "../../worker/src/contracts/uploads";
import { ApiError } from "./api-error";
import { isServiceBusy } from "./service-busy";

export const isDailyLimit = (error: unknown): boolean => error instanceof ApiError && error.code === "daily_limit_reached";

/** Under a receipt whose retry was refused. */
export function retryMessage(error: unknown): string | null {
  if (!error) return null;
  if (isServiceBusy(error)) return "Not retried: service busy";
  switch (error instanceof ApiError ? error.code : null) {
    case "daily_limit_reached":
      return "No slots left today. Retry after midnight Singapore time.";
    case "retry_limit_reached":
      return "This receipt has used its 3 retries. Upload the file again tomorrow (Singapore time), or enter it by hand.";
    case "reupload_required":
      return "Upload the file again";
    default:
      return "Retry failed";
  }
}

/** The line on the upload card; null for the owner, who has no daily limit. */
export function slotsText({ limit, used }: UploadsDto): string | null {
  if (limit === null) return null;
  if (limit === 0) return "Uploads and retries are turned off for now.";
  return `${Math.max(0, limit - used)} of ${limit} left today (uploads and retries) · resets at midnight Singapore time`;
}

/** Shown beside a file, so kept short; slotsText has the details. */
export const DAILY_LIMIT_REACHED = "Daily limit reached";
export const NOT_SENT = "Not sent: daily limit";

/** Milliseconds until the slots reset, so an open page refreshes then. At least a minute, in case clocks disagree. */
export const msToReset = ({ resetsAt }: UploadsDto, now = Date.now()): number => Math.max(60_000, Date.parse(resetsAt) - now + 1000);
