import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { RecurringCreate, RecurringPatch } from "../../../worker/src/contracts/recurring";
import { ApiError, createRecurring, deleteRecurring, listCategories, listRecurring, patchRecurring, type RecurringRule } from "../api";
import { ConfirmDialog, Modal } from "../Modal";
import { clearSession } from "../query-client";
import { isServiceBusy } from "../service-busy";
import { CurrencySelect } from "./CurrencySelect";
import { editorButton, editorControl } from "./EntryFields";
import { decimalToMinor, minorToDecimal } from "./form";
import { formatMoney, localDate } from "./format";
import { PlusIcon, RepeatIcon, TrashIcon } from "./icons";
import { SelectControl } from "./SelectControl";

const FREQUENCY_LABEL = { monthly: "Monthly", quarterly: "Every 3 months", yearly: "Yearly" } as const;
const PAYMENT_METHODS = ["bank_transfer", "card", "ewallet", "cash", "other"];

export function RecurringPanel({ account, defaultCurrency }: { account: string; defaultCurrency: string }) {
  const rules = useQuery({ queryKey: ["recurring", account], queryFn: ({ signal }) => listRecurring(signal) });
  const [editing, setEditing] = useState<RecurringRule | "new" | null>(null);
  const [showEnded, setShowEnded] = useState(false);
  const [notice, setNotice] = useState("");
  const active = rules.data?.filter((r) => r.next_due_date !== null) ?? [];
  const ended = rules.data?.filter((r) => r.next_due_date === null) ?? [];
  const row = (r: RecurringRule) => <li key={r.id}>
    <button type="button" className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg px-2 py-2 text-left text-sm hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-teal-700 dark:hover:bg-slate-800/50"
      onClick={() => { setEditing(r); setNotice(""); }}>
      <span className="min-w-0 flex-1 break-words">
        <span className="font-medium">{r.merchant}</span>
        <span className="muted block text-xs">{FREQUENCY_LABEL[r.frequency]} · {r.next_due_date ? `next ${r.next_due_date}` : `ended ${r.end_date ?? ""}`}</span>
      </span>
      <span className="text-right font-medium tabular-nums">{formatMoney(r.total_minor, r.currency)}</span>
    </button>
  </li>;
  return (
    <section aria-labelledby="recurring-heading" className="card">
      <div className="card-title">
        <h2 id="recurring-heading" className="flex items-center gap-2"><RepeatIcon />Recurring</h2>
        <button id="add-recurring" type="button" className="btn" onClick={() => { setEditing("new"); setNotice(""); }}><PlusIcon />Add</button>
      </div>
      <p className="muted mt-1 text-xs">For payments with no invoice, like insurance by direct debit. Each payment is added to your ledger on its date.</p>
      {notice && <p role="status" className="mt-2 rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800 dark:bg-teal-950 dark:text-teal-200">{notice}</p>}
      {rules.isPending ? <p className="muted mt-2 text-sm">Loading…</p>
        : rules.isError ? <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">Couldn't load recurring payments. <button className="underline" onClick={() => void rules.refetch()}>Retry</button></p>
        : <>
          {active.length === 0 ? <p className="muted mt-2 text-sm">No recurring payments yet.</p>
            : <ul className="mt-2 divide-y divide-slate-200 dark:divide-slate-800">{active.map(row)}</ul>}
          {ended.length > 0 && <>
            <button type="button" className="link mt-2 text-sm" aria-expanded={showEnded} onClick={() => setShowEnded(!showEnded)}>{showEnded ? "Hide ended" : `Show ended (${ended.length})`}</button>
            {showEnded && <ul className="mt-1 divide-y divide-slate-200 opacity-75 dark:divide-slate-800">{ended.map(row)}</ul>}
          </>}
        </>}
      {editing && <RuleDialog rule={editing === "new" ? null : editing} account={account} defaultCurrency={defaultCurrency}
        onClose={() => setEditing(null)} onSaved={(text) => { setEditing(null); setNotice(text); }} />}
    </section>
  );
}

function ruleForm(rule: RecurringRule | null, defaultCurrency: string) {
  return {
    merchant: rule?.merchant ?? "", category_id: rule?.category_id ?? "", currency: rule?.currency ?? defaultCurrency,
    amount: rule ? minorToDecimal(rule.total_minor, rule.currency) : "", frequency: rule?.frequency ?? "monthly",
    start_date: rule?.start_date ?? localDate(), end_date: rule?.end_date ?? "",
    payment_method: rule?.payment_method ?? (rule ? "" : "bank_transfer"), notes: rule?.notes ?? "",
  };
}
type RuleForm = ReturnType<typeof ruleForm>;
const FIELD_NAMES: Record<string, string> = { total_minor: "amount" };

function RuleDialog({ rule, account, defaultCurrency, onClose, onSaved }: {
  rule: RecurringRule | null; account: string; defaultCurrency: string; onClose: () => void; onSaved: (notice: string) => void;
}) {
  const qc = useQueryClient();
  const categories = useQuery({ queryKey: ["categories", account], queryFn: ({ signal }) => listCategories(signal) });
  const initial = ruleForm(rule, defaultCurrency);
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const removed = useRef(false);
  const isEnded = rule !== null && rule.next_due_date === null;
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const set = (change: Partial<RuleForm>) => setForm({ ...form, ...change });

  const save = async () => {
    const next: Record<string, string> = {};
    let total = 0;
    try { total = decimalToMinor(form.amount, form.currency); if (total < 0) throw new Error("Enter a positive amount."); }
    catch (e) { next.amount = (e as Error).message; }
    if (!form.merchant.trim()) next.merchant = "Enter who you pay.";
    if (!form.category_id) next.category_id = "Choose a category.";
    if (!rule && !form.start_date) next.start_date = "Enter the date of the first payment.";
    if (Object.keys(next).length) { setErrors(next); setMessage("Check the highlighted fields."); return; }
    setErrors({}); setMessage(""); setBusy(true);
    const fields = { merchant: form.merchant, category_id: form.category_id, total_minor: total,
      payment_method: (form.payment_method || null) as RecurringCreate["payment_method"], notes: form.notes.trim() || null, end_date: form.end_date || null };
    try {
      if (rule) {
        const patch = Object.fromEntries(Object.entries(fields).filter(([key, value]) => {
          const before = { merchant: rule.merchant, category_id: rule.category_id, total_minor: rule.total_minor,
            payment_method: rule.payment_method, notes: rule.notes, end_date: rule.end_date }[key as keyof typeof fields];
          return value !== before;
        }));
        if (!Object.keys(patch).length) { onClose(); return; }
        const saved = await patchRecurring(rule.id, { ...patch, expected_updated_at: rule.updated_at } as RecurringPatch);
        void qc.invalidateQueries({ queryKey: ["recurring", account] });
        onSaved(saved.next_due_date === null ? `${saved.merchant} has ended. Payments already added stay in your ledger.`
          : `${saved.merchant} updated. Changes apply from ${saved.next_due_date}; earlier payments keep their values.`);
      } else {
        const result = await createRecurring({ ...fields, currency: form.currency, frequency: form.frequency, start_date: form.start_date });
        void qc.invalidateQueries({ queryKey: ["recurring", account] });
        void qc.invalidateQueries({ queryKey: ["ledger", account] });
        const posted = result.entries_posted;
        onSaved(`${result.rule.merchant} added.${posted ? ` ${posted} ${posted === 1 ? "payment" : "payments"} up to today added to your ledger.` : ""}`);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) { clearSession(qc, e); return; }
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === "invalid_body" && e instanceof ApiError) {
        const reported = Array.isArray(e.body.fields) ? e.body.fields.filter((f): f is string => typeof f === "string") : [];
        const fieldErrors = Object.fromEntries(reported.map((f) => [FIELD_NAMES[f] ?? f, f === "start_date" ? "Use a date within the last 12 months." : f === "end_date" ? "The last payment can't be before the first." : "Enter a valid value."]));
        setErrors(fieldErrors);
      }
      setMessage(code === "recurring_limit_reached" ? "You have the maximum of 20 recurring payments. End or delete one before adding another."
        : code === "rule_changed" || code === "rule_ended" ? "This recurring payment changed in another tab or has ended. Close and open it again."
        : code === "invalid_body" ? "Check the highlighted fields."
        : code === "not_found" ? (rule ? "This recurring payment or its category is no longer available. Close and open it again." : "That category is no longer available. Choose another.")
        : isServiceBusy(e) ? "The service is busy, so nothing was saved. Try again later."
        : "Couldn't confirm the save. Close this and check your recurring payments before trying again.");
      if (code === "rule_changed" || code === "rule_ended" || code === "not_found" || !(e instanceof ApiError) || e.status >= 500) void qc.invalidateQueries({ queryKey: ["recurring", account] });
    } finally { setBusy(false); }
  };

  const remove = async () => {
    if (!rule || busy) return;
    setMessage(""); setBusy(true);
    try {
      try { await deleteRecurring(rule.id, rule.updated_at); }
      // Already gone: deleted in another tab, or by an earlier try whose response was lost.
      catch (e) { if (!(e instanceof ApiError && e.code === "not_found")) throw e; }
      removed.current = true;
      void qc.invalidateQueries({ queryKey: ["recurring", account] });
      onSaved(`${rule.merchant} deleted. Payments already added stay in your ledger.`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) { clearSession(qc, e); return; }
      setConfirmDelete(false);
      setMessage(e instanceof ApiError && e.code === "rule_changed" ? "This recurring payment changed in another tab. Close and open it again before deleting it."
        : isServiceBusy(e) ? "The service is busy, so nothing was deleted. Try again later."
        : "Couldn't confirm the deletion. Try again.");
      void qc.invalidateQueries({ queryKey: ["recurring", account] });
    } finally { setBusy(false); }
  };

  const err = (field: string) => errors[field] && <span id={`rule-error-${field}`} className="block text-sm text-red-700 dark:text-red-300">{errors[field]}</span>;
  const a11y = (field: string) => ({ "aria-invalid": !!errors[field], "aria-describedby": errors[field] ? `rule-error-${field}` : undefined });
  const fixed = (label: string, value: string) => <div className="space-y-1 text-sm"><span className="block">{label}</span><span className="block py-2 font-medium">{value}</span></div>;
  return <Modal title={rule ? (isEnded ? "Ended recurring payment" : "Edit recurring payment") : "Add recurring payment"}
    description={rule ? "Changes apply to later payments. Payments already in your ledger keep their values; edit those in the ledger." : "Payments from the first date up to today are added now; later ones on their dates."}
    busy={busy} dirty={dirty} onClose={onClose} fallbackFocusId="add-recurring" openerRemoved={removed}
    footer={(close) => <>
      {rule && <button id="delete-recurring" type="button" className={`${editorButton} mr-auto text-red-700 dark:text-red-300`} disabled={busy} onClick={() => setConfirmDelete(true)}><TrashIcon />Delete…</button>}
      <button type="button" className={editorButton} disabled={busy} onClick={close}>{isEnded ? "Close" : "Cancel"}</button>
      {!isEnded && <button form="rule-form" className="btn btn-primary px-5" disabled={busy || categories.isPending}>{busy ? "Saving…" : rule ? "Save" : "Add"}</button>}
    </>}>
    <form id="rule-form" noValidate onSubmit={(e) => { e.preventDefault(); if (!busy && !isEnded) void save(); }}>
      <fieldset disabled={busy || isEnded} className="space-y-4">
        <legend className="sr-only">Recurring payment</legend>
        {message && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{message}</p>}
        <label className="block space-y-1 text-sm">Paid to
          <input {...a11y("merchant")} className={editorControl} maxLength={120} placeholder="e.g. your insurer" value={form.merchant} onChange={(e) => set({ merchant: e.target.value })} />{err("merchant")}
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block min-w-0 space-y-1 text-sm">Category
            <SelectControl {...a11y("category_id")} className={editorControl} value={form.category_id} disabled={categories.isPending} onChange={(e) => set({ category_id: e.target.value })}>
              <option value="" disabled>Choose a category</option>
              {categories.data?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </SelectControl>{err("category_id")}
          </label>
          {rule ? fixed("Currency", rule.currency) : <CurrencySelect value={form.currency} onChange={(currency) => set({ currency })} className={editorControl} />}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block min-w-0 space-y-1 text-sm">Amount ({form.currency})
            <input {...a11y("amount")} className={editorControl} inputMode="decimal" value={form.amount} onChange={(e) => set({ amount: e.target.value })} />{err("amount")}
          </label>
          {rule ? fixed("Repeats", FREQUENCY_LABEL[rule.frequency]) : <label className="block min-w-0 space-y-1 text-sm">Repeats
            <SelectControl className={editorControl} value={form.frequency} onChange={(e) => set({ frequency: e.target.value as RuleForm["frequency"] })}>
              {(["monthly", "quarterly", "yearly"] as const).map((f) => <option key={f} value={f}>{FREQUENCY_LABEL[f]}</option>)}
            </SelectControl>
          </label>}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {rule ? fixed("First payment", rule.start_date) : <label className="block min-w-0 space-y-1 text-sm">First payment
            <input {...a11y("start_date")} type="date" className={editorControl} value={form.start_date} onChange={(e) => set({ start_date: e.target.value })} />{err("start_date")}
          </label>}
          <label className="block min-w-0 space-y-1 text-sm">Last payment (optional)
            <input {...a11y("end_date")} type="date" className={editorControl} value={form.end_date} onChange={(e) => set({ end_date: e.target.value })} />{err("end_date")}
          </label>
        </div>
        <p className="muted text-xs">{rule?.next_due_date ? `Next payment ${rule.next_due_date}. ` : ""}If a month has no such day (like the 31st in April), the payment is added on its last day. To stop the payments, set a last payment date{rule ? " or delete this recurring payment" : ""}. Payments already added stay in your ledger.</p>
        <label className="block space-y-1 text-sm">Payment method (optional)
          <SelectControl className={editorControl} value={form.payment_method} onChange={(e) => set({ payment_method: e.target.value })}>
            <option value="">Not recorded</option>{PAYMENT_METHODS.map((m) => <option key={m} value={m}>{m.replaceAll("_", " ")}</option>)}
          </SelectControl>
        </label>
        <label className="block space-y-1 text-sm">Notes (optional)
          <input {...a11y("notes")} className={editorControl} maxLength={2000} placeholder="e.g. policy number" value={form.notes} onChange={(e) => set({ notes: e.target.value })} />{err("notes")}
        </label>
      </fieldset>
    </form>
    {confirmDelete && rule && <ConfirmDialog title="Delete this recurring payment?" confirmLabel={busy ? "Deleting…" : "Delete"} cancelLabel="Keep it" busy={busy}
      onConfirm={() => void remove()} onCancel={() => setConfirmDelete(false)} fallbackFocusId="delete-recurring">
      {rule.merchant} · {formatMoney(rule.total_minor, rule.currency)} will be removed from your recurring payments{isEnded ? "" : " and no more payments will be added"}. Payments already added stay in your ledger.{dirty && " Unsaved changes will be discarded."} This can't be undone.
    </ConfirmDialog>}
  </Modal>;
}
