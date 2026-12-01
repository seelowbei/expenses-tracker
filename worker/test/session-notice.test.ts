import { describe, expect, it } from "vitest";
import { ApiError } from "../../web/src/api-error";
import { clearSession, createAppQueryClient, NOTICE_KEY } from "../../web/src/query-client";
import { isSignedOut, nullIfSignedOut, sessionNotice, signInNotice, uploadNotice } from "../../web/src/session-notice";

const BLOCKED = new ApiError(401, "account_blocked");
const PLAIN = new ApiError(401, "unauthenticated");
describe("messages", () => {
  it("explains a full beta and a blocked account after sign-in", () => {
    expect(signInNotice("signup_full")).toMatch(/beta is full/);
    expect(signInNotice("account_blocked")).toMatch(/can no longer use/);
    for (const code of ["nonsense", "constructor", "__proto__", "<b>x</b>"]) expect(signInNotice(code)).toBe("Sign-in failed. Please try again.");
  });

  it("is silent only for an ordinary unauthenticated 401", () => {
    expect(sessionNotice(PLAIN)).toBeNull();
    expect(sessionNotice(BLOCKED)).toBe(signInNotice("account_blocked"));
    expect(sessionNotice(new ApiError(401, "drive_disconnected"))).toBe(signInNotice("drive_disconnected"));
    for (const code of ["http_401", "toString"]) expect(sessionNotice(new ApiError(401, code))).toMatch(/signed out/);
  });

  it("explains a deleted account in its own words, not as a sign-out", () => {
    expect(sessionNotice(new ApiError(401, "account_deleted"))).toMatch(/was deleted/);
    expect(uploadNotice(new ApiError(401, "account_deleted"))).not.toMatch(/signed out/);
    expect(signInNotice("account_recently_deleted")).toMatch(/deleted today.*midnight Singapore time/);
  });

  it("says nothing for errors that are not a 401", () => {
    for (const e of [new ApiError(403, "account_blocked"), new ApiError(500, "internal_error"), new Error("x"), undefined]) {
      expect(sessionNotice(e)).toBeNull();
      expect(isSignedOut(e)).toBe(false);
    }
  });

  it("explains every 401 that interrupts an upload", () => {
    expect(uploadNotice(BLOCKED)).toBe(signInNotice("account_blocked"));
    expect(uploadNotice(PLAIN)).toMatch(/signed out/);
  });
});

describe("nullIfSignedOut (the profile request)", () => {
  it("is null when simply not signed in, and throws any other failure", async () => {
    expect(await nullIfSignedOut(Promise.resolve({ email: "alice@example.com" }))).toEqual({ email: "alice@example.com" });
    expect(await nullIfSignedOut(Promise.reject(PLAIN))).toBeNull();
    for (const e of [BLOCKED, new ApiError(401, "http_401"), new ApiError(500, "unauthenticated"), new Error("network")]) {
      await expect(nullIfSignedOut(Promise.reject(e))).rejects.toBe(e);
    }
  });
});

describe("session end", () => {
  const signedIn = () => {
    const client = createAppQueryClient();
    client.setQueryData(["me"], { email: "alice@example.com" });
    client.setQueryData(["ledger", "alice@example.com"], { entries: ["private"] });
    return client;
  };
  type Client = ReturnType<typeof signedIn>;
  const expectCleared = (client: Client) => {
    expect(client.getQueryData(["me"])).toBeNull();
    expect(client.getQueryData(["ledger", "alice@example.com"])).toBeUndefined();
  };

  const fetchMe = (client: Client, e: Error) =>
    client.fetchQuery({ queryKey: ["me"], queryFn: () => nullIfSignedOut(Promise.reject(e)) }).catch(() => undefined);

  it.each([["on page load", createAppQueryClient], ["on a later refetch", signedIn]])(
    "shows the profile request's refusal %s and settles as signed out, not as a server error", async (_, start) => {
      const client = start();
      await fetchMe(client, BLOCKED);
      expectCleared(client);
      expect(client.getQueryCache().find({ queryKey: ["me"] })?.state).toMatchObject({ status: "success", data: null, error: null });
      expect(client.getQueryData(NOTICE_KEY)).toBe(sessionNotice(BLOCKED));
      client.clear();
    });

  it("leaves an ordinary signed-out page load silent", async () => {
    const client = createAppQueryClient();
    await fetchMe(client, PLAIN);
    expect(client.getQueryData(["me"])).toBeNull();
    expect(client.getQueryData(NOTICE_KEY)).toBeUndefined();
    client.clear();
  });

  it.each([["account_blocked", BLOCKED], ["unauthenticated", PLAIN]])("clears cached data on a query's or a mutation's 401 %s", async (_, e) => {
    const fail = () => Promise.reject(e);
    const runs = [
      (client: Client) => client.fetchQuery({ queryKey: ["receipts", "alice@example.com"], queryFn: fail }),
      (client: Client) => client.getMutationCache().build(client, { mutationFn: fail }).execute(undefined),
    ];
    for (const run of runs) {
      const client = signedIn();
      await expect(run(client)).rejects.toBe(e);
      expectCleared(client);
      expect(client.getQueryData(NOTICE_KEY) ?? null).toBe(sessionNotice(e));
      client.clear();
    }
  });

  it("keeps the reason when later requests only see a missing session", () => {
    const client = signedIn();
    clearSession(client, BLOCKED);
    clearSession(client, PLAIN);
    clearSession(client);
    expectCleared(client);
    expect(client.getQueryData(NOTICE_KEY)).toBe(sessionNotice(BLOCKED));
    client.clear();
  });

  it("keeps data on errors that do not end the session", async () => {
    const client = signedIn();
    await expect(client.fetchQuery({ queryKey: ["receipts", "alice@example.com"], queryFn: () => Promise.reject(new ApiError(503, "drive_unavailable")) })).rejects.toThrow();
    expect(client.getQueryData(["ledger", "alice@example.com"])).toBeDefined();
    expect(client.getQueryData(NOTICE_KEY)).toBeUndefined();
    client.clear();
  });
});
