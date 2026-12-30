import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { deleteAccount, getMe, type Me } from "../api";
import { downloadLedgerCsv } from "../ledger/export";
import { exportErrorMessage } from "../ledger/export-error";
import { localDate, presetRange } from "../ledger/format";
import { DownloadIcon, ExternalIcon } from "../ledger/icons";
import { Modal } from "../Modal";
import { clearSession } from "../query-client";
import { isSignedOut } from "../session-notice";
import { ACCOUNT_BUTTON_ID } from "./AccountMenu";
import { CONFIRM_WORD, runDeletion, type DeletionResult } from "./deletion";

export function DeleteAccountDialog({ me, onPending, onResult, onClose }: {
  me: Me;
  onPending: () => void;
  onResult: (result: DeletionResult) => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const confirmed = typed === CONFIRM_WORD;
  const remove = async () => {
    if (!confirmed || busy) return;
    setBusy(true); setError("");
    onPending();
    const result = await runDeletion(me.email, { getMe, deleteAccount });
    // The page may have dropped this dialog's account meanwhile, so the outcome belongs to App.
    onResult(result);
    if (result.kind === "failed") { setBusy(false); setError(result.message); }
  };

  return <Modal title="Delete your account?" description={`${me.email} · This can't be undone.`} danger busy={busy} onClose={onClose} fallbackFocusId={ACCOUNT_BUTTON_ID}
    footer={(close) => <>
      <button type="button" className="btn" disabled={busy} onClick={close}>Keep my account</button>
      <button form="delete-account-form" className="btn btn-danger" disabled={!confirmed || busy}>{busy ? "Deleting…" : "Delete account permanently"}</button>
    </>}>
    <div className="space-y-4 text-sm">
      <div>
        <h3 className="font-semibold">What is deleted</h3>
        <ul className="muted mt-1 list-disc space-y-1 pl-5">
          <li>Every expense in your ledger, receipt records and what was read from them, and your own categories</li>
          <li>Your profile, usage history and sign-ins on all devices; receipts still being read are dropped</li>
          <li>The app's access to your Google account</li>
        </ul>
      </div>
      <div>
        <h3 className="font-semibold">What stays</h3>
        <ul className="muted mt-1 list-disc space-y-1 pl-5">
          <li>
            Your receipt files, in your Google Drive
            {me.driveFolderLink && <>: <a href={me.driveFolderLink} target="_blank" rel="noreferrer" className="link inline-flex items-center gap-1">Open Drive folder<ExternalIcon /></a></>}
          </li>
          <li>Until midnight Singapore time, a code that stops this Google account signing up again today. It doesn't contain your name or email</li>
          <li>Database backups, for up to 30 days</li>
        </ul>
      </div>
      <ExportSection disabled={busy} onClose={onClose} />
      <form id="delete-account-form" onSubmit={(e) => { e.preventDefault(); void remove(); }} className="space-y-3 border-t border-slate-200 pt-4 dark:border-slate-800">
        <label className="block">
          Type <strong>{CONFIRM_WORD}</strong> to confirm
          <input className="field mt-1 block w-full" value={typed} disabled={busy} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        </label>
        {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
      </form>
    </div>
  </Modal>;
}

function ExportSection({ disabled, onClose }: { disabled: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [range, setRange] = useState(() => presetRange("1y", localDate()));
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<{ filename: string; from: string; to: string }[]>([]);
  const run = async () => {
    setExporting(true); setError("");
    try {
      const filename = await downloadLedgerCsv(range);
      setSaved((all) => [...all, { filename, ...range }]);
    } catch (e) {
      if (isSignedOut(e)) { onClose(); clearSession(qc, e); return; }
      // No category filter here, so the shared advice to choose one would not help.
      const message = e instanceof Error && "code" in e && e.code === "export_too_large" ? "Too many entries to export at once. Choose a shorter range." : exportErrorMessage(e);
      setError(`${message} Nothing was downloaded for ${range.from} to ${range.to}.`);
    } finally { setExporting(false); }
  };
  return <form className="space-y-2 border-t border-slate-200 pt-4 dark:border-slate-800" onSubmit={(e) => { e.preventDefault(); if (!disabled && !exporting) void run(); }}>
    <h3 className="font-semibold">Export your ledger first</h3>
    <p className="muted">A CSV holds only the entries dated in the range you choose, up to 12 calendar months, without line items. To keep older entries, export each range separately.</p>
    <div className="flex flex-wrap items-end gap-2">
      <label className="min-w-32 flex-1">From<input className="field mt-1 block w-full" type="date" min="0001-01-01" max="9999-12-31" required disabled={disabled} value={range.from} onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))} /></label>
      <label className="min-w-32 flex-1">To<input className="field mt-1 block w-full" type="date" min="0001-01-01" max="9999-12-31" required disabled={disabled} value={range.to} onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))} /></label>
      <button className="btn" disabled={disabled || exporting}><DownloadIcon />{exporting ? "Exporting…" : "Export CSV"}</button>
    </div>
    {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
    {saved.length > 0 && <div role="status" className="muted">
      Exported so far. Entries with other dates are not included:
      <ul className="list-disc pl-5">{saved.map((s, i) => <li key={i} className="break-words">{s.from} to {s.to} ({s.filename})</li>)}</ul>
    </div>}
  </form>;
}
