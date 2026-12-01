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
| `blockedEmails` | secret, comma-separated (blank items ignored) | Nobody blocked |
| `maxUsers` | plain digits | `0`: no new accounts |
| `dailyUploadLimit` | plain digits | `0`: no uploads except the owner's |

```bash
pulumi config set --secret ownerEmail owner@example.com -s staging
pulumi config set --secret blockedEmails first@example.com,second@example.com -s staging   # only if needed
pulumi config set maxUsers 5 -s staging             # production: 5 until B5.6, then 50
pulumi config set dailyUploadLimit 5 -s staging
```

The repository is public: always set the two email keys with `--secret`. To clear a key, use `pulumi config rm <key> -s <stack>`; a blank value also creates no binding.

Attaching the domain creates its DNS record and certificate, and fails if the hostname already has a CNAME. Before changing a domain, add `<origin>/auth/google/callback` to that environment's OAuth client. Cookies are per host, so users sign in again after a change.

## Deploying services

CI (`.github/workflows/deploy.yml`) does this after the CI checks pass: every merge to `main` deploys **staging**; publishing a GitHub release with a `v*` tag on `main` deploys **production** (prereleases are skipped). To roll production back, re-run the Deploy run of an earlier release. Once its consent screen is public, never one from `v0.2.1` or earlier: they have no user cap or blocking. A re-run also restores that release's committed settings, including `maxUsers` and `blockedEmails`. To run it by hand:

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
| One person | their address added to `blockedEmails` (set the whole list again) |

Receipts already queued still run, except a blocked person's.

Settings are committed in `Pulumi.<env>.yaml`, so the normal way is a PR, a merge and, for production, a new release. Re-running an old release does not pick up the change. When that is too slow, run it by hand from a clean checkout of the **released tag**, so that nothing unreleased ships. Production's current release must be `v0.3.0` or later:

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

## Rules

- **Foundation holds data.** D1 is `protect`ed. Never rename its resources or the D1 `name`, since either would replace the database. To retire one, remove `protect` in a reviewed change first.
- **Pulumi is the source of truth for deployed bindings.** `worker/wrangler.jsonc` is only for local dev, bundling and remote migrations. If you add a binding, add it in both places.
- **Keep `compatibilityDate` in sync** between `services` config and `wrangler.jsonc`.
- **Secrets go in Pulumi config with `--secret`.** Never commit them in plain text or use `wrangler secret put` against deployed Workers; the next `pulumi up` would overwrite them.
- **Emergency rollback:** `wrangler rollback --name <worker>` (`expense-tracker-staging` or `expense-tracker`), then redeploy a known-good commit through CI so Pulumi state matches again. It restores that version's settings too. Never roll production back to `v0.2.1` or earlier once its consent screen is public.
