import { describe, expect, it } from "vitest";
import { isDailyLimit, msToReset, retryMessage, slotsText } from "../../web/src/allowance";
import { ApiError } from "../../web/src/api-error";

const limit = new ApiError(429, "daily_limit_reached", { resetsAt: "2026-12-01T16:00:00.000Z" });

describe("retryMessage", () => {
  it.each([
    [limit, "No slots left today. Retry after midnight Singapore time."],
    [new ApiError(409, "retry_limit_reached"), "This receipt has used its 3 retries. Upload the file again tomorrow (Singapore time), or enter it by hand."],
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

describe("slots line", () => {
  const uploads = (limit: number | null, used: number) => ({ limit, used, resetsAt: "2026-12-01T16:00:00.000Z" });
  it.each([
    [5, 2, "3 of 5 left today (uploads and retries) · resets at midnight Singapore time"],
    [5, 5, "0 of 5 left today (uploads and retries) · resets at midnight Singapore time"],
    [5, 6, "0 of 5 left today (uploads and retries) · resets at midnight Singapore time"],
    [0, 0, "Uploads and retries are turned off for now."],
    [null, 9, null],
  ])("limit %s, used %s", (max, used, text) => expect(slotsText(uploads(max, used))).toBe(text));

  it("refreshes just after the reset, and not in a loop when the clock is ahead", () => {
    const reset = Date.parse("2026-12-01T16:00:00.000Z");
    expect(msToReset(uploads(5, 0), reset - 3_600_000)).toBe(3_601_000);
    expect(msToReset(uploads(5, 0), reset + 3_600_000)).toBe(60_000);
  });
});
