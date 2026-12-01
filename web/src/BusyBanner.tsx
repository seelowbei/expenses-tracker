import { useQueryClient } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { serviceBusy } from "./service-busy";

export const useServiceBusy = () => useSyncExternalStore(serviceBusy.subscribe, serviceBusy.get);

export function BusyBanner() {
  const qc = useQueryClient();
  const [trying, setTrying] = useState(false);
  const tryAgain = async () => {
    setTrying(true);
    // The profile first: while the service is still busy, one request is enough to find out.
    await qc.refetchQueries({ queryKey: ["me"], exact: true });
    if (!serviceBusy.get()) await qc.refetchQueries({ type: "active" });
    setTrying(false);
  };
  if (!useServiceBusy()) return null;
  return (
    <div role="alert" className="mb-5 flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
      <p className="min-w-0 flex-1 basis-64"><strong>The service is busy.</strong> It can't load or save anything right now. Please try again later.</p>
      <button type="button" className="btn" disabled={trying} onClick={() => void tryAgain()}>{trying ? "Trying…" : "Try again"}</button>
    </div>
  );
}
