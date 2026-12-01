// What to tell the user about the daily slots and the retry cap. Slots reset at midnight in Singapore; the AI
// quota resets separately at 08:00 there, and is never mentioned here.
import { ApiError } from "./api-error";

export const isDailyLimit = (error: unknown): boolean => error instanceof ApiError && error.code === "daily_limit_reached";

/** Under a receipt whose retry was refused. */
export function retryMessage(error: unknown): string | null {
  if (!error) return null;
  switch (error instanceof ApiError ? error.code : null) {
    case "daily_limit_reached":
      return "No slots left today. Retry after midnight Singapore time.";
    case "retry_limit_reached":
      return "This receipt has used its 3 retries.";
    case "reupload_required":
      return "Upload the file again";
    default:
      return "Retry failed";
  }
}
