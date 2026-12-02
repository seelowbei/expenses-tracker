// Hosted privacy policy and terms, agreed to by signing in (spec, "Privacy and terms").
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { legalPath } from "../../web/src/legal-path";
import { parseLegalConfig } from "../src/config/legal";
import { users } from "../src/db/schema";
import { db, FOLDER_URL, fakeGoogle, json, makeApp, requestWithEnv, seedUser, signIn, TOKEN_URL, tokenResponse } from "./helpers";

const BASE = "https://legal.example/expenses";
const unset = { LEGAL_BASE_URL: undefined };

describe("parseLegalConfig", () => {
  it("builds both document URLs from the folder", () => {
    const expected = { privacyUrl: `${BASE}/privacy`, termsUrl: `${BASE}/terms` };
    expect(parseLegalConfig({ LEGAL_BASE_URL: BASE })).toEqual(expected);
    expect(parseLegalConfig({ LEGAL_BASE_URL: ` ${BASE}/ ` })).toEqual(expected);
  });

  it.each([undefined, "", "http://legal.example/expenses", "legal.example/expenses", `${BASE}?x=1`, `${BASE}#top`, "https://user:pw@legal.example"])(
    "is null for %j",
    (LEGAL_BASE_URL) => {
      expect(parseLegalConfig({ LEGAL_BASE_URL })).toBeNull();
    },
  );
});

describe("GET /api/legal", () => {
  it("is public", async () => {
    const res = await makeApp().request("/api/legal");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ privacyUrl: `${BASE}/privacy`, termsUrl: `${BASE}/terms` });
  });

  it("is 503 when not configured", async () => {
    const res = await requestWithEnv(makeApp().app, unset)("/api/legal");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "legal_unavailable" });
  });
});

describe("/privacy and /terms", () => {
  it.each([["/privacy", `${BASE}/privacy`], ["/terms", `${BASE}/terms`]])("redirects %s to the hosted page", async (path, to) => {
    const res = await makeApp().request(path);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(to);
  });

  it("is 404 when not configured", async () => {
    expect((await requestWithEnv(makeApp().app, unset)("/privacy")).status).toBe(404);
  });

  it.each([["/Privacy", "/privacy"], ["/TERMS", "/terms"], ["/Terms/", "/terms"], ["/privacy/", "/privacy"], ["/Privacy.HTML", "/privacy"]])("the SPA sends %s to %s", (from, to) => {
    expect(legalPath(from)).toBe(to);
  });

  it.each(["/privacy", "/terms", "/", "/Privacy/x", "/privacypolicy", "//evil.example/Terms", "/%50rivacy"])("the SPA leaves %s alone", (path) => {
    expect(legalPath(path)).toBeNull();
  });
});

describe("agreement recorded at sign-in", () => {
  const row = (where: ReturnType<typeof eq>) => db().select().from(users).where(where).get();

  it("records the time on a new account", async () => {
    const sub = `sub-${crypto.randomUUID()}`;
    const google = fakeGoogle({
      [TOKEN_URL]: () => tokenResponse({ sub, email: `${sub}@example.com`, refreshToken: "1//rt-new" }),
      [FOLDER_URL]: () => json({ id: "folder-1" }),
    });
    const before = new Date().toISOString();
    expect((await signIn(google)).res.headers.get("Location")).toBe("/");
    const user = await row(eq(users.googleSub, sub));
    expect(user!.legalAcceptedAt! >= before).toBe(true);
    expect(user!.legalAcceptedAt).toBe(user!.createdAt);
  });

  it("records it again each time an existing account signs in", async () => {
    const { id } = await seedUser();
    const seeded = await row(eq(users.id, id));
    expect(seeded?.legalAcceptedAt).toBeNull();
    const google = fakeGoogle({ [TOKEN_URL]: () => tokenResponse({ sub: seeded!.googleSub, email: seeded!.email, refreshToken: "1//rt" }) });
    const before = new Date().toISOString();
    expect((await signIn(google)).res.headers.get("Location")).toBe("/");
    expect((await row(eq(users.id, id)))!.legalAcceptedAt! >= before).toBe(true);
  });
});
