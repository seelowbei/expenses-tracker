import type { LedgerFilters } from "../../../worker/src/contracts/ledger";
import { exportLedgerCsv } from "../api";

/** Saves the CSV of the whole filtered range; returns its file name. Throws when the server refuses, saving nothing. */
export async function downloadLedgerCsv(filters: LedgerFilters): Promise<string> {
  const { blob, filename } = await exportLedgerCsv(filters);
  const url = URL.createObjectURL(blob);
  Object.assign(document.createElement("a"), { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return filename;
}
