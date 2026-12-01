// The public pages are served under the strict CSP of web/public/_headers, from a public repository.
import { describe, expect, it } from "vitest";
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

  it("holds no email address", () => {
    expect(html).not.toMatch(/mailto:|[\w.+-]+@[\w-]+\.\w/i);
  });
});
