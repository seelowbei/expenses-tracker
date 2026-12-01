import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteAccount, exportLedgerCsv, getMe, getReceiptFile, logout, uploadReceipt } from "../../web/src/api";
import { ApiError } from "../../web/src/api-error";
import { retryMessage } from "../../web/src/allowance";
import { runDeletion } from "../../web/src/account/deletion";
import { createAppQueryClient } from "../../web/src/query-client";
import { isBusyResponse, isServiceBusy, serviceBusy } from "../../web/src/service-busy";
import { makeApp } from "./helpers";

const HTML_1027 = '<html><h1><span class="cf-error-type">Error</span>\n<span class="cf-error-code">1027</span></h1><p>temporarily rate limited</p></html>';
const HTML_1015 = HTML_1027.replace("1027", "1015");
const answer = (body: string | null, status: number) => vi.fn(async () => new Response(body, { status }));
const online = (...fetches: Array<() => Promise<Response>>) => vi.stubGlobal("fetch", vi.fn(() => {
  const next = fetches.shift();
  if (!next) throw new Error("unexpected request");
  return next();
}));

afterEach(() => {
  vi.unstubAllGlobals();
  serviceBusy.cleared(serviceBusy.period());
});

describe("isBusyResponse", () => {
  const busy = (status: number, text: string) => {
    let body = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return isBusyResponse(status, text, body);
  };
  it.each([
    [429, ""], [429, "Too Many Requests"], [429, HTML_1027], [429, "error code: 1027"], [503, "error code: 1027"],
    [429, '{"error_code":1027,"status":429}'], [429, "<html>Error 429</html>"],
  ])("recognises the daily request limit: %i %s", (status, text) => expect(busy(status, text)).toBe(true));

  it.each([
    [500, ""], [502, "Bad gateway"], [503, "error code: 1102"], [500, "error code: 1101"], [429, HTML_1015], [429, "error code: 1015"],
    [429, '{"error_code":1015,"status":429}'], [429, '{"error":"daily_limit_reached"}'], [500, '{"error":"internal_error"}'],
    [503, '{"error":"drive_unavailable"}'], [403, "error code: 1020"], [404, "Order 1027 not found"], [502, "Ray 1027"],
  ])("leaves other errors alone: %i %s", (status, text) => expect(busy(status, text)).toBe(false));

  it("never takes the Worker's own answers for it", async () => {
    for (const path of ["/api/me", "/api/nothing"]) {
      const res = await makeApp().request(path);
      const text = await res.text();
      expect(isBusyResponse(429, text, JSON.parse(text))).toBe(false);
    }
  });
});

describe("requests", () => {
  it.each([
    ["profile", () => getMe()], ["upload", () => uploadReceipt(new File(["x"], "a.jpg"))], ["preview", () => getReceiptFile("r1")],
    ["export", () => exportLedgerCsv({ from: "2026-11-01", to: "2026-11-30" })], ["sign-out", () => logout()], ["deletion", () => deleteAccount()],
  ])("%s shows the banner and fails as busy", async (_name, call) => {
    online(answer(HTML_1027, 429));
    const error = await call().then(() => null, (e: unknown) => e);
    expect(isServiceBusy(error)).toBe(true);
    expect(serviceBusy.get()).toBe(true);
  });

  it("clears the banner on success, or on the Worker's own refusal", async () => {
    for (const [body, status] of [['{"receipts":[]}', 200], [null, 204], ['{"error":"unauthenticated"}', 401]] as const) {
      online(answer("", 429), answer(body, status));
      await expect(getMe()).rejects.toThrow();
      expect(serviceBusy.get()).toBe(true);
      await getMe();
      expect(serviceBusy.get()).toBe(false);
    }
  });

  it("is not raised or cleared by other failures", async () => {
    const others = [answer("Bad gateway", 502), answer(HTML_1015, 429), async () => { throw new TypeError("offline"); }];
    online(...others, answer("", 429), ...others);
    for (let i = 0; i < 3; i++) await expect(getMe()).rejects.toThrow();
    expect(serviceBusy.get()).toBe(false);
    for (let i = 0; i < 4; i++) await expect(getMe()).rejects.toThrow();
    expect(serviceBusy.get()).toBe(true);
  });

  it("is not cleared by a request sent before the limit was reached", async () => {
    let release!: (res: Response) => void;
    online(() => new Promise((resolve) => { release = resolve; }), answer("", 429));
    const early = getMe();
    await expect(getMe()).rejects.toThrow();
    release(new Response("{}"));
    await early;
    expect(serviceBusy.get()).toBe(true);
  });

  it("keeps the account's data: nobody is signed out", async () => {
    online(answer(HTML_1027, 429));
    const client = createAppQueryClient();
    client.setQueryData(["me"], { email: "alice@example.com" });
    await client.fetchQuery({ queryKey: ["receipts"], queryFn: getMe }).catch(() => undefined);
    expect(client.getQueryData(["me"])).toEqual({ email: "alice@example.com" });
  });

  it("says a retry was not made", () => expect(retryMessage(new ApiError(429, "service_busy"))).toBe("Not retried: service busy"));
});

describe("account deletion", () => {
  const me = answer('{"email":"alice@example.com"}', 200);
  const run = () => runDeletion("alice@example.com", { getMe, deleteAccount });

  it("sends nothing when the first check is refused", async () => {
    online(answer("", 429));
    expect(await run()).toMatchObject({ kind: "failed", message: expect.stringMatching(/not deleted/) });
  });

  it("is not deleted when the request itself is refused", async () => {
    online(me, answer(HTML_1027, 429));
    expect(await run()).toMatchObject({ kind: "failed", message: expect.stringMatching(/not deleted/) });
  });

  it("never guesses when the answer is lost and the check is refused", async () => {
    online(me, async () => { throw new TypeError("lost"); }, answer(HTML_1027, 429));
    expect(await run()).toMatchObject({ kind: "failed", message: expect.stringMatching(/couldn't confirm/) });
  });
});
