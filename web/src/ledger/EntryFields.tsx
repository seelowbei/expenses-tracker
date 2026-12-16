import type { ReactNode } from "react";
import type { CategoryDto } from "../../../worker/src/contracts/categories";
import { CurrencySelect } from "./CurrencySelect";
import { SelectControl } from "./SelectControl";
import { CloseIcon } from "./icons";
import { lineItemsCheck, type EntryForm, type FormErrors } from "./form";

export const editorControl = "field w-full min-w-0";
export const editorButton = "btn";
const signed = (amount: string) => amount.startsWith("-") ? amount : `+${amount}`;

/** Fields a format rule changed, each with what the model read on the receipt (L2c). */
export type FieldNotes = Partial<Record<"txn_date" | "total" | "currency", string>>;

export function EntryFields({ form, setForm, errors, categories, categoryAction, notes = {} }: {
  form: EntryForm; setForm: (form: EntryForm) => void; errors: FormErrors; categories: CategoryDto[]; categoryAction: ReactNode; notes?: FieldNotes;
}) {
  const check = lineItemsCheck(form);
  const setItem = (i: number, change: Partial<EntryForm["line_items"][number]>) => setForm({ ...form, line_items: form.line_items.map((v, n) => n === i ? { ...v, ...change } : v) });
  const a11y = (field: string) => ({ id: `edit-${field}`, "aria-invalid": !!errors[field], "aria-describedby": errors[field] ? `error-${field}` : undefined });
  const error = (field: string) => errors[field] && <span id={`error-${field}`} className="block text-sm text-red-700 dark:text-red-300">{errors[field]}</span>;
  const note = (field: keyof FieldNotes) => notes[field] !== undefined && <span className="block text-sm text-amber-800 dark:text-amber-300">Changed by a known fix. Receipt reading: {notes[field]}</span>;
  const input = (field: Exclude<keyof EntryForm, "line_items">, label: string, type = "text", maxLength?: number) => (
    <label className="block min-w-0 space-y-1 text-sm">{label}
      <input {...a11y(field)} className={editorControl} type={type} maxLength={maxLength} inputMode={field === "total" || field === "tax" ? "decimal" : undefined}
        value={form[field]} onChange={(e) => setForm({ ...form, [field]: e.target.value })} />{error(field)}{(field === "txn_date" || field === "total") && note(field)}
    </label>
  );
  return <div className="space-y-4">
    {input("merchant", "Merchant", "text", 120)}
    <div className="grid min-w-0 gap-4 sm:grid-cols-2">{input("txn_date", "Date", "date")}{input("txn_time", "Time (optional)", "time")}</div>
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="min-w-0 space-y-2">
        <label className="block space-y-1 text-sm">Category
          <SelectControl {...a11y("category_id")} className={editorControl} value={form.category_id} onChange={(e) => setForm({ ...form, category_id: e.target.value })}>
            <option value="" disabled>Choose a category</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </SelectControl>{error("category_id")}
        </label>
        {categoryAction}
      </div>
      <div className="min-w-0 space-y-1">
        <CurrencySelect value={form.currency} onChange={(currency) => setForm({ ...form, currency })} className={editorControl} error={errors.currency} />
        {note("currency")}
      </div>
    </div>
    <div className="grid gap-4 sm:grid-cols-2">{input("total", `Total (${form.currency})`)}{input("tax", `Tax (${form.currency}, optional)`)}</div>
    <label className="block space-y-1 text-sm">Payment method (optional)
      <SelectControl {...a11y("payment_method")} className={editorControl} value={form.payment_method} onChange={(e) => setForm({ ...form, payment_method: e.target.value })}>
        <option value="">Not recorded</option>{["cash", "card", "ewallet", "bank_transfer", "other"].map((method) => <option key={method} value={method}>{method.replaceAll("_", " ")}</option>)}
      </SelectControl>{error("payment_method")}
    </label>
    <fieldset className="space-y-2">
      <legend className="mb-2 text-sm font-medium">Line items (optional, {form.currency})</legend>
      {form.line_items.length > 0 && <div className="grid grid-cols-[minmax(0,1fr)_7rem_2.5rem] gap-2 text-xs text-slate-600 dark:text-slate-400" aria-hidden="true">
        <span>Description</span><span className="text-right">Amount</span><span />
      </div>}
      {form.line_items.map((item, i) => <div key={i} className="space-y-1">
        <div className="grid grid-cols-[minmax(0,1fr)_7rem_2.5rem] items-center gap-2">
          <label className="min-w-0"><span className="sr-only">Description {i + 1}</span>
            <input {...a11y(`line_items.${i}.description`)} className={editorControl} maxLength={200} value={item.description} onChange={(e) => setItem(i, { description: e.target.value })} />
          </label>
          <label className="min-w-0"><span className="sr-only">Amount {i + 1}</span>
            <input {...a11y(`line_items.${i}.amount`)} className={`${editorControl} text-right tabular-nums`} inputMode="decimal" value={item.amount} onChange={(e) => setItem(i, { amount: e.target.value })} />
          </label>
          <button type="button" className="grid size-10 place-items-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-slate-100" aria-label={`Remove line item ${i + 1}`} onClick={() => setForm({ ...form, line_items: form.line_items.filter((_, n) => n !== i) })}><CloseIcon /></button>
        </div>
        {error(`line_items.${i}.description`)}{error(`line_items.${i}.amount`)}
      </div>)}
      {error("line_items")}
      <button type="button" className={editorButton} disabled={form.line_items.length >= 50} onClick={() => setForm({ ...form, line_items: [...form.line_items, { description: "", amount: "" }] })}>Add line item</button>
      {check && <div className="border-t border-slate-200 pt-2 text-sm tabular-nums dark:border-slate-700">
        <dl className="space-y-0.5">
          <div className="grid grid-cols-[minmax(0,1fr)_7rem_2.5rem] gap-2 text-slate-600 dark:text-slate-400"><dt>Items</dt><dd className="text-right">{check.sum}</dd></div>
          {check.tax && <div className="grid grid-cols-[minmax(0,1fr)_7rem_2.5rem] gap-2 text-slate-600 dark:text-slate-400"><dt>Tax</dt><dd className="text-right">+{check.tax}</dd></div>}
          <div className="grid grid-cols-[minmax(0,1fr)_7rem_2.5rem] gap-2"><dt>Total</dt><dd className="text-right">{check.total}</dd></div>
          <div role="status" className={`grid grid-cols-[minmax(0,1fr)_7rem_2.5rem] gap-2 ${check.matches ? "text-emerald-700 dark:text-emerald-300" : "font-medium text-amber-800 dark:text-amber-300"}`}>
            <dt>{check.matches ? "Matches total" : "Off by"}</dt><dd className="text-right">{check.matches ? "" : signed(check.difference)}</dd>
          </div>
        </dl>
        {!check.matches && <div className="mt-2 flex flex-wrap gap-2">
          {form.line_items.length < 50 && <button type="button" className={editorButton} onClick={() => setForm({ ...form, line_items: [...form.line_items, { description: "Adjustment", amount: check.adjustment }] })}>Add {signed(check.adjustment)} adjustment</button>}
          <button type="button" className={editorButton} onClick={() => setForm({ ...form, total: check.expected })}>Set total to {check.expected}</button>
        </div>}
      </div>}
      <p className="text-xs text-slate-600 dark:text-slate-400">Use negative amounts for discounts. Up to 50 items.</p>
    </fieldset>
    <label className="block space-y-1 text-sm">Notes (optional)
      <textarea {...a11y("notes")} className={editorControl} rows={3} maxLength={2000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />{error("notes")}
    </label>
  </div>;
}
