import type { LedgerDetail } from "../../../worker/src/contracts/ledger";
import { EntryEditor } from "./EntryEditor";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { flushSync } from "react-dom";
import { ApiError, getLedgerInsights, listCategories, listLedger } from "../api";
import { CategorySection, revealCategory } from "./CategorySection";
import { downloadLedgerCsv } from "./export";
import { exportErrorMessage } from "./export-error";
import { formatMoney, localDate, localMonth, monthLabel, monthRange, presetRange, rangeLabel, shiftMonth, type RangePreset } from "./format";
import { ChevronIcon, DownloadIcon, PlusIcon, RefreshIcon } from "./icons";
import { clearSession } from "../query-client";
import { isSignedOut } from "../session-notice";
import { SelectControl } from "./SelectControl";
import { summarizeCategories, summarizeTotals } from "./totals";
import { CategoryDelta, ComparisonLine, PaymentMethods, SpendingOverTime } from "./InsightPanels";
import { compareTotals, comparisonRanges, paymentSplit, timelineBuckets, timelineSeries } from "./insights";

const PRESETS: { id: RangePreset; label: string }[] = [
  { id: "month", label: "This month" }, { id: "1m", label: "1 month" }, { id: "3m", label: "3 months" }, { id: "1y", label: "1 year" }, { id: "custom", label: "Custom" },
];
const share = (part: bigint, total: bigint) => (part > 0n && total > 0n ? Math.min(100, Number((part * 1000n) / total) / 10) : 0);

export function LedgerView({ account, defaultCurrency, onReviewed }: { account: string; defaultCurrency: string; onReviewed: () => void }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<LedgerDetail | null>(null);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState("");
  const [preset, setPreset] = useState<RangePreset>("month");
  const [month, setMonth] = useState(localMonth);
  const [range, setRange] = useState(() => monthRange(localMonth()));
  const [category, setCategory] = useState("");
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const categories = useQuery({ queryKey: ["categories", account], queryFn: ({ signal }) => listCategories(signal) });
  const filters = { ...range, ...(category ? { category } : {}) };
  // Keys start with ["ledger", account] so every ledger invalidation refreshes the totals, open sections and insights together.
  // Only the totals are used here, and they cover the whole range whatever the limit; each open section loads its own entries.
  const ledger = useQuery({ queryKey: ["ledger", account, "totals", filters], queryFn: ({ signal }) => listLedger(filters, { limit: 1 }, signal) });
  const insights = useQuery({ queryKey: ["ledger", account, "insights", filters], queryFn: ({ signal }) => getLedgerInsights(filters, signal) });
  const compare = comparisonRanges(range, localDate());
  const previousFilters = compare ? { ...compare.previous, ...(category ? { category } : {}) } : null;
  const previous = useQuery({
    queryKey: ["ledger", account, "insights", previousFilters], enabled: previousFilters !== null,
    queryFn: ({ signal }) => getLedgerInsights(previousFilters!, signal),
  });
  const comparison = compare && insights.data && previous.data ? compareTotals(insights.data.daily, previous.data.daily, compare.current.to) : null;
  const timeline = timelineBuckets(range);
  const series = insights.data ? timelineSeries(insights.data.daily, timeline.buckets) : null;
  const payments = insights.data ? paymentSplit(insights.data.payment_methods) : null;
  const insightsFailed = insights.isError || previous.isError;
  const resetSections = () => setToggled({});
  const selectMonth = (value: string) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return;
    setMonth(value); setRange(monthRange(value)); resetSections();
  };
  const choosePreset = (next: RangePreset) => {
    setPreset(next);
    if (next === "month") { selectMonth(localMonth()); return; }
    if (next !== "custom") { setRange(presetRange(next, localDate())); resetSections(); }
  };
  const exportCsv = async () => {
    setExporting(true); setExportError("");
    try {
      await downloadLedgerCsv(filters);
    } catch (e) {
      if (isSignedOut(e)) { clearSession(qc, e); return; }
      setExportError(exportErrorMessage(e));
    } finally { setExporting(false); }
  };
  const sections = summarizeCategories(ledger.data?.totals ?? []);
  const isOpen = (id: string) => toggled[id] ?? sections.length === 1;
  const setOpen = (id: string, open: boolean) => setToggled((t) => ({ ...t, [id]: open }));
  const goToCategory = (id: string) => {
    flushSync(() => setOpen(id, true));
    revealCategory(id);
  };
  const errorMessage = ledger.error instanceof ApiError && ledger.error.code === "invalid_filters"
    ? "Choose a valid date range covering no more than 12 calendar months."
    : ledger.error instanceof ApiError && ledger.error.code === "amount_out_of_range"
      ? "An amount is too large to display safely. Try a narrower date range."
      : "Couldn't load your ledger. Try again.";

  return (
    <section aria-labelledby="ledger-heading" className="space-y-4">
      {notice && <p role="status" className="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800 dark:bg-teal-950 dark:text-teal-200">{notice}</p>}
      {editing && <EntryEditor entry={editing} account={account} onClose={() => setEditing(null)}
        onSaved={() => { setEditing(null); setNotice("Review saved. Ledger totals updated."); onReviewed(); }}
        onRemoved={(confirmed) => {
          setEditing(null); onReviewed();
          setNotice(confirmed ? "Expense deleted. Ledger totals updated." : "This expense is no longer available.");
        }} />}
      {adding && <EntryEditor manual={{ txn_date: localDate(), currency: defaultCurrency }} account={account} focusTargetId="add-expense"
        onClose={() => setAdding(false)} onSaved={() => { setAdding(false); setNotice("Expense added. Ledger totals updated."); }}
        onRemoved={() => setAdding(false)} />}

      <div className="card space-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h2 id="ledger-heading" tabIndex={-1} className="text-lg font-semibold">Ledger</h2>
          <div role="group" aria-label="Date range" className="segmented">
            {PRESETS.map((p) => <button key={p.id} type="button" className="segment" aria-pressed={preset === p.id} onClick={() => choosePreset(p.id)}>{p.label}</button>)}
          </div>
        </div>
        {preset === "month" && <div className="flex items-center gap-2">
          <button className="btn btn-icon" aria-label="Previous month" disabled={month === "0001-01"} onClick={() => selectMonth(shiftMonth(month, -1))}><ChevronIcon dir="left" /></button>
          <label className="relative">
            <span className="sr-only">Month</span>
            <input className="field font-semibold" type="month" min="0001-01" max="9999-12" value={month} onChange={(e) => selectMonth(e.target.value)} />
          </label>
          <button className="btn btn-icon" aria-label="Next month" disabled={month === "9999-12"} onClick={() => selectMonth(shiftMonth(month, 1))}><ChevronIcon dir="right" /></button>
        </div>}
        {preset === "custom" && <form key={`${range.from}:${range.to}`} className="flex flex-wrap items-end gap-2 text-sm" onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const from = String(data.get("from"));
          setMonth(from.slice(0, 7)); setRange({ from, to: String(data.get("to")) }); resetSections();
        }}>
          <label className="min-w-36 flex-1 sm:flex-none">From<input className="field mt-1 block w-full" type="date" name="from" min="0001-01-01" max="9999-12-31" required defaultValue={range.from} /></label>
          <label className="min-w-36 flex-1 sm:flex-none">To<input className="field mt-1 block w-full" type="date" name="to" min="0001-01-01" max="9999-12-31" required defaultValue={range.to} /></label>
          <button className="btn btn-primary">Apply range</button>
          <span className="muted text-xs">Up to 12 calendar months</span>
        </form>}
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
          <p className="mr-auto min-w-0">
            <span className="font-semibold">{preset === "month" ? monthLabel(month) : rangeLabel(range.from, range.to)}</span>
            <span className="muted block text-xs">{range.from} to {range.to} · Currencies shown separately</span>
          </p>
          <div className="flex w-full items-center gap-2 sm:w-auto">
          <label className="min-w-0 flex-1 text-sm">
            <span className="sr-only">Category</span>
            <SelectControl className="field w-full sm:w-48" value={category} disabled={categories.isPending || categories.isError} onChange={(e) => { setCategory(e.target.value); resetSections(); }}>
              <option value="">All categories</option>
              {categories.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </SelectControl>
          </label>
          <button className="btn btn-icon" aria-label="Refresh ledger" title="Refresh ledger" onClick={() => void qc.invalidateQueries({ queryKey: ["ledger", account] })} disabled={ledger.isFetching}><RefreshIcon /></button>
          <button id="add-expense" className="btn btn-primary shrink-0" title="Add an expense without a receipt" onClick={() => { setAdding(true); setNotice(""); }}><PlusIcon /><span className="max-sm:sr-only">Add expense</span></button>
          <button className="btn btn-icon" aria-label="Export CSV" title="Export CSV (all entries in this range and category)" onClick={() => void exportCsv()} disabled={exporting}><DownloadIcon /></button>
          </div>
        </div>
        {exportError && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{exportError}</p>}
        {categories.isError && <p role="alert" className="text-sm text-red-700 dark:text-red-300">Couldn't load categories. <button className="underline" onClick={() => void categories.refetch()}>Retry categories</button></p>}
      </div>

      {ledger.isPending ? <p role="status" className="muted">Loading ledger…</p> : ledger.isError ? (
        <p role="alert" className="rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">{errorMessage} <button className="underline" onClick={() => void ledger.refetch()}>Retry ledger</button></p>
      ) : (
        <>
          {ledger.data.totals.length === 0 ? <p role="status" className="rounded-xl border border-dashed border-slate-300 p-6 text-center text-sm muted dark:border-slate-700">No expenses in this range. Upload a receipt or choose another range.</p> : (
            <div className="space-y-2">
              <h3 className="sr-only">Totals for this range</h3>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {summarizeTotals(ledger.data.totals).map((group) => {
                  const cmp = comparison?.get(group.currency) ?? (comparison ? { current: 0n, previous: 0n, categories: new Map() } : null);
                  const trend = series?.get(group.currency);
                  const methods = payments?.get(group.currency);
                  return <div key={group.currency} className="card space-y-3">
                  <h4>
                    <span className="muted block text-xs font-medium">{group.currency} total</span>
                    <span className="block text-2xl font-semibold tabular-nums">{formatMoney(group.total_minor, group.currency)}</span>
                  </h4>
                  {compare && cmp && <ComparisonLine currency={group.currency} ranges={compare} clipped={compare.current.to !== range.to} current={cmp.current} previous={cmp.previous} />}
                  <dl aria-label={`${group.currency} category subtotals`} className="space-y-0.5 text-sm">
                    {group.categories.map((c) => <div key={c.category_id} className="-mx-2 cursor-pointer rounded-lg px-2 py-1 hover:bg-slate-50 dark:hover:bg-slate-800/50" onClick={() => goToCategory(c.category_id)}>
                      <div className="flex flex-wrap items-center justify-between gap-x-3">
                        <dt className="flex min-w-0 flex-wrap items-center gap-2 break-words">
                          {/* The row handles the click; the button makes it reachable by keyboard. */}
                          <button type="button" className="rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 dark:focus-visible:outline-teal-400"><span className="sr-only">Go to entries: </span>{c.category_name}</button>
                          {c.needs_review_count > 0 && <span className="pill pill-amber">{c.needs_review_count} to review</span>}</dt>
                        <dd className="ml-auto flex items-baseline gap-2">
                          {cmp && cmp.previous > 0n && <CategoryDelta currency={group.currency}
                            current={cmp.categories.get(c.category_id)?.current ?? 0n} previous={cmp.categories.get(c.category_id)?.previous ?? 0n} />}
                          <span className="muted tabular-nums">{formatMoney(c.total_minor, group.currency)}</span>
                        </dd>
                      </div>
                      <div aria-hidden="true" className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                        <div className="h-full rounded-full bg-teal-600 dark:bg-teal-500" style={{ width: `${share(c.total_minor, group.total_minor)}%` }} />
                      </div>
                    </div>)}
                  </dl>
                  {trend && <SpendingOverTime currency={group.currency} unit={timeline.unit} buckets={timeline.buckets} values={trend} />}
                  {methods && <PaymentMethods currency={group.currency} total={group.total_minor} methods={methods} />}
                </div>;
                })}
              </div>
              {insightsFailed && <p role="alert" className="text-sm text-red-700 dark:text-red-300">Couldn't load spending insights. <button className="underline" onClick={() => { void insights.refetch(); void previous.refetch(); }}>Retry insights</button></p>}
              <p className="muted text-xs">Totals include every matching entry in this range. Select a category to see its entries.</p>
            </div>
          )}
          {sections.map((c) => <CategorySection key={c.category_id} category={c} range={range} account={account} open={isOpen(c.category_id)}
            onToggle={() => setOpen(c.category_id, !isOpen(c.category_id))} onEdit={(entry) => { setEditing(entry); setNotice(""); }} />)}
        </>
      )}
    </section>
  );
}
