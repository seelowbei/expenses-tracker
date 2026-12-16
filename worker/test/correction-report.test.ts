// L1 correction report (spec, "Learning from corrections"): run the operator's SQL file against seeded
// entries so it cannot silently break when the schema grows.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

declare global {
  interface ImportMeta {
    glob(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

const files = import.meta.glob("../scripts/correction-report.sql", { query: "?raw", import: "default", eager: true });
const REPORT = Object.values(files)[0] ?? "";

interface Row { section: string; metric: string; total: number | null; n: number; pct: number | null }

const USER = "report-user";
const STAMP = "2026-12-01T00:00:00.000Z";

interface Seed {
  id: string;
  raw: Record<string, unknown> | null;
  reasons?: string[] | null;
  quieted?: string[];
  prompt?: string;
  applied?: string[];
  entry: {
    merchant: string; txn_date: string; txn_time?: string | null; currency: string; total_minor: number;
    tax_minor?: number | null; category: string; source: string; confidence: number | null; reviewed: boolean;
  };
}

const raw = (over: Record<string, unknown> = {}) => ({
  merchant: "Kopitiam", txn_date: "2026-11-30", txn_time: "12:30", currency: "SGD", total: 12.5, total_text: "TOTAL 12.50",
  tax: 1.03, payment_method: "card", line_items: [], category_slug: "food-dining", confidence: 1, ...over,
});

async function seed(rows: Seed[]) {
  const db = env.DB;
  await db.prepare("INSERT INTO users (id, google_sub, email, created_at) VALUES (?, ?, ?, ?)").bind(USER, "sub-report", "report@example.com", STAMP).run();
  await db.batch(rows.flatMap(({ id, raw, reasons, quieted, prompt, applied, entry: e }) => [
    db.prepare("INSERT INTO receipts (id, user_id, mime_type, size_bytes, sha256, status, raw_extraction, review_reasons, suppressed_reasons, prompt_version, applied_rule_ids, created_at) VALUES (?, ?, 'image/jpeg', 1, ?, 'done', ?, ?, ?, ?, ?, ?)")
      .bind(id, USER, `sha-${id}`, raw && JSON.stringify(raw), reasons ? JSON.stringify(reasons) : null, quieted ? JSON.stringify(quieted) : null,
        prompt ?? null, applied ? JSON.stringify(applied) : null, STAMP),
    db.prepare(`INSERT INTO ledger_entries (id, user_id, receipt_id, category_id, merchant, txn_date, txn_time, currency, total_minor, tax_minor,
        confidence, source, created_at, updated_at, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(`e-${id}`, USER, id, `sys_${e.category}`, e.merchant, e.txn_date, e.txn_time ?? null, e.currency, e.total_minor,
        e.tax_minor ?? null, e.confidence, e.source, STAMP, STAMP, e.reviewed ? STAMP : null),
  ]));
}

const exact = { merchant: "Kopitiam", txn_date: "2026-11-30", txn_time: "12:30", currency: "SGD", total_minor: 1250, tax_minor: 103, category: "food-dining", confidence: 1, reviewed: true };

describe("correction report", () => {
  it("is one statement with no semicolon, so it can be passed to wrangler as --command", () => {
    expect(REPORT).toContain("WITH base AS");
    expect(REPORT).not.toContain(";");
  });

  it("reports edit rates per field, unnecessary flags per reason and missed errors, as counts only", async () => {
    await seed([
      // Flagged, then only merchant spelling and category changed: the flag was unnecessary.
      { id: "r1", raw: raw({ total_text: null }), reasons: ["total_unverified"],
        entry: { ...exact, merchant: "KOPITIAM BEDOK", category: "groceries", source: "ai_edited" } },
      // Flagged twice, total really was wrong.
      { id: "r2", raw: raw({ total: 11.5 }), reasons: ["total_mismatch", "line_items_mismatch"],
        entry: { ...exact, source: "ai_edited" } },
      // Not flagged, but the date was wrong: a missed error.
      { id: "r3", raw: raw({ txn_date: "2026-11-03" }), reasons: null, entry: { ...exact, source: "ai_edited" } },
      // Not flagged, confirmed unchanged. JPY has no decimals, tax null on both sides, case-only merchant change.
      { id: "r4", raw: raw({ currency: "jpy", total: 1200, tax: null, merchant: "Lawson " }), reasons: [],
        entry: { ...exact, merchant: "lawson", currency: "JPY", total_minor: 1200, tax_minor: null, source: "ai" } },
      // Not counted as reviewed: still unreviewed, or created from an invalid_output form.
      { id: "r5", raw: raw(), reasons: ["low_confidence"], entry: { ...exact, source: "ai", reviewed: false } },
      { id: "r6", raw: { merchant: "Partial" }, reasons: null, entry: { ...exact, source: "ai_edited", confidence: null } },
      // L3 quieted line_items_mismatch: once rightly (confirmed unchanged), once wrongly (total edited), once never reviewed.
      { id: "q1", raw: raw(), reasons: null, quieted: ["line_items_mismatch"], prompt: "2026-12-16", entry: { ...exact, source: "ai" } },
      // q2 also had a format rule applied: its kept fix differs from the model's total.
      { id: "q2", raw: raw({ total: 11.5 }), reasons: null, quieted: ["line_items_mismatch"], prompt: "2026-12-16", applied: ["rule-1"], entry: { ...exact, source: "ai_edited" } },
      { id: "q3", raw: raw(), reasons: null, quieted: ["line_items_mismatch"], entry: { ...exact, source: "ai", reviewed: false } },
      // Not from the model at all.
      { id: "r7", raw: raw(), reasons: null, entry: { ...exact, source: "manual" } },
    ]);

    const { results } = await env.DB.prepare(REPORT).all<Row>();
    const get = (section: string, metric: string) => {
      const row = results.find((r) => r.section === section && r.metric === metric);
      return row && { total: row.total, n: row.n, pct: row.pct };
    };

    expect(get("population", "reviewed")).toEqual({ total: null, n: 6, pct: null });
    expect(get("population", "unreviewed")).toEqual({ total: null, n: 2, pct: null });
    expect(get("population", "invalid_output")).toEqual({ total: null, n: 1, pct: null });
    expect(get("population", "flagged")).toEqual({ total: 6, n: 2, pct: 33.3 });
    expect(get("population", "quieted")).toEqual({ total: 6, n: 2, pct: 33.3 });
    expect(get("population", "quieted_unreviewed")).toEqual({ total: null, n: 1, pct: null });
    expect(get("population", "any_field_edited")).toEqual({ total: 6, n: 4, pct: 66.7 });

    expect(get("field", "merchant")).toEqual({ total: 6, n: 1, pct: 16.7 });
    expect(get("field", "txn_date")).toEqual({ total: 6, n: 1, pct: 16.7 });
    expect(get("field", "txn_time")).toEqual({ total: 6, n: 0, pct: 0 });
    expect(get("field", "currency")).toEqual({ total: 6, n: 0, pct: 0 });
    expect(get("field", "total")).toEqual({ total: 6, n: 2, pct: 33.3 });
    expect(get("field", "tax")).toEqual({ total: 6, n: 0, pct: 0 });
    expect(get("field", "category")).toEqual({ total: 6, n: 1, pct: 16.7 });

    expect(get("reason", "total_unverified")).toEqual({ total: 1, n: 1, pct: 100 });
    expect(get("reason", "total_mismatch")).toEqual({ total: 1, n: 0, pct: 0 });
    expect(get("reason", "line_items_mismatch")).toEqual({ total: 1, n: 0, pct: 0 });
    expect(get("reason", "low_confidence")).toBeUndefined();

    // Quieted entries are counted apart: one of the two reviewed ones hid a wrong total.
    expect(get("quieted", "line_items_mismatch")).toEqual({ total: 2, n: 1, pct: 50 });
    expect(get("unflagged", "core_field_edited")).toEqual({ total: 2, n: 1, pct: 50 });

    // Model accuracy on total, date and currency, with and without format rules and per prompt version.
    expect(get("rules", "applied")).toEqual({ total: 1, n: 1, pct: 100 });
    expect(get("rules", "not_applied")).toEqual({ total: 5, n: 2, pct: 40 });
    expect(get("prompt", "none")).toEqual({ total: 4, n: 2, pct: 50 });
    expect(get("prompt", "2026-12-16")).toEqual({ total: 2, n: 1, pct: 50 });

    // Aggregates only: nothing user-identifying or receipt-derived leaves the database.
    const out = JSON.stringify(results);
    for (const secret of ["Kopitiam", "KOPITIAM", "Lawson", "lawson", USER, "report@example.com", "1250", "12.5"]) {
      expect(out).not.toContain(secret);
    }
  });
});
