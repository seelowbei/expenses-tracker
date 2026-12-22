import type { LedgerTotal } from "../../../worker/src/contracts/ledger";

interface CategorySubtotal {
  category_id: string;
  category_name: string;
  total_minor: bigint;
  needs_review_count: number;
}

export interface CategorySummary {
  category_id: string;
  category_name: string;
  entry_count: number;
  needs_review_count: number;
  amounts: { currency: string; total_minor: bigint }[];
}

const byCategory = (a: { category_id: string; category_name: string }, b: { category_id: string; category_name: string }) =>
  a.category_name.localeCompare(b.category_name) || a.category_id.localeCompare(b.category_id);

/** One row per category across months, with a separate amount for each currency. */
export function summarizeCategories(totals: LedgerTotal[]): CategorySummary[] {
  const categories = new Map<string, Omit<CategorySummary, "amounts"> & { amounts: Map<string, bigint> }>();
  for (const row of totals) {
    const category = categories.get(row.category_id) ?? {
      category_id: row.category_id, category_name: row.category_name, entry_count: 0, needs_review_count: 0, amounts: new Map<string, bigint>(),
    };
    category.entry_count += row.entry_count;
    category.needs_review_count += row.needs_review_count;
    category.amounts.set(row.currency, (category.amounts.get(row.currency) ?? 0n) + BigInt(row.total_minor));
    categories.set(row.category_id, category);
  }
  return [...categories.values()].sort(byCategory).map((c) => ({
    ...c, amounts: [...c.amounts].sort(([a], [b]) => a.localeCompare(b)).map(([currency, total_minor]) => ({ currency, total_minor })),
  }));
}

export function summarizeTotals(totals: LedgerTotal[]) {
  const currencies = new Map<string, { total_minor: bigint; categories: Map<string, CategorySubtotal> }>();
  for (const row of totals) {
    const group = currencies.get(row.currency) ?? { total_minor: 0n, categories: new Map<string, CategorySubtotal>() };
    const category = group.categories.get(row.category_id) ?? {
      category_id: row.category_id, category_name: row.category_name, total_minor: 0n, needs_review_count: 0,
    };
    // Individual API totals are safe integers; their combined sum may exceed that boundary.
    const amount = BigInt(row.total_minor);
    group.total_minor += amount;
    category.total_minor += amount;
    category.needs_review_count += row.needs_review_count;
    group.categories.set(row.category_id, category);
    currencies.set(row.currency, group);
  }
  return [...currencies].sort(([a], [b]) => a.localeCompare(b)).map(([currency, group]) => ({
    currency,
    total_minor: group.total_minor,
    categories: [...group.categories.values()].sort(byCategory),
  }));
}
