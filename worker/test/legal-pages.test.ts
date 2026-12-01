// The public pages are served under the strict CSP of web/public/_headers, from a public repository.
import { describe, expect, it } from "vitest";
import { legalPath } from "../../web/src/legal-path";
// @ts-expect-error Vite raw import
import privacy from "../../web/privacy.html?raw";
// @ts-expect-error Vite raw import
import terms from "../../web/terms.html?raw";

describe.each([["privacy", privacy as string], ["terms", terms as string]])("%s page", (_name, html) => {
  it("loads nothing but its own stylesheet and images, and runs nothing", () => {
    expect(html).not.toMatch(/<script|<style|<iframe|<form|\sstyle=|\son\w+=/i);
    const loaded = [...html.matchAll(/(?:<link[^>]*\shref|\ssrc)="([^"]*)"/g)].map((m) => m[1]);
    expect(loaded).not.toEqual([]);
    for (const url of loaded) expect(url).toMatch(/^\/(?!\/)/);
  });

  it("states no account or daily limit: both come from config", () => {
    expect(html).not.toMatch(/\b\d+\s+(?:accounts|users|uploads|slots)\b|\b(?:50|five)\b/i);
  });

  it("holds no email address", () => {
    expect(html).not.toMatch(/mailto:|[\w.+-]+@[\w-]+\.\w/i);
  });
});

it("the privacy page states Limited Use and does not rule out notice of a new use", () => {
  expect(privacy).toMatch(/adheres to the <a href="https:\/\/developers\.google\.com\/terms\/api-services-user-data-policy"[^>]*>Google API Services User Data Policy<\/a>, including its <strong>Limited Use<\/strong>/);
  expect(privacy).toMatch(/operator does not read your receipts or ledger unless you agree/);
  expect(privacy).not.toMatch(/does not send notices of changes/);
});

describe("legalPath", () => {
  it.each([["/Privacy", "/privacy"], ["/TERMS", "/terms"], ["/Terms/", "/terms"], ["/privacy/", "/privacy"], ["/Privacy.HTML", "/privacy"]])("sends %s to %s", (from, to) => {
    expect(legalPath(from)).toBe(to);
  });
  it.each(["/privacy", "/terms", "/", "/Privacy/x", "/privacypolicy", "//evil.example/Terms", "/%50rivacy"])("leaves %s alone", (path) => {
    expect(legalPath(path)).toBeNull();
  });
});
