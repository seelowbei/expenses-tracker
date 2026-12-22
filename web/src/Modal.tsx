import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { AlertIcon, CloseIcon } from "./ledger/icons";

const SIZES = {
  sm: "m-auto max-h-[92dvh] w-[calc(100%-2rem)] max-w-sm rounded-xl border",
  md: "h-dvh w-full sm:m-auto sm:h-fit sm:max-h-[92dvh] sm:max-w-2xl sm:rounded-xl sm:border",
  lg: "h-dvh w-full lg:m-auto lg:h-[92dvh] lg:w-[94vw] lg:max-w-7xl lg:rounded-xl lg:border",
};

const openModals: HTMLDialogElement[] = [];

type ModalProps = {
  title: string;
  description?: ReactNode;
  /** `sm` confirms, `md` forms, `lg` side-by-side panes that scroll themselves. `md` and `lg` fill a phone screen. */
  size?: keyof typeof SIZES;
  role?: "alertdialog";
  danger?: boolean;
  /** Blocks every way of closing. */
  busy?: boolean;
  /** Asks before closing, and before leaving the page. */
  dirty?: boolean;
  onClose: () => void;
  headerActions?: ReactNode;
  /** `close` asks about unsaved changes first. Submit buttons here reach their form with the `form` attribute. */
  footer: (close: () => void) => ReactNode;
  children: ReactNode;
  initialFocus?: RefObject<HTMLElement | null>;
  /** Takes focus after closing when the control that opened the modal is gone. */
  fallbackFocusId?: string;
  /** Set when the control that opened the modal is about to go. */
  openerRemoved?: RefObject<boolean>;
};

export function Modal({ title, description, size = "md", role, danger, busy = false, dirty = false, onClose, headerActions, footer, children, initialFocus, fallbackFocusId, openerRemoved }: ModalProps) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [opener] = useState(() => document.activeElement);
  const [discarding, setDiscarding] = useState(false);
  const close = () => {
    if (busy) return;
    if (dirty) setDiscarding(true);
    else onClose();
  };
  const latestClose = useRef(close);
  useEffect(() => { latestClose.current = close; });

  useEffect(() => {
    const el = dialog.current!;
    openModals.push(el);
    if (!el.open) el.showModal();
    (initialFocus?.current ?? heading.current)?.focus();
    // Chrome ignores a refused `cancel` on a second Escape, so Escape is stopped at the key press instead.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || openModals.at(-1) !== el) return;
      e.preventDefault();
      if (!e.repeat) latestClose.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      openModals.splice(openModals.indexOf(el), 1);
      // Wait for the page behind to finish updating, and leave focus alone if something there has taken it.
      requestAnimationFrame(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        if (!openerRemoved?.current && opener instanceof HTMLElement && opener.isConnected && opener.tabIndex >= 0) opener.focus();
        else if (fallbackFocusId) document.getElementById(fallbackFocusId)?.focus();
      });
    };
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // React bubbles `cancel` and `close` from nested dialogs, hence the target checks.
  // They still fire for closing gestures other than Escape, such as Android's back.
  return <dialog ref={dialog} role={role} aria-labelledby={`${id}-title`} aria-describedby={role ? `${id}-body` : undefined}
    onCancel={(e) => { if (e.target === e.currentTarget && e.cancelable) { e.preventDefault(); close(); } }}
    onClose={(e) => { if (e.target === e.currentTarget && !e.currentTarget.open) { e.currentTarget.showModal(); close(); } }}
    className={`fixed inset-0 max-h-none max-w-none flex-col overflow-hidden border-slate-200 bg-white p-0 text-slate-900 shadow-xl backdrop:bg-slate-950/60 open:flex dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 ${SIZES[size]}`}>
    <header className="flex shrink-0 items-start justify-between gap-4 border-b border-slate-200 px-4 py-3 sm:px-6 dark:border-slate-700">
      <div className="flex min-w-0 gap-3">
        {danger && <span className="mt-1 shrink-0 text-red-700 dark:text-red-300"><AlertIcon /></span>}
        <div className="min-w-0">
          <h2 ref={heading} id={`${id}-title`} tabIndex={-1} className="text-lg font-semibold focus:outline-none">{title}</h2>
          {description && <p className="muted text-sm break-words">{description}</p>}
        </div>
      </div>
      {!role && <div className="flex shrink-0 items-center gap-2">
        {headerActions}
        <button type="button" className="btn btn-icon" aria-label="Close" title="Close" disabled={busy} onClick={close}><CloseIcon /></button>
      </div>}
    </header>
    <div id={`${id}-body`} className={`min-h-0 flex-auto ${size === "lg" ? "overflow-hidden" : "overflow-y-auto overscroll-contain px-4 py-4 sm:px-6"}`}>{children}</div>
    <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-slate-200 px-4 py-3 sm:px-6 dark:border-slate-700">{footer(close)}</footer>
    {discarding && <ConfirmDialog title="Discard your changes?" confirmLabel="Discard changes" cancelLabel="Keep editing"
      onConfirm={onClose} onCancel={() => setDiscarding(false)}>Your unsaved changes will be lost.</ConfirmDialog>}
  </dialog>;
}

export function ConfirmDialog({ title, children, confirmLabel, cancelLabel, busy = false, onConfirm, onCancel, fallbackFocusId }: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  fallbackFocusId?: string;
}) {
  const safe = useRef<HTMLButtonElement>(null);
  return <Modal title={title} size="sm" role="alertdialog" danger busy={busy} onClose={onCancel} initialFocus={safe} fallbackFocusId={fallbackFocusId}
    footer={(close) => <>
      <button ref={safe} type="button" className="btn" disabled={busy} onClick={close}>{cancelLabel}</button>
      <button type="button" className="btn btn-danger" disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
    </>}>
    <p className="muted text-sm break-words">{children}</p>
  </Modal>;
}
