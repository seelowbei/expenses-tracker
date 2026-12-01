import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../web/src/api-error";
import { runDeletion } from "../../web/src/account/deletion";
import { exportErrorMessage } from "../../web/src/ledger/export-error";
import { clearDeletedAccount, clearSession, createAppQueryClient, NOTICE_KEY } from "../../web/src/query-client";

const EMAIL = "alice@example.com";
const me = { email: EMAIL };
type Step = { email: string } | null | Error;

/** `profiles`: what each profile request answers, in order. */
async function run(profiles: Step[], answer: { googleRevoked: boolean } | Error) {
  const getMe = vi.fn(async () => {
    const next = profiles.shift();
    if (next === undefined) throw new Error("unexpected profile request");
    if (next instanceof Error) throw next;
    return next;
  });
  const remove = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { result: await runDeletion(EMAIL, { getMe, deleteAccount: remove }), sent: remove.mock.calls.length };
}

describe("runDeletion", () => {
  it.each([true, false])("passes on whether Google access was revoked (%s)", async (googleRevoked) => {
    expect(await run([me], { googleRevoked })).toEqual({ result: { kind: "deleted", googleRevoked }, sent: 1 });
  });

  it("never claims that access was revoked unless the server said so", async () => {
    expect((await run([me], {} as { googleRevoked: boolean })).result).toEqual({ kind: "deleted", googleRevoked: false });
  });

  it("sends nothing when another account has signed in since the dialog opened", async () => {
    const { result, sent } = await run([{ email: "bob@example.com" }], { googleRevoked: true });
    expect(result).toMatchObject({ kind: "failed", message: expect.stringMatching(/different account.*nothing was deleted/i) });
    expect(sent).toBe(0);
  });

  it.each([["is signed out", null, null], ["is blocked", new ApiError(401, "account_blocked"), "account_blocked"]] as const)("sends nothing when the user %s", async (_, profile, code) => {
    const { result, sent } = await run([profile], { googleRevoked: true });
    expect(result).toMatchObject({ kind: "signed_out", error: code ? { code } : null });
    expect(sent).toBe(0);
  });

  it("sends nothing when the account cannot be checked", async () => {
    expect(await run([new Error("offline")], { googleRevoked: true })).toMatchObject({ result: { kind: "failed" }, sent: 0 });
  });

  it("treats account_deleted as deleted, with the revocation unknown", async () => {
    expect((await run([me], new ApiError(401, "account_deleted"))).result).toEqual({ kind: "deleted", googleRevoked: null });
  });

  it.each(["unauthenticated", "account_blocked"])("does not claim a deletion on 401 %s", async (code) => {
    expect((await run([me], new ApiError(401, code))).result).toMatchObject({ kind: "signed_out", error: { code } });
  });

  it.each([400, 403, 413, 429])("reports a refusal (%i) as not deleted, without asking again", async (status) => {
    expect((await run([me], new ApiError(status, "x"))).result).toMatchObject({ kind: "failed", message: expect.stringMatching(/not deleted/) });
  });

  describe.each([["a server error", new ApiError(500, "internal_error")], ["a lost connection", new TypeError("Failed to fetch")]])("after %s", (_, error) => {
    it("says probably deleted when the session is gone", async () => {
      expect((await run([me, null], error)).result).toEqual({ kind: "unconfirmed" });
    });
    it("lets the user try again when the account is still there", async () => {
      expect((await run([me, me], error)).result).toMatchObject({ kind: "failed", message: expect.stringMatching(/didn't go through/) });
    });
    it("claims nothing when that cannot be checked either", async () => {
      expect((await run([me, new Error("offline")], error)).result).toMatchObject({ kind: "failed", message: expect.stringMatching(/couldn't confirm/) });
    });
  });
});

describe("cached data", () => {
  const filled = async () => {
    const client = createAppQueryClient();
    client.setQueryData(["me"], me);
    for (const key of ["ledger", "ledger-detail", "receipts", "review", "receipt-detail", "categories"]) client.setQueryData([key, EMAIL], "private");
    await client.getMutationCache().build(client, { mutationFn: async () => "private" }).execute(undefined);
    return client;
  };
  const left = (client: ReturnType<typeof createAppQueryClient>) => JSON.stringify([client.getQueryCache().getAll().map((q) => q.state.data), client.getMutationCache().getAll().map((m) => m.state.data)]);

  it("is all cleared after a deletion, with no sign-out notice", async () => {
    const client = await filled();
    clearSession(client, new ApiError(401, "account_deleted")); // another request of this tab got there first
    clearDeletedAccount(client);
    expect(left(client)).not.toMatch(/private|alice/);
    expect(client.getQueryData(["me"])).toBeNull();
    expect(client.getQueryData(NOTICE_KEY)).toBe("");
    client.clear();
  });

  it.each(["unauthenticated", "account_deleted"])("is cleared in another tab by its next request (401 %s)", async (code) => {
    const client = await filled();
    await client.fetchQuery({ queryKey: ["receipts", EMAIL], queryFn: () => Promise.reject(new ApiError(401, code)), staleTime: 0 }).catch(() => undefined);
    const queries = client.getQueryCache().getAll().map((q) => q.state.data);
    expect(JSON.stringify(queries)).not.toMatch(/private|alice/);
    client.clear();
  });
});

describe("exportErrorMessage", () => {
  it.each([["export_too_large", /too many entries/i], ["invalid_filters", /12 calendar months/], ["amount_out_of_range", /too large/], ["internal_error", /couldn't export/i]])("%s", (code, text) => {
    expect(exportErrorMessage(new ApiError(422, code))).toMatch(text);
  });
  it("covers failures without a code", () => expect(exportErrorMessage(new TypeError("x"))).toMatch(/couldn't export/i));
});
