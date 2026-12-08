import type { ReviewCreate, ReviewDetail, ReceiptPage } from "../../worker/src/contracts/review";
// Typed calls to the Worker API. Same origin, so the session cookie and Origin header come for free.
import { ApiError } from "./api-error";
import { send } from "./request";
import { nullIfSignedOut } from "./session-notice";
export { ApiError } from "./api-error";
import type { AccountDelete, AccountDeleted } from "../../worker/src/contracts/account";
import type { CategoryDto } from "../../worker/src/contracts/categories";
import type { LedgerDetail, LedgerFilters, LedgerInsights, LedgerPage } from "../../worker/src/contracts/ledger";
import type { LedgerPatch } from "../../worker/src/contracts/ledger-write";
import type { RecurringCreate, RecurringPatch, RecurringRule } from "../../worker/src/contracts/recurring";
export type { RecurringRule } from "../../worker/src/contracts/recurring";
import type { UploadsDto } from "../../worker/src/contracts/uploads";
import type { LegalDto } from "../../worker/src/contracts/legal";
export type { LegalDto } from "../../worker/src/contracts/legal";
export type { LedgerSummary, LedgerTotal } from "../../worker/src/contracts/ledger";

export interface Me {
  name: string | null;
  email: string;
  defaultCurrency: string;
  driveStatus: "connected" | "disconnected";
  driveFolderLink: string | null;
  uploads: UploadsDto;
}

export type ReceiptStatus = "uploading" | "queued" | "processing" | "done" | "needs_review" | "failed";

export interface Receipt {
  id: string;
  status: ReceiptStatus;
  mimeType: string;
  sizeBytes: number;
  driveLink: string | null;
  error: string | null;
  /** Set while parked (AI quota or queue unavailable); the daily cron sends it again after this time. */
  retryAfter: string | null;
  reviewReasons: string[] | null;
  createdAt: string;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await send(path, init);
  if (res.status === 204) return undefined as T;
  return (await res.json().catch(() => ({}))) as T;
}

/** null when signed out. Any other 401 (e.g. account_blocked) is thrown, so its reason reaches the user. */
export const getMe = () => nullIfSignedOut(call<Me>("/api/me"));

/** Public: the hosted privacy policy and terms, and the version accepted with them. */
export const getLegal = (signal?: AbortSignal) => call<LegalDto>("/api/legal", { signal });

export const listReceipts = (signal?: AbortSignal) => call<ReceiptPage>("/api/receipts", { signal }).then((r) => r.receipts);

export const listCategories = (signal?: AbortSignal) =>
  call<{ categories: CategoryDto[] }>("/api/categories", { signal }).then((r) => r.categories);

export const createCategory = (name: string, signal?: AbortSignal) =>
  call<{ category: CategoryDto }>("/api/categories", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }), signal,
  }).then((r) => r.category);

export function listLedger(filters: LedgerFilters, cursor?: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ from: filters.from, to: filters.to });
  if (filters.category) query.set("category", filters.category);
  if (cursor) query.set("cursor", cursor);
  return call<LedgerPage>(`/api/ledger?${query}`, { signal });
}

/** Daily and payment-method totals for the whole filtered range (not paginated). */
export function getLedgerInsights(filters: LedgerFilters, signal?: AbortSignal) {
  const query = new URLSearchParams({ from: filters.from, to: filters.to });
  if (filters.category) query.set("category", filters.category);
  return call<LedgerInsights>(`/api/ledger/insights?${query}`, { signal });
}

/** Fetches the CSV for the whole filtered range (not just the loaded page) and returns it with its server-chosen file name. */
export async function exportLedgerCsv(filters: LedgerFilters): Promise<{ blob: Blob; filename: string }> {
  const query = new URLSearchParams({ from: filters.from, to: filters.to });
  if (filters.category) query.set("category", filters.category);
  const res = await send(`/api/ledger/export?${query}`);
  const filename = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? "ledger.csv";
  return { blob: await res.blob(), filename };
}

export const getLedgerEntry = (id: string, signal?: AbortSignal) =>
  call<{ entry: LedgerDetail }>(`/api/ledger/${encodeURIComponent(id)}`, { signal }).then((r) => r.entry);

export function uploadReceipt(file: File): Promise<{ receipt: Receipt }> {
  const form = new FormData();
  form.append("file", file);
  return call("/api/receipts", { method: "POST", body: form });
}

export const retryReceipt = (id: string) =>
  call<{ receipt: Receipt }>(`/api/receipts/${encodeURIComponent(id)}/retry`, { method: "POST" });

export const deleteAccount = () =>
  call<AccountDeleted>("/api/me", {
    method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: "DELETE" } satisfies AccountDelete),
  });

export const logout = () => call<void>("/auth/logout", { method: "POST" });

export const patchLedgerEntry = (id: string, patch: LedgerPatch, signal?: AbortSignal) =>
  call<{ entry: LedgerDetail }>(`/api/ledger/${encodeURIComponent(id)}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch), signal,
  }).then((r) => r.entry);

export const deleteLedgerEntry = (id: string, updatedAt: string, signal?: AbortSignal) =>
  call<void>(`/api/ledger/${encodeURIComponent(id)}`, {
    method: "DELETE", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expected_updated_at: updatedAt }), signal,
  });

export async function getReceiptFile(id: string, signal?: AbortSignal): Promise<Blob> {
  const res = await send(`/api/receipts/${encodeURIComponent(id)}/file`, { cache: "no-store", signal });
  if (!["image/jpeg", "image/png", "application/pdf"].includes(res.headers.get("Content-Type") ?? "")) throw new ApiError(415, "unsupported_type");
  return res.blob();
}

export const getReceiptDetail = (id: string, signal?: AbortSignal) =>
  call<ReviewDetail>(`/api/receipts/${encodeURIComponent(id)}`, { signal });
export const createReceiptReview = (id: string, body: ReviewCreate, signal?: AbortSignal) =>
  call<{ entry: LedgerDetail }>(`/api/receipts/${encodeURIComponent(id)}/review`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  }).then((result) => result.entry);
export const listReviewReceipts = (cursor?: string, signal?: AbortSignal) => {
  const query = new URLSearchParams({ status: "needs_review" });
  if (cursor) query.set("cursor", cursor);
  return call<ReceiptPage>(`/api/receipts?${query}`, { signal });
};

const json = (method: string, body: unknown, signal?: AbortSignal): RequestInit =>
  ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });

/** An expense with no receipt, typed by hand. */
export const createLedgerEntry = (body: ReviewCreate, signal?: AbortSignal) =>
  call<{ entry: LedgerDetail }>("/api/ledger", json("POST", body, signal)).then((r) => r.entry);

export const listRecurring = (signal?: AbortSignal) =>
  call<{ rules: RecurringRule[] }>("/api/recurring", { signal }).then((r) => r.rules);
export const createRecurring = (body: RecurringCreate, signal?: AbortSignal) =>
  call<{ rule: RecurringRule; entries_posted: number }>("/api/recurring", json("POST", body, signal));
export const patchRecurring = (id: string, patch: RecurringPatch, signal?: AbortSignal) =>
  call<{ rule: RecurringRule }>(`/api/recurring/${encodeURIComponent(id)}`, json("PATCH", patch, signal)).then((r) => r.rule);
