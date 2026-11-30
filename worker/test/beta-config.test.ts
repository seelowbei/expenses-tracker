import { describe, expect, it } from "vitest";
import { parseBetaConfig } from "../src/config/beta";

const OWNER = "owner@example.com";
const isOwner = (setting: string | undefined, email: string) => parseBetaConfig({ OWNER_EMAIL: setting }).isOwner(email);
const isBlocked = (setting: string | undefined, email: string) =>
  parseBetaConfig({ BLOCKED_EMAILS: setting }).isBlocked(email);

describe("unset settings", () => {
  it("restricts everything", () => {
    const config = parseBetaConfig({});
    expect(config.isOwner(OWNER)).toBe(false);
    expect(config.isOwner("")).toBe(false);
    expect(config.isBlocked(OWNER)).toBe(false);
    expect(config.isBlocked("")).toBe(false);
    expect(config.maxUsers).toBe(0);
    expect(config.dailyUploadLimit).toBe(0);
  });
});

describe("OWNER_EMAIL", () => {
  it.each([OWNER, "OWNER@Example.COM", "  owner@example.com\n"])("matches %j on either side", (value) => {
    expect(isOwner(value, OWNER)).toBe(true);
    expect(isOwner(OWNER, value)).toBe(true);
  });

  it.each(["owner@example", "owner@sub.example.com", "xowner@example.com", "owner", "@example.com", "", "  "])(
    "does not match %j",
    (email) => expect(isOwner(OWNER, email)).toBe(false),
  );

  it.each([
    "",
    "   ",
    "owner",
    "@example.com",
    "owner@",
    "owner@@example.com",
    "owner@example.com,other@example.com",
    "owner@example.com,",
    ",owner@example.com",
    "owner@example.com;other@example.com",
    "owner@example.com other@example.com",
    "Owner <owner@example.com>",
    "mailto:owner@example.com",
    '"owner@example.com"',
  ])("malformed %j means nobody is the owner", (setting) => {
    for (const email of [OWNER, "other@example.com", setting, ""]) expect(isOwner(setting, email)).toBe(false);
  });

  it("does not fold non-ASCII letters into ASCII", () => {
    const kelvinSign = "K";
    expect(isOwner("k@example.com", `${kelvinSign}@example.com`)).toBe(false);
    expect(isOwner(`${kelvinSign}@example.com`, "k@example.com")).toBe(false);
  });
});

describe("BLOCKED_EMAILS", () => {
  const list = " ,First@Example.com ,, second@example.com,\n";

  it.each(["first@example.com", " FIRST@EXAMPLE.COM ", "second@example.com"])("blocks %j", (email) =>
    expect(isBlocked(list, email)).toBe(true),
  );

  it.each(["", "  ", ",", "first", "irst@example.com", "first@example", "first@sub.example.com", list])(
    "does not block %j",
    (email) => expect(isBlocked(list, email)).toBe(false),
  );

  it.each(["", "   ", ",", " , ,, "])("blank list %j blocks nobody", (setting) => {
    expect(isBlocked(setting, "first@example.com")).toBe(false);
    expect(isBlocked(setting, "")).toBe(false);
  });

  it("keeps the valid addresses when an item is malformed", () => {
    expect(isBlocked("nonsense,second@example.com", "second@example.com")).toBe(true);
  });
});

describe.each([
  ["MAX_USERS", "maxUsers"],
  ["DAILY_UPLOAD_LIMIT", "dailyUploadLimit"],
] as const)("%s", (binding, field) => {
  const limit = (value: string) => parseBetaConfig({ [binding]: value })[field];

  it.each([
    ["0", 0],
    ["5", 5],
    ["50", 50],
    ["050", 50],
    ["9007199254740991", Number.MAX_SAFE_INTEGER],
  ])("accepts %j", (value, expected) => expect(limit(value)).toBe(expected));

  it.each([
    "", " ", "-1", "+5", "-0", "5.0", "1.5", ".5", "1e3", "0x10", "1_000", "1,000", " 5", "5 ", "5\n",
    "five", "5 users", "NaN", "Infinity", "null", "٥", "9007199254740992", "9".repeat(400),
  ])("treats %j as 0", (value) => expect(limit(value)).toBe(0));

  it("does not set the other limit", () => {
    const config = parseBetaConfig({ [binding]: "7" });
    expect(config.maxUsers + config.dailyUploadLimit).toBe(7);
  });
});
