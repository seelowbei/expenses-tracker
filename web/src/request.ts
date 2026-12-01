import { ApiError } from "./api-error";
import { isBusyResponse, SERVICE_BUSY, serviceBusy } from "./service-busy";

/** Every request to the Worker (same origin, fetch's default, so the session cookie goes with it). Throws ApiError unless it succeeded, and keeps the "service busy" banner up to date. */
export async function send(path: string, init?: RequestInit): Promise<Response> {
  const sentIn = serviceBusy.period();
  const res = await fetch(path, init);
  if (res.ok) {
    serviceBusy.cleared(sentIn);
    return res;
  }
  const text = await res.text().catch(() => "");
  const body = parseObject(text);
  if (isBusyResponse(res.status, text, body)) {
    serviceBusy.reached();
    throw new ApiError(res.status, SERVICE_BUSY);
  }
  const code = typeof body?.error === "string" ? body.error : null;
  // A refusal from the Worker proves it is running again. Other errors say nothing either way.
  if (code !== null) serviceBusy.cleared(sentIn);
  throw new ApiError(res.status, code ?? `http_${res.status}`, body ?? {});
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
