// Error 1027: the Worker's daily request limit was reached, so Cloudflare answered instead of it and nothing ran.
// Its docs give 429 as the status for run_worker_first routes, and no body, so the body only helps to tell it apart.
import { ApiError } from "./api-error";

export const SERVICE_BUSY = "service_busy";
export const NOT_SENT_BUSY = "Not sent: service busy";

export const isServiceBusy = (error: unknown): boolean => error instanceof ApiError && error.code === SERVICE_BUSY;

const MAX_SCAN = 50_000;

/** The 1xxx code a Cloudflare error page, problem document or plain text names; null when it names none. */
function cloudflareCode(text: string, body: Record<string, unknown> | null): number | null {
  if (typeof body?.error_code === "number") return body.error_code;
  const words = text.slice(0, MAX_SCAN).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const match = /\berror(?: code)?[\s:#-]{1,5}(1\d{3})\b/i.exec(words);
  return match ? Number(match[1]) : null;
}

/** For a failed response. The Worker's own errors always carry a string `error`, so they are never taken for this. */
export function isBusyResponse(status: number, text: string, body: Record<string, unknown> | null): boolean {
  if (typeof body?.error === "string") return false;
  const code = cloudflareCode(text, body);
  return code === 1027 || (status === 429 && code === null);
}

// Whether the banner shows. `period` counts the busy answers, so a request sent before one cannot clear it.
let busy = false;
let period = 0;
const listeners = new Set<() => void>();

function set(next: boolean) {
  if (busy === next) return;
  busy = next;
  for (const listener of listeners) listener();
}

export const serviceBusy = {
  get: () => busy,
  period: () => period,
  reached: () => { period++; set(true); },
  /** The Worker answered a request sent during `sentIn`. */
  cleared: (sentIn: number) => { if (sentIn === period) set(false); },
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
};
