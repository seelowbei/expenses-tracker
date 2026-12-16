// /api/receipts: direct upload to Drive (spec "Key flows" 2), listing for polling, retry of failed receipts.
import { and, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app-env";
import { accessPolicy } from "../auth/access-policy";
import { clearSessionCookie } from "../auth/session";
import { acceptUpload, failUpload, restartUpload, retryFailed, startUpload, type Refusal } from "../db/allowance";
import { RECEIPT_STATUSES, receipts, type Receipt } from "../db/schema";
import { clearAccessToken, DriveDisconnectedError, ensureFolder, withDrive } from "../drive/access";
import { DriveError } from "../drive/client";
import { fromBase64Url, toBase64Url, sha256Hex } from "../lib/encoding";
import { log } from "../lib/log";
import { nextSingaporeMidnight } from "../lib/singapore-day";
import { sniffMime, type AllowedMime } from "../lib/sniff";
import { receiptReviewRoutes } from "./receipt-review";
import { receiptFileRoutes } from "./receipt-file";
import { reviewDraft } from "../contracts/review-draft";
import { canEnter, ReceiptCursor, type ReviewDetail, type ReceiptPage } from "../contracts/review";
import { StoredReasons } from "../contracts/ledger";
import { readReviewReceipt, readReceiptPage } from "../db/review";
import { categoriesFor } from "../db/categories";
import { userExists } from "../db/users";
import { enqueueOrPark } from "../pipeline/enqueue";

/** Direct multipart limit. Larger files need the resumable flow (deferred to M5). */
export const MAX_DIRECT_UPLOAD_BYTES = 5 * 1024 * 1024;
const MULTIPART_OVERHEAD = 64 * 1024;
const EXT: Record<AllowedMime, string> = { "image/jpeg": "jpg", "image/png": "png", "application/pdf": "pdf" };

export function driveFileName(createdAt: string, receiptId: string, mime: AllowedMime): string {
  return `${createdAt.slice(0, 10)}_${receiptId}.${EXT[mime]}`;
}

export function toReceiptDto(r: Omit<Receipt, "rawExtraction" | "userId" | "sha256" | "driveFileId" | "attempts" | "promptVersion" | "appliedRuleIds" | "suppressedReasons">) {
  let reasons: string[] | null = null;
  try {
    if (r.reviewReasons && r.reviewReasons.length <= 65536) reasons = StoredReasons.parse(JSON.parse(r.reviewReasons));
  } catch { /* Invalid stored warnings must not block manual review. */ }
  return {
    id: r.id,
    status: r.status,
    mimeType: r.mimeType,
    sizeBytes: r.sizeBytes,
    driveLink: r.driveLink,
    error: r.error,
    /** Set while parked (AI quota or queue unavailable): the cron sends it again after this time. */
    retryAfter: r.retryAfter,
    reviewReasons: reasons,
    createdAt: r.createdAt,
  };
}
export type ReceiptDto = ReturnType<typeof toReceiptDto>;

const StatusQuery = z
  .string()
  .optional()
  .transform((s) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : []))
  .pipe(z.array(z.enum(RECEIPT_STATUSES)));

/** `now` is the time the limit was checked at, so the reset is the end of the same Singapore day. */
function refuse(c: Context<AppEnv>, refused: Refusal, receiptId: string | undefined, now: Date) {
  if (refused === "account_deleted") return accountDeleted(c, receiptId);
  if (refused === "daily_limit_reached") return c.json({ error: refused, resetsAt: nextSingaporeMidnight(now) }, 429);
  return c.json({ error: refused, receiptId }, 409);
}

/** The account was deleted while this request was running (spec, "Account deletion"). */
function accountDeleted(c: Context<AppEnv>, receiptId?: string) {
  log("account_deleted_in_flight", { receiptId });
  clearAccessToken(c.var.user.id); // this request may have cached one after the deletion cleared it
  clearSessionCookie(c);
  return c.json({ error: "account_deleted" }, 401);
}

export const receiptRoutes = new Hono<AppEnv>();
receiptRoutes.route("/", receiptFileRoutes);
receiptRoutes.route("/", receiptReviewRoutes);

receiptRoutes.get("/", async (c) => {
  const status = StatusQuery.safeParse(c.req.query("status"));
  if (!status.success) return c.json({ error: "invalid_status" }, 400);
  const limitText = c.req.query("limit") ?? "50";
  if (!/^[1-9]\d{0,2}$/.test(limitText) || Number(limitText) > 100) return c.json({ error: "invalid_filters" }, 400);
  const statuses = [...new Set(status.data)].sort();
  const cursorText = c.req.query("cursor");
  let cursor: ReceiptCursor | null = null;
  if (cursorText !== undefined) {
    if (!cursorText || cursorText.length > 1024) return c.json({ error: "invalid_filters" }, 400);
    try { cursor = ReceiptCursor.parse(JSON.parse(new TextDecoder().decode(fromBase64Url(cursorText)))); }
    catch { return c.json({ error: "invalid_filters" }, 400); }
    if (cursor.status !== statuses.join(",")) return c.json({ error: "invalid_filters" }, 400);
  }
  const limit = Number(limitText);
  const rows = await readReceiptPage(c.var.db, c.var.user.id, statuses, cursor, limit);
  const page = rows.slice(0, limit), last = page.at(-1);
  const body: ReceiptPage = { receipts: page.map((row) => ({ ...toReceiptDto(row), hasLedgerEntry: row.entryId !== null })), nextCursor: rows.length > limit && last
    ? toBase64Url(new TextEncoder().encode(JSON.stringify({ id: last.id, createdAt: last.createdAt, status: statuses.join(",") }))) : null };
  return c.json(body);
});

receiptRoutes.get("/:id", async (c) => {
  const row = await readReviewReceipt(c.var.db, c.var.user.id, c.req.param("id"));
  if (!row) return c.json({ error: "not_found" }, 404);
  const { receipt, entryId } = row;
  const draft = entryId || !canEnter({ ...receipt, hasFile: receipt.driveFileId !== null }) ? null
    : receipt.status === "failed" ? { currency: c.var.user.defaultCurrency }
    : reviewDraft(receipt.rawExtraction, await categoriesFor(c.var.db, c.var.user.id));
  const body: ReviewDetail = { receipt: toReceiptDto(receipt), entryId, draft };
  return c.json(body);
});

receiptRoutes.post("/", async (c) => {
  const { db } = c.var;
  const user = c.var.user;
  if (user.driveStatus === "disconnected") return c.json({ error: "drive_disconnected" }, 409);

  // Checked before formData() buffers the body. Browsers always send Content-Length with a FormData body;
  // without it (chunked), nothing would stop a body far beyond the limit from being buffered.
  const lengthHeader = c.req.header("Content-Length");
  const declared = lengthHeader === undefined ? NaN : Number(lengthHeader);
  if (!Number.isSafeInteger(declared) || declared < 0) return c.json({ error: "length_required" }, 411);
  if (declared > MAX_DIRECT_UPLOAD_BYTES + MULTIPART_OVERHEAD) return c.json({ error: "file_too_large" }, 413);

  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "missing_file" }, 400);
  }
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) return c.json({ error: "missing_file" }, 400);
  if (file.size > MAX_DIRECT_UPLOAD_BYTES) return c.json({ error: "file_too_large" }, 413);

  // One read of the bytes: sniff + native hash. The upload sends the original File blob.
  const bytes = await file.arrayBuffer();
  const mime = sniffMime(new Uint8Array(bytes, 0, Math.min(16, bytes.byteLength)));
  if (!mime) return c.json({ error: "unsupported_type" }, 415);
  const sha256 = await sha256Hex(bytes);

  // The limits are checked by the writes below, never before: at the limit, a duplicate must still get its 409.
  const limit = accessPolicy(c.env, c.var.db).dailyLimit(user.email);
  const now = new Date();
  const info = { mimeType: mime, sizeBytes: file.size, sha256 };
  const existing = await db
    .select({ id: receipts.id })
    .from(receipts)
    .where(and(eq(receipts.userId, user.id), eq(receipts.sha256, sha256)))
    .get();
  const started = existing
    ? { receiptId: existing.id, ...(await restartUpload(db, user.id, existing.id, info, limit, now)) }
    : await startUpload(db, user.id, info, limit, now);
  if ("refused" in started) return refuse(c, started.refused, started.receiptId, now);
  const r = started.receipt;

  const failWith = async (error: string) => {
    const accountThere = await failUpload(db, r, error);
    log("receipt_upload_failed", { receiptId: r.id, code: error });
    return accountThere;
  };

  let uploaded: { id: string; webViewLink: string };
  try {
    uploaded = await withDrive(c.env, c.var.deps, db, user, async (drive) => {
      const upload = async (parentId: string) =>
        drive.uploadMultipart({ name: driveFileName(r.createdAt, r.id, mime), mimeType: mime, parentId, body: file });
      const folderId = await ensureFolder(db, user, drive, c.env.DRIVE_FOLDER_NAME);
      try {
        return await upload(folderId);
      } catch (e) {
        // The user deleted the folder: recreate it once and retry.
        if (e instanceof DriveError && e.kind === "not_found") return upload(await ensureFolder(db, user, drive, c.env.DRIVE_FOLDER_NAME, true));
        throw e;
      }
    });
  } catch (e) {
    if (e instanceof DriveDisconnectedError) {
      // Deleting an account revokes its grant, which is one way to end up here.
      if (!(await failWith("drive_disconnected"))) return accountDeleted(c, r.id);
      clearSessionCookie(c);
      return c.json({ error: "drive_disconnected", receiptId: r.id }, 401);
    }
    const code = e instanceof DriveError && e.kind === "unavailable" ? "drive_unavailable"
      : e instanceof DriveError && e.kind === "full" ? "drive_full" : "drive_error";
    if (!(await failWith(code))) return accountDeleted(c, r.id);
    return c.json({ error: code, receiptId: r.id }, code === "drive_full" ? 409 : 502);
  }

  const accepted = await acceptUpload(db, r, { id: uploaded.id, link: uploaded.webViewLink }, new Date());
  // The file that reached Drive stays there: Drive is write-once.
  if (accepted === "account_deleted") return accountDeleted(c, r.id);
  if (accepted === "superseded") {
    // Took so long that another request for the same file restarted the upload. That one finishes it.
    log("receipt_upload_superseded", { receiptId: r.id });
    return c.json({ error: "duplicate_receipt", receiptId: r.id }, 409);
  }
  // Sent only once the row is `queued` with its Drive file, which is what the consumer claims.
  const sent = await enqueueOrPark(c.env.RECEIPT_QUEUE, db, { receiptId: r.id, userId: user.id });
  const saved = await db.select().from(receipts).where(and(eq(receipts.id, r.id), eq(receipts.userId, user.id))).get();
  if (!saved) return accountDeleted(c, r.id); // deleted since: the consumer drops the message just sent
  log("receipt_uploaded", { receiptId: r.id, status: "queued", code: sent === "parked" ? "queue_unavailable" : null });
  return c.json({ receipt: toReceiptDto(saved) }, 202);
});

receiptRoutes.post("/:id/retry", async (c) => {
  const { db } = c.var;
  const user = c.var.user;
  const id = c.req.param("id");
  const scope = and(eq(receipts.id, id), eq(receipts.userId, user.id));
  const existing = await db.select().from(receipts).where(scope).get();
  if (!existing) return (await userExists(db, user.id)) ? c.json({ error: "not_found" }, 404) : accountDeleted(c);
  if (existing.status !== "failed" || existing.error === "unsupported_scanned_pdf") {
    return c.json({ error: "not_retryable", receiptId: id }, 409);
  }
  if (user.driveStatus === "disconnected") return c.json({ error: "drive_disconnected" }, 409);
  // No Drive file to read (the upload failed, or the user deleted it): the browser re-uploads, which reuses this row.
  if (!existing.driveFileId || existing.error === "drive_file_missing") {
    return c.json({ error: "reupload_required", receiptId: id }, 409);
  }
  const now = new Date();
  const result = await retryFailed(db, user.id, id, accessPolicy(c.env, c.var.db).dailyLimit(user.email), now);
  if (result === "not_retryable") return c.json({ error: result, receiptId: id }, 409);
  if (result !== "queued") return refuse(c, result, id, now);
  await enqueueOrPark(c.env.RECEIPT_QUEUE, db, { receiptId: id, userId: user.id });
  const saved = await db.select().from(receipts).where(scope).get();
  if (!saved) return accountDeleted(c, id);
  log("receipt_retry", { receiptId: id, status: saved.status });
  return c.json({ receipt: toReceiptDto(saved) }, 202);
});
