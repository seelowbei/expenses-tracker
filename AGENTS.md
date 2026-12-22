# AGENTS.md

Instructions for coding agents (Codex, Claude Code, others). This file is the source of truth; `CLAUDE.md` imports it.

## Project

Receipt-to-ledger expense tracker on the **Cloudflare Workers Free plan**. One Worker serves a static React SPA and a Hono API (`fetch` handler), runs AI extraction (`queue` handler), and re-enqueues receipts parked by the AI quota (`scheduled` handler, daily Cron Trigger at 00:05 UTC). D1 stores all structured data; receipt files live in each user's Google Drive. Built for two users; next is a public beta capped at 5.

The design is in `documents/Expense Tracker — Technical Spec.md`. Read the relevant section before implementing anything; it defines the schema, flows, API, prompt, Zod schema and failure handling. If the code and spec disagree, stop and ask rather than silently picking one.

**Status:** M1 (extraction spike) done provisionally: the original eval passed on 10 local receipts (`documents/M1 eval results.md`), which stay as a regression set; re-run `pnpm --filter worker eval` after any change in `src/agent/`. Real accuracy will come from user corrections (spec, "Evaluation before launch"). M2 (Google sign-in + Drive upload) done and verified locally with real Google accounts: `/auth/*`, `/api/me`, `POST/GET /api/receipts`, the first migrations (full spec schema + default categories) and the SPA in `web/`. Plan and decisions: `documents/M2 plan.md`. M3 (pipeline) implemented and locally verified on branch `m3/pipeline`: tests green; image/text-PDF extraction, persistence, polling, scanned-PDF rejection and cron recovery passed on Nov 16, 2026. The PR is merged and the user verified it on staging on Nov 19, 2026. The Nov 16 eval re-run on 12 receipts passed date accuracy (91.7%) but missed total accuracy (83.3% versus 90%); both wrong totals were routed to review. Verification details and staging follow-ups are tracked in the M3 plan. Includes: queue consumer, ledger and `ai_usage` writes, quota parking, daily cron, retry route, SPA polling (`documents/M3 plan.md`). M4.1 (read-only ledger) is implemented and locally verified on `codex/m4-ledger-browsing`: category/list/detail APIs, bounded filters, pagination, currency-separated SQL totals, SPA browsing and account cache isolation. Plan: `documents/M4 plan.md`; evidence: `documents/M4.1 verification.md`. M4.1 is merged. M4.2 (existing-entry editing/confirmation) is implemented and locally verified on `codex/m4-entry-editing`: additive `reviewed_at`, atomic version-guarded PATCH, exact money inputs and recoverable editor conflicts. Evidence: `documents/M4.2 verification.md`. M4.2 is merged. M4.3 (complete review inbox) is implemented and locally verified on `codex/m4-3`: paginated pending receipts, safe partial drafts, atomic missing-entry creation and shared editor recovery. Evidence and verification limits: `documents/M4.3 verification.md`. M4.3 and M4.4 (custom categories) are merged. M4.5 (ledger deletion) is implemented and locally verified on `codex/m4-5`. Evidence: `documents/M4.5 verification.md`. M4.5 is merged. The user verified M3 and M4 on staging on Nov 19, 2026; M4 is complete (sign-off in `documents/M4 plan.md`). The SPA redesign (ledger dashboard with side rail, range presets, delete moved to the editor header menu) is merged (PR #13). Discount extraction and the switch to Gemma 4 (`@cf/google/gemma-4-26b-a4b-it`, thinking off) are implemented and locally verified on `fix/discount-line-items` (PR #21): on the 12-receipt eval Gemma 4 scored 100% on total and date in three runs, with no repair calls and about 14 neurons per receipt (estimated from reported tokens), versus 91.7% and about 38 for Llama 3.2. `pnpm --filter worker eval -- --model <id>` compares other models. Not yet verified on staging; check real neuron use in the Cloudflare dashboard. The public beta is planned in `documents/Beta release plan.md` (design: spec, "Public beta"). Its code (B1–B4) is in production since `v0.3.0` (Dec 2, 2026); what remains (publishing the consent screen and the first weeks' checks) is in the plan's overview. The privacy policy and terms are hosted on the operator's site, not in this repo; each sign-in records that the user agreed to them (spec, "Privacy and terms"; B4.12). Ledger insights (change vs the previous period, spending by week/month, payment-method split; spec, "Ledger insights") are implemented and locally verified on `feat/ledger-insights`. Manual entries (`POST /api/ledger`) and recurring rules (`/api/recurring`, monthly/quarterly/yearly, posted by the daily cron; spec, "Manual and recurring entries") plus an Insurance default category are implemented and locally verified on `feat/recurring-entries`. Build only the beta task you are asked for, and update its status there. Do not build other M5 features unless asked.

## Layout

```text
documents/           Technical spec and other project docs
web/                 Vite + React + TS SPA (TanStack Query, Tailwind) -> web/dist
worker/src/index.ts  Hono app; exports { fetch, queue, scheduled }
worker/src/pipeline/ queue consumer, enqueue/park, daily cron, retry timing
worker/src/auth/     oauth4webapi Google OIDC + PKCE, sessions, AES-GCM token crypto, /auth routes
worker/src/api/      /api/me, /api/receipts, /api/categories, ledger read/edit/insights, receipt review/detail
worker/src/drive/    Drive v3 client (drive.file scope)
worker/src/agent/    prompt, Zod Extraction schema, post-validation rules
worker/src/db/       Drizzle schema + queries
worker/migrations/   D1 SQL migrations
worker/wrangler.jsonc   local dev, bundling, remote D1 migrations only
infrastructure/foundation/  Pulumi: D1 + queues per env (long-lived, protected)
infrastructure/services/    Pulumi: Worker script, assets, bindings, secrets, queue consumer, routing
```

pnpm workspace: `web`, `worker`, `infrastructure/*`.

**Environments:** `local` (`wrangler dev` + Miniflare, no Pulumi), `staging` and `production` (Pulumi stacks of the same name in both infra projects). Resource names follow `<thing>-<env>`, e.g. `expense-staging`, `receipts-production`, `expense-tracker-staging`. Exception: the production Worker is `expense-tracker`. Staging is served at `expenses-staging.cellow.space`, production at `expenses.cellow.space` (Workers custom domains on the `cellow.space` zone; workers.dev is off); the local wrangler config is `expense-tracker-local` so it can never deploy over it.

## Commands

```bash
pnpm install
pnpm -r test                                          # all tests
pnpm --filter worker test                             # worker tests in workerd (@cloudflare/vitest-plugin)
pnpm --filter worker coverage                         # tests + Istanbul coverage -> worker/coverage (V8 unsupported in workerd)
pnpm --filter web build                               # SPA -> web/dist (needed before wrangler dev)
pnpm --filter worker bundle                           # Worker -> worker/dist/index.js (for Pulumi services)
pnpm --filter worker dev                              # local app on :8787 (needs Cloudflare auth: AI is always remote)
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=5+0+*+*+*"   # fire the daily cron locally (sends parked receipts: spends neurons)
pnpm --filter worker eval                             # M1 eval against the running dev server (spends neurons)
pnpm --filter worker types                            # regenerate worker-configuration.d.ts after wrangler.jsonc changes
pnpm --filter worker exec wrangler d1 migrations apply expense-local --local
pnpm --filter worker typecheck                        # typecheck
pnpm --filter "./infrastructure/*" typecheck          # Pulumi programs
(cd infrastructure/services && pulumi preview -s staging)   # needs build outputs + Pulumi login
```

Run typecheck and the relevant tests before calling a change done.

## Hard constraints (from the spec — do not violate)

**Platform / cost**
- Only Workers, D1, Queues, Workers AI, static assets. No R2, KV, Durable Objects, containers or external servers.
- **10 ms CPU per request.** No SSR, no PDF parsing, no image transforms in the Worker. Images are resized/HEIC-converted in the browser. Hash with `crypto.subtle.digest`. Stream request bodies; never buffer twice. Awaiting I/O is free; parsing and JSON work are not.
- Queue consumer uses `max_batch_size: 1`.
- Every free-plan limit fails rather than bills, so every path needs a recoverable `failed` state.

**Data**
- Amounts are integer minor units (`*_minor`), using the currency exponent (JPY 0, SGD/USD 2). Never store floats.
- Dates are ISO-8601 text; `txn_date` is `YYYY-MM-DD`.
- Never sum across currencies. Totals are grouped by `category_id, month, currency`. No FX conversion.
- D1 is the source of truth; a missing Drive file must never lose ledger data.
- Migrations are **additive only** (new tables, nullable columns). Drops/renames go in a later release.

**Infrastructure**
- Workers Free plan only: no containers, R2, KV or Durable Objects in Pulumi either.
- Pulumi `services` is the source of truth for deployed bindings and secrets. A new binding goes in both `infrastructure/services/index.ts` and `worker/wrangler.jsonc` (local).
- Never rename `foundation` resources or the D1 `name`; that replaces the database. D1 stays `protect: true`.
- Keep `compatibilityDate` in sync between `services` config and `wrangler.jsonc`.
- `worker/package.json` must define `"bundle": "wrangler deploy --dry-run --outdir dist"`. Call the script, not wrangler directly; the Claude deny rules block any command containing `wrangler deploy`.

**Security**
- Every query filters by `user_id` from the session — never from request input.
- State-changing `/api/*` routes check `Origin` against `APP_ORIGIN`.
- OAuth scopes are exactly `openid email profile https://www.googleapis.com/auth/drive.file`. Never request full `drive`.
- Refresh tokens: AES-GCM, random 12-byte IV, stored as `v1:<iv>:<ciphertext>`, key `TOKEN_ENC_KEY`. Access tokens cached in memory only.
- Session cookie `__Host-session`: random 32-byte token, `HttpOnly; Secure; SameSite=Lax; Path=/`, no Domain; only its SHA-256 is stored. Keep the `__Host-` prefix on auth cookies.
- Sign-in is limited by Google consent screens in Testing mode, plus the app's user cap (`MAX_USERS`) and block list (the `blocked_emails` D1 table, edited by hand), all checked through `src/auth/access-policy.ts`. There is no app-side allow-list, so don't add one. Staging and local use their own Google project, which stays in Testing: never suggest publishing it. Production's is published only at beta task B5.5, after the user cap and block list are live and B0.4 is done.
- The owner, user cap and daily limit come from config; the block list is the `blocked_emails` table (spec, "Public beta"). Never hardcode or commit an email address, in code, config or migrations: the repository is public.
- Uploads: allow-list `image/jpeg`, `image/png`, `application/pdf` with magic-byte checks; 5 MB max (10 MB when read back from Drive); server-generated file names.
- `invalid_grant` / Drive 401 → `drive_status='disconnected'`, delete the user's sessions, keep ledger data.
- **Drive is write-once:** only create the folder and upload new files. Never delete, trash, overwrite or move Drive files (no `DELETE`/`PATCH`/`PUT` to Drive, no `trashed`). `drive.file` would allow it, so `test/drive-no-delete.test.ts` guards it. Deleting a ledger entry keeps the Drive file.
- **Logging:** receipt ids, statuses, error codes only. Never log OCR text, amounts, emails or tokens.

**Extraction agent**
- One structured-output call per receipt plus at most one repair call. No tools, no conversation loop.
- Receipt content is untrusted data. LLM output goes only through the Zod `Extraction` schema and the post-validation rules in `src/agent/`; the model can only choose from the user's existing category slugs.
- `confidence >= 0.7` → `done`; otherwise `needs_review`. Post-validation failures also force `needs_review`: unknown slug, date out of range, line-item sum off by >2%, `total` not matching the amount in the copied `total_text` (or no usable `total_text`), a subtotal `total_text`, or a repair call. Llama 3.2's confidence was ~always 1.0; Gemma 4 (the model since Nov 20, 2026) reports 0.7–1.0, still too coarse to trust, so these code checks are what actually route receipts to review. Exception (L3): soft reasons (`total_unverified`, `line_items_mismatch`, `low_confidence`) may be dropped for a user's format after that user's own reviews showed them unnecessary; hard reasons never are.

## Conventions

- TypeScript strict. No `any` without a comment explaining why.
- Keep comments to a minimum. Write one only for a reason the code cannot show: a concurrency or batch guarantee, a platform limit, a security rule, a spec constraint. Don't restate what the code, a name or a type already says, and don't add file headers, section dividers, step numbers or milestone tags (`M3`, `L2c`). Prefer a clearer name over a comment.
- Validate every request body and every LLM response with Zod; share schemas between API and agent.
- Use Drizzle for queries; raw SQL only in migrations or where Drizzle can't express it.
- Keep pure logic (minor-unit conversion, post-validation, crypto helpers, prompt rendering) in small modules with unit tests.
- Use the `Env` bindings type generated by `wrangler types`; `src/env.ts` only narrows the bindings the generated type marks optional.
- `/api/dev/*` routes exist only for the M1 eval and are gated by `DEV_ROUTES === "true"` (local wrangler vars). Never set it in Pulumi config.
- Every modal in `web/` uses `Modal` or `ConfirmDialog` from `web/src/Modal.tsx`, which own closing, unsaved-change prompts, focus and layout. Don't use a raw `<dialog>` or `window.confirm`.
- Unit tests never call the real Workers AI binding; pass a fake `AiClient`.
- Errors returned to the client use stable machine-readable codes (e.g. `unsupported_scanned_pdf`, `duplicate_receipt`).

## Do not

- Push to `main` (bare `git push` from `main` included) or merge into it. Every push to `main` deploys to staging. GitHub branch protection requires a PR, a passing `typecheck-and-test`, a branch up to date with `main` and signed commits, for admins too; `.claude/hooks/protect-main.mjs` also blocks the push locally for Claude Code and Codex. Never disable commit signing: an unsigned commit blocks the merge. Push a feature branch and open a PR; check `git status -sb` before committing, since the user may have merged and switched to `main` between turns.
- Run `wrangler deploy`, `wrangler secret put`, `wrangler rollback`, or any `--remote` D1 command. Deployment is CI-only (merge to `main` → staging, published GitHub release `v*` → production).
- Run `pulumi up`, `pulumi destroy`, `pulumi refresh`, `pulumi state`, `pulumi stack rm/init` or `pulumi config set`. `pulumi preview` is fine. Ask the user to apply.
- Read, print or commit `worker/.dev.vars`, any `.env` file (e.g. `worker/.env` holding the dev token) or any secret. Never echo `$CLOUDFLARE_API_TOKEN`.
  When adding or renaming a local variable, update the templates `worker/.env.sample` (Wrangler CLI) and `worker/.dev.vars.sample` (Worker bindings) instead, plus the matching Pulumi config key in `infrastructure/services`.
- Add dependencies that need Node-only APIs beyond `nodejs_compat`, or that are large enough to hurt cold start/CPU.
- Send real receipt images or personal data to any service other than Workers AI and Google Drive.

## Spec revisions not yet in code

- **Nov 10, 2026 (M2, decided):** the resumable upload for files over 5 MB is deferred past the beta (until then `413 file_too_large`).
- **Dec 16, 2026:** learning from corrections (spec, "Learning from corrections"). L1, the read-only correction report `worker/scripts/correction-report.sql` (tested in `test/correction-report.test.ts`), is merged; the operator runs it, agents never run it remotely. L2, format rules (`amounts_seen` in the extraction, correction kinds learned from reviewed saves, shared or personal, applied as fixes that always go to review), and L3, soft review reasons quieted per user and format, were decided on Dec 16, 2026 and are built. L2a (`amounts_seen`, `receipts.prompt_version`; Dec 16 eval passed: total and date 100%, about 17 neurons per receipt, up from 14), L2b (format keys, correction kinds, `format_rules` tables, learning on the first reviewed save, `scripts/format-rules.sql`) and L2c (applying rules in the consumer, per-user and shared activation, confirmed/rejected on review, `rule_changes` in the editor; verified locally with test receipts) are merged (#51–#53). L3 (`review_reason_streaks`, `receipts.suppressed_reasons`, soft reasons quieted after 3 unnecessary flags per user and format) is merged (#54) and verified locally with test receipts. The L1 report counts quieted reasons apart and splits model accuracy by `prompt_version` and by whether rules were applied. Not yet checked on staging or released. L3 relaxes the post-validation constraint above for a user's known formats.
- **Nov 10, 2026 (decided), M4 part:** after "invalid LLM JSON twice" the receipt is `needs_review` with `error='invalid_output'` and the parsed fields in `raw_extraction` (done in M3). The pre-filled review form and creating the entry on save (`source='ai_edited'`) are M4 work.
