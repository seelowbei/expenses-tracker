// Test helpers: a scripted fake for Google (OAuth token endpoint + Drive) and seeded users with sessions.
import { env } from "cloudflare:workers";
import type { Fetcher } from "../src/app-env";
import { encryptToken } from "../src/auth/crypto";
import { createSession, SESSION_COOKIE } from "../src/auth/session";
import { STATE_COOKIE } from "../src/auth/routes";
import { getDb, nowIso } from "../src/db/client";
import { normalizeEmail } from "../src/config/beta";
import { blockedEmails, users } from "../src/db/schema";
import type { Bindings } from "../src/env";
import type { ReceiptMessage } from "../src/pipeline/message";
import { createApp } from "../src/index";
import { toBase64Url } from "../src/lib/encoding";

export const ORIGIN = "http://localhost:8787";
export const TOKEN_URL = "POST https://oauth2.googleapis.com/token";
export const REVOKE_URL = "POST https://oauth2.googleapis.com/revoke";
export const FOLDER_URL = "POST https://www.googleapis.com/drive/v3/files";
export const UPLOAD_URL = "POST https://www.googleapis.com/upload/drive/v3/files";
export const downloadUrl = (fileId: string) => `GET https://www.googleapis.com/drive/v3/files/${fileId}`;

type Handler = (req: Request) => Response | Promise<Response>;

export interface FakeCall {
  key: string;
  url: URL;
  headers: Headers;
  body: string;
}

export function fakeGoogle(routes: Record<string, Handler | Handler[]> = {}) {
  const calls: FakeCall[] = [];
  const queues = new Map<string, Handler[]>();
  for (const [k, v] of Object.entries(routes)) queues.set(k, Array.isArray(v) ? [...v] : [v]);
  const fetch: Fetcher = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const key = `${req.method} ${url.origin}${url.pathname}`;
    calls.push({ key, url, headers: req.headers, body: new TextDecoder().decode(await req.clone().arrayBuffer()) });
    const q = queues.get(key);
    // A list of handlers is consumed in order; the last one repeats.
    const h = q && (q.length > 1 ? q.shift() : q[0]);
    if (!h) throw new Error(`unexpected fetch ${key}`);
    return h(req);
  };
  return { fetch, calls, callsTo: (key: string) => calls.filter((c) => c.key === key), set: (k: string, v: Handler | Handler[]) => queues.set(k, Array.isArray(v) ? [...v] : [v]) };
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function idToken(claims: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(o)));
  const payload = { iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, iat: now, exp: now + 3600, ...claims };
  return `${enc({ alg: "RS256", typ: "JWT" })}.${enc(payload)}.c2ln`;
}

export const ALL_SCOPES = "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/drive.file";

export function tokenResponse(opts: { sub: string; email: string; refreshToken?: string; scope?: string; emailVerified?: boolean }) {
  return json({
    access_token: `at-${opts.sub}`,
    expires_in: 3599,
    token_type: "Bearer",
    scope: opts.scope ?? ALL_SCOPES,
    id_token: idToken({ sub: opts.sub, email: opts.email, email_verified: opts.emailVerified ?? true, name: "Test User" }),
    ...(opts.refreshToken ? { refresh_token: opts.refreshToken } : {}),
  });
}

/** A RECEIPT_QUEUE stand-in that records sends, or throws when `failing` is set. */
export function fakeQueue() {
  const sent: ReceiptMessage[] = [];
  const state = { failing: false };
  const queue = {
    async send(body: ReceiptMessage) {
      if (state.failing) throw new Error("Queue send failed: too many requests");
      sent.push(body);
    },
    async sendBatch(messages: Iterable<{ body: ReceiptMessage }>) {
      if (state.failing) throw new Error("Queue send failed: too many requests");
      for (const m of messages) sent.push(m.body);
    },
  } as unknown as Queue<ReceiptMessage>; // only send/sendBatch are used
  return { queue, sent, state };
}

export function makeApp(fake = fakeGoogle(), queue = fakeQueue()) {
  const app = createApp({ fetch: fake.fetch });
  const request = (path: string, init: RequestInit = {}) => app.request(path, init, bindings({ RECEIPT_QUEUE: queue.queue }));
  return { app, fake, request, queue };
}

export const db = () => getDb(env.DB);

/** Adds addresses to the `blocked_emails` table, normalized as the operator must type them. */
export async function blockEmails(...emails: string[]): Promise<void> {
  await db().insert(blockedEmails).values(emails.map((email) => ({ email: normalizeEmail(email) }))).onConflictDoNothing();
}

/** The test env typed as the Worker's bindings. Tests bind no AI or queue: they pass fakes instead. */
// Cast: the generated Env marks AI/RECEIPT_QUEUE optional; code under test never touches the real ones.
export const bindings = (overrides: Partial<Bindings> = {}): Bindings => ({ ...(env as unknown as Bindings), ...overrides });

/** Runs app requests against the test env with some bindings replaced. */
export function requestWithEnv(app: ReturnType<typeof makeApp>["app"], overrides: Partial<Bindings>) {
  const patched = bindings({ RECEIPT_QUEUE: fakeQueue().queue, ...overrides });
  return (path: string, init: RequestInit = {}) => app.request(path, init, patched);
}

const RUN_METHODS = new Set<PropertyKey>(["first", "run", "all", "raw"]);

/** Delegates to the real object, keeping `this` bound for native D1 methods. */
function passThrough<T extends object>(target: T, prop: PropertyKey) {
  const value: unknown = Reflect.get(target, prop);
  return typeof value === "function" ? value.bind(target) : value;
}

function hookedStatement(stmt: D1PreparedStatement, before: () => Promise<void>): D1PreparedStatement {
  const proxy = new Proxy(stmt, {
    get(target, prop) {
      if (prop === "bind") return (...values: unknown[]) => hookedStatement(target.bind(...values), before);
      if (RUN_METHODS.has(prop)) {
        const run = passThrough(target, prop) as (...args: unknown[]) => Promise<unknown>;
        return async (...args: unknown[]) => {
          await before();
          return run(...args);
        };
      }
      return passThrough(target, prop);
    },
  });
  hooks.set(proxy, { stmt, before });
  return proxy;
}

const hooks = new WeakMap<D1PreparedStatement, { stmt: D1PreparedStatement; before: () => Promise<void> }>();

/** The test D1 database, but `before` runs just before any statement whose SQL matches `sql` executes (for a batch, before the batch). */
export function d1WithHook(sql: RegExp, before: () => Promise<void>): D1Database {
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          const stmt = target.prepare(query);
          return sql.test(query) ? hookedStatement(stmt, before) : stmt;
        };
      }
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          for (const stmt of stmts) await hooks.get(stmt)?.before();
          return target.batch(stmts.map((stmt) => hooks.get(stmt)?.stmt ?? stmt));
        };
      }
      return passThrough(target, prop);
    },
  });
}

/** The test D1 database, rejecting every query after `max`, like D1's per-invocation limit. A batch counts as one query. */
export function d1WithQueryLimit(max: number) {
  const usage = { queries: 0 };
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const count = () => {
    if (++usage.queries > max) throw new Error("too many queries in one invocation");
  };
  const counted = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => counted(target.bind(...values));
        const value = passThrough(target, prop);
        if (!RUN_METHODS.has(prop)) return value;
        return async (...args: unknown[]) => {
          count();
          return (value as (...args: unknown[]) => Promise<unknown>)(...args);
        };
      },
    });
    originals.set(proxy, stmt);
    return proxy;
  };
  const d1 = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") return (query: string) => counted(target.prepare(query));
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          count();
          return target.batch(stmts.map((stmt) => originals.get(stmt) ?? stmt));
        };
      }
      return passThrough(target, prop);
    },
  });
  return { d1, usage };
}

export async function seedUser(opts: { email?: string; refreshToken?: string | null; driveFolderId?: string | null; driveStatus?: "connected" | "disconnected" } = {}) {
  const id = crypto.randomUUID();
  const refreshToken = opts.refreshToken === undefined ? `rt-${id}` : opts.refreshToken;
  await db()
    .insert(users)
    .values({
      id,
      googleSub: `sub-${id}`,
      email: opts.email ?? "alice@example.com",
      name: "Alice",
      defaultCurrency: "SGD",
      driveFolderId: opts.driveFolderId === undefined ? `folder-${id}` : opts.driveFolderId,
      refreshTokenEnc: refreshToken ? await encryptToken(env.TOKEN_ENC_KEY, refreshToken) : null,
      driveStatus: opts.driveStatus ?? "connected",
      createdAt: nowIso(),
    });
  const { token } = await createSession(db(), id);
  return { id, token, cookie: `${SESSION_COOKIE}=${token}` };
}

/** Parses `Set-Cookie` headers into name -> raw cookie string. */
export function setCookies(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of res.headers.getSetCookie()) out.set(c.split("=")[0]!, c);
  return out;
}

export const cookieValue = (raw: string) => raw.split(";")[0]!.split("=").slice(1).join("=");

/** Starts sign-in, then calls the callback with Google's answer. Returns the final response. */
export async function signIn(google: ReturnType<typeof fakeGoogle>, start = "/auth/google", env: Partial<Bindings> = {}) {
  const { app } = makeApp(google);
  const request = requestWithEnv(app, env);
  const res1 = await request(start);
  if (res1.status !== 302) throw new Error(`/auth/google answered ${res1.status}`);
  const location = new URL(res1.headers.get("Location")!);
  const state = location.searchParams.get("state")!;
  const stateCookie = setCookies(res1).get(STATE_COOKIE)!;
  const res2 = await request(`/auth/google/callback?code=c0de&state=${state}&iss=https%3A%2F%2Faccounts.google.com`, {
    headers: { Cookie: `${STATE_COOKIE}=${cookieValue(stateCookie)}` },
  });
  return { location, res: res2 };
}

/** Columns are looked up in the schema, so a table added later cannot be missed. */
export async function tablesWithUserId(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'user_id' ORDER BY m.name",
  ).all<{ name: string }>();
  return results.map((r) => r.name);
}

/** Every row of every app table, as JSON text. */
export async function dumpDatabase(): Promise<string> {
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").all<{ name: string }>();
  const rows = await Promise.all(results.map(async ({ name }) => (await env.DB.prepare(`SELECT * FROM "${name}"`).all()).results));
  return JSON.stringify(rows);
}

/** Deletes the account the way another tab would: the real request, with Google's revoke faked. Returns its status. */
export async function deleteAccountAs(cookie: string): Promise<number> {
  const google = fakeGoogle({ [REVOKE_URL]: () => new Response(null, { status: 200 }) });
  const res = await makeApp(google).request("/api/me", {
    method: "DELETE", headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" }, body: JSON.stringify({ confirm: "DELETE" }),
  });
  return res.status;
}
