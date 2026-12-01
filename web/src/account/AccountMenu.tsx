import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { logout, type Me } from "../api";
import { ChevronIcon, TrashIcon } from "../ledger/icons";
import { clearSession } from "../query-client";
import { isServiceBusy } from "../service-busy";

const item = "flex min-h-11 w-full items-center gap-2 rounded-md px-3 text-left text-sm hover:bg-slate-100 focus-visible:bg-slate-100 focus-visible:outline-none disabled:opacity-50 sm:min-h-9 dark:hover:bg-slate-800 dark:focus-visible:bg-slate-800";
export const ACCOUNT_BUTTON_ID = "account-menu-button";

export function AccountMenu({ me, onDelete }: { me: Me; onDelete: () => void }) {
  const qc = useQueryClient();
  const out = useMutation({ mutationFn: logout, onSettled: (_data, error) => {
    // The Worker never ran: the session is still there, so don't show it as ended.
    if (isServiceBusy(error)) setOpen(false);
    else clearSession(qc);
  } });
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const outside = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return (
    <div ref={wrap} className="relative ml-auto min-w-0" onBlur={(e) => { if (open && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <button ref={button} id={ACCOUNT_BUTTON_ID} type="button" className="btn max-w-full" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? "account-menu" : undefined}
        onClick={() => setOpen((v) => !v)}>
        <span className="sr-only">Account: </span><span className="max-w-32 truncate sm:max-w-60">{me.name ?? me.email}</span><ChevronIcon />
      </button>
      {open && <div ref={menu} id="account-menu" role="menu" aria-label="Account" className="absolute right-0 top-full z-30 mt-1 w-64 rounded-lg border border-slate-200 bg-white p-1 shadow-lg dark:border-slate-700 dark:bg-slate-900"
        onKeyDown={(e) => {
          if (e.key === "Escape") { setOpen(false); button.current?.focus(); return; }
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]")];
          const i = items.indexOf(document.activeElement as HTMLElement);
          items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
        }}>
        <p role="presentation" className="muted truncate px-3 py-2 text-xs">{me.email}</p>
        <button role="menuitem" type="button" className={item} disabled={out.isPending} onClick={() => out.mutate()}>Sign out</button>
        <div role="separator" className="my-1 border-t border-slate-200 dark:border-slate-700" />
        <button role="menuitem" type="button" className={`${item} text-red-700 dark:text-red-300`} onClick={() => { setOpen(false); onDelete(); }}><TrashIcon />Delete account…</button>
      </div>}
    </div>
  );
}
