# Public beta release plan (5 users)

Status: B0–B4 done (B4.5 skipped, D39). B5.1–B5.5 and B5.8 done (`v0.3.0` in production, consent screen published); B5.6 to do. Planned Nov 30, 2026. D1–D39 decided. Task status is in the overview.

## Rules

| Rule | Behaviour |
| --- | --- |
| User cap | 5 rows in `users`. Existing users can always sign in. The owner counts, but is never refused |
| Daily allowance | 5 slots per user per Singapore day. An accepted upload (file saved to Drive, receipt `queued`) and each manual retry use one slot |
| Reset | 00:00 Singapore time (UTC+8, no DST), stated in the UI. The AI quota resets separately, at 08:00 SGT |
| Failed upload | Uses no slot |
| Failed processing | A manual retry uses one slot, at most 3 per receipt (then see D32), and waits for the next day when none are left. Replaces the original "retry is free" rule. Re-uploading after `drive_file_missing` counts as a retry. Automatic queue retries and quota parking use nothing |
| Duplicate upload | `409 duplicate_receipt`, uses no slot |
| Deleted entry | Restores no slot: `usage_events` rows are what get counted, and they stay |
| Owner | The account matching `OWNER_EMAIL` has no daily limit. The 3-retry cap and Workers AI's daily quota still apply |
| Account deletion | Removes all D1 data, revokes Google access, keeps Drive files |

## Decisions (D1–D5: Nov 30, 2026; D6–D30: Dec 1, 2026)

| # | Question | Decision |
| --- | --- | --- |
| D1 | Who can use each environment? | Two Google Cloud projects. Production: In production, open to the public. Staging: stays in Testing, so only the owner and testers on Google's test-user list can sign in. No app-side allow-list |
| D2 | Does deleting an account free one of the 5 places? | Yes: the cap counts current accounts |
| D3 | Delete then re-register would reset the 5 uploads. How to stop it? | Block re-registration until the next Singapore midnight, using a keyed hash of the Google subject that is then purged. Disclose it in the privacy policy |
| D4 | Cap manual retries? | 3 per receipt, and each uses a daily slot |
| D5 | How is an abusive account or former tester removed? | A block list (first the `BLOCKED_EMAILS` secret, since D40 the `blocked_emails` table), checked at sign-in, on every request and before background work. The address stays listed after the account is deleted (D36). |
| D6 | Can the owner be blocked? | Yes: a block wins over `OWNER_EMAIL`, so a compromised owner account can be shut out |
| D7 | Does changing the Google address lift a block? | No: sign-in checks both the stored and the new address |
| D8 | Revoke Google's grant on `drive_scope_missing` or `no_refresh_token`? | No: the person is likely to try again, and nothing from the grant is stored |
| D9 | Tell a new person the beta is full before Google's consent screen? | No: the check stays after Google, with no public notice or endpoint. The refused grant is revoked, best effort |
| D10 | Must a blocked user always see the reason mid-session? | No: if requests race, the page may show no reason until the next sign-in. Access is cut off either way |
| D11 | An upload takes over 2 minutes and the same file is sent again. Which wins? | The newer. The older gets `409 duplicate_receipt` and uses no slot; if its file reached Drive, it stays there with no receipt linked to it |
| D12 | Which day does an upload that crosses midnight use? | The day it is accepted, not the day it started |
| D13 | Which refusal is shown when both limits are reached? | `retry_limit_reached`: waiting does not lift it for Retry (but see D32) |
| D14 | What does the upload card show the owner, and at a limit of 0? | The owner sees no slots line. At 0: "Uploads and retries are turned off for now." |
| D15 | What if refreshing `/api/me` fails? | The page stays open with the last known slots, so a batch is not cut off. The server still enforces the limits |
| D16 | Uploads the old Worker accepts after migration `0004` runs? | Accepted as is: they use no slot, and a later `drive_file_missing` re-upload counts as a first upload. No second backfill |
| D17 | Revoke the new Google grant when signing up again is refused with `account_recently_deleted`? | Yes, best effort, as for `signup_full`. Never when the Google account has an account here |
| D18 | Does the same-day block on signing up again apply to the owner? | Yes |
| D19 | The account is deleted while its queue message is being sent? | The upload or retry answers `account_deleted`, and the consumer drops the message before any Drive or AI call |
| D20 | How does someone whose Drive is disconnected delete their account? | They sign in again, which reconnects Drive. The deletion then revokes it |
| D21 | Delete when the refresh token cannot be decrypted? | Yes, with `googleRevoked: false` and a link to Google's permissions page |
| D22 | Where is Sign out? | In the account menu, with Delete account |
| D23 | The account is deleted after the last check before the first AI call? | That call and its repair call may still run. Nothing from them is stored |
| D24 | How do the public pages name the operator? | As the owner of the GitHub repository `seelowbei/expenses-tracker` |
| D25 | How can people make contact? | The public issue tracker, plus a dedicated private address on the hosted pages (B5.7, chosen Dec 2, 2026) |
| D26 | State Google's Limited Use compliance? | Yes, on the privacy page. Using Google user data in a new way needs notice and consent first. The operator reads receipts or ledgers only with consent for specific data, for security, or if the law requires it |
| D27 | Show the account and daily limits on the sign-in page and terms? | No: they say only that accounts and daily uploads are limited |
| D28 | `/Privacy` and `/Terms` with capitals? | The SPA redirects them to the exact path |
| D29 | Clicking Sign in during Error 1027? | Accepted: Cloudflare's own page shows |
| D30 | A 429 that names no Cloudflare code? | Shown as busy. A WAF rule (B4.5, skipped by D39) could have caused one |
| D31 | How many users in the production beta? | 5, existing accounts included (was 50). The cap comes from config, so a later increase needs no code change, but needs the capacity estimate and B5.6 checks redone first |
| D32 | What can someone do after a receipt's 3 retries? | Upload the same file again from the next Singapore day: it counts as an upload, uses a slot and starts a new set of 3 retries. Or enter it by hand, with no slot and no AI call, which works at any time for a failed receipt with its file in Drive, scanned PDFs included. Drive is write-once, so the new upload is a second file there |
| D33 | How many categories of their own can a user have? | 10. Anyone who already has more keeps them |
| D34 | How does the operator delete an account for someone who cannot sign in? | By hand in D1, with a written procedure. No admin endpoint. Google access is not revoked: the person is told to remove it |
| D35 | Is the rate-limiting rule (B4.5) required? | Yes, before B5.5. Replaced by D39 |
| D36 | A block matches addresses only. Is that enough? | Yes: someone who deletes their account and changes address is not matched, but could as well use another Google account. The cap, the slots and `maxUsers=0` limit both |
| D37 | Should a Google refresh error other than `invalid_grant` disconnect the user? | No: such errors also come from our own client settings, and would sign everyone out. The person can sign out and in again |
| D38 | Where do the privacy policy and terms live, and how are they agreed to? | On the operator's site, per environment (`legalBaseUrl`), not in this repository, so copy changes need no deploy. No checkbox: signing in confirms age 18+ and agrees to both, including transfers outside Singapore. Each sign-in records the time in `users.legal_accepted_at`; no version is stored. No residence requirement |
| D39 (Dec 2, 2026) | B4.5: rate limiting for the beta? | Skipped. A free-plan WAF rule cannot match a hostname, so it would also count and block the operator's other apps on `cellow.space` subdomains that use `/api/` and `/auth/`. The Workers rate-limiting binding is outside the allowed products, its Free-plan availability is not documented, and it would not save the daily request quota. Sessions on every API route, the daily allowance, the user cap, the neuron guard and Cloudflare's DDoS protection remain. Revisit if abuse shows in B5.6 |
| D40 (Dec 2, 2026) | Editing the `blockedEmails` secret needs a `pulumi up` for every new block. Simpler? | A `blocked_emails` D1 table (migration `0007`), edited by hand with `wrangler d1 execute`; no UI or API. The `BLOCKED_EMAILS` binding and `blockedEmails` Pulumi key are removed (neither stack set it), so the table is the only source. The D1-restore runbook now blocks everyone in the table and re-blocks right after the restore. Each check is one indexed D1 read; the cron reads the whole list in one query per 90 users |

## Design

**Configuration.** The repository is public, so emails are never committed; the owner's address is set as a secret.

| Binding | Pulumi key | Kind | If unset |
| --- | --- | --- | --- |
| `OWNER_EMAIL` | `ownerEmail` | optional secret | Nobody is the owner |
| `MAX_USERS` | `maxUsers` | plain text | `0`: no new accounts. Also the kill switch |
| `DAILY_UPLOAD_LIMIT` | `dailyUploadLimit` | plain text | `0`: no uploads except the owner's |

All new config is optional in Pulumi, so a missing value restricts the app instead of failing a deploy after migrations have run.

Owner matching is case-insensitive against the Google-verified email stored at the last sign-in. It is decided on the server, never from request input.

**User cap.** The callback updates an existing `google_sub`. Otherwise it runs one `INSERT … SELECT … WHERE (SELECT count(*) FROM users) < MAX_USERS … ON CONFLICT`, so two sign-ins cannot both take the last place. No row returned means `signup_full`, with nothing stored and no Drive folder created. By then the user has granted Drive access at Google, so a new sign-in refused with `signup_full`, `account_blocked` or `account_recently_deleted` (D17) also revokes that grant, best effort (D8 covers the other failures). (Tested against this schema in SQLite.)

**Daily allowance.** A new `usage_events` table: `id`, `user_id` (cascade), `receipt_id` (set null), `kind` (`upload` or `retry`), `day` (`YYYY-MM-DD`, Singapore), `created_at`. A column on `receipts` is not enough: one receipt can use slots on several days.

- Used = today's events plus in-flight uploads (`uploading`, younger than `STALE_UPLOAD_MS`). A failed or crashed upload writes no event, so it frees its place without cleanup.
- Upload: the limit (and, for a re-upload, the 3-retry cap) is a condition inside the new-receipt `INSERT … SELECT` and the reclaim `UPDATE`. The event is written in the same batch that sets `queued`, only if that update changed the row. Its kind is `retry` if the receipt already has an `upload` event, otherwise `upload`.
- Retry: one batch inserts the event if the receipt is `failed`, has under 3 `retry` events and a slot is left, then sets `queued` only if that insert happened. Two clicks use one slot.
- Conditions sit inside the writes, not in a separate read, so parallel requests cannot exceed the limit.
- No early check before hashing: at the limit, a duplicate must still get `409`.
- The owner's events are recorded but not limited.
- The migration backfills one `upload` event per receipt that has `drive_file_id` or `error = 'drive_file_missing'`, dated `date(created_at, '+8 hours')`.
- Errors: `429 daily_limit_reached` with `resetsAt`; `409 retry_limit_reached`.
- Known limit: an upload still running after 2 minutes can land as a sixth.

**Google projects.** Keep the current project for production and create a new one for staging and local. `drive.file` access belongs to the project, so moving production would lose its existing receipt files. Each project has its own OAuth client, consent screen and Drive API setting.

- Staging in Testing lets only its test users authorize, and refresh tokens expire after 7 days, so testers reconnect weekly. Removing a tester from Google's list does not end their sessions: add them to `blocked_emails` too (D40).
- Google's list is staging's only gate, so its consent screen must never be published. A low `maxUsers` on staging limits the damage if it is.
- The sign-in page at the staging URL still loads for anyone; nobody else gets past it.
- Old staging refresh tokens stop working with the new client, and Google may answer with an error other than `invalid_grant`, which today does not disconnect the user. Testers sign out and in again, and their old staging receipt files stop opening.
- Deleting a staging account no longer affects production. Staging and local still share a project.

**Account deletion.** `DELETE /api/me`, with `Origin` check and body `{ "confirm": "DELETE" }`.

1. Decrypt the refresh token into memory.
2. One D1 batch: write the D3 hash, delete the user. Foreign keys cascade to sessions, receipts, entries, categories and `ai_usage` (tested in SQLite; confirm in workerd).
3. Clear the cookie and cached access token, then revoke at Google with a POST body (never the URL). Failure does not undo deletion: return `googleRevoked: false` and the UI links to Google's permissions page.

Work in flight must stop cleanly: an upload that finds its user gone returns `401 account_deleted` and sends no message (today it dereferences a missing row); a consumer that finds its user gone acks (today its `ai_usage` insert fails the foreign key and retries). A file already sent to Drive stays there.

**Capacity.** 5 × 5 = 25 extraction runs/day, manual retries included; the owner's unlimited uploads and automatic queue redeliveries come on top. At about 14 neurons each, 25 runs are 350 of 10,000, or 700 if every one needs a repair. Those are eval estimates, so check the dashboard. The owner's unlimited use draws on the same quota; when it runs out, everyone's receipts park until 08:00 SGT. Staging and local use share the account too.

## Tasks

Each phase is one branch and PR; each task is one or more commits, finishing with typecheck and tests green.

### Overview

| ID | Task | Depends on | Status |
| --- | --- | --- | --- |
| B0.1 | Decide D1–D5 | – | Done |
| B0.2 | Confirm the branch protection settings on `main` | – | Done |
| B0.3 | Update the spec and `AGENTS.md` | – | Done |
| B0.4 (you) | Create the staging Google project; switch staging and local to it | – | Done |
| B1.1 | Owner, block list, user cap and daily limit settings | B0.3 | Done |
| B1.2 | Owner and block checks at sign-in, on requests, in queue and cron | B0.3 | Done |
| B1.3 | Atomic user cap | B0.3 | Done |
| B1.4 | Revoke Google access when a sign-in is refused | B0.3 | Done |
| B1.5 | Messages for a full beta and blocked accounts | B0.3 | Done |
| B2.1 | `usage_events` migration and Singapore-day helper | B1.1 | Done |
| B2.2 | 5 slots a day on uploads, owner unlimited | B1.1 | Done |
| B2.3 | 3 manual retries per receipt, each using a slot | B1.1 | Done |
| B2.4 | Show slots left and the midnight SGT reset | B1.1 | Done |
| B3.1 | `DELETE /api/me`; re-registration blocked until midnight SGT | B1.2, B1.4 | Done |
| B3.2 | Safe handling of uploads and extraction in progress | B1.2, B1.4 | Done |
| B3.3 | Delete account screen with CSV export and typed confirmation | B1.2, B1.4 | Done |
| B4.1 | Privacy and terms pages | – | Done |
| B4.2 | Beta notice on the sign-in page | – | Done |
| B4.3 | AI quota guard | – | Done |
| B4.4 | "Service busy" banner | – | Done |
| B4.5 | Cloudflare rate-limiting rule | – | Skipped (D39) |
| B4.6 | A way out for receipts that stay failed | – | Done |
| B4.7 | Cap on custom categories per user | – | Done |
| B4.8 | Operator account-deletion procedure | – | Done |
| B4.9 | Re-apply deletions after a D1 restore | B4.8 | Done |
| B4.10 | Triage the review's smaller gaps | – | Done |
| B4.11 | Correct conflicting and outdated text | B4.10 | Done |
| B4.12 | Hosted privacy and terms; agreement recorded at sign-in | B4.1 | Done (merged); staging check in B5.2 |
| B5.7 (you) | Private contact on the public pages | B4.1 | Done (Dec 2, 2026) |
| B5.1 | Full tests, security review of B1–B4, `pulumi preview` | B0–B4 except the B4.8–B4.9 rehearsals, B5.7 | Done (Dec 2, 2026): all green, no findings |
| B5.2 | Staging check of every rule; kill-switch rehearsal | B5.1 | Done (Dec 2, 2026) at `5d6b552` |
| B5.3 (you) | Confirm production config | B5.2 | Done (Dec 2, 2026) |
| B5.4 (you) | Publish `v0.3.0` and check it | B4.8, B4.9, B5.3 | Done (Dec 2, 2026) |
| B5.5 (you) | Publish the production consent screen | B0.4, B5.4, B5.7 | Done (Dec 2, 2026) |
| B5.8 (you) | Check with someone outside the test list, for a few days | B5.5 | Done (Dec 2, 2026) |
| B5.6 (you) | Watch daily for a week | B5.8 | To do |

### B0 — Foundations

- [x] **B0.1** Decide D1–D5.
- [x] **B0.2** Confirm the branch protection settings on `main`. Checked through the GitHub API on Nov 30, 2026: protected, as the README said. `AGENTS.md` and the hook comment are corrected.
- [x] **B0.3** Update the spec and `AGENTS.md`: two projects, public production, owner, cap, allowance, retries, deletion. Design details live in the spec's "Public beta" section.
- [x] **B0.4** *(you)* Create the staging Google Cloud project: Drive API, consent screen in Testing with the owner and testers, an OAuth client with the staging and localhost redirect URIs. Set the new client id and secret on the staging stack and locally, redeploy, then remove the staging and localhost URIs from the production project.
  *Done when:* a tester can sign in and upload on staging, and Google stops an account not on its list.

### B1 — Accounts (after B0.3)

- [x] **B1.1** Config bindings: `env.ts`, both samples, `wrangler.jsonc`, `infrastructure/services`, with fail-closed parsing.
  *(you)* Before merging, set `ownerEmail`, `maxUsers` (low) and `dailyUploadLimit` on staging; unset means no new testers and no uploads.
  *Done when:* missing or malformed values give the "If unset" behaviour, under test.
- [x] **B1.2** Access policy module (owner, blocked), used by the callback, `requireUser`, the queue consumer and the cron.
  *Done when:* a blocked user cannot sign in, loses their sessions, and their queued and parked receipts use no Drive or AI calls.
- [x] **B1.3** Atomic user cap.
  *Done when:* tests cover 49→50, 50→refused, two concurrent sign-ins for the last place, existing user when full, owner when full, `MAX_USERS=0`.
- [x] **B1.4** Google revoke helper, called when a new sign-in is refused. The token goes in the POST body and is never logged.
  Revoking ends the grant for the whole Google project. Since B0.4 that no longer reaches production, but staging and local share a project: refusing someone on one also ends their Drive access on the other.
  *Done when:* a refused sign-in revokes, and a revoke failure still shows the refusal.
- [x] **B1.5** SPA messages for `signup_full` and blocked accounts, on page load as well as during uploads. Today `getMe` turns every 401 into a plain sign-out.

### B2 — Daily allowance (after B1.1)

- [x] **B2.1** Migration 0004 (`usage_events`, indexes on `user_id, day` and `receipt_id, kind`, backfill) and a pure Singapore-day helper.
  *Done when:* tests cover 15:59:59Z and 16:00:00Z.
- [x] **B2.2** Enforce in `POST /api/receipts`.
  *Done when:* tests cover the fifth and sixth upload, parallel uploads, Drive failure, crashed upload, duplicate, `drive_file_missing` re-upload counted as a retry, entry deletion, midnight reset, owner, and isolation between users.
- [x] **B2.3** Enforce in `POST /api/receipts/:id/retry`, and show both errors in the UI.
  *Done when:* tests cover the third and fourth retry, retry with no slot left, retry the next day, double click, the owner, and that queue redeliveries and quota parking use nothing.
- [x] **B2.4** `/api/me` returns `uploads: { limit, used, resetsAt }` (`limit: null` for the owner). UI shows "3 of 5 left today (uploads and retries) · resets at midnight Singapore time". On 429, stop the batch and mark the remaining files.

### B3 — Account deletion (after B1.2 and B1.4)

- [x] **B3.1** `DELETE /api/me`, the D3 table and sign-in check, and purging expired hashes in the daily cron.
  *Done when:* no row for the user remains in any table, another user's rows are untouched, a revoke failure still deletes, re-registration is blocked until midnight, and the Drive write-once test still passes.
- [x] **B3.2** In-flight safety in upload and consumer, with tests that delete the account mid-request.
- [x] **B3.3** UI: account menu → Delete account. The dialog says what goes and what stays, offers CSV export and the Drive folder link, and requires typing DELETE. Success clears all cached data, including in other tabs on their next request.

### B4 — Public readiness (parallel with B2 and B3)

- [x] **B4.1** Public `/privacy` and `/terms` pages, linked from sign-in (moved to the operator's site in B4.12). Cover: data stored, Workers AI and Google Drive processing, retention, deletion, D1 Time Travel (backups keep deleted data up to 30 days), the D3 hash, contact.
- [x] **B4.2** Sign-in page: beta notice, limited places and daily uploads without numbers (D27), Singapore reset, AI results need checking.
- [x] **B4.3** Neuron guard: park non-owner receipts near 9,500/day. Deleting an account removes its `ai_usage`, so this sum can read low; the existing quota error stays the backstop.
- [x] **B4.4** "Service busy" banner for Error 1027.
- [x] **B4.5** Skipped on Dec 2, 2026 (D39): a free-plan WAF rule applies to every hostname on the zone, including the operator's other apps. Was: one free-plan WAF rate-limiting rule on `/api/*` and `/auth/*`.

Found by the code review of Dec 1, 2026, and decided the same day (D32–D37).

- [x] **B4.6** Receipts that stay failed (D32).
- [x] **B4.7** At most 10 custom categories per user, as a condition inside the insert (D33).
- [x] **B4.8** Operator account deletion (D34): [procedure](../infrastructure/README.md#deleting-an-account-by-hand). Rehearsed on staging by the operator (reported Dec 2, 2026).
- [x] **B4.9** Deletions after a D1 restore: [procedure](../infrastructure/README.md#restoring-d1). Rehearsed on staging by the operator (reported Dec 2, 2026).
- [x] **B4.10** Triage.
  - Fixed: a full Drive is reported as such (`drive_full`), and rate limits that Drive sends as 403 count as `drive_unavailable`; the daily cron removes ended sessions; invocation logs are off (checked in B5.2); `pnpm --filter worker types` uses the sample template; B5.2 and B5.4 compare commits; B5.7 keeps security reports apart.
  - Decided: D35, D36, D37.
  - Accepted: at most 25 runs × 4 deliveries × 2 calls = 200 model calls, about 2,800 neurons a day, besides the owner's. Failed calls record no neurons, so the guard can read low; the quota error stays the backstop.
  - Deferred past the beta: the resumable upload. The limit is 5 MB.
  - Queue consumer CPU: Cloudflare's pages disagree, so 10 ms is assumed and measured in B5.2.
- [x] **B4.11** Conflicting and outdated text corrected in `AGENTS.md`, the spec, the README, this plan and code comments.

- [x] **B4.12** (D38) The in-repo pages are removed; `/privacy` and `/terms` redirect to the hosted documents, and the sign-in page says that signing in agrees to them. Migration `0006` adds `users.legal_accepted_at`, set on every sign-in. Before B5.4, the production pages at `https://cellow.space/expenses/` must match staging's.

### B5 — Release (last, in this order)

- [x] **B5.7** *(you)* Done on Dec 2, 2026: the address is in the hosted privacy policy ("Data protection contact") and terms ("Contact"), on staging and production. Chosen on Dec 2, 2026: a dedicated Gmail address (not written here: the repository is public). Add it to the hosted `/privacy` and `/terms` on staging and production. The "blocked" and "beta full" notices in the app link to the privacy policy for it; check them in B5.2. Original task: choose a private contact (a dedicated address or form, not a personal one) and put it on `/privacy` and `/terms`. A blocked person cannot delete their own account and has no private way to ask. GitHub's private vulnerability reporting (`SECURITY.md`) is for security reports only: keep the two apart. First, so that B5.1 and B5.2 cover the final pages and `v0.3.0` includes it.
- [x] **B5.1** Full tests, typecheck, builds, `pulumi preview` on both stacks, security review of B1–B4. Merge any update to the deploy workflow's actions before B5.2 or after B5.6, not in between: CI does not run a real deploy with them.
  Done on Dec 2, 2026, at `0cbd276`:
  - Worker tests 770/770; worker, web and infrastructure typechecks pass; the web build and Worker bundle succeed.
  - `pulumi preview`: `foundation` staging and production unchanged (D1 and queues untouched). `services` staging and production: one in-place update of the Worker script each, nothing replaced or deleted. Production also gains `/privacy` and `/terms` in `runWorkerFirst` and `invocationLogs: false`, as expected for `v0.3.0`. Its `bindings` are secret, so the preview cannot show whether the beta settings change; B5.4's checks (owner unlimited, 5 slots) cover that.
  - Security review of B1–B4, no findings to fix: fail-closed config parsing (owner must be one address, ASCII-only lowercasing, limits default to 0); block checked at sign-in (Google and stored address), on every request, in the consumer and the cron; owner never refused but still blockable; `email_verified` required; cap, daily slots, retries, category cap and deletion are each conditions inside one write or batch; revoke only for refused new accounts and deleted ones, token in the POST body; every query scoped by the session's `user_id`; Origin checked on all state-changing routes, logout included; exact OAuth scopes; AES-GCM token format; `__Host-` cookies; Drive client has no delete/update verbs (guarded by `drive-no-delete.test.ts`); logs carry ids, codes and counts only; no address committed; migrations 0004–0006 additive; SPA notices come from a fixed message table, and legal links only accept an `https` base URL.
  - Accepted: the per-request block check uses the address stored at the last sign-in, so blocking an address Google has since given an account takes effect at its next sign-in. Changing the Google address never lifts a block: sign-in checks the stored address too.
- [x] **B5.2** Done on Dec 2, 2026 by the operator, on staging at `5d6b552` (#43, the last staging deploy). Staging check. Note the commit checked. Plan two days: signing up again is blocked until midnight SGT. Each settings change needs a staging deploy. Use a throwaway tester for deletion, which also ends that tester's local Drive access.
  - Settings: cap (`maxUsers` at the current user count), daily limit, owner unlimited, blocking and unblocking.
  - Days: slots reset at midnight SGT; deletion, refused the same day, then signing up again.
  - Retry cap: upload a damaged PDF (a text file that starts with `%PDF-`, saved as `.pdf`), which should fail with `pdf_conversion_failed`. Then use Retry three times: four slots used, and a fourth Retry is refused. If it fails with `unsupported_scanned_pdf` instead, it cannot be retried: try another damaged file.
  - Drive disconnected, then reconnected. `/privacy`, `/terms`, `/Privacy` and the sign-in page.
  - CPU time of sign-in, uploads, retries, deletion, ledger reads, review, a large CSV export, the queue consumer and the cron in the Cloudflare dashboard, against 10 ms.
  - Retry cap, next day: upload the same damaged file again (accepted, one slot). Enter a failed receipt by hand. An 11th category of one's own is refused.
  - Logs: no request address or OAuth `code` in Workers Logs, the metadata of the app's own messages included. If there is, stop before B5.5. Check the Workers Logs pricing that applies from Dec 1, 2026.
  - Done ahead of B5.2: the rehearsals of [deleting an account by hand and restoring D1](../infrastructure/README.md#deleting-an-account-by-hand) (B4.8, B4.9).
  - Rehearse the [kill switch](../infrastructure/README.md#kill-switch-public-beta), including the by-hand way, and restore the settings.
  - Covered by automated tests only: the neuron guard, Error 1027, and re-uploading after `drive_file_missing` (the file would have to be deleted in the seconds before processing).
- [x] **B5.3** *(you)* Done on Dec 2, 2026: `Pulumi.production.yaml` has `maxUsers: "5"`, `dailyUploadLimit: "5"`, `ownerEmail` as a secret, no `blockedEmails`, and `legalBaseUrl` `https://cellow.space/expenses`. The hosted privacy policy and terms read the same on production as on staging. The operator confirmed that `ownerEmail` is the address they sign in with. Confirm production config. `ownerEmail`, `dailyUploadLimit=5` and `maxUsers=5` (the final values, D31) are committed; check that `ownerEmail` is the address you sign in with. Until B5.5 only Google's test users can sign in; publishing the consent screen then opens any places left under 5.
- [x] **B5.4** *(you)* Done on Dec 2, 2026: `v0.3.0` published at 07:37:58Z on `5d6b552`, the commit checked in B5.2. The Deploy run (release event) passed; it applied `0004`, `0005` and `0006` to `expense-production` at 07:39:29Z, so restore D1 to a time before then if needed. `/privacy` and `/terms` redirect to `https://cellow.space/expenses/`, `/api/legal` returns those URLs, `/api/health` is 200 and `/api/me` refuses without a session. Checked by the operator, signed in: existing ledgers and receipts open, the owner has no daily limit, the second user has 5 slots, and the user count is below 5. Note the time (the point to restore D1 to), check that nothing but documents changed since the commit checked in B5.2 (otherwise repeat the checks it affects), then with B4.8 and B4.9 done, publish a GitHub release (`v0.3.0`; production is on `v0.2.1`, and prereleases are not deployed).
  *Done when:* migrations `0004`, `0005` and `0006` are applied, existing ledgers and receipts still open, the owner has no daily limit, the second user has 5 slots, and the user count is known and below 5.
- [x] **B5.5** *(you)* Done on Dec 2, 2026: the production consent screen is published. The first brand verification attempt failed because `cellow.space` was not verified in Google Search Console for the project's account; verifying the domain there (DNS TXT record) is the fix. Publish the **production** project's consent screen, only once B0.4 and B5.7 are done and the release is live. Never publish the staging one.
  - First confirm that the console lists `drive.file` as non-sensitive. If not, stop.
  - Brand verification is optional; without it Google shows the domain, not the name and logo. It needs a verified domain, a home page that is not only a login page, and a privacy policy on the same domain. It typically takes 2–3 business days, and the result lapses if not published within 7 days.
  - Existing users then sign out and in again: tokens issued in Testing may still expire after 7 days.
- [x] **B5.8** *(you)* Done on Dec 2, 2026, by the operator. For a few days before B5.6, with a Google account outside the test list: sign up, upload, export, delete. Fill the 5 places, or lower `maxUsers`, and check that the next person gets `signup_full` and that the app is gone from their Google connections.
  *Done when:* all of that works, and B5.6's checks have passed every day.
- [ ] **B5.6** *(you)* Check daily for the first week after B5.8:
  - Neurons: under 8,000 a day for the whole account, by the Cloudflare dashboard. Also compare the average per extraction run with the estimated 14.
  - CPU: no request over 10 ms or Error 1102. No unexplained `unhandled_error` in the logs.
  - Queue: `receipts-production-dlq` is empty. Nothing consumes it, and the Free plan drops its messages after 24 hours.
  - If any fails, set `maxUsers=0` until it is understood.

**Rollback:** set `maxUsers=0` to stop sign-ups while existing users keep working. Set `dailyUploadLimit=0` as well to stop everyone's uploads and retries except the owner's. Both are in the [kill switch](../infrastructure/README.md#kill-switch-public-beta) procedure. Do **not** redeploy `v0.2.1` once the consent screen is public: it has no cap or blocking. If the app must close entirely, set the production consent screen back to Testing and stop new sign-ups first; existing sessions stay valid until they expire or are deleted.

## Verified and not verified

- Verified on SQLite with the current migrations: cascade delete leaves no rows; the capped insert refuses when full.
- Confirmed in Google and Cloudflare docs: non-sensitive scopes need no mandatory verification; Testing mode has a 100-user list and 7-day expiry; Workers Free 100,000 requests/day and 10 ms CPU; D1 Time Travel 7 days; one WAF rule on Free.
- Google's Drive API docs list `drive.file` as non-sensitive (read Dec 1, 2026).
- **To check (B5.5):** that the console does too, and whether tokens issued in Testing outlive publishing. Brand verification requirements were read in Google's docs as search extracts on Dec 1, 2026.
- **To check:** revoking a token appears to remove the grant for the **whole Google Cloud project**. Separate projects (D1) keep staging deletions from affecting production either way. Also check in B0.4 what Google returns for an old refresh token used with a new client.
