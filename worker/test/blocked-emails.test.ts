import { describe, expect, it } from "vitest";
import { accessPolicy } from "../src/auth/access-policy";
import { getDb } from "../src/db/client";
import { blockedEmails } from "../src/db/schema";
import { d1WithQueryLimit, db } from "./helpers";

const block = (...emails: string[]) => db().insert(blockedEmails).values(emails.map((email) => ({ email })));

describe("blocked_emails table", () => {
  it.each(["Mixed@example.com", " padded@example.com", "padded@example.com ", ""])("rejects %j, which would never match", async (email) => {
    await expect(block(email)).rejects.toThrow();
  });

  it("fills created_at", async () => {
    await block("dated@example.com");
    const row = await db().select().from(blockedEmails).get();
    expect(row?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
});

describe("accessPolicy block list", () => {
  it("blocks an address listed in the table, ignoring ASCII case and spaces in the address checked", async () => {
    await block("listed@example.com");
    const policy = accessPolicy({}, db());
    expect(await policy.isBlocked(" Listed@Example.COM ")).toBe(true);
    expect(await policy.isBlocked("other@example.com")).toBe(false);
  });

  it("does not match a non-ASCII look-alike", async () => {
    await block("kelvin@example.com");
    expect(await accessPolicy({}, db()).isBlocked("Kelvin@example.com")).toBe(false);
  });

  it("returns only the listed addresses", async () => {
    await block("first@example.com", "second@example.com");
    const emails = ["first@example.com", "Second@example.com", "free@example.com"];
    expect(await accessPolicy({}, db()).blockedAmong(emails)).toEqual(new Set(["first@example.com", "Second@example.com"]));
  });

  it("blocks nobody when the table is empty", async () => {
    expect(await accessPolicy({}, db()).isBlocked("anyone@example.com")).toBe(false);
  });

  it("returns the addresses as given and checks many in a few queries", async () => {
    const emails = Array.from({ length: 250 }, (_, i) => `many-${i}@example.com`);
    await block(...emails.filter((_, i) => i % 50 === 0));
    const counted = d1WithQueryLimit(3);
    const blocked = await accessPolicy({}, getDb(counted.d1)).blockedAmong(emails.map((e) => e.toUpperCase()));
    expect([...blocked].sort()).toEqual(emails.filter((_, i) => i % 50 === 0).map((e) => e.toUpperCase()).sort());
  });

  it("answers an empty list without a query", async () => {
    expect(await accessPolicy({}, getDb(d1WithQueryLimit(0).d1)).blockedAmong([])).toEqual(new Set());
  });

  it("still lets the owner be blocked", async () => {
    await block("owner@example.com");
    const policy = accessPolicy({ OWNER_EMAIL: "owner@example.com" }, db());
    expect(policy.isOwner("owner@example.com")).toBe(true);
    expect(await policy.isBlocked("owner@example.com")).toBe(true);
  });
});
