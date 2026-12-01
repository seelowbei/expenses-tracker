import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ReceiptListItem, ReviewDetail, ReviewDraft } from "../../../worker/src/contracts/review";
import { ApiError, getReceiptDetail } from "../api";
import { EntryEditor } from "./EntryEditor";

/** For a failed receipt whose file is in Drive. Uses no slot and no AI call. */
export function EnterByHand({ receipt, account, onEntered }: { receipt: ReceiptListItem; account: string; onEntered: () => void }) {
  const qc = useQueryClient();
  const [review, setReview] = useState<(ReviewDetail & { draft: ReviewDraft }) | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const open = async () => {
    setOpening(true); setError("");
    try {
      const detail = await qc.fetchQuery({ queryKey: ["receipt-detail", account, receipt.id], queryFn: ({ signal }) => getReceiptDetail(receipt.id, signal), staleTime: 0 });
      if (!active.current) return;
      if (detail.draft) setReview({ ...detail, draft: detail.draft });
      else {
        setError("This receipt has changed. The list has been refreshed.");
        void qc.invalidateQueries({ queryKey: ["receipts", account] });
      }
    } catch (e) {
      if (active.current && !(e instanceof ApiError && e.status === 401)) setError("Couldn't open this receipt. Nothing was changed.");
    } finally { if (active.current) setOpening(false); }
  };
  // The editor stays mounted when the saved receipt stops being `failed`, so it can finish.
  return <>
    {receipt.status === "failed" && receipt.driveLink && !receipt.hasLedgerEntry &&
      <button type="button" className="link mt-1 inline-flex min-h-11 items-center text-xs sm:min-h-0" disabled={opening} onClick={() => void open()}>{opening ? "Opening…" : "Enter by hand"}</button>}
    {error && <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">{error}</p>}
    {review && <EntryEditor review={review} account={account} onClose={() => setReview(null)}
      onSaved={() => { setReview(null); onEntered(); }} onRemoved={() => { setReview(null); onEntered(); }} />}
  </>;
}
