import { skipToken, useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ReceiptListItem } from "../../worker/src/contracts/review";
import { DAILY_LIMIT_REACHED, isDailyLimit, msToReset, NOT_SENT, retryMessage, slotsText } from "./allowance";
import { AccountMenu } from "./account/AccountMenu";
import { DeleteAccountDialog } from "./account/DeleteAccountDialog";
import { DeletedNotice } from "./account/DeletedNotice";
import type { DeletionResult } from "./account/deletion";
import { ApiError, getMe, listReceipts, retryReceipt, uploadReceipt, type Me, type Receipt } from "./api";
import { BusyBanner, useServiceBusy } from "./BusyBanner";
import { prepareFile, PrepareError } from "./prepare";
import { EnterByHand } from "./ledger/EnterByHand";
import { ReviewInbox } from "./ledger/ReviewInbox";
import { LedgerView } from "./ledger/LedgerView";
import { clearDeletedAccount, clearSession, NOTICE_KEY } from "./query-client";
import { isServiceBusy, NOT_SENT_BUSY, serviceBusy } from "./service-busy";
import { DELETE_SIGNED_OUT, isSignedOut, sessionNotice as noticeFor, signInNotice, uploadNotice } from "./session-notice";

function takeUrlError(): string | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("error");
  if (!code) return null;
  url.searchParams.delete("error");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  return signInNotice(code);
}

export function App() {
  const qc = useQueryClient();
  const [urlNotice] = useState(takeUrlError);
  // Written by clearSession when a 401 carries a reason.
  const { data: sessionNotice } = useQuery<string>({ queryKey: NOTICE_KEY, queryFn: skipToken, staleTime: Infinity });
  const [ended, setEnded] = useState<string | null>(null);
  // The account being deleted, as it was when the dialog opened. Held here: polling may find the session gone, and
  // drop the account's data, before the deletion itself answers.
  const [deleting, setDeleting] = useState<{ me: Me; pending: boolean } | null>(null);
  const [deleted, setDeleted] = useState<Extract<DeletionResult, { kind: "deleted" | "unconfirmed" }> | null>(null);
  // While an account is deleted, its other requests fail as "signed out": true, but not what happened.
  const notice = deleting?.pending || deleted ? null : sessionNotice || ended || urlNotice;
  const me = useQuery({
    queryKey: ["me"],
    queryFn: getMe,
    // An open page shows the new day's slots without being reloaded.
    refetchInterval: (q) => (q.state.data ? msToReset(q.state.data.uploads) : false),
  });
  const busy = useServiceBusy();
  useEffect(() => {
    if (me.isSuccess) qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" && q.queryKey[1] !== me.data?.email });
  }, [qc, me.isSuccess, me.data?.email]);

  // Signed in again (e.g. in another tab): the reason the last session ended no longer applies.
  useEffect(() => {
    if (!me.data?.email) return;
    qc.setQueryData(NOTICE_KEY, "");
    setEnded(null);
    setDeleted(null);
  }, [qc, me.data?.email]);

  // Closes with its account, so it cannot come back when someone signs in again.
  const staleDialog = deleting !== null && !deleting.pending && me.data?.email !== deleting.me.email;
  useEffect(() => { if (staleDialog) setDeleting(null); }, [staleDialog]);

  const onDeletion = (result: DeletionResult) => {
    if (result.kind === "failed") {
      setDeleting((d) => d && { ...d, pending: false });
      // The dialog has gone with its account, so the message cannot be shown there.
      if (qc.getQueryData<Me | null>(["me"])?.email !== deleting?.me.email) setEnded(result.message);
      return;
    }
    setDeleting(null);
    if (result.kind === "signed_out") {
      clearSession(qc, result.error);
      // A reason such as account_blocked is shown as it is.
      setEnded(noticeFor(result.error) ?? DELETE_SIGNED_OUT);
      return;
    }
    setEnded(null);
    clearDeletedAccount(qc);
    setDeleted(result);
  };

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-2.5">
          <img src="/logo.svg" alt="" className="size-8" />
          <h1 className="text-base font-semibold">Expense Tracker</h1>
          {me.data && <AccountMenu me={me.data} onDelete={() => setDeleting({ me: me.data!, pending: false })} />}
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-4 py-5 sm:py-6">
      <BusyBanner />
      {notice && (
        <p role="alert" className="mb-5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
          {notice}
        </p>
      )}

      {deleted && <DeletedNotice result={deleted} />}
      {deleting && !staleDialog && (
        <DeleteAccountDialog me={deleting.me} onPending={() => setDeleting({ ...deleting, pending: true })} onResult={onDeletion} onClose={() => setDeleting(null)} />
      )}

      {me.isPending ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : me.data ? (
        // Before isError: a failed refresh of the slots must not close the page in the middle of a batch.
        <Home key={me.data.email} me={me.data} onSignedOut={setEnded} />
      ) : me.isError ? (
        busy ? null : <p className="text-sm text-red-600">Couldn't reach the server. Try again shortly.</p>
      ) : (
        <SignIn />
      )}
      </div>
      <Footer newTab={!!me.data} />
    </div>
  );
}

/** Static pages outside the SPA (web/privacy.html, web/terms.html). `newTab` keeps an upload or edit in progress. */
function Footer({ newTab }: { newTab: boolean }) {
  const target = newTab ? { target: "_blank", rel: "noreferrer" } : {};
  return (
    <footer className="mx-auto flex w-full max-w-6xl flex-wrap justify-center gap-x-5 px-4 pb-4 text-sm">
      <a href="/privacy" className="link inline-flex min-h-11 items-center" {...target}>Privacy</a>
      <a href="/terms" className="link inline-flex min-h-11 items-center" {...target}>Terms</a>
    </footer>
  );
}

/** No numbers: the limits come from config and are not published. A signed-in user sees their own daily limit. */
function SignIn() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-5 py-4">
      <img src="/logo.svg" alt="" className="size-16" />
      <p className="max-w-md text-center">
        Upload a photo or PDF of a receipt. It's saved to your Google Drive, sent to Cloudflare Workers AI to be read, and added to your expense ledger, where you can review, edit and export it.
      </p>
      <section aria-labelledby="beta-heading" className="card w-full max-w-md text-sm">
        <h2 id="beta-heading" className="font-semibold">Public beta</h2>
        <ul className="mt-2 list-disc space-y-1.5 pl-5">
          <li>The number of accounts is limited, so there may not be a place free.</li>
          <li>Uploads and retries are limited each day, counted together. They reset at midnight Singapore time.</li>
          <li>AI can misread a receipt. Check every entry before you rely on it.</li>
        </ul>
      </section>
      <a href="/auth/google" className="btn btn-primary px-5">
        Sign in with Google
      </a>
      <p className="muted max-w-md text-center text-xs">
        Please read the <a href="/terms" className="link">terms</a> and the <a href="/privacy" className="link">privacy page</a>, which says what is stored and what AI processes, before signing in.
      </p>
    </main>
  );
}

type UploadState = { name: string; state: "preparing" | "uploading" | "done" | "error"; message?: string;
  /** Kept only when the service was busy, so it can be sent again. */
  file?: File };

function Home({ me, onSignedOut }: { me: Me; onSignedOut: (msg: string) => void }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [reviewRevision, setReviewRevision] = useState(0);
  const reviewed = () => setReviewRevision(value => value + 1);
  const [uploads, setUploads] = useState<UploadState[]>([]);
  // Poll every 3 s while a receipt is being worked on (spec "API"). Stops when none is, and after
  // POLL_CAP_MS without any change, so a receipt stuck by a crash can't poll all day; an upload restarts it.
  const lastChange = useRef({ sig: "", at: 0 });
  const receipts = useQuery({
    queryKey: ["receipts", me.email],
    queryFn: ({ signal }) => listReceipts(signal),
    refetchInterval: (q) => {
      const data = q.state.data;
      if (!data) return false;
      const sig = data.map((r) => `${r.id}:${r.status}:${r.error ?? ""}`).join("|");
      if (sig !== lastChange.current.sig) lastChange.current = { sig, at: Date.now() };
      if (!data.some(isWorking) || Date.now() - lastChange.current.at >= POLL_CAP_MS) return false;
      return serviceBusy.get() ? BUSY_POLL_MS : POLL_MS;
    },
  });

  const completed = receipts.data?.filter((r) => r.status === "done" || r.status === "needs_review").map((r) => `${r.id}:${r.status}`).join("|");
  useEffect(() => {
    if (completed !== undefined) {
      void qc.invalidateQueries({ queryKey: ["ledger", me.email] });
      void qc.invalidateQueries({ queryKey: ["ledger-detail", me.email] });
      void qc.invalidateQueries({ queryKey: ["review", me.email] });
      void qc.invalidateQueries({ queryKey: ["receipt-detail", me.email] });
    }
  }, [completed, qc, me.email]);

  const setState = (i: number, s: Partial<UploadState>) => setUploads((u) => u.map((x, j) => (j === i ? { ...x, ...s } : x)));

  const refreshSlots = () => qc.invalidateQueries({ queryKey: ["me"], exact: true });

  async function handleFiles(files: FileList | null) {
    if (!files?.length) return;
    const list = Array.from(files);
    const offset = uploads.length;
    setUploads((u) => [...u, ...list.map((f) => ({ name: f.name, state: "preparing" as const }))]);
    await sendFiles(list.map((file, k) => ({ file, i: offset + k })));
  }

  function sendAgain() {
    const kept = uploads.flatMap(({ file }, i) => (file ? [{ file, i }] : []));
    for (const { i } of kept) setState(i, { state: "preparing", message: undefined, file: undefined });
    void sendFiles(kept);
  }

  async function sendFiles(list: { file: File; i: number }[]) {
    // One at a time: keeps memory low on phones and each request well inside the Worker's limits.
    for (const [k, { file, i }] of list.entries()) {
      try {
        const prepared = await prepareFile(file);
        setState(i, { state: "uploading" });
        await uploadReceipt(prepared);
        setState(i, { state: "done" });
      } catch (e) {
        if (isSignedOut(e)) {
          clearSession(qc, e);
          onSignedOut(uploadNotice(e));
          return;
        }
        if (isServiceBusy(e)) {
          // Nothing reached the Worker, and later files would fare the same. Not refetched either: that would fail too.
          for (const later of list.slice(k)) setState(later.i, { state: "error", message: NOT_SENT_BUSY, file: later.file });
          break;
        }
        setState(i, { state: "error", message: uploadMessage(e) });
        if (isDailyLimit(e)) {
          // Every later file would be refused too, until midnight in Singapore.
          for (const later of list.slice(k + 1)) setState(later.i, { state: "error", message: NOT_SENT });
          void refreshSlots();
          break;
        }
      }
      void refreshSlots();
      await qc.invalidateQueries({ queryKey: ["receipts"] });
    }
    if (input.current) input.current.value = "";
  }

  return (
    <main className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
      <div className="flex min-w-0 flex-col gap-5 lg:col-start-2 lg:row-start-1">
        <ReviewInbox account={me.email} revision={reviewRevision} onSaved={reviewed} />
        <UploadCard me={me} input={input} uploads={uploads} onSendAgain={sendAgain} onFiles={(files) => void handleFiles(files)} />
        <RecentReceipts receipts={receipts} account={me.email} onEntered={reviewed} />
      </div>
      <div className="min-w-0 lg:col-start-1 lg:row-start-1">
        <LedgerView account={me.email} onReviewed={reviewed} />
      </div>
    </main>
  );
}

const ACCEPT = "image/jpeg,image/png,image/heic,image/heif,.heic,.heif,application/pdf";

function UploadCard({ me, input, uploads, onFiles, onSendAgain }: {
  me: Me; input: React.RefObject<HTMLInputElement | null>; uploads: UploadState[]; onFiles: (files: FileList | null) => void; onSendAgain: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const slots = slotsText(me.uploads);
  const unsent = uploads.filter((u) => u.file).length;
  return (
    <section aria-labelledby="upload-heading" className="card">
      <label
        className={`flex cursor-pointer flex-col items-center gap-1 rounded-lg border-2 border-dashed px-4 py-5 text-center text-sm focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-teal-700 ${dragging ? "border-teal-600 bg-teal-50 dark:bg-teal-950" : "border-slate-300 hover:border-teal-600 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800"}`}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); onFiles(e.dataTransfer.files); }}
      >
        <UploadIcon />
        <h2 id="upload-heading" className="font-semibold">
          <span className="lg:hidden">Add receipts</span><span className="hidden lg:inline">Drop receipts here</span>
        </h2>
        <span className="muted">JPG, PNG, HEIC or PDF · <span className="text-teal-700 underline underline-offset-4 dark:text-teal-400">choose files</span></span>
        <input ref={input} type="file" multiple accept={ACCEPT} className="sr-only" onChange={(e) => onFiles(e.target.files)} />
      </label>
      {slots && <p role="status" className="muted mt-3 text-xs">{slots}</p>}
      {uploads.length > 0 && (
        <ul className="mt-3 divide-y divide-slate-200 text-sm dark:divide-slate-800">
          {uploads.map((u, i) => (
            <li key={i} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0 truncate">{u.name}</span>
              <span className={u.state === "error" ? "pill pill-red" : u.state === "done" ? "pill pill-teal" : "pill pill-blue"}>
                {u.state === "error" ? u.message : u.state === "done" ? "Saved" : u.state === "uploading" ? "Uploading…" : "Preparing…"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {unsent > 0 && <div className="mt-2 space-y-2 text-sm">
        <p className="muted">{unsent === 1 ? "1 file was" : `${unsent} files were`} not saved. Keep this page open and send again later.</p>
        <button type="button" className="btn" onClick={onSendAgain}>Send again</button>
      </div>}
      <p className="mt-3 text-xs">
        {me.driveFolderLink ? <a href={me.driveFolderLink} target="_blank" rel="noreferrer" className="link">Open Drive folder</a>
          : <span className="muted">Files go to “Expense Receipts” in your Drive.</span>}
      </p>
    </section>
  );
}

const RECENT_COUNT = 4;

function RecentReceipts({ receipts, account, onEntered }: { receipts: UseQueryResult<ReceiptListItem[]>; account: string; onEntered: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const data = receipts.data;
  const working = data?.filter(isWorking).length ?? 0;
  const waiting = data?.filter((r) => r.status === "queued" && r.retryAfter).length ?? 0;
  const failed = data?.filter((r) => r.status === "failed").length ?? 0;
  const summary = [working && `${working} reading`, waiting && `${waiting} waiting`, failed && `${failed} failed`].filter(Boolean).join(" · ");
  const shown = expanded ? data : data?.slice(0, RECENT_COUNT);
  return (
    <section aria-labelledby="receipts-heading" className="card">
      <div className="card-title">
        <h2 id="receipts-heading">Recent receipts</h2>
        {summary && <span className="muted text-xs font-normal">{summary}</span>}
      </div>
      {receipts.isError && data && <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">Couldn't refresh receipts. Showing the last known status. <button className="underline" onClick={() => void receipts.refetch()}>Retry</button></p>}
      {receipts.isPending ? (
        <p className="muted mt-2 text-sm">Loading…</p>
      ) : !data ? (
        <p className="mt-2 text-sm text-red-600">Couldn't load receipts.</p>
      ) : data.length === 0 ? (
        <p className="muted mt-2 text-sm">No receipts yet.</p>
      ) : (
        <>
          <ul className={`mt-2 divide-y divide-slate-200 dark:divide-slate-800 ${expanded ? "" : "max-lg:hidden"}`}>
            {shown!.map((r) => <ReceiptRow key={r.id} r={r} account={account} onEntered={onEntered} />)}
          </ul>
          {(data.length > RECENT_COUNT || !expanded) && (
            <button className={`link mt-2 block w-full text-center text-sm ${data.length > RECENT_COUNT ? "" : "lg:hidden"}`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? "Show fewer" : <><span className="lg:hidden">Show receipts</span><span className="hidden lg:inline">Show all {data.length}</span></>}
            </button>
          )}
        </>
      )}
    </section>
  );
}

function UploadIcon() {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-6 text-teal-700 dark:text-teal-400"><path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2M12 4v12M7 9l5-5 5 5" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

const POLL_MS = 3000;
/** While the daily request limit is reached, asking more often only adds refused requests. */
const BUSY_POLL_MS = 60_000;
const POLL_CAP_MS = 15 * 60 * 1000;

/** Queued or processing, and not parked until tomorrow. */
const isWorking = (r: Receipt) => (r.status === "queued" && !r.retryAfter) || r.status === "processing";

const STATUS_LABEL: Record<Receipt["status"], string> = {
  uploading: "Uploading",
  queued: "Waiting for extraction",
  processing: "Reading…",
  done: "Done",
  needs_review: "Needs review",
  failed: "Failed",
};

const FAILURE_DETAIL: Record<string, string> = {
  unsupported_scanned_pdf: "Scanned PDF: upload a photo or screenshot instead",
  pdf_conversion_failed: "Couldn't read this PDF",
  drive_file_missing: "The file was removed from Drive: upload it again",
  file_too_large: "The file in Drive is now over 10 MB",
  drive_disconnected: "Google Drive was disconnected",
  drive_full: "Your Google Drive is full",
  processing_timeout: "Took too long to read",
};

/** Permanent failures only; drive_disconnected can be retried after signing in again. */
const NO_RETRY = new Set(["unsupported_scanned_pdf", "drive_file_missing"]);

function statusText(r: ReceiptListItem): { label: string; detail?: string } {
  const after = r.retryAfter && new Date(r.retryAfter).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
  if (r.status === "queued" && after) {
    return r.error === "ai_quota"
      ? { label: "Waiting", detail: `Waiting for tomorrow's AI quota (after ${after})` }
      : { label: "Waiting", detail: `Will be sent for extraction after ${after}` };
  }
  if (r.status === "queued" && r.error) return { label: "Retrying soon" };
  if (r.status === "needs_review" && r.error === "invalid_output") return { label: "Needs review", detail: "Some fields couldn't be read" };
  if (r.status === "failed") return { label: "Failed", detail: (r.error && FAILURE_DETAIL[r.error]) ?? "Couldn't be read" };
  if (r.status === "done" && r.hasLedgerEntry === false) return { label: "No ledger entry" };
  return { label: STATUS_LABEL[r.status] };
}

function ReceiptRow({ r, account, onEntered }: { r: ReceiptListItem; account: string; onEntered: () => void }) {
  const qc = useQueryClient();
  const retry = useMutation({
    mutationFn: () => retryReceipt(r.id),
    onSettled: (_data, error) => {
      if (isSignedOut(error)) return; // clearSession has already dropped the account's data
      void qc.invalidateQueries({ queryKey: ["me"], exact: true });
      return qc.invalidateQueries({ queryKey: ["receipts"] });
    },
  });
  const when = new Date(r.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const type = r.mimeType === "application/pdf" ? "PDF" : "Image";
  const { label, detail } = statusText(r);
  const canRetry = r.status === "failed" && !!r.driveLink && !(r.error && NO_RETRY.has(r.error));
  const retryError = retryMessage(retry.error);
  return (
    <li className="py-2.5 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div>{when}</div>
          <div className="muted text-xs">{detail ?? `${type} · ${Math.max(1, Math.round(r.sizeBytes / 1024))} KB`}</div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span className={STATUS_PILL[tone(r)]}>{label}</span>
          {r.driveLink && <div className="flex items-center gap-3">
            {canRetry && <button onClick={() => retry.mutate()} disabled={retry.isPending} className="btn">Retry</button>}
            <a href={r.driveLink} target="_blank" rel="noreferrer" className="link inline-flex min-h-11 items-center text-xs sm:min-h-0">View</a>
          </div>}
        </div>
      </div>
      <EnterByHand receipt={r} account={account} onEntered={onEntered} />
      {retryError && r.status === "failed" && <p className="mt-1 text-xs text-red-700 dark:text-red-300">{retryError}</p>}
    </li>
  );
}

const STATUS_PILL = { working: "pill pill-blue", waiting: "pill pill-slate", done: "pill pill-teal", review: "pill pill-amber", failed: "pill pill-red" };

function tone(r: ReceiptListItem): keyof typeof STATUS_PILL {
  if (r.status === "failed") return "failed";
  if (r.status === "needs_review") return "review";
  if (r.status === "done") return r.hasLedgerEntry === false ? "waiting" : "done";
  return r.status === "queued" && r.retryAfter ? "waiting" : "working";
}

function uploadMessage(e: unknown): string {
  if (e instanceof PrepareError) return e.message;
  if (e instanceof ApiError) {
    switch (e.code) {
      case "duplicate_receipt":
        return "Already uploaded";
      case "daily_limit_reached":
        return DAILY_LIMIT_REACHED;
      case "retry_limit_reached":
        return "3 retries used: try tomorrow";
      case "file_too_large":
        return "Too large (5 MB max for now)";
      case "unsupported_type":
        return "Unsupported file type";
      case "drive_full":
        return "Your Google Drive is full";
      case "drive_unavailable":
        return "Google Drive is busy; try again";
      default:
        return "Upload failed; try again";
    }
  }
  return "Upload failed; try again";
}
