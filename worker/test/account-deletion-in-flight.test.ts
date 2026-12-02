// Deleting the account while an upload, a retry or an extraction is running (spec, "Account deletion"), at each
// await that matters. Nothing may be left behind, and the work in flight must end cleanly.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { accessPolicy } from "../src/auth/access-policy";
import type { AiClient } from "../src/agent/extract";
import { sha256Hex } from "../src/lib/encoding";
import { SESSION_COOKIE } from "../src/auth/session";
import { getDb } from "../src/db/client";
import { aiUsage, blockedEmails, categories, deletedAccounts, receipts, users } from "../src/db/schema";
import { cacheAccessToken, clearAccessTokenCache, withDrive } from "../src/drive/access";
import type { Bindings } from "../src/env";
import { runParkCron } from "../src/pipeline/cron";
import { handleQueue } from "../src/pipeline/queue";
import type { ReceiptMessage } from "../src/pipeline/message";
import { bindings, blockEmails, d1WithHook, db, deleteAccountAs, downloadUrl, dumpDatabase, fakeGoogle, fakeQueue, json, makeApp, ORIGIN, requestWithEnv, seedUser, setCookies, TOKEN_URL, UPLOAD_URL } from "./helpers";

beforeEach(async () => {
  clearAccessTokenCache();
  await db().delete(users);
  await db().delete(deletedAccounts);
});

const BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const JPEG = () => new File([BYTES], "r.jpg");
const invalidGrant = () => json({ error: "invalid_grant" }, 400);

/** A user, another user whose data must not change, and `remove`: deletes the first, once, as another tab would. */
async function setup() {
  const user = await seedUser({ email: "leaver@example.com" });
  const other = await seedUser({ email: "stayer@example.com" });
  await addReceipt(other.id, {});
  cacheAccessToken(user.id, "at", 3600);
  const row = (await db().select().from(users).where(eq(users.id, user.id)).get())!;
  const othersOnly = async () => {
    const dump = await dumpDatabase();
    expect(dump).not.toContain(user.id);
    expect(dump).not.toContain("leaver");
    expect(await db().select().from(users)).toHaveLength(1);
    expect(await db().select().from(receipts)).toHaveLength(1);
  };
  let status: number | undefined;
  const remove = async () => { status ??= await deleteAccountAs(user.cookie); };
  /** The account really was deleted on the way, and nothing of it is left, in D1 or in the token cache. */
  const expectGone = async () => {
    expect(status).toBe(200);
    await othersOnly();
    const google = fakeGoogle({ [TOKEN_URL]: invalidGrant });
    await withDrive(bindings(), { fetch: google.fetch }, db(), row, async () => undefined).catch(() => undefined);
    expect(google.callsTo(TOKEN_URL), "access token still cached").toHaveLength(1);
  };
  return { user, remove, expectGone, wasRemoved: () => status !== undefined };
}

async function addReceipt(userId: string, set: Partial<typeof receipts.$inferInsert>) {
  const id = crypto.randomUUID();
  await db().insert(receipts).values({
    id, userId, driveFileId: `file-${id}`, driveLink: "https://drive.google.com/x", mimeType: "image/jpeg", sizeBytes: 7, sha256: `sha-${id}`,
    status: "queued", createdAt: new Date().toISOString(), ...set,
  });
  return id;
}

async function expectAccountDeleted(res: Response) {
  expect([res.status, await res.json()]).toEqual([401, { error: "account_deleted" }]);
  expect(setCookies(res).get(SESSION_COOKIE)).toMatch(/Max-Age=0/);
}

/** Calls `hook` just before queue.send, or just after it has accepted the message. */
function hookedQueue(when: "before" | "after", hook: () => Promise<void>) {
  const { queue, sent, state } = fakeQueue();
  const send = async (m: ReceiptMessage) => {
    if (when === "before") await hook();
    await queue.send(m);
    if (when === "after") await hook();
  };
  return { queue: { ...queue, send } as unknown as Queue<ReceiptMessage>, sent, state };
}

describe("upload", () => {
  type Google = ReturnType<typeof fakeGoogle>;
  async function upload(env: Partial<Bindings>, google: Google, cookie: string) {
    const form = new FormData();
    form.append("file", JPEG());
    const encoded = new Request("http://localhost/", { method: "POST", body: form });
    const body = new Uint8Array(await encoded.arrayBuffer());
    return requestWithEnv(makeApp(google).app, env)("/api/receipts", {
      method: "POST", body,
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": encoded.headers.get("Content-Type")!, "Content-Length": String(body.length) },
    });
  }
  const uploadOk = () => json({ id: "new-file", webViewLink: "https://drive.google.com/new" });
  const drive = (handler: () => Response | Promise<Response> = uploadOk) => fakeGoogle({ [UPLOAD_URL]: handler, [TOKEN_URL]: invalidGrant });

  it.each([
    ["before the duplicate lookup", /^select "id" from "receipts"/i, 0],
    ["before the slot is taken", /^insert into "receipts"/i, 0],
    ["after the Drive upload, before the slot and `queued` are recorded", /^update "receipts"/i, 1],
  ])("is refused, sending no message, when the account goes %s", async (_, sql, uploads) => {
    const t = await setup();
    const google = drive();
    const queue = fakeQueue();
    const res = await upload({ DB: d1WithHook(sql, t.remove), RECEIPT_QUEUE: queue.queue }, google, t.user.cookie);
    await expectAccountDeleted(res);
    await t.expectGone();
    expect(google.callsTo(UPLOAD_URL)).toHaveLength(uploads);
    expect(queue.sent).toEqual([]);
  });

  it("is refused the same way for the owner, who has no daily limit", async () => {
    const t = await setup();
    const google = drive();
    await expectAccountDeleted(await upload({ OWNER_EMAIL: "leaver@example.com", DB: d1WithHook(/^insert into "receipts"/i, t.remove) }, google, t.user.cookie));
    await t.expectGone();
    expect(google.calls).toEqual([]);
  });

  it.each([["and Drive accepts it", uploadOk], ["and Drive is busy", () => new Response("", { status: 503 })], ["and Drive refuses the revoked token", () => new Response("", { status: 401 })],
    ["and the connection drops", () => { throw new Error("network"); }]])(
    "is refused when the account goes during the Drive upload %s", async (_, then) => {
      const t = await setup();
      const google = drive(async () => { await t.remove(); return then(); });
      const queue = fakeQueue();
      await expectAccountDeleted(await upload({ RECEIPT_QUEUE: queue.queue }, google, t.user.cookie));
      await t.expectGone();
      expect(queue.sent).toEqual([]);
      // Write-once: the file that may have reached Drive is left there.
      for (const call of google.calls) expect(call.key).toMatch(/^POST /);
    });

  it("is refused, dropping the token it fetched, when the account goes during the token refresh", async () => {
    const t = await setup();
    clearAccessTokenCache();
    const google = drive();
    google.set(TOKEN_URL, async () => { await t.remove(); return json({ access_token: "at-2", expires_in: 3599, token_type: "Bearer" }); });
    await expectAccountDeleted(await upload({}, google, t.user.cookie));
    await t.expectGone();
  });

  it.each([["before", 1], ["after", 1]] as const)("is refused when the account goes just %s the queue send, and the message is dropped", async (when, sent) => {
    const t = await setup();
    const queue = hookedQueue(when, t.remove);
    await expectAccountDeleted(await upload({ RECEIPT_QUEUE: queue.queue }, drive(), t.user.cookie));
    await t.expectGone();
    // Too late to take the message back: the consumer acks it without any Drive or AI call.
    expect(queue.sent).toHaveLength(sent);
    const consumer = await consume(queue.sent[0]!, { google: fakeGoogle() });
    expect(consumer).toEqual({ action: "ack", aiCalls: 0 });
  });

  it("is refused when the account goes during a failed queue send, which would have parked the receipt", async () => {
    const t = await setup();
    const queue = hookedQueue("before", t.remove);
    queue.state.failing = true;
    await expectAccountDeleted(await upload({ RECEIPT_QUEUE: queue.queue }, drive(), t.user.cookie));
    await t.expectGone();
  });

  it.each([["before it is taken over", /^update "receipts"/i], ["before the duplicate lookup", /^select "id" from "receipts"/i]])(
    "of a failed receipt again is refused, not reported as a duplicate, when the account goes %s", async (_, sql) => {
      const t = await setup();
      await addReceipt(t.user.id, { sha256: await sha256Hex(BYTES), status: "failed", error: "drive_unavailable", driveFileId: null });
      const google = drive();
      await expectAccountDeleted(await upload({ DB: d1WithHook(sql, t.remove) }, google, t.user.cookie));
      await t.expectGone();
      expect(google.callsTo(UPLOAD_URL)).toEqual([]);
    });
});

describe("retry", () => {
  const retry = (id: string, cookie: string, env: Partial<Bindings>) =>
    requestWithEnv(makeApp().app, env)(`/api/receipts/${id}/retry`, { method: "POST", headers: { Cookie: cookie, Origin: ORIGIN } });

  it.each([
    ["before the receipt is read", /^select .* from "receipts"/i],
    ["before the slot and `queued` are recorded", /^insert into "usage_events"/i],
  ])("is refused, sending no message, when the account goes %s", async (_, sql) => {
    const t = await setup();
    const id = await addReceipt(t.user.id, { status: "failed", error: "ai_error" });
    const queue = fakeQueue();
    await expectAccountDeleted(await retry(id, t.user.cookie, { DB: d1WithHook(sql, t.remove), RECEIPT_QUEUE: queue.queue }));
    await t.expectGone();
    expect(queue.sent).toEqual([]);
  });

  it.each([["before", false], ["after", false], ["before", true]] as const)("is refused when the account goes %s the queue send (failing: %s)", async (when, failing) => {
    const t = await setup();
    const id = await addReceipt(t.user.id, { status: "failed", error: "ai_error" });
    const queue = hookedQueue(when, t.remove);
    queue.state.failing = failing;
    await expectAccountDeleted(await retry(id, t.user.cookie, { RECEIPT_QUEUE: queue.queue }));
    await t.expectGone();
  });

  it("of an unknown receipt is still not_found", async () => {
    const t = await setup();
    const res = await retry("missing", t.user.cookie, {});
    expect([res.status, await res.json()]).toEqual([404, { error: "not_found" }]);
  });
});

type Reply = string | Error;
const good = (over: Record<string, unknown> = {}) => JSON.stringify({
  merchant: "Grab", txn_date: "01/11/2026", txn_time: null, currency: "SGD", total: 18.4, total_text: "Total Paid S$18.40", tax: null,
  payment_method: null, line_items: [], category_slug: "transport", confidence: 0.95, ...over,
});

/** One delivery through the real queue handler. `onCall(n)` runs inside the n-th AI call, before it answers. */
async function consume(message: ReceiptMessage, opts: {
  google: ReturnType<typeof fakeGoogle>; DB?: D1Database; replies?: Reply[]; onCall?: (n: number) => Promise<void>; delivery?: number;
  markdown?: () => Promise<{ format: string; data?: string }>;
}) {
  let aiCalls = 0;
  const replies = [...(opts.replies ?? [good()])];
  const ai: AiClient = {
    run: async () => {
      aiCalls++;
      await opts.onCall?.(aiCalls);
      const next = replies.shift() ?? new Error("no more replies");
      if (next instanceof Error) throw next;
      return { response: next, usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
    toMarkdown: async () => (aiCalls++, opts.markdown?.() ?? { format: "markdown", data: "" }),
  };
  let action = "none";
  const msg = { body: message, attempts: opts.delivery ?? 1, ack: () => { action = "ack"; }, retry: () => { action = "retry"; } };
  const batch = { messages: [msg] } as unknown as MessageBatch<ReceiptMessage>; // handleQueue uses nothing else
  await handleQueue(batch, bindings(opts.DB ? { DB: opts.DB } : {}), { app: { fetch: opts.google.fetch }, ai });
  return { action, aiCalls };
}

describe("consumer", () => {
  async function queued(set: Partial<typeof receipts.$inferInsert> = {}) {
    const t = await setup();
    const id = await addReceipt(t.user.id, set);
    const file = downloadUrl(`file-${id}`);
    const google = fakeGoogle({ [file]: () => new Response(BYTES), [TOKEN_URL]: invalidGrant });
    return { ...t, id, file, google, message: { receiptId: id, userId: t.user.id } };
  }

  it.each([
    ["before the claim", /^update "receipts"/i],
    ["before the user is read", /^select .* from "users" where/i],
    ["before the check that precedes the AI call", /^select "id" from "users"/i],
  ])("acks without any AI call when the account goes %s", async (_, sql) => {
    const t = await queued();
    expect(await consume(t.message, { google: t.google, DB: d1WithHook(sql, t.remove) })).toEqual({ action: "ack", aiCalls: 0 });
    await t.expectGone();
  });

  it.each([
    ["and Drive still answers", () => new Response(BYTES)], ["and Drive refuses the revoked token", () => new Response("", { status: 401 })],
    ["and the file is gone", () => new Response("", { status: 404 })], ["and Drive is busy", () => new Response("", { status: 503 })],
    ["and the connection drops", () => { throw new Error("network"); }],
  ])("acks without any AI call when the account goes during the download %s", async (_, then) => {
    const t = await queued();
    t.google.set(t.file, async () => { await t.remove(); return then(); });
    expect(await consume(t.message, { google: t.google })).toEqual({ action: "ack", aiCalls: 0 });
    await t.expectGone();
  });

  it("drops the access token it fetched when the account goes during the token refresh", async () => {
    const t = await queued();
    clearAccessTokenCache();
    t.google.set(TOKEN_URL, async () => { await t.remove(); return json({ access_token: "at-2", expires_in: 3599, token_type: "Bearer" }); });
    expect(await consume(t.message, { google: t.google })).toEqual({ action: "ack", aiCalls: 0 });
    await t.expectGone();
  });

  it.each([
    ["the AI call succeeds", [good()], 1],
    ["the entry needs review", [good({ confidence: 0.1 })], 1],
    ["the AI call fails", [new Error("boom")], 1],
    ["the AI quota is used up", [new Error("4006: you have used up your daily free allocation of 10,000 neurons")], 1],
    ["the output needs a repair, which succeeds", ["nonsense", good()], 1],
    ["the output needs a repair, which fails", ["nonsense", "nonsense"], 1],
    ["the output needs a repair and goes during it", ["nonsense", good()], 2],
  ] as [string, Reply[], number][])("acks and writes nothing when the account goes during the AI call and %s", async (_, replies, at) => {
    for (const delivery of [1, 4]) {
      await db().delete(users);
      const t = await queued();
      const onCall = async (n: number) => { if (n === at) await t.remove(); };
      const { action, aiCalls } = await consume(t.message, { google: t.google, replies, onCall, delivery });
      expect(action).toBe("ack");
      expect(aiCalls).toBe(replies.length);
      await t.expectGone();
    }
  });

  it.each([["is read", "Total S$18.40, Grab, paid by card on 1 November 2026, thank you for riding"], ["turns out scanned", ""]])(
    "acks and writes nothing when the account goes while a PDF %s", async (_, data) => {
      const t = await queued({ mimeType: "application/pdf" });
      const markdown = async () => { await t.remove(); return { format: "markdown", data }; };
      expect((await consume(t.message, { google: t.google, markdown })).action).toBe("ack");
      await t.expectGone();
    });

  it.each([
    ["the success", [good()]], ["the failed AI call", [new Error("boom")]], ["the quota park", [new Error("4006: you have used up your daily free allocation of 10,000 neurons")]],
    ["the invalid output", ["nonsense", "nonsense"]],
  ] as [string, Reply[]][])("acks and writes nothing when the account goes just before %s is written with its ai_usage", async (_, replies) => {
    const t = await queued();
    expect((await consume(t.message, { google: t.google, replies, DB: d1WithHook(/^insert into "ai_usage"/i, t.remove) })).action).toBe("ack");
    await t.expectGone();
  });

  it("acks when the account and the category the model chose go together", async () => {
    const t = await queued();
    await db().insert(categories).values({ id: "leaver-cat", userId: t.user.id, slug: "leaver-slug", name: "Mine" });
    const onCall = () => t.remove();
    expect((await consume(t.message, { google: t.google, replies: [good({ category_slug: "leaver-slug" })], onCall })).action).toBe("ack");
    await t.expectGone();
  });

  it("acks when a blocked account goes before its receipt is parked", async () => {
    const t = await queued();
    await blockEmails("leaver@example.com");
    let updates = 0;
    // Unblocked and deleted in another tab between the block check and the park: a blocked user cannot delete.
    const DB = d1WithHook(/^update "receipts"/i, async () => {
      if (++updates === 2) {
        await db().delete(blockedEmails);
        await t.remove();
      }
    });
    let action = "none";
    const msg = { body: t.message, attempts: 1, ack: () => { action = "ack"; }, retry: () => { action = "retry"; } };
    await handleQueue({ messages: [msg] } as unknown as MessageBatch<ReceiptMessage>, bindings({ DB }),
      { app: { fetch: t.google.fetch }, ai: { run: () => Promise.reject(new Error("unexpected")), toMarkdown: () => Promise.reject(new Error("unexpected")) } });
    expect(action).toBe("ack");
    await t.expectGone();
  });

  it("acks a message redelivered after the deletion", async () => {
    const t = await queued();
    await t.remove();
    expect(await consume(t.message, { google: t.google, delivery: 2 })).toEqual({ action: "ack", aiCalls: 0 });
    expect(t.google.calls).toEqual([]);
    await t.expectGone();
  });

  it("still records every AI call, with its values, when the account stays", async () => {
    const t = await queued();
    await consume(t.message, { google: t.google, replies: ["nonsense", good()] });
    const rows = await db().select().from(aiUsage).where(eq(aiUsage.receiptId, t.id)).orderBy(aiUsage.kind);
    expect(rows).toMatchObject([
      { userId: t.user.id, kind: "extract", outcome: "invalid_output", errorCode: "invalid_output", attempt: 1, promptTokens: 1, completionTokens: 1, inputMode: "image" },
      { userId: t.user.id, kind: "repair", outcome: "ok", errorCode: null, attempt: 1 },
    ]);
    expect(t.wasRemoved()).toBe(false);
  });
});

describe("receipt preview", () => {
  it("reports the deletion, not a Drive disconnect, when the account goes while the file is fetched", async () => {
    const t = await setup();
    const id = await addReceipt(t.user.id, {});
    const google = fakeGoogle({ [downloadUrl(`file-${id}`)]: async () => { await t.remove(); return new Response("", { status: 401 }); }, [TOKEN_URL]: invalidGrant });
    await expectAccountDeleted(await makeApp(google).request(`/api/receipts/${id}/file`, { headers: { Cookie: t.user.cookie } }));
    await t.expectGone();
  });
});

describe("daily cron", () => {
  it.each([["before it unparks them", /^update "receipts" set "error"|^update "receipts" set .*"retry_after"/i], ["before it finds them", /^select .* from "receipts"/i]])(
    "leaves nothing when the account goes %s", async (_, sql) => {
      const t = await setup();
      const id = await addReceipt(t.user.id, { retryAfter: "2020-01-01T00:05:00.000Z", error: "ai_quota" });
      const queue = fakeQueue();
      const hooked = getDb(d1WithHook(sql, t.remove));
      await runParkCron(hooked, queue.queue, accessPolicy({}, hooked));
      await t.expectGone();
      // At most a message that the consumer drops.
      for (const message of queue.sent) {
        expect(message.receiptId).toBe(id);
        expect(await consume(message, { google: fakeGoogle() })).toEqual({ action: "ack", aiCalls: 0 });
      }
    });
});
