import { formatMoney, rangeLabel } from "./format";
import { paymentLabel, percentChange, type Bucket, type Range } from "./insights";

const share = (part: bigint, total: bigint) => (part > 0n && total > 0n ? Math.min(100, Number((part * 1000n) / total) / 10) : 0);
/** "+SGD 4.00" / "−SGD 4.00", sign first so both directions read the same way. */
const signed = (minor: bigint, currency: string) => `${minor > 0n ? "+" : minor < 0n ? "−" : ""}${formatMoney(minor < 0n ? -minor : minor, currency)}`;
const UP = "text-rose-700 dark:text-rose-300";
const DOWN = "text-teal-700 dark:text-teal-300";

/** "▲ 9.9% (+SGD 40.00) vs Nov 1 – 8, 2026" under a currency total. */
export function ComparisonLine({ currency, current, previous, ranges, clipped }: {
  currency: string; current: bigint; previous: bigint; ranges: { current: Range; previous: Range }; clipped: boolean;
}) {
  const label = rangeLabel(ranges.previous.from, ranges.previous.to);
  const sofar = clipped ? "to date " : "";
  if (previous <= 0n) return <p className="muted text-xs">No {currency} spending in {label} to compare with.</p>;
  const pct = percentChange(current, previous)!;
  const diff = current - previous;
  return (
    <p className="text-xs">
      <span className={`font-medium ${diff > 0n ? UP : diff < 0n ? DOWN : "muted"}`}>
        <span aria-hidden="true">{diff > 0n ? "▲ " : diff < 0n ? "▼ " : ""}</span>
        <span className="sr-only">{diff > 0n ? "Up " : diff < 0n ? "Down " : "No change, "}</span>
        {Math.abs(pct).toFixed(1)}% ({signed(diff, currency)})
      </span>
      <span className="muted" title={`${rangeLabel(ranges.current.from, ranges.current.to)} vs ${label}`}> {sofar}vs {label}</span>
    </p>
  );
}

/** Small change next to a category subtotal; nothing when the category had no spending in either period. */
export function CategoryDelta({ currency, current, previous }: { currency: string; current: bigint; previous: bigint }) {
  const diff = current - previous;
  if (diff === 0n) return null;
  return <span className={`text-xs tabular-nums ${diff > 0n ? UP : DOWN}`} title="Change vs the previous period">
    <span className="sr-only">Change vs the previous period: </span>{signed(diff, currency)}
  </span>;
}

export function SpendingOverTime({ currency, unit, buckets, values }: { currency: string; unit: "week" | "month"; buckets: Bucket[]; values: bigint[] }) {
  const max = values.reduce((m, v) => (v > m ? v : m), 0n);
  const peak = max > 0n ? values.indexOf(max) : -1;
  return (
    <section className="space-y-2 border-t border-slate-200 pt-3 dark:border-slate-800">
      <h5 className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-medium">
        Spending by {unit}
        {peak >= 0 && <span className="muted text-xs font-normal">Peak: {rangeLabel(buckets[peak]!.from, buckets[peak]!.to)}</span>}
      </h5>
      <ol aria-label={`${currency} spending by ${unit}`} className="flex h-28 items-end gap-1">
        {buckets.map((b, i) => <li key={b.from} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1" title={`${rangeLabel(b.from, b.to)}: ${formatMoney(values[i]!, currency)}`}>
          <span className="sr-only">{rangeLabel(b.from, b.to)}: {formatMoney(values[i]!, currency)}{i === peak ? " (peak)" : ""}</span>
          <span aria-hidden="true" className={`w-full max-w-10 rounded-t ${i === peak ? "bg-teal-700 dark:bg-teal-400" : "bg-teal-200 dark:bg-teal-800"}`}
            style={{ height: `${Math.max(share(values[i]!, max), values[i]! > 0n ? 3 : 0)}%` }} />
          <span aria-hidden="true" className={`muted w-full truncate text-center text-[10px] ${buckets.length > 8 && i % 2 ? "invisible" : ""}`}>{b.label}</span>
        </li>)}
      </ol>
    </section>
  );
}

const METHOD_COLORS = ["bg-teal-600", "bg-blue-500", "bg-violet-500", "bg-amber-500", "bg-rose-500"];
const NONE_COLOR = "bg-slate-300 dark:bg-slate-600";

export function PaymentMethods({ currency, total, methods }: { currency: string; total: bigint; methods: { method: string | null; total: bigint; count: number }[] }) {
  const color = (m: string | null, i: number) => (m === null ? NONE_COLOR : METHOD_COLORS[i % METHOD_COLORS.length]);
  return (
    <section className="space-y-2 border-t border-slate-200 pt-3 dark:border-slate-800">
      <h5 className="text-sm font-medium">Payment methods</h5>
      <div aria-hidden="true" className="flex h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
        {methods.map((m, i) => <div key={m.method ?? "none"} className={color(m.method, i)} style={{ width: `${share(m.total, total)}%` }} />)}
      </div>
      <dl aria-label={`${currency} payment methods`} className="space-y-1 text-sm">
        {methods.map((m, i) => <div key={m.method ?? "none"} className="flex items-center gap-2">
          <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${color(m.method, i)}`} />
          <dt className="min-w-0 flex-1 truncate">{paymentLabel(m.method)} <span className="muted text-xs">· {m.count}</span></dt>
          <dd className="muted tabular-nums">{share(m.total, total).toFixed(0)}%</dd>
        </div>)}
      </dl>
    </section>
  );
}
