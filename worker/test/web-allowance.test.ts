import { describe, expect, it } from "vitest";
import { isDailyLimit, retryMessage } from "../../web/src/allowance";
import { ApiError } from "../../web/src/api-error";

const limit = new ApiError(429, "daily_limit_reached", { resetsAt: "2026-12-01T16:00:00.000Z" });

describe("retryMessage", () => {
  it.each([
    [limit, "No slots left today. Retry after midnight Singapore time."],
    [new ApiError(409, "retry_limit_reached"), "This receipt has used its 3 retries."],
    [new ApiError(409, "reupload_required"), "Upload the file again"],
    [new ApiError(500, "internal_error"), "Retry failed"],
    [new TypeError("network"), "Retry failed"],
    [null, null],
  ])("%s", (error, text) => expect(retryMessage(error)).toBe(text));
});

it("stops a batch on the daily limit only, not on the retry cap or another 429", () => {
  expect(isDailyLimit(limit)).toBe(true);
  for (const e of [new ApiError(409, "retry_limit_reached"), new ApiError(429, "http_429"), new Error("x")]) expect(isDailyLimit(e)).toBe(false);
});
