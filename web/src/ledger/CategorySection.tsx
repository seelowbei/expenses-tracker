import { useInfiniteQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { LedgerDetail } from "../../../worker/src/contracts/ledger";
import { listLedger } from "../api";
import { EntryDetail } from "./EntryDetail";
import { formatMoney } from "./format";
import { ChevronIcon } from "./icons";
import type { CategorySummary } from "./totals";

const PAGE_SIZE = 10;
const SWATCHES = [
  "bg-teal-100 text-teal-900 dark:bg-teal-950 dark:text-teal-200", "bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-200",
  "bg-violet-100 text-violet-900 dark:bg-violet-950 dark:text-violet-200", "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-200",
  "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200", "bg-lime-100 text-lime-900 dark:bg-lime-950 dark:text-lime-200",
];
const swatch = (id: string) => SWATCHES[[...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % SWATCHES.length];

const sectionId = (categoryId: string) => `category-${categoryId}`;
const toggleId = (categoryId: string) => `category-toggle-${categoryId}`;

export function revealCategory(categoryId: string) {
  document.getElementById(sectionId(categoryId))?.scrollIntoView({ block: "start" });
  document.getElementById(toggleId(categoryId))?.focus({ preventScroll: true });
}

export function CategorySection({ category, range, account, open, onToggle, onEdit }: {
  category: CategorySummary; range: { from: string; to: string }; account: string; open: boolean; onToggle: () => void; onEdit: (entry: LedgerDetail) => void;
}) {
  const section = useRef<HTMLElement>(null);
  const header = useRef<HTMLHeadingElement>(null);
  const toggle = () => {
    const scrolledPast = open && header.current!.getBoundingClientRect().top - section.current!.getBoundingClientRect().top > 2;
    flushSync(onToggle);
    if (scrolledPast) section.current?.scrollIntoView({ block: "start" });
  };
  const count = category.entry_count;
  return (
    // overflow-clip, not hidden: hidden would make the card a scroll container and stop the header sticking to the page.
    <section ref={section} id={sectionId(category.category_id)} aria-labelledby={toggleId(category.category_id)} className="card scroll-mt-18 overflow-clip p-0">
      <h3 ref={header} className={open ? "sticky top-16 z-[5] border-b border-slate-200 bg-white sm:top-14 dark:border-slate-800 dark:bg-slate-900" : ""}>
        <button id={toggleId(category.category_id)} type="button" aria-expanded={open} aria-controls={`${sectionId(category.category_id)}-entries`} onClick={toggle}
          className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm hover:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-700 dark:hover:bg-slate-800/50">
          <span className="min-w-0 flex-1 break-words">
            <span className="font-semibold">{category.category_name}</span>
            {category.needs_review_count > 0 && <span className="pill pill-amber ml-2">{category.needs_review_count} to review</span>}
            <span className="muted block text-xs">{count} {count === 1 ? "entry" : "entries"}</span>
          </span>
          <span className="text-right font-medium tabular-nums">
            {category.amounts.map((a) => <span key={a.currency} className="block">{formatMoney(a.total_minor, a.currency)}</span>)}
          </span>
          <span className={`muted transition-transform ${open ? "rotate-180" : ""}`}><ChevronIcon /></span>
        </button>
      </h3>
      <div id={`${sectionId(category.category_id)}-entries`} hidden={!open}>
        {open && <CategoryEntries category={category} range={range} account={account} onEdit={onEdit} />}
      </div>
    </section>
  );
}

function CategoryEntries({ category, range, account, onEdit }: {
  category: CategorySummary; range: { from: string; to: string }; account: string; onEdit: (entry: LedgerDetail) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const filters = { ...range, category: category.category_id };
  const entries = useInfiniteQuery({
    queryKey: ["ledger", account, "entries", filters],
    queryFn: ({ pageParam, signal }) => listLedger(filters, { cursor: pageParam, limit: PAGE_SIZE }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  if (entries.isPending) {
    // Reserves the space the entries will take, so jumping to a section near the end of the page lands on it.
    return <p role="status" className="muted p-4 text-sm" style={{ minHeight: `${Math.min(category.entry_count, PAGE_SIZE) * 3.75}rem` }}>Loading entries…</p>;
  }
  if (!entries.data) {
    return <p role="alert" className="p-4 text-sm text-red-700 dark:text-red-300">Couldn't load these entries. <button className="underline" onClick={() => void entries.refetch()}>Retry entries</button></p>;
  }
  const rows = entries.data.pages.flatMap((page) => page.entries);
  const left = category.entry_count - rows.length;
  const showMore = async () => {
    if (entries.isFetching) return;
    const result = await entries.fetchNextPage();
    // The button is gone after the last page, which would drop keyboard focus to the top of the document.
    if (!result.hasNextPage && document.activeElement?.id === `more-${category.category_id}`) {
      document.getElementById(toggleId(category.category_id))?.focus({ preventScroll: true });
    }
  };
  return (
    <>
      <ul className="divide-y divide-slate-200 dark:divide-slate-800">
        {rows.map((e) => <li key={e.id} className={selected === e.id ? "bg-slate-50 dark:bg-slate-800/50" : ""}>
          <button aria-expanded={selected === e.id} aria-controls={`entry-${e.id}`} className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm hover:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-700 dark:hover:bg-slate-800/50" onClick={() => setSelected(selected === e.id ? null : e.id)}>
            <span aria-hidden="true" className={`flex size-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold ${swatch(e.category_id)}`}>{[...e.merchant.trim()][0]?.toUpperCase() ?? "?"}</span>
            <span className="min-w-0 flex-1 break-words">
              <span className="font-medium">{e.merchant}</span>
              {e.receipt_status === "needs_review" && <span className="pill pill-amber ml-2">Needs review</span>}
              {e.source === "recurring" && <span className="pill pill-blue ml-2">Recurring</span>}
              <span className="muted block text-xs">{e.txn_date}{e.txn_time ? ` · ${e.txn_time}` : " · Time unknown"}</span>
            </span>
            <span className="text-right font-medium tabular-nums">{formatMoney(e.total_minor, e.currency)}</span>
            <span className={`muted transition-transform ${selected === e.id ? "rotate-180" : ""}`}><ChevronIcon /></span>
            <span className="sr-only">{selected === e.id ? "Hide details" : "View details"}</span>
          </button>
          <div id={`entry-${e.id}`} hidden={selected !== e.id}>{selected === e.id && <EntryDetail id={e.id} account={account} onEdit={onEdit} />}</div>
        </li>)}
      </ul>
      {entries.isFetchNextPageError && <p role="alert" className="border-t border-slate-200 px-4 pt-3 text-sm text-red-700 dark:border-slate-800 dark:text-red-300">Couldn't load more entries. Try again.</p>}
      {entries.hasNextPage && <button id={`more-${category.category_id}`} type="button" aria-disabled={entries.isFetching} onClick={() => void showMore()}
        className={`block min-h-11 w-full px-4 py-3 text-center text-sm font-medium hover:bg-slate-50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-teal-700 dark:hover:bg-slate-800/50 ${entries.isFetchNextPageError ? "" : "border-t border-slate-200 dark:border-slate-800"}`}>
        {entries.isFetchingNextPage ? "Loading…" : left > 0 ? `Show more (${left} left)` : "Show more"}
      </button>}
    </>
  );
}
