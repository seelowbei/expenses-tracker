# Infrastructure

Pulumi (TypeScript) for the **staging** and **production** environments. State lives in Pulumi Cloud. Local development needs no Pulumi; it runs on `wrangler dev` with Miniflare (see the root README).

| Project | Folder | Provisions | Applied by |
| --- | --- | --- | --- |
| `expense-foundation` | [`foundation/`](./foundation) | D1 database `expense-<env>` (protected), queues `receipts-<env>` and `receipts-<env>-dlq` | You, manually, when it changes |
| `expense-services` | [`services/`](./services) | Worker `expense-tracker-staging` / `expense-tracker` (production): bundle + `web/dist` assets, bindings and secrets, queue consumer, custom domain | CI on every deploy |

Both projects have the stacks `staging` and `production`. `services` reads `foundation` outputs through a `StackReference` to the stack with the same name.

Everything stays on the Cloudflare Workers Free plan: no containers, R2, KV or Durable Objects.

## Prerequisites

- Pulumi CLI, `pulumi login` (Pulumi Cloud)
- `CLOUDFLARE_API_TOKEN` in your shell set to the **provisioning** token (Account: Workers Scripts, D1, Queues edit; plus Zone: Workers Routes edit on `cellow.space`), not the `wrangler dev` token. See the root README's "Cloudflare tokens".
- `pnpm install` at the repo root

## First-time setup

**1. Foundation** (once per environment)

```bash
cd infrastructure/foundation
pulumi stack init staging
pulumi config set accountId <cloudflare-account-id> -s staging
pulumi preview -s staging
pulumi up -s staging
pulumi stack output d1DatabaseId -s staging   # copy into worker/wrangler.jsonc env.staging
```

Repeat with `production`.

**2. Services config** (once per environment)

```bash
cd infrastructure/services
pulumi stack init staging
pulumi config set appOrigin https://expenses-staging.cellow.space -s staging
pulumi config set customDomain expenses-staging.cellow.space -s staging
pulumi config set zoneName cellow.space -s staging
pulumi config set --secret googleClientId <id> -s staging
pulumi config set --secret googleClientSecret <secret> -s staging
openssl rand -base64 32 | pulumi config set --secret tokenEncKey -s staging
openssl rand -base64 32 | pulumi config set --secret sessionSecret -s staging
```

For production, use the production OAuth client and `expenses.cellow.space`. `appOrigin` must be `https://<customDomain>`; the program stops if they differ. Without `customDomain` the Worker is served on workers.dev.

**Public beta settings** (optional; a missing key never fails a deploy)

| Key | Kind | Missing, blank or malformed |
| --- | --- | --- |
| `ownerEmail` | secret, one address | Nobody is the owner |
| `maxUsers` | plain digits | `0`: no new accounts |
| `dailyUploadLimit` | plain digits | `0`: no uploads except the owner's |

```bash
pulumi config set --secret ownerEmail owner@example.com -s staging
pulumi config set maxUsers 5 -s staging             # production: also 5
pulumi config set dailyUploadLimit 5 -s staging
```

The repository is public: always set `ownerEmail` with `--secret`. Blocked addresses are not Pulumi config: they are rows in the `blocked_emails` D1 table (see [Kill switch](#kill-switch-public-beta)). To clear a key, use `pulumi config rm <key> -s <stack>`; a blank value also creates no binding.

Attaching the domain creates its DNS record and certificate, and fails if the hostname already has a CNAME. Before changing a domain, add `<origin>/auth/google/callback` to that environment's OAuth client. Cookies are per host, so users sign in again after a change.

## Deploying services

CI (`.github/workflows/deploy.yml`) does this after the CI checks pass: every merge to `main` deploys **staging**; publishing a GitHub release with a `v*` tag on `main` deploys **production** (prereleases are skipped). To roll production back, re-run the Deploy run of an earlier release. Once its consent screen is public, never one from `v0.2.1` or earlier: they have no user cap or blocking. A re-run also restores that release's committed settings, including `maxUsers`; it does not touch `blocked_emails`. To run it by hand:

```bash
pnpm --filter web build        # -> web/dist
pnpm --filter worker bundle    # -> worker/dist/index.js (wrangler dry-run build)
pnpm --filter worker exec wrangler d1 migrations apply expense-staging --env staging --remote
cd infrastructure/services && pulumi up -s staging
```

The program stops with a clear error if `worker/dist/index.js` or `web/dist` is missing. Override the paths with the `workerBundle` and `assetsDir` config keys (relative to the repo root).

### Kill switch (public beta)

| To stop | Set |
| --- | --- |
| New accounts | `maxUsers` to `0` |
| Uploads and retries, except the owner's | `dailyUploadLimit` to `0` |
| One person | a row in the `blocked_emails` D1 table (below) |

Receipts already queued still run, except a blocked person's.

**Blocking one person** needs no deploy: the next request reads the table. Run it in the D1 console, or (the operator only; agents must not run `--remote`):

```bash
pnpm --filter worker exec wrangler d1 execute expense-production --remote --command "INSERT INTO blocked_emails (email) VALUES ('person@example.com')"
```

Use lower case with no spaces: the table refuses anything else. Delete the row to unblock. Staging uses `expense-staging`.

The other two settings are committed in `Pulumi.<env>.yaml`, so the normal way is a PR, a merge and, for production, a new release. Re-running an old release does not pick up the change. When that is too slow, run it by hand from a clean checkout of the **released tag**, so that nothing unreleased ships. Production's current release must be `v0.3.0` or later:

```bash
git worktree add --detach ../expense-kill-switch <released tag>   # staging: the deployed commit on main
cd ../expense-kill-switch
pnpm install --frozen-lockfile
pnpm --filter web build
pnpm --filter worker bundle
cd infrastructure/services
pulumi config set maxUsers 0 -s production
pulumi preview -s production   # expect only the changed binding
pulumi up -s production
```

Then commit the same change in a PR, or the next deploy undoes it. Keep the changed `Pulumi.production.yaml` until that PR is merged. Deploying needs your Cloudflare and Pulumi credentials.

### Deleting an account by hand

For someone who cannot sign in, such as a blocked person. Anyone who can sign in uses **Delete account** instead, which also revokes Google access. Only the operator does this, in the Cloudflare dashboard's D1 console for `expense-production` (or `expense-staging` to rehearse). Agents must not.

1. **Check the request.** It has to come from the account's own address, or prove control of it another way. Never act on a name, or on something posted publicly.
2. **Find the account.** Expect exactly one row. Addresses are stored in lower case.

   ```sql
   SELECT id, email, created_at FROM users WHERE email = 'person@example.com';
   ```

3. **Delete by id**, never by address. Foreign keys remove everything else the account owns. The app cannot undo it.

   ```sql
   DELETE FROM users WHERE id = '<id>';
   ```

4. **Check.** Step 2 finds no row, and nothing is left:

   ```sql
   SELECT (SELECT count(*) FROM sessions WHERE user_id = '<id>') + (SELECT count(*) FROM receipts WHERE user_id = '<id>')
        + (SELECT count(*) FROM ledger_entries WHERE user_id = '<id>') + (SELECT count(*) FROM categories WHERE user_id = '<id>')
        + (SELECT count(*) FROM ai_usage WHERE user_id = '<id>') + (SELECT count(*) FROM usage_events WHERE user_id = '<id>') AS remaining;
   ```

5. **Tell the person** what differs from deleting it in the app: Google access is *not* revoked, so they should remove the app at <https://myaccount.google.com/permissions>. Their receipt files stay in their Drive, backups keep the data for up to 30 days, and a blocked address stays in `blocked_emails`.

The same-day block on signing up again (`deleted_accounts`) is not recorded, so someone who is not blocked could reset that day's slots. Keep the id for 30 days, in case D1 has to be restored.

### Restoring D1

Time Travel brings back accounts deleted after the restore point, although their owners were told they are gone. It also loses everything else written since, `deleted_accounts` and `usage_events` included. Restore only for data loss or a bad migration, never to undo a release: migrations are additive.

1. **List every account** in the D1 console, for the next step:

   ```sql
   SELECT id, email FROM users;
   ```

2. **Close the app.** With the [kill switch](#kill-switch-public-beta) procedure, set `maxUsers` and `dailyUploadLimit` to `0`. Then save the current block list outside D1 (`SELECT email FROM blocked_emails;`) and block every address listed, the owner's included: `INSERT OR IGNORE INTO blocked_emails (email) SELECT email FROM users;`. That refuses sign-ins and every request, deletions too. Wait 15 minutes for work in progress, and avoid 00:00–00:30 UTC, when the cron runs.
3. **Save the ids that exist now**, with the query above, outside D1. If the database cannot be read, only the ids kept after deletions by hand are known: tell every user what happened.
4. **Restore** to the chosen time, following [Cloudflare's Time Travel guide](https://developers.cloudflare.com/d1/reference/time-travel/). Note the bookmark it reports: it undoes the restore.
   **Block everyone again at once**, before anything else: the restore rolled `blocked_emails` back too. Run the same `INSERT OR IGNORE … SELECT email FROM users;` (the restored users are who can sign in now). Until it runs, the app is open; have it ready to paste. If the table does not exist (a restore point before migration `0007`), every request fails meanwhile, which also keeps the app closed: re-apply migrations as below, then run it.
   **Re-apply migrations.** A restore point before a migration also rolls back the schema and its record in `d1_migrations`, so the running code would miss tables or columns. Re-run the latest Deploy run for that environment, or apply them by hand as in [Deploying services](#deploying-services) (`expense-production --env production` for production). They are additive, so this is safe when nothing is missing.
5. **Delete what came back.** List the accounts again. Any id missing from step 3 was deleted after the restore point: delete it as above, from step 3 on. Accounts created after the restore point are gone, and their owners sign up again. Compare ids, not addresses: someone may have deleted an account and signed up again.
6. **Open again** by replacing `blocked_emails` with the list saved in step 2 (`DELETE FROM blocked_emails;`, then insert those addresses), but leave `maxUsers` and `dailyUploadLimit` at `0` until the next midnight in Singapore: the lost rows are what stopped same-day sign-ups and counted today's slots. The owner can upload meanwhile. Retries used since the restore point are forgotten. Then delete the lists.

## Rules

- **Foundation holds data.** D1 is `protect`ed. Never rename its resources or the D1 `name`, since either would replace the database. To retire one, remove `protect` in a reviewed change first.
- **Pulumi is the source of truth for deployed bindings.** `worker/wrangler.jsonc` is only for local dev, bundling and remote migrations. If you add a binding, add it in both places.
- **Keep `compatibilityDate` in sync** between `services` config and `wrangler.jsonc`.
- **Secrets go in Pulumi config with `--secret`.** Never commit them in plain text or use `wrangler secret put` against deployed Workers; the next `pulumi up` would overwrite them.
- **Emergency rollback:** `wrangler rollback --name <worker>` (`expense-tracker-staging` or `expense-tracker`), then redeploy a known-good commit through CI so Pulumi state matches again. It restores that version's settings too. Never roll production back to `v0.2.1` or earlier once its consent screen is public.
