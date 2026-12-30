# Expense Tracker — Technical Spec

Nov 9, 2026

**Revisions**

- Dec 16, 2026: learning from corrections: a read-only correction report (L1, implemented); format rules learned from users' corrections, shared once enough users agree and personal from a user's own corrections, applied as fixes that always go to review (L2); soft review flags quieted per user and format after repeated unnecessary reviews (L3). See "Learning from corrections".
- Dec 8, 2026: ledger entries without a receipt, entered by hand or posted by a monthly, quarterly or yearly recurring rule, for spending with no invoice such as insurance premiums paid by direct debit; a new default category, Insurance. See "Manual and recurring entries".
- Dec 1, 2026 (public beta): the production user cap is 5, not 50; after its retries a failed receipt can be uploaded again the next day, and any failed receipt with its file in Drive can be entered by hand; 10 custom categories per user; a full Drive is reported; ended sessions are purged; invocation logs are off (plan, D31–D37).
- Nov 30, 2026 (public beta, planned; each part is in code once its task in `documents/Beta release plan.md` is done): production opens to the public, capped at 50 users (5 since Dec 1, 2026); 5 upload or retry slots per user per Singapore day, unlimited for the owner; 3 manual retries per receipt; account deletion; a block list; separate Google Cloud projects for staging and production. See "Public beta".
- Nov 11, 2026 (M3): the consumer itself sets `failed` on the last delivery (no DLQ consumer; the DLQ only catches crashed Workers, and the daily cron fails receipts left in `processing` for over an hour); post-validation reasons are stored in `receipts.review_reasons`; `POST /api/receipts/:id/retry` ships in M3; a failed queue send at upload parks the receipt for the cron; the cron also re-sends receipts queued longer than the queue's 24 h retention; a receipt whose Drive file was deleted can be uploaded again.
- Nov 10, 2026 (M2): OAuth uses `oauth4webapi` instead of `arctic`, which npm marks as no longer supported; logout deletes all of the user's sessions; the resumable upload for files over 5 MB is deferred to M5 (until then `413 file_too_large`); the app never deletes, trashes or overwrites Drive files, so deleting a ledger entry keeps its file (was: optional `files.delete`).
- Nov 10, 2026: capture the transaction time when the receipt prints one (`txn_time`); record Workers AI usage (tokens, estimated neurons) per model call in a new `ai_usage` table; extraction prompt and post-validation updated from the first M1 runs.

## Overview & scope

A web app where users sign in with Google, upload a receipt (image or PDF), and an AI agent extracts the details, classifies the expense and records it in a per-category ledger. The whole stack runs on the Cloudflare Workers Free plan, and receipt files are stored in each user's own Google Drive.

**In scope (v1)**

- Google sign-in (OpenID Connect) with `drive.file` consent
- Upload JPG, PNG, HEIC (converted in the browser) or PDF receipts, up to 5 MB (10 MB with the resumable upload, deferred past the beta)
- Extraction of merchant, date, time (when printed), total, tax, currency and line items, plus a category
- Ledger view grouped by category and month, with manual edit and re-categorise
- Entries without a receipt: added by hand, or posted by a monthly, quarterly or yearly recurring rule (see "Manual and recurring entries")
- Spending insights per currency: change vs the previous period, spending by week or month, payment-method split (see "Ledger insights")
- Workers AI usage (tokens and estimated neurons) recorded per model call, for cost tracking and the upgrade trigger
- Original file saved to `Expense Receipts/` in the user's Drive, linked from each record

**Out of scope (v1)**

- Writing to Google Sheets
- Multi-currency conversion, budgets, reports beyond the ledger insights, exports other than the ledger CSV download
- Native mobile apps (the web app should still work on mobile)

**Constraints**

- Target hosting cost of $0/month; $5/month Workers Paid is the first step up
- No servers or containers: Workers, D1, Queues and Workers AI only
- Google OAuth limited to non-sensitive scopes, so no security assessment is needed. Production is a public beta capped at 5 users; staging is limited to the owner and testers (see "Public beta")

## Architecture

A single Worker has three handlers. `fetch` serves the SPA and API; `queue` runs extraction; `scheduled` (a daily Cron Trigger at 00:05 UTC) re-enqueues receipts parked by the AI quota. D1 holds all structured data, Workers AI does the reading, and Google provides sign-in and file storage.

&#91;embedded content: architecture · Cloudflare Workers + Google\]

The upload request only saves the file to Drive and enqueues it. The queue handler fetches the file back from Drive, calls Workers AI, then writes the ledger entry to D1. No R2, KV or Durable Objects are used.

## Tech stack

The stack is a static SPA with a Hono API on a single Worker. It avoids server rendering so each request stays within the free plan's 10 ms CPU limit.

| Layer | Choice | Why |
| --- | --- | --- |
| Frontend | Vite + React + TypeScript, TanStack Query, Tailwind | Served as static assets, which are free and unlimited |
| API | Hono on Cloudflare Workers | Small, typed router built for Workers |
| Auth | `oauth4webapi` (Google OAuth/OIDC, PKCE) + own session table | Small, dependency-free, Web Crypto only; full control over refresh tokens |
| Database | Cloudflare D1 + Drizzle ORM | SQLite with typed queries; migrations via Wrangler |
| Async jobs | Cloudflare Queues (producer + consumer in the same Worker) | Decouples slow AI calls from the upload request |
| AI | Workers AI: `@cf/google/gemma-4-26b-a4b-it` for images (thinking off); `env.AI.toMarkdown()` + a text LLM for PDFs | Free 10,000 neurons/day; no external API key |
| File storage | Google Drive API v3, `drive.file` scope | Uses the user's own quota; costs $0 |
| Validation | Zod (request bodies + LLM output schema) | One schema for both API and agent output |
| Tooling | Wrangler, pnpm, Vitest + `@cloudflare/vitest-plugin` (formerly `vitest-pool-workers`), GitHub Actions | Local emulation of D1/Queues; CI deploys |
| Infrastructure | Pulumi (TypeScript, Pulumi Cloud state) + `@pulumi/cloudflare` | Typed, reviewable infra; long-lived resources split from per-release deploys |

## Data model (D1)

D1 is the source of truth for the ledger. Drive only holds the original files, so a file deleted in Drive never loses ledger data. Amounts are stored as integer minor units (cents), dates as ISO-8601 text, and the transaction time as local wall-clock `HH:MM` exactly as printed (receipts carry no time zone, so it is never converted).

```sql
CREATE TABLE users (
  id              TEXT PRIMARY KEY,          -- uuid
  google_sub      TEXT NOT NULL UNIQUE,
  email           TEXT NOT NULL,
  name            TEXT,
  default_currency TEXT NOT NULL DEFAULT 'SGD',
  drive_folder_id TEXT,                      -- 'Expense Receipts' folder
  refresh_token_enc TEXT,                    -- AES-GCM ciphertext, base64
  drive_status    TEXT NOT NULL DEFAULT 'connected', -- connected | disconnected
  created_at      TEXT NOT NULL
);

CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,              -- sha256 of cookie token
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TEXT NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE categories (
  id        TEXT PRIMARY KEY,
  user_id   TEXT REFERENCES users(id) ON DELETE CASCADE, -- NULL = system default
  slug      TEXT NOT NULL,
  name      TEXT NOT NULL,
  UNIQUE (user_id, slug)
);

CREATE TABLE receipts (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  drive_file_id  TEXT,
  drive_link     TEXT,
  mime_type      TEXT NOT NULL,
  size_bytes     INTEGER NOT NULL,
  sha256         TEXT NOT NULL,              -- duplicate detection
  status         TEXT NOT NULL,              -- uploading | queued | processing | done | needs_review | failed
  attempts       INTEGER NOT NULL DEFAULT 0,
  error          TEXT,
  raw_extraction TEXT,                       -- parsed Extraction JSON (after normalisation, before user edits): audit + accuracy;
                                             -- after a failed repair, the fields that did parse (unvalidated), to pre-fill review
  retry_after    TEXT,                       -- ISO-8601 UTC; set when parked for the AI quota (status queued), cleared on re-enqueue
  review_reasons TEXT,                       -- JSON array of post-validation reasons (e.g. ["total_mismatch","repaired"]); set with needs_review
  prompt_version TEXT,                       -- PROMPT_VERSION that produced raw_extraction (L2a); NULL before Dec 2026
  applied_rule_ids TEXT,                     -- JSON array of format rule IDs applied (L2c); tables in "Learning from corrections"
  suppressed_reasons TEXT,                   -- JSON array of soft review reasons L3 quieted; NULL if none
  created_at     TEXT NOT NULL,
  UNIQUE (user_id, sha256)
);
CREATE INDEX idx_receipts_user_status ON receipts(user_id, status);

CREATE TABLE ledger_entries (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receipt_id    TEXT UNIQUE REFERENCES receipts(id) ON DELETE SET NULL,
  category_id   TEXT NOT NULL REFERENCES categories(id),
  merchant      TEXT NOT NULL,
  txn_date      TEXT NOT NULL,               -- YYYY-MM-DD
  txn_time      TEXT,                        -- HH:MM, 24-hour local time as printed; NULL if not printed
  currency      TEXT NOT NULL,               -- ISO 4217
  total_minor   INTEGER NOT NULL,
  tax_minor     INTEGER,
  payment_method TEXT,
  line_items    TEXT,                        -- JSON array
  confidence    REAL,                        -- 0..1 from the agent
  source        TEXT NOT NULL,               -- ai | manual | ai_edited | recurring
  notes         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  reviewed_at   TEXT,                        -- explicit human confirmation; NULL until reviewed
  recurring_id  TEXT REFERENCES recurring_expenses(id) ON DELETE SET NULL -- the rule that posted it
);
CREATE INDEX idx_ledger_user_cat_date ON ledger_entries(user_id, category_id, txn_date);
CREATE INDEX idx_ledger_user_date ON ledger_entries(user_id, txn_date, txn_time);
-- A rule posts at most one entry per date, so a repeated or catching-up cron cannot double-post.
CREATE UNIQUE INDEX idx_ledger_recurring_date ON ledger_entries(recurring_id, txn_date) WHERE recurring_id IS NOT NULL;

-- See "Manual and recurring entries": a repeating expense with no invoice, e.g. an insurance premium by direct debit.
CREATE TABLE recurring_expenses (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id    TEXT NOT NULL REFERENCES categories(id),
  merchant       TEXT NOT NULL,              -- e.g. the insurer
  currency       TEXT NOT NULL,              -- ISO 4217; fixed for the rule's life
  total_minor    INTEGER NOT NULL,
  payment_method TEXT,
  notes          TEXT,                       -- e.g. the policy number
  frequency      TEXT NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'yearly')),
  day_of_month   INTEGER NOT NULL CHECK (day_of_month BETWEEN 1 AND 31), -- the day of start_date; clamped to the month's last day
  start_date     TEXT NOT NULL,              -- YYYY-MM-DD, the first occurrence
  end_date       TEXT,                       -- YYYY-MM-DD, inclusive; NULL = open-ended
  next_due_date  TEXT,                       -- next date to post; NULL once ended
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX idx_recurring_due ON recurring_expenses(next_due_date);
CREATE INDEX idx_recurring_user ON recurring_expenses(user_id);

-- One row per Workers AI call (extraction, repair, PDF conversion), including failed calls.
-- Holds counts only, never receipt content. Neurons are an estimate; Cloudflare's dashboard is authoritative.
CREATE TABLE ai_usage (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receipt_id        TEXT REFERENCES receipts(id) ON DELETE SET NULL, -- usage history outlives the receipt
  attempt           INTEGER NOT NULL,          -- receipts.attempts when the call was made
  kind              TEXT NOT NULL,             -- extract | repair | to_markdown
  model             TEXT NOT NULL,             -- e.g. @cf/google/gemma-4-26b-a4b-it, toMarkdown
  input_mode        TEXT,                      -- image | pdf_text
  prompt_tokens     INTEGER,                   -- NULL when the model returns no usage block
  completion_tokens INTEGER,
  neurons_est       REAL,                      -- tokens x per-model rate at call time; NULL if tokens unknown
  latency_ms        INTEGER NOT NULL,
  outcome           TEXT NOT NULL,             -- ok | invalid_output | ai_error | quota_exceeded
  error_code        TEXT,                      -- Workers AI code (e.g. 4006) or our code; never message text
  created_at        TEXT NOT NULL              -- ISO-8601 UTC
);
CREATE INDEX idx_ai_usage_created ON ai_usage(created_at);
CREATE INDEX idx_ai_usage_user_created ON ai_usage(user_id, created_at);
CREATE INDEX idx_ai_usage_receipt ON ai_usage(receipt_id);

-- One row per daily slot used (see "Public beta"). These rows are what is counted, so nothing restores a slot.
CREATE TABLE usage_events (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receipt_id  TEXT REFERENCES receipts(id) ON DELETE SET NULL,
  kind        TEXT NOT NULL,                 -- upload | retry
  day         TEXT NOT NULL,                 -- YYYY-MM-DD, Singapore
  created_at  TEXT NOT NULL                  -- ISO-8601 UTC
);
CREATE INDEX idx_usage_events_user_day ON usage_events(user_id, day);
CREATE INDEX idx_usage_events_receipt_kind ON usage_events(receipt_id, kind);

-- Accounts deleted today (see "Account deletion"). No user_id: a row outlives the account it came from.
CREATE TABLE deleted_accounts (
  sub_hash    TEXT PRIMARY KEY,              -- keyed hash of the Google subject, hex
  expires_at  TEXT NOT NULL                  -- next Singapore midnight, ISO-8601 UTC
);

-- The block list (see "Public beta"), edited by hand with `wrangler d1 execute`; no API writes it.
-- No user_id: a block outlives the account and also stops an address that never signed up.
CREATE TABLE blocked_emails (
  email       TEXT PRIMARY KEY,              -- trimmed, ASCII-lowercased (enforced by a CHECK)
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
```

**Why one row per call:** a receipt can take an extraction call, a repair call, a PDF conversion, and further calls on queue retries. Per-call rows give per-receipt cost (`SUM … GROUP BY receipt_id`), daily neurons against the free cap (`SUM(neurons_est) … GROUP BY substr(created_at, 1, 10)`, UTC days match the quota reset), and repair and failure rates, without double counting. Tokens are stored alongside the estimate so neurons can be recomputed if Cloudflare changes its rates.

Default categories seeded by migration: Food & Dining, Groceries, Transport, Travel, Utilities, Housing, Shopping, Health, Entertainment, Education, Subscriptions, Business, Other. Insurance was added later (see "Manual and recurring entries"). Users can add their own; the agent is given the user's full category list.

## Key flows

Uploads return as soon as the file is saved to Drive and queued. Extraction then runs in the queue consumer, and the UI polls for status.

**1. Sign in with Google**

1. `GET /auth/google` creates `state` and a PKCE `code_verifier`, stores both in a short-lived signed cookie, and redirects to Google with scopes `openid email profile https://www.googleapis.com/auth/drive.file`, `access_type=offline` and `prompt=consent`. `prompt=consent` only needs to be sent on first login or when no refresh token is stored.
2. `GET /auth/google/callback` verifies `state`, exchanges the code, and validates the ID token (`iss`, `aud`, `exp`, `email_verified`).
3. Upsert `users` by `google_sub`. Encrypt the refresh token with AES-GCM using `TOKEN_ENC_KEY` and store it.
4. If `drive_folder_id` is empty, create the folder in Drive and save its id. Its name comes from `DRIVE_FOLDER_NAME`: `Expense Receipts` in production, `Expense Receipts (<env>)` elsewhere, because testers use the same Google accounts in every environment.
5. Create a session: a random 32-byte token goes in an `HttpOnly; Secure; SameSite=Lax` cookie named `__Host-session` (Path=/, no Domain), its SHA-256 is stored in `sessions`, and it expires after 30 days with sliding renewal.

**2. Upload a receipt**

1. The browser checks type and size. It converts HEIC to JPEG and resizes images to a maximum 2000 px long edge at about 80% JPEG quality, which keeps most images under 1 MB.
2. `POST /api/receipts` (multipart) computes the SHA-256. A duplicate returns `409` with the existing receipt id, even with no daily slot left.
3. Insert `receipts` with status `uploading`, if a daily slot is left (see "Public beta").
4. Get an access token from the refresh token (cached in memory per isolate until expiry), then upload to Drive with `uploadType=multipart` and `parents=[drive_folder_id]`. Files are named `YYYY-MM-DD_<receiptId>.<ext>`.
5. Save `drive_file_id` and `webViewLink`, set status to `queued` and record the slot used in the same batch, then send `{ receiptId, userId }` to `RECEIPT_QUEUE`. Return `202` with the receipt.
6. Files over 5 MB: the Worker creates a Drive resumable session and returns its URL, the browser uploads directly, then calls `POST /api/receipts/:id/complete`.

**3. Extract and classify (queue consumer)**

1. Set status to `processing` and increment `attempts`.
2. Download the file from Drive with `files.get?alt=media`.
3. PDF: run `env.AI.toMarkdown()` to get text, then a text LLM call with the extraction prompt. If the text is empty (a scanned PDF), fail with `unsupported_scanned_pdf` in v1.
4. Image: one vision LLM call with the extraction prompt.
5. Validate with Zod. If invalid, retry once with a repair prompt that includes the validation errors.
6. Valid: insert `ledger_entries` (`source='ai'`). Status is `done` when post-validation finds no review reason, otherwise `needs_review` (see "Post-validation rules").
7. Still invalid after the repair call: insert **no** ledger entry. Store the fields that did parse in `receipts.raw_extraction`, set status `needs_review` and `error='invalid_output'`, and ack the message. The review form is pre-filled from those fields (in the M1 eval, only the date was unreadable), and the entry is created with `source='ai_edited'` when the user saves.
8. Workers AI quota exhausted: park the receipt and ack the message; it does not use a queue retry (see "When a limit is hit").
9. Any other error (Drive 429/5xx, other Workers AI errors): status back to `queued` with the error code, and `msg.retry({ delaySeconds })` with backoff of 30 s, 2 min, 10 min. On the last delivery (after 3 retries, `max_retries: 3`) the consumer sets `failed` and acks. Errors a retry can't fix fail at once: `unsupported_scanned_pdf`, `pdf_conversion_failed`, `drive_file_missing` (the user deleted the file; uploading it again reuses the row), `file_too_large` (the Drive file was replaced with one over the 10 MB limit; the consumer never buffers more), `drive_disconnected`. The DLQ only receives messages whose Worker crashed; the daily cron marks receipts still `processing` an hour after upload as `failed` (`processing_timeout`).
10. Every Workers AI call in steps 3–5 writes one `ai_usage` row, whatever the outcome (including quota and invalid-output failures). Rows are written in the same D1 `batch()` as the receipt's status update, so usage is never lost when a later step fails.

**4. Review and ledger**

1. The ledger page calls `GET /api/ledger?from&to&category`, grouped by category with monthly totals computed in SQL and grouped by currency (GROUP BY category\_id, month, currency); amounts in different currencies are never summed together.
2. Entries in `needs_review` are highlighted at the top. The user edits fields or changes the category, and the entry's `source` becomes `ai_edited`. Receipts in `needs_review` with no entry yet (invalid output) show the pre-filled form; saving creates the entry.
3. Deleting an entry removes it from D1 only. The Drive file stays: the app never deletes, trashes or overwrites Drive files (see "Security & privacy"), and the user can remove it in Drive themselves.

## Extraction agent

The agent is a single structured-output call per receipt, plus at most one repair call; it uses no tools and no conversation loop. One model serves both paths, so the prompt and schema are shared and tested once.

**Model (Nov 20, 2026):** `@cf/google/gemma-4-26b-a4b-it` replaced `@cf/meta/llama-3.2-11b-vision-instruct`. On the 12-receipt eval, Llama 3.2 reached 91.7% on total and date but kept merging a discount row into the item above it and dropping vouchers. Gemma 4 scored 100% on total and date in two runs, extracted the discount receipts' line items correctly, needed no repair calls, and cost about 14 neurons per receipt instead of about 38 (from its reported tokens). Llama 4 Scout was slower (~43 s), costlier (~90 neurons) and less accurate. Gemma 4 reasons by default and spends the whole token budget doing so, so every call sends `chat_template_kwargs: { enable_thinking: false }`; it replies OpenAI-style (`choices[0].message.content`), which the agent reads alongside the older `response` field. The eval can still run other models with `--model` (dev routes only).

| Input | Pre-processing | Model call |
| --- | --- | --- |
| Image (JPG/PNG) | Resized in the browser | `@cf/google/gemma-4-26b-a4b-it` with the image + prompt |
| PDF (text) | `env.AI.toMarkdown()` | Same model, text-only, with the markdown + prompt |
| PDF (scanned) | Empty markdown | v1: fail with a clear message; v2: render page 1 to an image client-side |

**System prompt (strict, short)**

The first M1 runs showed the model replying in prose, leaving dates as `09/11/2026` and using unit prices for line items. The rules below fix those. A 10-receipt round then showed the model copying example dates into answers and reordering day/month wrongly even when told to prefer DD/MM (09/11/2026 -> 2026-09-11), so it now copies the date exactly as printed and code converts it (see normalisation). The same round added the tax rules (GST-inclusive is still tax; surcharges are not; nothing printed -> null) and the "after discounts and vouchers" total rule. The Nov 16 run showed discounts still going wrong (positive discount amounts, dropped voucher lines, subtotal taken as total), so the line-item rule now asks for discount lines as negative items and the total rule rules out subtotals. The discount rules carry no example amounts: with them, the model added the example voucher to a receipt that had none. `total_text` asks the model to copy the line it read the total from, so code can check the total (see post-validation); the JSON shape of the schema is appended after them, and the user message repeats "Reply with only the JSON object, starting with `{`".

```text
You extract data from a single purchase receipt. Output ONLY one JSON object matching the schema. No prose, no markdown, no code fences. The first character of your reply must be "{" and the last must be "}".
Rules:
- Use values printed on the receipt. Never guess. Unknown -> null.
- total = final amount paid incl. tax and tips, after every discount, voucher and promo. Never a subtotal or an amount printed above a discount line.
- total_text = the line you read total from, copied exactly as printed: its label and amount. Not printed -> null.
- tax = the tax amount printed (also when prices are tax-inclusive, e.g. "Inclusive of 9% GST ($0.37)" -> 0.37). Fees, surcharges, service charges and discounts are not tax. No tax amount printed -> null, not 0. Ignore struck-through prices.
- date: the one transaction date copied exactly as printed, with the year. Keep the printed order and separators; do not reorder or reformat it. If several dates are printed, use the payment, transaction, order, invoice or issue date. Never a travel, check-in/check-out, booking period, return, expiry, validity or print date, and never a date range.
- time: HH:MM, 24-hour, the transaction time printed on the receipt (6:19 PM -> "18:19", 01:14 pm -> "13:14", 9:05 AM -> "09:05"). Not printed -> null. Never use a print, opening-hours or validity time.
- currency: ISO 4217. If no symbol/code, use {{default_currency}}.
- line_items: one per item line; amount = the line total charged (after quantity), not the unit price. A discount printed inside an item line is already in its amount: one positive item at the price after the discount. A discount, voucher, promo or rebate printed on its own line is its own line item with a NEGATIVE amount. Only list discounts printed on this receipt. Never list subtotal, total, tax, payment or change lines.
- amounts_seen: every summary line printed below the items (subtotal, discount, voucher, service charge, tax, rounding, total, paid, change), top to bottom, each with its label and amount as printed. Never item lines. None printed -> [].
- category_slug: exactly one of: {{category_slugs}}. Pick the closest fit; "other" only if none fits.
- confidence: 0..1, your certainty that merchant, date and total are all correct.
```

The repair prompt lists one plain-language fix per failing field (e.g. `txn_date must be the one payment or transaction date copied exactly as printed, including day, month and year; not a travel date or a date range.`) rather than raw Zod messages, which the model ignored.

**Output schema (Zod)**

```ts
const Extraction = z.object({
  merchant: z.string().min(1).max(120),
  txn_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  txn_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable(), // HH:MM 24-hour, local
  currency: z.string().length(3),
  total: z.number().nonnegative(),
  total_text: z.string().max(200).nullable(), // line the total was read from, as printed; checked in code
  tax: z.number().nonnegative().nullable(),
  payment_method: z.enum(["cash", "card", "ewallet", "bank_transfer", "other"]).nullable(),
  line_items: z.array(z.object({ description: z.string(), amount: z.number() })).max(50),
  category_slug: z.string(),
  amounts_seen: z.array(z.object({ label: z.string().min(1).max(40), amount: z.number() })).max(12), // L2a
  confidence: z.number().min(0).max(1),
});
```

**Normalisation before Zod (code, mechanical only)**

- Omitted nullable keys (`tax`, `txn_time`, `payment_method`) become `null`; omitted `line_items` becomes `[]`.
- Numeric strings become numbers; currency is upper-cased.
- A positive line item whose description names a discount (discount, voucher, coupon, promo, rebate, cashback, "N% off") becomes negative, because the model often drops the printed minus sign. Descriptions that also print a price (`Bento Rice $3.50 (Discount -$1.00)`) are items with the discount already applied and stay positive.
- Savings counted twice (Dec 16, 2026): some layouts print item prices after their deals and then a savings summary (Kopitiam digital receipts: `$5.31` with `$5.90` struck through, then "Savings from deals -$0.69"), which the model lists as a negative item, so every such receipt failed the line-item check. When the line items add up to neither `total` nor `total - tax` (within half a cent), but the positive items alone do, the negative lines are dropped. `total` never changes, and items that already add up (a full-price receipt with a real discount line) are left alone. On the 12-receipt eval (Dec 16) the Kopitiam receipt moved from `needs_review` to `done`, total and date stayed at 100%, and no other receipt's items were dropped.
- `total_text` is trimmed and capped at 200 characters; empty or missing becomes `null`. It is a check field, so it never fails an extraction.
- `amounts_seen` keeps only entries with a non-empty label (trimmed, capped at 40 characters) and a numeric amount (numeric strings are converted), at most 12; missing or not an array becomes `[]`. It never fails an extraction.
- `payment_method` is mapped to the enum by keyword ("Apple Pay" -> `ewallet`, "VISA" / "NETS" -> `card`, "PayNow" -> `bank_transfer`); any other string becomes `other`, because payment method must never fail an otherwise good extraction.
- `txn_date` arrives as printed and becomes `YYYY-MM-DD` in code. All-number dates (`DD/MM/YYYY`, `-`, `.`, two-digit years as 20YY) are day-first unless the second number can only be a day (e.g. `11/25/2026`), or year-first when they start with four digits; the first separated date in the string wins, so trailing POS codes are ignored. Month names set the month (`Sep-03-2026`, `October 27, 2026`, `12 Oct 26`). Compact stamps are `DDMMYY`, `YYYYMMDD` or `DDMMYYYY`, alone or first before POS codes (`070726 19221 0204 8889`). Weekdays and times are dropped. Anything else fails the schema and goes to the repair call; the parse error quotes the copied date (max 32 chars) so eval runs show which format to support.
- Times: `6:19 PM` / `06:19pm` become `18:19`; `18:19:42` drops the seconds. A time that still doesn't parse becomes `null`, because time is optional and must never fail an otherwise good extraction.

**Post-validation rules (code, not LLM)**

- `category_slug` must be in the user's list; otherwise map it to `other` and set `needs_review`.
- `txn_date` no later than today + 1 day and no earlier than 10 years ago; otherwise `needs_review`.
- If line items exist and their sum differs by more than 2% from both `total - tax` and `total` (tax-inclusive receipts, common with Singapore GST): `needs_review`. A null `tax` counts as 0.
- `total_text` vs `total`: if the copied line contains money amounts and none equals `total`, `needs_review` (`total_mismatch`). Only amounts with decimals count, so receipt numbers and quantities are ignored, except for zero-decimal currencies (JPY). Amounts equal to `tax` or printed right after a GST/VAT/SST/tax label are ignored.
- `total_text` with no amount: accepted if it has a total word (total, paid, amount, charge, due, balance, payable, 合計…), because table layouts print label and amount apart; otherwise, or when `total_text` is `null`, `needs_review` (`total_unverified`): the model could not point to the total line.
- `total_text` labelled as a subtotal, "before discount/voucher/GST" or "excl.": `needs_review` (`total_is_subtotal`).
- The extraction needed the repair call: `needs_review` (`repaired`).
- `confidence < 0.7`: `needs_review`. In the M1 eval the model reported 1.0 for every receipt, including wrong ones, so in practice review comes from the code checks above, not from confidence.
- `txn_time` never forces review.
- Convert to minor units with the currency's exponent (JPY 0, SGD/USD 2) before insert.

**Usage accounting**

- Each call's `usage.prompt_tokens` / `usage.completion_tokens` (returned by the vision model) go to `ai_usage`.
- `neurons_est` = tokens × the model's per-token rate, kept as a constant per model in `src/agent/` and derived from Cloudflare's published prices at $0.011 per 1,000 neurons. For `@cf/google/gemma-4-26b-a4b-it`: $0.10/M input → ~0.00909 neurons/token, $0.30/M output → ~0.0273 neurons/token. For `@cf/meta/llama-3.2-11b-vision-instruct` (eval only): $0.0485/M input → ~0.00441 neurons/token, $0.676/M output → ~0.0615 neurons/token.
- `toMarkdown()` rows record the converter's estimated `tokens` with `neurons_est = 0` (free for PDFs per the docs; confirm against the dashboard in M1).

**Evaluation before launch**

The plan was a 50-receipt test set (local receipts, mixed images and PDFs, a few crumpled or faded) with hand-labelled JSON. Labels include `txn_time` (`null` when none is printed). Track per-field accuracy (including time), category accuracy, repair rate and neurons per receipt. Target at least 90% on total and date; time is reported but has no target. If the model misses the target, fall back to an external vision model via AI Gateway on `needs_review` cases only.

**Decision (Nov 10, 2026): provisional go on 10 receipts.** Only 10 local receipts were available. The eval passed (date 90%, total 90%, about 43 neurons per receipt; details in `documents/M1 eval results.md`), but at that size the result is weak evidence. So:

- The 10 labelled receipts are kept as a regression set; re-run the eval after every prompt, schema or normalisation change.
- Real accuracy comes from the users' own corrections once M3/M4 exist. `receipts.raw_extraction` keeps the parsed extraction, and `ledger_entries` holds the final values, so a per-field comparison (merchant, date, time, total, tax, currency, category) for entries with `source` `ai` or `ai_edited` gives the edit rate per field. Count only entries with non-null `reviewed_at`: a wrong value in an unreviewed `done` entry is not yet a correction.
- The AI Gateway fallback is decided from that edit rate, not from the 10-receipt eval.

First M1 measurement (one digital Kopitiam receipt, after the prompt fixes): 1 call, 6,831 input + 106 output tokens, ~37 neurons, 4.2 s, all fields correct. The image accounts for almost all input tokens.

## API

All `/api/*` routes need a valid session cookie and are scoped to the session's `user_id`. State-changing routes also check `Origin` against `APP_ORIGIN`.

| Method | Path | Purpose | Response |
| --- | --- | --- | --- |
| GET | `/auth/google` | Start OAuth | 302 to Google |
| GET | `/auth/google/callback` | Finish OAuth, create session | 302 to `/` |
| POST | `/auth/logout` | Delete all of the user's sessions | 204 |
| GET | `/api/me` | Profile, Drive status, default currency; `uploads` slots (beta) | 200 |
| DELETE | `/api/me` | Delete the account (beta) | 200 `{ googleRevoked }` |
| POST | `/api/receipts` | Multipart upload (≤ 5 MB) | 202 receipt / 409 duplicate / 409 `retry_limit_reached` (beta) / 429 `daily_limit_reached` (beta) |
| POST | `/api/receipts/resumable` (deferred) | Start Drive resumable upload (> 5 MB) | 200 `{ receiptId, uploadUrl }` |
| POST | `/api/receipts/:id/complete` (deferred) | Confirm resumable upload, enqueue | 202 |
| GET | `/api/receipts?status=&cursor=&limit=` | Paginated receipt metadata (polling and review inbox) | 200 |
| GET | `/api/receipts/:id` | Owned receipt, entry ID and safe partial review draft | 200 |
| POST | `/api/receipts/:id/review` | Create a missing entry: invalid-output review, or a failed receipt entered by hand | 201 / 409 |
| POST | `/api/receipts/:id/retry` | Re-enqueue a failed receipt that still has its Drive file | 202 / 409 `not_retryable` / 409 `reupload_required` / 409 `retry_limit_reached` (beta) / 429 `daily_limit_reached` (beta) |
| GET | `/api/ledger?from=&to=&category=` | Entries + totals by category/month | 200 |
| POST | `/api/ledger` | Create an entry with no receipt | 201 |
| GET | `/api/ledger/insights?from=&to=&category=` | Daily and payment-method totals for the insights | 200 |
| GET | `/api/ledger/export?from=&to=&category=` | CSV download of every entry in the filtered range | 200 `text/csv` / 422 `export_too_large` |
| PATCH | `/api/ledger/:id` | Edit fields / category | 200 |
| DELETE | `/api/ledger/:id` | Delete entry (the Drive file is kept) | 204 |
| GET / POST | `/api/categories` | List / add categories | 200 / 201 |
| GET / POST | `/api/recurring` | List / add recurring rules | 200 / 201 / 409 `recurring_limit_reached` |
| PATCH | `/api/recurring/:id` | Edit or end a rule; future entries only | 200 / 409 `rule_changed` |
| DELETE | `/api/recurring/:id` | Delete a rule; posted entries stay | 204 / 409 `rule_changed` |

The UI polls `GET /api/receipts?status=queued,processing` every 3 s while anything is pending, and stops when nothing is.

Ledger entries carry `txn_time` (`"HH:MM"` or `null`). `GET /api/ledger` orders entries by `txn_date` then `txn_time` (entries without a time last within their day), and `PATCH /api/ledger/:id` accepts `txn_time` (`"HH:MM"` or `null`) like any other field. AI usage has no API in v1; it is stored for later reporting and queried with `wrangler d1 execute` until then.

### Public beta (November 30, 2026)

In code once its task is marked Done in `documents/Beta release plan.md`, which also has the order and acceptance checks.

**Configuration.** Optional in Pulumi, so a missing value restricts the app instead of failing a deploy. Missing or malformed values give the result in the last column. Emails are never committed: the repository is public.

| Binding | Pulumi key | Kind | If unset |
| --- | --- | --- | --- |
| `OWNER_EMAIL` | `ownerEmail` | secret | Nobody is the owner |
| `MAX_USERS` | `maxUsers` | plain text (production: 5) | 0: no new accounts |
| `DAILY_UPLOAD_LIMIT` | `dailyUploadLimit` | plain text (5) | 0: no uploads except the owner's |

Emails match case-insensitively against the Google-verified address stored at the last sign-in.

**User cap.** The cap counts rows in `users`, so deleting an account frees its place. Existing users can always sign in. The owner counts but is never refused. New accounts are created by one conditional insert, so concurrent sign-ins cannot exceed the cap. A refusal is `signup_full`; it stores nothing and creates no Drive folder.

**Blocking.** An address is blocked when it is in the `blocked_emails` table, which replaced the `BLOCKED_EMAILS` binding on Dec 2, 2026. The table is managed by hand, with no deploy and no UI:

```bash
pnpm --filter worker exec wrangler d1 execute expense-production --remote --command "INSERT INTO blocked_emails (email) VALUES ('someone@example.com')"
```

Deleting the row unblocks. The `CHECK` refuses a row with capitals or surrounding spaces, so a typed address cannot silently fail to match. Every check reads D1, so a block takes effect on the next request. Blocked accounts get `account_blocked` at sign-in and on every `/api/*` request, which also ends their sessions. The queue consumer and the cron skip their receipts before any Drive or AI call: the consumer parks the receipt (`queued`, `error='account_blocked'`, `retry_after` set) and acks, and the cron does not send a blocked user's receipts at all, so they wait unchanged and the first cron run after an unblock sends them. Blocking applies to the owner too. At sign-in both the address from Google and the stored one are checked, so changing the Google address does not lift a block.

Addresses are trimmed and lowercased for ASCII letters only, both when stored and when compared, so a non-ASCII look-alike never matches.

A new sign-in refused with `signup_full`, `account_blocked` or `account_recently_deleted` revokes the Google grant it just received, best effort and with a short timeout; other sign-in failures do not. The token goes in the POST body and is never logged. An account that already has a row is never revoked this way, because revoking ends the user's grant for the whole Google Cloud project.

**Daily allowance.** Each accepted upload (file in Drive, receipt `queued`) and each manual retry uses one slot. Slots reset at 00:00 Singapore time (UTC+8). Failed uploads, duplicates, queue redeliveries and quota parking use none. Deleting an entry restores none. A receipt can be retried manually 3 times, including re-uploads after `drive_file_missing`. Once they are used, the same file can be uploaded again from the Singapore day after the last retry (not a scanned PDF): that is an upload, uses a slot and starts a new set of 3. Retries are counted from the receipt's last `upload` event. The receipt keeps its old file until the new one is in Drive, and Drive keeps both. The owner has no daily limit, but the 3-retry cap applies.

Usage is recorded in `usage_events`: `id`, `user_id` (cascade), `receipt_id` (set null), `kind` (`upload` | `retry`), `day` (`YYYY-MM-DD`, Singapore), `created_at`. Slots used are today's events plus in-flight uploads. Both limits are conditions inside the writes, and an event is written in the same batch as the status change it belongs to. An upload belongs to the day it is accepted. If an upload takes over 2 minutes and the same file is sent again, the newer request takes the receipt over: the older one gets `409 duplicate_receipt`, changes nothing and uses no slot. `429 daily_limit_reached` carries `resetsAt`. `GET /api/me` returns `uploads: { limit, used, resetsAt }`, with `limit: null` for the owner.

**Account deletion.** `DELETE /api/me` takes the strict body `{ "confirm": "DELETE" }`, with the usual session and Origin checks. One batch records the account in `deleted_accounts` and deletes the user; foreign keys cascade to everything else. The Worker then clears the cookie and cached access token and revokes the Google grant. A failed revoke does not undo the deletion and returns `googleRevoked: false`. Drive files stay with the user. An upload or manual retry that finds its account gone returns `401 account_deleted` and sends no message; a consumer in the same position acks, checking once more just before the AI call. If the account goes while the message is being sent, the consumer drops it.

`deleted_accounts` holds `sub_hash` (an HMAC of the Google subject, keyed from `SESSION_SECRET` for this purpose only) and `expires_at` (the next Singapore midnight). Until then, signing up again is refused with `account_recently_deleted`, so deleting an account cannot reset the allowance. The check is a condition inside the insert that creates an account, so a sign-in already in progress when the account is deleted cannot recreate it, and a session is only stored while its user exists. The daily cron purges expired rows, and ended sessions.

Deletion starts from the account menu. The dialog lists what goes and what stays, links to the Drive folder, exports any date range as CSV (one request per range, so it never claims to have exported everything) and requires typing DELETE. It first checks that the signed-in account is still the one it was opened for, since another tab may have switched accounts. A lost or failed response is checked against `/api/me` and never reported as a success.

**Privacy and terms.** The privacy policy and terms are hosted on the operator's site, outside this repository, at `<legalBaseUrl>/privacy` and `<legalBaseUrl>/terms` (staging `https://main-staging.cellow.space/expenses`, production `https://cellow.space/expenses`). Their copy changes there without a deploy of the app. Pulumi config `legalBaseUrl` becomes `LEGAL_BASE_URL`; local uses staging's. Public `GET /api/legal` returns `{ privacyUrl, termsUrl }` (`503 legal_unavailable` when not configured). The app's `/privacy` and `/terms` run the Worker and redirect there, so old links and Google's consent screen keep working; the SPA, which is served for `/Privacy`, redirects such paths to the exact one. Every page links both documents. Ask for the hosted copy to be updated with anything it describes: data stored, scopes, logging, AI processing, retention, deletion, limits.

**Agreement.** There is no checkbox: the sign-in page says that by signing in the person confirms they are 18 or over and agrees to the terms and the privacy policy, including storage and processing outside Singapore by Google and Cloudflare. Every successful sign-in, new account or existing, sets `users.legal_accepted_at`, so it records when the person last agreed; the hosted pages' effective dates show which text was in force then. The app keeps no document version.

The sign-in page and the terms say that accounts and daily uploads are limited, without numbers: no page or endpoint publishes the cap or the number of accounts, and signed-in users see their own daily limit. The privacy policy commits to Google's Limited Use requirements: using Google user data in a new way needs notice and consent first.

**Google projects.** Production keeps the current project, because `drive.file` access belongs to the project and moving it would lose existing receipt files. Staging and local use a second project whose consent screen stays in Testing.

### Learning from corrections (December 16, 2026)

Some receipt formats are extracted wrongly the same way every time, and every user who uploads one makes the same correction. This section turns those corrections into measurements and fixes. Build order: L1, L2a, L2b, L2c, L3, each merged and checked before the next.

- **L1, correction report** (implemented, Dec 16, 2026): measures what users correct.
- **L2, format rules** (decided, Dec 16, 2026): learns recurring corrections per receipt format and applies them to the next receipt of that format, shared by all users and also active for a single user from their own corrections.
- **L3, quieter checks** (decided, Dec 16, 2026): drops review flags that keep turning out unnecessary for a user's format.

Common to all three: the model and the one-call-plus-repair rule do not change, and the prompt changes only to add `amounts_seen` (L2a). Learning happens in code and D1, after the model call. Receipt content goes nowhere new. Category is out of scope: it never sends a receipt to review, and the user fixes it in the ledger.

#### L1: correction report

One read-only SQL file, `worker/scripts/correction-report.sql`, run by the operator against a database; agents never run it. `--file` imports remotely without returning rows, so from `worker/` it runs as `pnpm exec wrangler d1 execute <db> --remote --command="$(cat scripts/correction-report.sql)"` (the `=` matters: the file starts with a `--` comment). It is therefore one `SELECT` with no semicolon. It returns aggregate counts only: no merchants, amounts, emails or user IDs, so its output can be pasted into a doc.

- **Population:** entries with a `receipt_id`, `source` `ai` or `ai_edited`, non-null `reviewed_at`, whose receipt has `raw_extraction`. Entries created from an `invalid_output` review form count separately (their partial extraction is not comparable). The receipt's error is cleared on save, so they are found by NULL `confidence`, which the consumer always sets. Deleted entries are lost and are not counted; the report says so.
- **Per field:** edit rate for merchant (case-insensitive, trimmed), `txn_date`, `txn_time`, currency, total, tax and category, comparing `raw_extraction` with the entry. Amounts in `raw_extraction` are major units: the report converts them with the exponents in `src/agent/money.ts` (a `CASE` over the overrides, else 2). Category compares the slug in `raw_extraction` with the entry's category slug.
- **Per review reason** (from `receipts.review_reasons` via `json_each`; D1 caps compound `SELECT`s, so fixed metrics are one aggregate row unpivoted through `json_each`): reviewed count, and the share where total, date and currency were all unchanged. That share is how often the flag was unnecessary for the fields it protects. Merchant, category and notes edits do not count against a flag: no check looks at them.
- **Overall:** share of reviewed receipts that went to review, share with any field edited, and the same for receipts with no review reason (missed errors).
- **Quieted reasons (L3):** per reason in `receipts.suppressed_reasons`, reviewed count and the share where total, date and currency were unchanged, so the rest are errors L3 let through. Quieted entries are left out of the missed-errors count above, and quieted entries never reviewed are counted apart.
- **Prompt versions and rules:** per `receipts.prompt_version` (`none` before L2a), and for receipts with and without `receipts.applied_rule_ids`, the reviewed count and the share whose total, date or currency differs from the model's reading. On rule-applied receipts a kept fix counts as a model error, so this measures the model; whether rules were right is in `scripts/format-rules.sql`.

L1 adds no migration and no route. A unit test runs the SQL against seeded entries in workerd so the report cannot silently break when the schema grows.

#### L2: format rules

When users keep making the same correction to receipts of one format, L2 remembers it as a rule and applies it to the next receipt of that format: for every user once enough users agree, and for one user once that user has made the correction twice. The format is only known after the model has read the receipt, so a rule does not change the prompt (that would need a second call). It fixes the value in code, using amounts the model returned from that same receipt, and always sends the receipt to review.

Built in three parts: **L2a** changes the extraction, **L2b** learns rules without applying them, **L2c** applies them.

**L2a: extraction change.**

- The schema gains `amounts_seen: z.array(z.object({ label: z.string().max(40), amount: z.number() })).max(12)`. The prompt gains one rule: list every summary line printed below the items (subtotal, discount, voucher, service charge, tax, rounding, total, paid, change) with its label and amount as printed; never item lines.
- Normalisation: missing becomes `[]`, labels are trimmed and capped at 40 characters, entries past 12 are dropped. It never fails an extraction.
- A `PROMPT_VERSION` constant in `src/agent/` is stored in `receipts.prompt_version`, so L1 can compare prompt versions.
- Re-run the eval: `amounts_seen` must not lower accuracy. Dec 16, 2026 run on the 12-receipt set: total and date 100%, no field worse than the run before it, no repair calls; every receipt returned `amounts_seen` (2–8 lines). Output grew from about 169 to 244 tokens per receipt, so neurons rose from about 14.4 to 17.2 per receipt (about 580 receipts a day on the free cap). Some entries are not money lines (item counts such as `TOTAL QTY`, card lines such as `VISA`); L2b's counts show whether that matters before the prompt is tightened.

**Format.** A receipt's format is `(merchant_key, mime_type, currency)`, computed from the model's extraction, because that is what the next receipt of the format will produce:

- `merchantKey()`, a pure function in `src/agent/` with unit tests: NFKC, lowercase, drop a trailing parenthesised part (`Kopitiam (Bedok)`), keep only Unicode letters, digits and spaces, drop words that are all digits or start with `#`, drop a trailing company suffix (`pte ltd`, `ltd`, `sdn bhd`, `inc`, `llc`, `co`), collapse spaces, cap at 80 characters.
- `label_signature`: SHA-256 hex of the sorted, de-duplicated `amounts_seen` labels after `normaliseLabel()` (NFKC, lowercase, letters and spaces only, collapsed, max 40). It is recorded with each contribution but is not part of the format: with few receipts, it would split corrections into groups too small to reach a rule, and a wrong match costs little because an applied rule always goes to review. `format-rules.sql` counts signatures per rule; it joins the format only if one merchant turns out to have layouts that need different fixes.
- An empty merchant key means no format: nothing is learned or applied.

**Correction kinds.** `classifyCorrection(raw, saved)`, a pure function in `src/agent/` with unit tests, compares the model's extraction with the saved entry (amounts in minor units) and returns zero or more kinds:

| Kind | Detected when | Evidence | Fix on a later receipt |
| --- | --- | --- | --- |
| `date_day_month_swapped` | saved date is the extracted date with day and month swapped | none | swap day and month, if the result is a valid date |
| `total_wrong_line` | saved total equals an `amounts_seen` amount other than the extracted total | that line's normalised label | the amount on the line with that label |
| `total_tax_added` | saved total = extracted total + extracted tax | none | total + tax |
| `total_tax_removed` | saved total = extracted total − extracted tax | none | total − tax |
| `currency_wrong` | the currency differs and the saved total is the extracted amount in the saved currency's minor units | the saved ISO code | that currency |

The total kinds are tried in table order: the first summary line, top to bottom, whose amount equals the saved total, then tax added, then removed. A currency change judges the amounts on its own: with a different total it is `other`. Any other change to date, total, tax or currency is `other`: stored as a rule row of kind `other` so the operator sees which formats fail in ways no kind describes, and never applied. Merchant, category, time, payment method, notes and line-item edits teach nothing.

**Data.** One additive migration with L2b (`receipts.prompt_version` ships earlier, with L2a):

```sql
CREATE TABLE format_rules (
  id              TEXT PRIMARY KEY,
  merchant_key    TEXT NOT NULL,
  mime_type       TEXT NOT NULL,
  currency        TEXT NOT NULL,
  kind            TEXT NOT NULL,            -- a correction kind
  evidence        TEXT NOT NULL,            -- normalised label or ISO code; '' for kinds without evidence
  approved_at     TEXT,                     -- set by the operator by hand
  disabled_at     TEXT,                     -- set when users disagree or reject the fix
  created_at      TEXT NOT NULL,
  UNIQUE (merchant_key, mime_type, currency, kind, evidence)
);
CREATE TABLE format_rule_contributions (
  rule_id     TEXT NOT NULL REFERENCES format_rules(id) ON DELETE CASCADE,
  receipt_id  TEXT NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_owner    INTEGER NOT NULL,             -- 1 if the user was the owner (isOwner) when the contribution was written
  outcome     TEXT NOT NULL,                -- correction | confirmed | rejected
  label_signature TEXT,                     -- this receipt's label signature; NULL if amounts_seen was empty
  created_at  TEXT NOT NULL,
  PRIMARY KEY (rule_id, receipt_id)
);
ALTER TABLE receipts ADD COLUMN prompt_version TEXT;     -- L2a
ALTER TABLE receipts ADD COLUMN applied_rule_ids TEXT;   -- L2b; JSON array, NULL if none applied
```

**L2b: learning.**

- Runs on the save that first sets `reviewed_at` on an entry with a receipt, `source` `ai` or `ai_edited`, and a complete `raw_extraction` (not a partial `invalid_output` one). Each receipt therefore contributes once.
- For each kind `classifyCorrection` returns, upsert the rule and add a `correction` contribution (with the owner flag and the receipt's label signature).
- Extractions stored before L2a have no `amounts_seen`; they are read with `[]`, so they still teach date, tax and currency corrections.
- The writes run after the save's batch, best effort: a failure is logged (receipt ID and error code only) and never fails the save.
- L2b applies nothing, so its counts (`worker/scripts/format-rules.sql`, below) can be checked before L2c.
- Implemented in `src/agent/format.ts` (pure functions) and `src/db/format-rules.ts`, called from `PATCH /api/ledger/:id`.

**When a rule applies.** A rule is either shared (applies to every user) or personal (applies to one user). There is one set of rules; personal activation is worked out from that user's own contributions, so it needs no extra rows. Contributions are counted when the rule is read, so a deleted account leaves every count at once.

- **Shared:** not disabled, and one of:
  - at least 2 distinct users (`FORMAT_RULE_MIN_USERS`) have a `correction` or `confirmed` contribution;
  - every contribution is the owner's and there are at least 2 `correction` or `confirmed` contributions, on different receipts. The quorum protects users from each other; the owner's own corrections need no second opinion. A rule the owner started falls under the 2-user quorum as soon as another user contributes;
  - the operator has set `approved_at`.

  Unless the operator approved it, a rule is not shared while users disagree: another rule for the same format and field has at least as many users with `correction` or `confirmed` contributions. This is worked out when the rules are read, so it ends by itself once one side has more users, and it never stops a personal rule.
- **Personal, for user U:** not disabled, and U has at least 2 `correction` or `confirmed` contributions on different receipts (`FORMAT_RULE_MIN_OWN`). It applies only to U's receipts, so it needs no other user's agreement.
- **Turned off for one user:** when U has 2 `rejected` contributions (`FORMAT_RULE_MAX_REJECTIONS`), the rule no longer applies to U's receipts, shared or not. It still applies to other users.
- **Disabled for everyone** (`disabled_at` set, personal use included): when 2 distinct users have each turned it off for themselves, or when the owner has. It is set in the batch that records the rejection. One user's rejections therefore never remove a rule from other users. Re-enabling is by hand.
- **Choosing one rule per field:** a user's personal rule wins over a different shared rule for the same format and field, so a user whose receipts differ keeps their own fix. Otherwise the shared rule with the most contributing users wins.
- Rules with no contributions left are deleted in the account deletion batch, the only way contributions disappear (they cascade with the receipt and the account), so a merchant key goes with its last contributor.

**L2c: applying.**

- In the queue consumer, after post-validation and before the ledger insert, read the rules that apply (never kind `other`) to this user for the receipt's format, shared or personal (one indexed D1 read with the contribution counts).
- For each rule, compute the fix from the table above using only this receipt's extraction. Skip it if it cannot be computed (no line with that label, an invalid or out-of-range swapped date, no tax), would make the total negative or would change nothing. At most one rule per field. If the read fails, the receipt is saved as the model read it and the error code is logged.
- Each applied rule sets the entry's value, adds the review reason `format_rule_applied` and adds its ID to `receipts.applied_rule_ids`. The receipt always goes to `needs_review`: a rule never changes a value without the user seeing it.
- `raw_extraction` stays the model's output, so L1 keeps measuring the model.
- **Judging applied rules.** On the first reviewed save (as in L2b), each applied rule's field is judged against the rule's fix instead of being classified, so a kept fix is not counted twice. The fix is not stored: it is computed again from `raw_extraction` and the rule, which gives the same value. If the saved field equals the fix, add `confirmed`; otherwise add `rejected`, and classify the user's own value as usual (it may teach a different rule).
- The entry keeps `source='ai'` until the user's save changes it (then `ai_edited`, as today), so a kept fix leaves `source='ai'` on a value the model did not read. `source` therefore does not mean "model output untouched"; L1 compares with `raw_extraction` and splits by `applied_rule_ids`.

**Review flow (L2c).** The user who uploaded the receipt reviews it, in their own review inbox, like any other `needs_review` receipt. The owner never reviews other users' receipts, and nobody else sees them: every query is scoped to the session user. The operator's part is only the rules themselves (approving or re-enabling one by hand).

1. The entry is created with the fixed values and `reviewed_at` NULL, and the receipt is `needs_review`. As with any flagged receipt, the entry counts in totals at once and the CSV export marks it `needs_review`.
2. The receipt appears in the uploader's pending review list.
3. The editor shows the receipt beside the fields. "What to check" says, for `format_rule_applied`: "A known fix for this receipt format changed the fields marked below. Check them against the receipt." Each changed field is marked and shows the value the receipt reading gave ("Receipt reading: 12.30"), so the user can compare both with the image. The detail DTO gains `rule_changes`: an array of `{ field, extracted }`, with `extracted` in the field's stored form (minor units for amounts). Other reasons are shown as today.
4. The user saves. `PATCH /api/ledger/:id` sets `reviewed_at`, and the receipt becomes `done`. L2b records `confirmed` if the field still holds the fix, `rejected` if the user changed it.

**Safety and privacy.**

- A rule holds only a kind and a short normalised label or currency code, never free text, amounts or dates, so no user's receipt content reaches another user.
- The fixed value always comes from the receipt being processed, so a bad rule can at worst pre-fill another printed amount on a receipt that goes to review anyway.
- A shared rule needs 2 distinct users, 2 of the owner's own corrections, or the operator's approval. A personal rule applies only to the user who taught it. So one user other than the owner cannot steer other users' receipts, and cannot remove a rule from them either.
- Users never see rules or who contributed to them. `merchant_key` is personal data like ledger rows: deleted with the last contribution, never logged.
- Ask for the hosted privacy policy to say that corrections improve extraction for all users.

**Operator.** A read-only `worker/scripts/format-rules.sql` lists rules with their distinct-user, confirmed and rejected counts, run like the L1 report. Its output contains merchant keys, so unlike L1's it is not pasted into docs. The operator approves a rule by hand (`UPDATE format_rules SET approved_at = ...`), which matters while the beta has few users. A format that keeps failing with its rule applied, or whose corrections are all `other`, becomes an eval case from the operator's own receipts and is fixed for everyone in the prompt or in code.

**Cost.** About 3 neurons per receipt for `amounts_seen` (measured, L2a), and no other AI calls. One indexed read per receipt in the consumer (two with L3) and a few writes per reviewed save; D1's free daily allowance leaves ample room at the beta's 5 users.

#### L3: quieter checks

Some review flags keep firing on a format whose total, date and currency are always right. L3 stops raising them for that user and format, per user only: a flag is quieted only by the user's own reviews.

- **Soft reasons** can be suppressed: `total_unverified`, `line_items_mismatch` (only when the receipt has no `total_*` reason, so the total itself was verified) and `low_confidence`. **Hard reasons** never are: `total_mismatch`, `total_is_subtotal`, `invalid_date`, `date_out_of_range`, `invalid_currency`, `unknown_category`, `repaired`, `format_rule_applied`.
- **Data.** One additive migration:

```sql
CREATE TABLE review_reason_streaks (
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  merchant_key TEXT NOT NULL,
  mime_type    TEXT NOT NULL,
  currency     TEXT NOT NULL,
  reason       TEXT NOT NULL,              -- a soft reason
  streak       INTEGER NOT NULL,           -- consecutive reviews where the flag was unnecessary
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (user_id, merchant_key, mime_type, currency, reason)
);
ALTER TABLE receipts ADD COLUMN suppressed_reasons TEXT;   -- JSON array of reasons L3 dropped; NULL if none
```

- **Learning.** On the same saves as L2b (the save that first sets `reviewed_at`, also for a `done` receipt the user opens and confirms), for a receipt with a format and soft reasons, raised or quieted: when total, date and currency equal `raw_extraction`, add 1 to each soft reason's streak; when any of them differs, reset every soft reason the receipt had to 0. Any later save that changes total, date or currency on an entry whose receipt has `suppressed_reasons` resets those reasons to 0, so one missed error ends the suppression. Best effort, like L2b.
- **Applying.** In the queue consumer, after L2c, drop each soft reason whose streak for this user and format is at least 3 (`REVIEW_STREAK_MIN`). If no reasons remain, the receipt is `done`. If the streak read fails, every reason stays. Dropped reasons go in `receipts.suppressed_reasons`; `review_reasons` keeps only those that still apply.
- **UI.** The editor of a `done` receipt with `suppressed_reasons` says "Not flagged: this check was right on your earlier receipts of this format", so the user knows a check was skipped.
- This changes the routing rule in "Post-validation rules": a failed soft check no longer always forces `needs_review` for a user's known formats. The 3-review streak is a starting value; L1's per-reason counts, split by `suppressed_reasons`, show whether it needs raising.

#### Decisions and open questions

Decided (Dec 16, 2026), with one production user, the owner:

- **Build all of it:** L2a, L2b, L2c and L3, in that order, without waiting for more users or for L1 numbers.
- **Owner's corrections are trusted:** 2 owner corrections on different receipts make a rule shared; other users need 2 distinct users.
- **Personal rules come from the same rules:** a rule applies to one user after that user's own 2 corrections; 2 rejections by a user turn it off for that user only.
- **`label_signature` is recorded, not part of the format,** until `format-rules.sql` shows one merchant needing different fixes for different layouts.
- **Applied rules always go to review.** Skipping review after many confirmations is revisited when L1 shows rules confirmed consistently.
- **L3 starts with a streak of 3,** tuned from L1's counts.

Open: whether `FORMAT_RULE_MIN_USERS` should grow with the number of users once the beta fills, and whether the streak of 3 is right.

### Manual and recurring entries (December 8, 2026)

Some spending has no receipt or invoice: insurance premiums and other direct debits taken from a bank account each month, cash spending, lost receipts. These entries have no receipt, so `receipt_id` is NULL. They make no Drive or AI calls and use no daily slot. Two parts, built in this order: manual entries, then recurring rules.

**Manual entries.** `POST /api/ledger` accepts the complete strict human `LedgerFields` object used by `POST /api/receipts/:id/review`, with the same field limits, 32 KiB streamed-body limit, session and Origin checks, and body errors. It validates category ownership at write time and returns `201 { entry }` with the ledger detail DTO: server-generated ID and timestamps, `source='manual'`, `receipt_id` NULL, confidence NULL and non-null `reviewed_at`, since the person typed it. Manual entries do not count towards extraction accuracy. They are edited and deleted through the existing routes, which already handle entries without a receipt; PATCH keeps `source='manual'`. There is no daily limit: the writes cost no AI or Drive calls, and D1's daily write allowance leaves ample headroom at the beta's 5 users. The ledger toolbar gets an **Add expense** button that opens the shared editor without a receipt pane, pre-filled with today's local date and the user's default currency.

**Recurring rules.** A rule in `recurring_expenses` describes a repeating expense: merchant, category, currency, amount, payment method, notes, frequency (monthly, quarterly or yearly), the date of the first payment and an optional end date. Each occurrence becomes an ordinary ledger entry, so totals, insights, CSV export, edit and delete work unchanged.

- **Occurrence dates.** `start_date` is the first occurrence. Later ones fall every 1, 3 or 12 months after it (monthly, quarterly, yearly), up to `end_date`. Each falls on `day_of_month`, which is the day of `start_date`, clamped to that month's last day: a rule starting Jan 31 falls on Feb 28 or 29, then Mar 31, so clamping never drifts. A yearly rule starting Feb 29 falls on Feb 28 in other years. Dates are Singapore days (UTC+8), the same as the daily allowance.
- **Posted entries.** Each has `source='recurring'`, `recurring_id` set, `txn_date` = the occurrence, and the rule's merchant, category, currency, `total_minor`, payment method and notes. `txn_time`, `tax_minor`, `line_items` and confidence are NULL. `reviewed_at` is set when the entry is posted: the person confirmed the amount when they created the rule, so posted entries count as confirmed and never appear in the receipt review inbox. A month that differs (a changed premium, a debit on another day) is corrected through the existing PATCH. PATCH keeps `source='recurring'`.
- **Creating.** `POST /api/recurring` takes a strict object: `merchant`, `category_id`, `currency`, `total_minor`, `payment_method`, `notes` (same limits as `LedgerFields`), `frequency` (`monthly`, `quarterly` or `yearly`), `start_date` and optional `end_date` (on or after `start_date`). `start_date` may be up to 12 calendar months in the past (otherwise `400 invalid_body` on that field), so a policy already running can be backfilled; give the date of a past payment, and the server derives `day_of_month` from it. One D1 batch inserts the rule and the entries for every occurrence on or before today, and sets `next_due_date` to the first occurrence after today (NULL if that is after `end_date`). A user has at most 20 rules that have not ended; another returns `409 recurring_limit_reached`, a condition inside the insert. Success returns `201 { rule, entries_posted }`.
- **Listing.** `GET /api/recurring` returns `{ rules }` for the session user, rules that have not ended first (by `next_due_date`), then ended ones (by `end_date`, newest first). It is bounded by the 20-rule limit plus ended rules, at most 100 returned.
- **Editing and ending.** `PATCH /api/recurring/:id` takes a strict object with required `expected_updated_at` and any of `merchant`, `category_id`, `total_minor`, `payment_method`, `notes`, `end_date`. A stale version returns `409 rule_changed`, an ended rule `409 rule_ended` (it cannot be reopened); unknown or foreign rules and categories return `404 not_found`; an `end_date` before `start_date` returns `400 invalid_body` on that field. Changes apply to occurrences posted after the edit; entries already posted keep their values, so an amount change at a policy renewal does not rewrite history. Setting `end_date` before `next_due_date` ends the rule (`next_due_date` NULL); setting `end_date: null` on a rule that has not ended removes the end. Ending a rule does not remove entries already posted; the person deletes any they do not want. Currency, frequency and start date (and so the day of the month) are fixed: to change them, end the rule and create a new one.
- **Deleting** (December 27, 2026). `DELETE /api/recurring/:id` takes a strict object with `expected_updated_at` and returns `204`. It works on active and ended rules. A stale version returns `409 rule_changed`; an unknown or foreign rule `404 not_found`. Only the rule goes: entries already posted stay in the ledger with `source='recurring'`, and the foreign key sets their `recurring_id` to NULL. Account deletion cascades.
- **Posting.** The daily cron (00:05 UTC, 08:05 Singapore time, so an entry appears on the morning of its date) also selects rules with `next_due_date` on or before today's Singapore date, oldest due first, 50 at a time, skipping blocked users as it does for receipts. For each rule it posts every occurrence from `next_due_date` up to today and `end_date`, at most 13 per rule per run, with `INSERT ... ON CONFLICT DO NOTHING` on the unique `(recurring_id, txn_date)` index, and advances `next_due_date` guarded by its old value. Each chunk is one D1 batch. A missed cron, or a rule left over by the 50-rule chunking, catches up on the next run without duplicates. Deleting a posted entry never brings it back, because `next_due_date` has already moved past it. Logs carry rule IDs and counts only, never merchants or amounts.

**Insurance category.** A migration adds Insurance (`insurance`) as a system default category (`user_id` NULL), so every user and the extraction agent can choose it. A user's existing custom category with the same slug keeps the existing precedence rules. Re-run the extraction eval after the migration, since the agent's category list changes.

**UI.** A **Recurring** panel in the side rail lists rules that have not ended with their amount and next date, and opens a form to add, edit, end or delete one (deleting asks for confirmation). Ledger entries posted by a rule carry a "Recurring" badge; the editor links to its rule while the rule exists. Insights and CSV export need no change (the CSV `source` column shows `recurring`).

**Migrations.** All additive: the `recurring_expenses` table and its indexes, the nullable `ledger_entries.recurring_id` column and its partial unique index, and the Insurance category row. `source` is free text, so `recurring` needs no migration.

**Later, not planned yet:** other frequencies (weekly, half-yearly), attaching a policy document to a rule, and reminders when a premium changes.

### Ledger insights (December 8, 2026)

`GET /api/ledger/insights` takes the same `from`/`to`/`category` filters as `GET /api/ledger`, but allows a range touching 13 calendar months, because the browser also requests the previous period and a rolling window of up to 366 days can span 13 months. It rejects `cursor`/`limit` with `400 invalid_filters`, returns 404 for an inaccessible category and `422 amount_out_of_range` for unsafe sums. The response is `{ daily, payment_methods }`: `daily` sums the range by `date, category_id, currency` and `payment_methods` by `currency, payment_method` (`null` when not recorded), each with `total_minor` and `entry_count`. Both are SQL aggregates read in one D1 batch; rows are bounded by the number of entries. The route makes no Drive or AI calls.

The browser makes two requests: one for the selected range and one for the previous period. It then adds three insights to each currency's totals card, never combining currencies:

- **Change vs the previous period:** the range up to today (local date) against the period before it. A range of whole months that has already ended compares with the same number of whole months before it. Any other range starting on the 1st compares with the same days of the previous month(s), clamped to the end of the shorter month (so This month on Dec 8 compares Dec 1–8 with Nov 1–8). Other ranges compare with the same number of days ending the day before. The card shows the percentage (rounded to one decimal) and the amount. Each category shows its change when the currency had spending in the previous period. Categories with spending only in the previous period are not listed. A range entirely in the future shows no comparison.
- **Spending over time:** bars for Monday-to-Sunday weeks (clipped to the range) when the range is shorter than 92 days, and calendar months otherwise. The peak bar is highlighted.
- **Payment methods:** each method's share of the currency total and its entry count, largest first, with "Not recorded" last.

Amounts are exact integer minor units summed as `BigInt`. If insights fail to load, the ledger still shows, with an inline retry.

### Ledger CSV export (November 19, 2026)

`GET /api/ledger/export` takes the same `from`/`to`/`category` filters and validation as `GET /api/ledger` (12-calendar-month limit, current UTC month when both dates are omitted, 404 for an inaccessible category) and rejects `cursor`/`limit` with `400 invalid_filters`, because an export always covers the whole filtered range. It returns at most 5,000 rows; a larger range returns `422 export_too_large` with `max_rows` instead of a truncated file. Unsafe integer amounts return `422 amount_out_of_range`. The route makes no Drive or AI calls.

The body is UTF-8 CSV with a BOM and CRLF line endings, sent as `attachment; filename="ledger-<from>-to-<to>.csv"` with `private, no-store`. Rows follow list order. Columns: `date, time, merchant, category, currency, total, tax, payment_method, status, source, reviewed_at, notes, receipt_link, entry_id`. Amounts are exact decimal strings from minor units using the currency exponent, without grouping or FX conversion; every row carries its own currency. `status` is `needs_review` when the linked receipt awaits review, otherwise `confirmed`. Line items are omitted. Free-text cells starting with `=`, `+`, `-`, `@`, tab or CR get a leading `'` so spreadsheets do not run receipt-derived text as formulas.

The ledger toolbar's download button exports the selected range and category, not just the loaded page, and shows an inline error on failure.

### M4.5 ledger deletion

`DELETE /api/ledger/:id` accepts a strict JSON object containing only `expected_updated_at`, the millisecond UTC ISO timestamp from the loaded entry. It uses the existing 32 KiB streamed-body limit, session and Origin checks, and standard JSON body errors. Success returns 204. Missing or inaccessible entries and associated receipts return 404 `not_found`, including a repeated delete. A stale version returns 409 `entry_changed`. Associated receipts in states other than `done` or `needs_review` return 409 `receipt_busy`. Entries without an associated receipt can be deleted.

A version-guarded D1 batch deletes only the owned ledger row. If the deletion succeeds and the associated receipt was awaiting review, the same batch sets the receipt to `done` and clears its active error and retry time. The receipt, hash, Drive link, extracted evidence, original review reasons and AI usage are retained. The delete path makes no Drive or AI calls. The retained terminal receipt prevents stale review submissions, delayed queue deliveries and duplicate uploads from recreating the entry. Existing duplicate detection still applies.

Deletion starts from the editor header's **More actions** menu, never the save/cancel footer. A confirm dialog over the inert editor, with focus on "Keep expense", asks for confirmation and explains that deletion is permanent and removes the expense from the ledger and totals while keeping the Drive file. On stale or uncertain results it preserves the draft and checks the current server state. Success refreshes ledger and receipt queries for the active account. The receipt list includes `hasLedgerEntry` derived from the owned ledger association. A completed receipt without an entry displays “No ledger entry” and has no review action.

### M4.4 custom categories

`POST /api/categories` accepts a strict JSON object with a single `name` field (1–60 UTF-16 code units after trimming, with no control characters). It uses the existing 32 KiB streamed-body limit, session and Origin checks, and standard body errors. Success returns `201 { category: { id, slug, name } }`. The server generates the ID and assigns ownership from the session.

The slug uses lowercase ASCII letters and digits with hyphen separators after Unicode decomposition and removal of combining marks. If that yields no slug, use `custom-` followed by the SHA-256 hex digest of the lowercased NFKC name. A matching slug or ASCII case-insensitive display name among visible categories returns `409 category_exists`. A user has at most 10 categories of their own: another is refused with `409 category_limit_reached`, a condition inside the same insert. Check for conflicts in the insert statement so concurrent requests cannot create duplicates. Existing categories retain their stored names, slugs and resolution precedence.

The shared editor creates and selects the category without discarding expense edits. The expense assignment persists when the user saves the review. The category is private to its owner and becomes available to later extractions through the existing category lookup. Rename and deletion are outside this milestone.

### M4.3 review inbox (November 18, 2026)

Receipt listing adds `cursor`/`limit` and returns `{ receipts, nextCursor }`, preserving existing camelCase receipt fields and status-filter behavior. Default 50, maximum 100, strict positive integer limit. Sort by `created_at DESC, id DESC`, independently of transaction dates. Cursors carry upload timestamp, ID and normalized status filters; reject malformed/oversized/mismatched cursors with `400 invalid_filters`. Invalid statuses retain `400 invalid_status`. Select metadata only. The pending inbox uses `status=needs_review` and is independent of ledger filters; refresh discovers new receipts and saving resets pagination.

`GET /api/receipts/:id` returns `{ receipt, entryId, draft }`, scoped to the session user including the associated entry. `draft` is null except for `needs_review` / `invalid_output` receipts without an entry. For those receipts, return only independently validated partial human fields using ledger field names; raw extraction stays private. Malformed, non-object or over-64-KiB stored extraction yields an empty draft. Missing/invalid required values stay blank, with no default date, zero total, currency or category. A failed receipt with its file in Drive and no entry also gets a draft, holding only the user's default currency. Resolve category slugs against visible categories with existing custom-category precedence. Preserve optional nulls; monetary values require a supported extracted currency and exact safe minor-unit conversion without rounding. Omit unsafe/over-precision amounts and omit malformed line-item collections as a whole. Malformed stored review reasons yield absent warnings without changing stored evidence.

`POST /api/receipts/:id/review` accepts the complete strict human `LedgerFields` object with the same field limits as M4.2 and a 32 KiB streamed-body limit. Creation requires an owned receipt still in `needs_review` with `invalid_output` and no entry, or in `failed` with its file in Drive and no entry. Validate category ownership at write time. Conditional insertion and receipt completion share one atomic D1 batch, with completion gated on this insert. Retain the receipt uniqueness constraint. Success returns `201 { entry }` using the ledger detail DTO, with server-generated ID/timestamps, `source='ai_edited'` (`'manual'` for a failed receipt, so it does not count towards accuracy), non-null `reviewed_at` and null confidence. Clear receipt error/retry time, set `done` and advance `attempts`, so that a delivery still running cannot overwrite it; preserve extraction/reasons/usage and Drive metadata. No new migration is required.

Unknown or foreign receipts/categories return `404 not_found`. An owned existing entry returns `409 review_already_saved` with `entryId`; never overwrite it. Other ineligible states return `409 not_reviewable`, including completed receipts whose entries are absent. Body errors use existing `invalid_json`, `invalid_body` (field paths only) and `body_too_large`. Writes require Origin and session checks. List/detail/save routes call neither Drive nor AI; the existing optional preview alone reads Drive.

Both review paths share the editor and receipt preview. Required draft fields stay blank until supplied; choosing/changing currency requires checking monetary values, never FX conversion. On duplicate, uncertain save or conflict, retain the draft and reload receipt state before explicit retry. If an entry now exists, load it for comparison and require explicit version-guarded PATCH for further edits. If no longer eligible, disable creation while retaining the draft. Saved state cancels stale reads, updates Recent receipts, removes pending items and refreshes all ledger totals/filters. Poll completion invalidates review/detail queries without changing the three-second interval or 15-minute cap. Account changes clear forms and caches; preview failures do not block edits.

### M4.2 existing-entry edits (November 17, 2026)

`PATCH /api/ledger/:id` accepts a strict JSON object (maximum 32 KiB), with required `expected_updated_at` matching the loaded entry. Editable fields are `merchant`, `txn_date`, `txn_time`, `currency`, `total_minor`, `tax_minor`, `category_id`, `payment_method`, `line_items` and `notes`. Omitted fields are preserved. An empty edit is invalid unless `confirm_review: true` explicitly confirms the entry unchanged. Success returns `{ entry }` using the detail DTO, now including nullable `reviewed_at`.

Human values use real calendar dates and local `HH:MM` times, supported ISO currencies (excluding `XXX`), safe integer minor units, nonnegative total/tax and signed line-item amounts. Optional values may be null. Merchant is trimmed and 1–120 characters; category IDs are 1–120 characters; line items are at most 50 with trimmed 1–200 character descriptions; notes are at most 2,000 trimmed characters. Payment methods match the extraction enum. Human confirmation does not rerun AI confidence, date-age or total-text heuristics. Currency changes require all monetary fields (`total_minor`, `tax_minor`, `line_items`) and `confirm_currency: true`; the browser asks the user to check their decimal values in the new currency, without FX conversion or reinterpreting stored minor units.

Writes require the session and valid Origin. Entries and associated receipts must belong to that user; categories must be system defaults or owned by that user. Missing/inaccessible resources return 404 `not_found`. Only unassociated entries or receipts in `done`/`needs_review` can be edited; other receipt states return 409 `receipt_busy`. Stale versions return 409 `entry_changed`. Invalid bodies return 400 `invalid_body` with field paths only; malformed JSON returns 400 `invalid_json`; oversized bodies return 413 `body_too_large`; currency changes lacking confirmation return 400 `currency_confirmation_required`.

A conditional D1 batch updates the entry and resolves its pending receipt atomically, clearing active error/retry time. Preserve raw extraction, original review reasons, confidence and usage evidence. Actual corrections turn source `ai` into `ai_edited`; unchanged confirmations keep `ai`, and other sources are preserved. Every successful save sets `reviewed_at` and advances `updated_at` strictly, including saves within the same millisecond. These timestamps are server-owned. Simply viewing an entry does not confirm it. Accuracy measurement uses explicitly reviewed entries only.

The editor retains unsaved values after failures and conflicts, reloads the latest server state for comparison, and requires an explicit decision before retrying against a new version. A lost response must not cause a blind resubmit. Successful saves refresh all ledger filters/totals and receipt queries. Closing a dirty editor asks before discarding changes; signing out or changing accounts clears it. The M4.3 contract above provides the complete review inbox and missing-entry creation.

**Review workspace (November 17 user feedback):** desktop review shows the original receipt beside the editor, with independent scrolling and a fixed save/cancel footer. Small screens switch between receipt and details while retaining the form. A successful PATCH updates the matching recent receipt from the server-confirmed status immediately, cancels pre-save reads, and then refreshes queries; retained original warnings never imply current pending status.

`GET /api/receipts/:id/file` is an authenticated, ownership-scoped read of the original Drive file for this workspace. The Worker streams Drive `files.get?alt=media` without buffering, parsing PDFs, or transforming images. Only stored JPEG/PNG/PDF MIME types are served, with private/no-store and nosniff headers. The browser holds a temporary object URL for display and revokes it on close/account change. Missing files return 404 `receipt_file_missing`; inaccessible receipts return 404 `not_found`; transient Drive failures return 503 `drive_unavailable`; revoked access uses the existing disconnect/session-expiry flow. Preview failure never blocks editing ledger data. This adds no storage, scope, or Drive write operations, and ordinary lists still do not call Drive.

### M4.1 read API contract (November 16, 2026)

`GET /api/categories` returns `{ categories: [{ id, slug, name }] }`, containing system defaults and the session user's custom categories, ordered by display name then ID. Existing slug collisions remain visible; extraction keeps its existing user-category precedence.

`GET /api/ledger` accepts inclusive `from`/`to` dates, optional `category` ID, `limit` (default 50, maximum 100), and an opaque `cursor`. Both dates must be supplied together; omitting both selects the current UTC month. Dates must be real `YYYY-MM-DD` dates, with a range spanning no more than 12 calendar months. The browser supplies its selected calendar range explicitly. Invalid filters/cursors return 400; an inaccessible category returns 404. Cursor positions are tied to the requested filters.

The response is `{ entries, totals, nextCursor }`. Entries use the documented snake_case ledger fields plus `category_name`, `receipt_status` and `drive_link`. List summaries omit line items, notes, raw extraction and confidence. Entries sort by descending date, descending time (unknown times last within the day), then descending ID. Totals cover the **whole filtered range**, grouped by category, month and currency, independently of pagination. Each total includes `entry_count` and `needs_review_count`; entries awaiting review are included but visibly provisional. A receipt without a ledger entry contributes nothing. Unsafe integer amounts/totals fail with `amount_out_of_range` instead of returning rounded numbers.

`GET /api/ledger/:id` returns `{ entry }` with the summary fields plus tax, payment method, normalized line items, notes, source, confidence, timestamps and original review reasons. Missing and other-user entries return 404. All joins enforce session ownership (or system-default category visibility); missing Drive files never prevent ledger reads. These routes make no Drive or AI calls.

**Totals display (November 17, 2026):** the browser combines the API's monthly totals across the selected range into one grand total per currency, with one subtotal per category within that currency. Category review counts are combined across months and remain visible. These sums use exact integer minor units, including when the combined sum exceeds JavaScript's safe-number boundary. Filters still apply to every total, independently of pagination; currencies are never combined or converted.

**Ledger dashboard (November 19, 2026):** desktop shows the ledger in the main column and a side rail with the review inbox, upload drop zone (drag-and-drop or file picker) and recent receipts (the 10 latest uploads, 4 until expanded); small screens stack the rail above the ledger. Range presets are This month (with month stepping), 1 month and 3 months (rolling, ending today, start day clamped to the month's length), 1 year (from the 1st, 11 months back, so it stays within the 12-calendar-month limit) and Custom (from/to). Each currency gets its own totals card with per-category share bars. An expanded entry links to the Drive file and opens the editor.

**Category sections (December 22, 2026):** below the totals, every category in the range is a collapsible section, whichever entries are newest. Its header shows the entry count, the amount per currency and the count to review, all from the range totals, and stays below the app bar while an open section scrolls. Sections start collapsed, except when the range or category filter leaves only one, and reset when a filter changes; several can be open at once. Opening one loads its entries through `GET /api/ledger` with that `category` and `limit=10`, and "Show more" follows the cursor. This replaces the page-wide Previous/Next. The totals request uses `limit=1`, since only its totals are needed. Selecting a category in a totals card opens its section and scrolls to it.

M4.1 provides browsing and details. M4.2 adds editing and confirmation of existing entries, and M4.3 adds the complete review inbox. M4.4 adds custom category creation, and M4.5 adds ledger entry deletion. Existing receipt upload, status and retry remain available.

## Security & privacy

The two highest-value secrets are the users' Google refresh tokens. They are encrypted at rest and never leave the Worker.

- **Scopes:** only `openid email profile drive.file`. `drive.file` is non-sensitive, so the app can only see files it created. Never request the full `drive` scope.
- **Drive is write-once:** the app only creates the folder and uploads new files. It never deletes, trashes or overwrites Drive files. No Google scope enforces this (`drive.file` allows deleting files the app created), so it is a code rule, checked by `worker/test/drive-no-delete.test.ts`. Drive keeps trashed files for 30 days, and D1 holds the ledger either way.
- **Refresh tokens:** AES-GCM with a random 12-byte IV per token. The key is a 32-byte `TOKEN_ENC_KEY` Worker secret, and the stored value is `v1:<iv>:<ciphertext>` so the key can be rotated later.
- **Access tokens:** cached in memory only for their lifetime, never written to D1 or logs.
- **Sessions:** opaque random token in an `HttpOnly; Secure; SameSite=Lax` `__Host-` cookie (as is the OAuth state cookie, so no sibling subdomain can set or shadow them), stored only as its SHA-256 hash. Logout and `invalid_grant` delete all of the user's sessions.
- **Revocation:** Google returning `invalid_grant` or `401` sets `drive_status='disconnected'` and the UI asks the user to reconnect. Ledger data stays.
- **Isolation:** every query filters by `user_id` taken from the session, never from request input.
- **Uploads:** a MIME allow-list (`image/jpeg`, `image/png`, `application/pdf`) with magic-byte checks, a 5 MB upload limit (the consumer reads at most 10 MB back from Drive), and file names generated by the server.
- **Prompt injection:** receipt text is treated as data. The model has no tools, its output goes only through Zod, and it can only choose from the user's existing categories.
- **Logging:** log receipt ids, statuses and error codes only. Never log OCR text, amounts or tokens. Cloudflare's invocation logs are off: they hold request URLs, and the OAuth callback's URL holds a code.
- **AI usage rows:** `ai_usage` stores counts, model names, outcomes and error codes only, never prompts, replies or receipt content. It is scoped by `user_id` like everything else, and removed with the account.
- **Account deletion (beta):** `DELETE /api/me` removes D1 rows and revokes the Google token; Drive files stay with the user. See "Public beta". D1 Time Travel can still restore deleted rows for up to 30 days, because the Cloudflare account is on Workers Paid (7 days on Workers Free). The privacy policy must say so.
- **Dev routes:** `/api/dev/*` (the M1 eval) has no session check, so it answers only when `DEV_ROUTES=true` (local wrangler vars, never Pulumi) and `APP_ORIGIN` is a loopback origin.
- **ID token signature:** not verified. The ID token comes straight from Google's token endpoint over TLS in the code exchange, which OIDC Core 3.1.3.7 allows; `iss`, `aud`, `exp` and `iat` are still checked. Accepted.
- **Rate limiting:** none on `/auth/*` or the API beyond the daily allowance. Every `/api/*` route except `/api/health` and the local-only dev routes needs a session, and `/auth/google` only sets a short-lived state cookie. A rate-limit binding is outside the products this design allows (Workers, D1, Queues, Workers AI, static assets); Cloudflare's DDoS protection still applies. The public beta keeps it that way (plan, D39): a free-plan WAF rule cannot be limited to this app's hostnames, so it would also block the operator's other apps on the zone. Revisit if abuse shows.
- **Who can sign in:** the app has no email allow-list.
  - **Staging and local:** their Google project stays in Testing, so Google lets only the owner and listed testers authorize. That list is the only gate: never publish this consent screen. Removing a tester does not end their sessions, so also add them to `blocked_emails`. Refresh tokens expire after 7 days, so testers reconnect weekly.
  - **Production:** its project is published as In production, and any Google account can sign up until `MAX_USERS` is reached. Until the release with the cap and block list is live **and** staging has moved to its own project, it must stay in Testing: the code before that has no sign-up limit of its own.

## Limits, cost & failure handling

Expected cost is $0/month. Workers AI's 10,000 neurons/day is the cap that will bind first; the others have plenty of headroom. Free-plan limits fail rather than bill, so every path needs a recoverable `failed` state.

| Service | Free plan limit (resets 00:00 UTC = 08:00 SGT) | Per receipt (est.) | Headroom |
| --- | --- | --- | --- |
| Workers requests | 100,000/day; 10 ms CPU/request | \~15 (upload + polls + views) | \~6,000 receipts/day |
| Static assets | Free, unlimited | — | — |
| Workers AI | 10,000 neurons/day | \~14 neurons with one call; \~28 with a repair (Gemma 4, 12-receipt eval; check the dashboard) | \~350–700 receipts/day |
| Queues | 10,000 ops/day; 24 h retention | 3 ops (+1 per retry) | \~3,000 receipts/day |
| D1 | 5M rows read, 100k rows written/day; 5 GB | \~6–8 writes (incl. 1–3 `ai_usage` rows) | Not a constraint |
| Google Drive | Per-user API quotas; user's own storage | 2 calls | Not a constraint |

**Staying inside 10 ms CPU**

- Waiting on `fetch`, AI, D1 or Queue calls doesn't count toward CPU time; parsing, hashing large buffers and JSON work does.
- Resize images in the browser. Hash with `crypto.subtle.digest` (native), and stream request bodies rather than buffering them twice.
- Do no PDF parsing, image transforms or SSR in the Worker.

**When a limit is hit**

| Failure | Behaviour |
| --- | --- |
| Workers AI quota exhausted | Consumer catches the error, acks the message, and parks the receipt in D1: status `queued`, `retry_after` = next 00:05 UTC. The daily Cron Trigger (`5 0 * * *`, the `scheduled` handler) re-sends every parked receipt whose `retry_after` has passed to `RECEIPT_QUEUE` and clears `retry_after`, 50 at a time, each chunk in one D1 batch (the Free plan allows 50 queries per invocation, and a batch counts as one). Queue retries are not used for this: on the Free plan, messages are kept for a fixed 24 h, delays max out at 24 h, and each retry counts toward `max_retries`. The UI shows "waiting for tomorrow's AI quota (after 08:00 SGT)". |
| Drive 401 / `invalid_grant` | `drive_status='disconnected'`, receipt `failed`, UI prompts to reconnect |
| Drive full (403 `storageQuotaExceeded`) | Upload answers `409 drive_full` and uses no slot; the same file can be sent again |
| Drive 429 / 5xx, 403 rate limits | Retry with backoff of 30 s, 2 min, 10 min, then `failed` (the consumer sets it on the last delivery) |
| Queue send fails at upload (e.g. Queues daily ops) | The file is already in Drive, so the receipt is parked like an AI-quota park (`error='queue_unavailable'`) and the upload still returns `202`; the cron sends it. The cron also re-sends any receipt `queued` for longer than the queue's 24 h retention. |
| Invalid LLM JSON twice | No ledger entry. Receipt `needs_review` with `error='invalid_output'`; the review form is pre-filled from the fields that did parse, and the entry is created when the user saves. `ledger_entries` keeps its `NOT NULL` columns. |
| Error 1027 (daily requests) | Cloudflare answers for the Worker: 429 on `run_worker_first` routes, with no JSON `error`. The SPA recognises that (or a body naming 1027), not other network or server errors, and shows a "service busy, try later" banner until the Worker answers again. Nothing ran, so nothing is reported as saved and nobody is signed out. Uploads are not lost: the batch stops and the page keeps the unsent files behind a "Send again" button. Static pages still load; `/auth/*` navigations show Cloudflare's page |

**Upgrade trigger:** move to Workers Paid ($5/month) when neurons regularly exceed about 8,000/day or CPU errors appear. Paid adds $0.011 per 1,000 neurons beyond the free allocation and up to 5 min CPU. Daily neurons come from `ai_usage` (`SUM(neurons_est)` per UTC day), checked against the Workers AI dashboard now and then because `neurons_est` is an estimate.

**Quota guard (beta):** before any Drive or AI call, the consumer reads `SUM(neurons_est)` for the current UTC day over all users, the owner included. At 9,500 or more it parks the receipt as in "Workers AI quota exhausted" above, using no slot. The owner's receipts are never parked by it, and users never see the sum. It is an estimate that can read low (deleted accounts, calls in progress or without token counts, and staging or local use of the same account's quota) and concurrent consumers can overshoot it, so the quota error stays the backstop.

Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits) · [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) · [Queues pricing](https://developers.cloudflare.com/queues/pricing/) · [Markdown conversion](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/)

## Deployment

The app deploys as one Worker per environment, serving both the SPA and the API. Infrastructure is defined with Pulumi (TypeScript, state in Pulumi Cloud) in two projects: `foundation` provisions the long-lived resources and `services` builds and deploys the Worker onto them. GitHub Actions runs tests, applies D1 migrations, then runs `pulumi up` for `services`.

**Repo layout**

```text
expense-tracker/
  documents/           # this spec and other project docs
  web/                 # Vite + React SPA -> web/dist
  worker/
    src/index.ts       # Hono app: fetch + queue handlers
    src/auth/  src/drive/  src/agent/  src/db/
    migrations/        # D1 SQL migrations (Drizzle-generated)
    wrangler.jsonc     # local dev, bundling, remote D1 migrations
  infrastructure/
    foundation/        # Pulumi: D1 database, receipt queue + DLQ (protected, applied manually)
    services/          # Pulumi: Worker script, assets, bindings, queue consumer, routing (CI)
  .github/workflows/deploy.yml
```

**Environments**

| Env | URL | D1 | Queue | Google OAuth client | Provisioned by | Deploy trigger |
| --- | --- | --- | --- | --- | --- | --- |
| local | `localhost:8787` | Local SQLite (Miniflare) | Local | Dev client, redirect to localhost | — | `wrangler dev` |
| staging | `expenses-staging.cellow.space` | `expense-staging` | `receipts-staging` | Dev client | Pulumi stacks `staging` | Merge (push) to `main` |
| production | `expenses.cellow.space` (Worker `expense-tracker`) | `expense-production` | `receipts-production` | Prod client | Pulumi stacks `production` | Published GitHub release, tag `v*` on `main` |

**Pulumi projects**

| Project | Resources | Outputs / inputs | Applied |
| --- | --- | --- | --- |
| `expense-foundation` | `D1Database` (protected), `Queue` receipts + DLQ | Exports account id, D1 id/name, queue id/name, DLQ name | Manually, on change |
| `expense-services` | `WorkersScript` (bundle + `web/dist` assets + bindings), `QueueConsumer`, `WorkersScriptSubdomain`, `WorkersCustomDomain` (workers.dev is turned off once it is attached) | Reads foundation outputs via `StackReference` to the same stack name | CI on every deploy |

The `services` stack sets the deployed bindings: `AI`, `DB`, `RECEIPT_QUEUE`, `APP_ORIGIN`, `DEFAULT_CURRENCY`, `DRIVE_FOLDER_NAME` and the secrets. The queue consumer uses `batchSize: 1`, `maxRetries: 3` and the DLQ. The services stack also defines the Worker's daily Cron Trigger (`5 0 * * *`), which `wrangler.jsonc` mirrors locally under `triggers.crons`. With a batch size of 1, each receipt runs in its own invocation, so its CPU budget and failure stay separate from other receipts.

**wrangler.jsonc (abridged)**

Wrangler is no longer the deployment source. It runs local dev, bundles the Worker (the `worker` package's `bundle` script, which runs `wrangler deploy --dry-run --outdir dist`) and applies remote D1 migrations. The top-level config is local-only; the `staging` and `production` blocks exist only so migrations can find each database.

```jsonc
{
  "name": "expense-tracker-local",       // never a deployed Worker name
  "main": "src/index.ts",
  "compatibility_date": "2026-11-01",       // keep in sync with services config
  "compatibility_flags": ["nodejs_compat"],
  "assets": {
    "directory": "../web/dist",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*", "/auth/*"]
  },
  "ai": { "binding": "AI" },
  "d1_databases": [{ "binding": "DB", "database_name": "expense-local", "database_id": "local", "migrations_dir": "migrations" }],
  "queues": {
    "producers": [{ "binding": "RECEIPT_QUEUE", "queue": "receipts-local" }],
    "consumers": [{ "queue": "receipts-local", "max_batch_size": 1, "max_retries": 3, "dead_letter_queue": "receipts-local-dlq" }]
  },
  "vars": { "APP_ORIGIN": "http://localhost:8787", "DEFAULT_CURRENCY": "SGD" },
  "observability": { "enabled": true },
  "env": {
    "staging":    { "d1_databases": [{ "binding": "DB", "database_name": "expense-staging",    "database_id": "<foundation staging d1DatabaseId>",    "migrations_dir": "migrations" }] },
    "production": { "d1_databases": [{ "binding": "DB", "database_name": "expense-production", "database_id": "<foundation production d1DatabaseId>", "migrations_dir": "migrations" }] }
  }
}
```

**Secrets**

- Deployed (per stack, `pulumi config set --secret <key> -s <stack>` in `infrastructure/services`): `googleClientId`, `googleClientSecret`, `tokenEncKey` (32 random bytes, base64: `openssl rand -base64 32`) and `sessionSecret` (signs the OAuth state cookie). They become the Worker secrets `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TOKEN_ENC_KEY` and `SESSION_SECRET`.
- Beta: optional secret `ownerEmail`, and plain `maxUsers` and `dailyUploadLimit` (see "Public beta").
- Non-secret per stack: `appOrigin`, `customDomain` + `zoneName` (`appOrigin` must be `https://<customDomain>`).
- Local: `worker/.dev.vars` (git-ignored) with the same names in upper case.

**One-time setup**

1. Pulumi: `pulumi login` (Pulumi Cloud), then `pulumi stack init staging` and `pulumi stack init production` in both `infrastructure/foundation` and `infrastructure/services`.
2. Foundation: `pulumi config set accountId <id>` per stack, then `pulumi up -s staging` and `pulumi up -s production`. Copy each `d1DatabaseId` output into the matching `env` block of `wrangler.jsonc`.
3. Workers AI: no license step for Gemma 4. Only to compare against Llama 3.2 in the eval, accept Meta's license once with `POST /api/dev/agree`.
4. Google Cloud: create two projects, one for production and one for staging and local. In each, enable the Drive API and configure the OAuth consent screen (External) with scopes `openid`, `email`, `profile`, `drive.file`. Staging's stays in Testing with the owner and testers as test users. Production's is published only at the end of the beta release plan (B5.5).
5. Create one OAuth Web client in each project: staging and local with redirect URIs `http://localhost:8787/auth/google/callback` and `https://expenses-staging.cellow.space/auth/google/callback`; production with `https://expenses.cellow.space/auth/google/callback`.
6. Services: set `appOrigin` and the secrets for each stack.
7. GitHub environment secrets (`staging` and `production` environments): `CLOUDFLARE_API_TOKEN` (Account: Workers Scripts, D1, Queues edit; Zone: Workers Routes edit on `cellow.space`), `CLOUDFLARE_ACCOUNT_ID`, `PULUMI_ACCESS_TOKEN`.

**CI/CD (`.github/workflows/deploy.yml`)**

Nov 10, 2026: production deploys when a GitHub release is published (not on a bare tag push); the tag must be `v*` and point at a commit on `main`, and prereleases are skipped. The workflow calls `ci.yml` (typecheck + tests) as its first job. Abridged sketch:

```yaml
on:
  push: { branches: [main] }
  release: { types: [published] }
jobs:
  deploy:
    runs-on: ubuntu-latest
    env:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      PULUMI_ACCESS_TOKEN: ${{ secrets.PULUMI_ACCESS_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 26, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm -r test
      - name: Set env
        run: echo "STACK=$([[ $GITHUB_EVENT_NAME == release ]] && echo production || echo staging)" >> $GITHUB_ENV
      - name: Build
        run: |
          pnpm --filter web build
          pnpm --filter worker bundle
      - name: Migrate D1
        working-directory: worker
        run: npx wrangler d1 migrations apply expense-$STACK --env $STACK --remote
      - name: Deploy services
        uses: pulumi/actions@v6
        with:
          command: up
          stack-name: ${{ env.STACK }}
          work-dir: infrastructure/services
```

`foundation` is not run by CI. Change it deliberately with `pulumi preview` then `pulumi up`; D1 is `protect`ed so it can't be deleted by accident.

**Migration rule:** additive only (new tables, nullable columns) in the same release as the code, because the migration runs before the new code is live. Drop or rename only in a later release. Use `wrangler d1 time-travel` to restore D1 to a point in time if a migration goes wrong.

**Rollback:** re-run the Deploy run of the previous release (or revert on `main` for staging); Pulumi redeploys that build. In an emergency, `wrangler rollback --name <worker>` (`expense-tracker-staging` or `expense-tracker`) reverts within seconds, then the next `pulumi up` restores Pulumi as the source of truth. The D1 schema stays forward-compatible thanks to the additive rule. Once production's consent screen is published, never roll back to a release without the user cap (`v0.2.1` or earlier): set `maxUsers=0` instead.

## Risks, open questions & milestones

The biggest risk is extraction accuracy from the free open-source vision model. Milestone 1 measures it before the rest is built on top.

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Vision model accuracy too low on local receipts | Users fix most entries by hand | 10-receipt regression eval; per-field edit rate from user corrections; `needs_review` flow; optional external model via AI Gateway |
| Neuron cost per receipt higher than estimated | Free cap at fewer than 100 receipts/day | Measure in M1; track daily from `ai_usage`; cut repair calls with a stricter prompt; resize images harder; upgrade to Paid ($5) |
| Free-plan CPU (10 ms) exceeded on upload | Error 1102 / failed uploads | Client-side resize; resumable upload straight to Drive for large files |
| Staging's OAuth project stays in Testing (it is the access control) | Max 100 test users; 7-day refresh-token expiry, so a weekly Drive reconnect | Accepted for testers. Production uses its own published project |
| Public sign-ups | AI quota exhausted or abuse | 5-user cap, 5 slots a day, 3 retries per receipt, `blocked_emails`, neuron guard; `maxUsers=0` stops sign-ups |
| User revokes Drive access or deletes files | Broken receipt links | D1 is source of truth; reconnect prompt; link marked unavailable |
| Drive API Terms on storing app content in Drive | Policy issue at verification | Files are uploaded by the user into their own Drive; confirm wording before submitting |

**Open questions**

- [x] Personal-only, or open to other users? Decided Nov 30, 2026: public beta capped at 50 users (reverses personal use for two people). Cap reduced to 5 on Dec 1, 2026.
- [ ] Multi-currency: store only, or convert to a home currency for totals? Decided: store only. Each entry keeps its original currency, there are no FX rates or conversion, and totals are grouped by currency (e.g. SGD 1,240.50 · MYR 86.00).
- [ ] Scanned PDFs: v1 rejects them; is client-side page-to-image rendering needed for launch? Decided: deferred to a later stage. v1 shows an "upload a photo or screenshot instead" message for scanned PDFs.
- [x] Custom domain: decided Nov 30, 2026. Staging on `expenses-staging.cellow.space`, production on `expenses.cellow.space`.
- [ ] Shared or separate ledgers? Decided: separate. Each user has their own ledger, categories and Drive folder, all scoped by user\_id; the current schema needs no change.

**Milestones**

1. **M1 — Extraction spike:** Worker + Workers AI only, extract `txn_time` too, run the eval, record accuracy (including time) and neurons per receipt from the model's token usage. Done provisionally on 10 receipts (see "Evaluation before launch").
2. **M2 — Auth + Drive:** Google sign-in, encrypted refresh tokens, folder creation, upload to Drive.
3. **M3 — Pipeline:** Queue consumer, validation, ledger writes (including `txn_time`), `ai_usage` rows for every AI call, retries/DLQ, invalid-output and AI-quota parking (`scheduled` cron), status polling.
4. **M4 — Ledger UI:** category/month views (entries ordered by date and time), review and edit including time, categories, delete.
5. **M5 — Hardening & prod:** CI/CD, prod env and domain, limits banners, privacy policy, and the public beta (`documents/Beta release plan.md`).
