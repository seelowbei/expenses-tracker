// Deploys the Expense Tracker Worker onto the foundation resources:
// SPA static assets + Hono API (fetch) + receipt extraction (queue consumer) + daily re-send (cron).
//
// Build first (see infrastructure/README.md):
//   pnpm --filter web build                                 -> web/dist
//   pnpm --filter worker bundle   -> worker/dist/index.js
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";

const env = pulumi.getStack(); // "staging" | "production"
if (env !== "staging" && env !== "production") {
  throw new Error(`Unknown stack "${env}"; expected "staging" or "production".`);
}

const config = new pulumi.Config();
const foundation = new pulumi.StackReference(
  `${pulumi.getOrganization()}/expense-foundation/${env}`,
);

const accountId = foundation.requireOutput("cloudflareAccountId") as pulumi.Output<string>;
const d1DatabaseId = foundation.requireOutput("d1DatabaseId") as pulumi.Output<string>;
const receiptQueueName = foundation.requireOutput("receiptQueueName") as pulumi.Output<string>;
const receiptQueueId = foundation.requireOutput("receiptQueueId") as pulumi.Output<string>;
const receiptDlqName = foundation.requireOutput("receiptDlqName") as pulumi.Output<string>;

// OAuth redirects and the Origin check use appOrigin, so it has to be the host that is actually served.
const appOrigin = config.require("appOrigin");
const customDomain = config.get("customDomain");
if (customDomain && appOrigin !== `https://${customDomain}`) {
  throw new Error(`appOrigin must be https://${customDomain} when customDomain is set (got ${appOrigin}).`);
}

// ---- Build artifacts -------------------------------------------------------

const repoRoot = path.resolve(__dirname, "../..");
const workerBundle = path.join(repoRoot, config.get("workerBundle") ?? "worker/dist/index.js");
const assetsDir = path.join(repoRoot, config.get("assetsDir") ?? "web/dist");

for (const [what, p] of [["Worker bundle", workerBundle], ["SPA assets", assetsDir]] as const) {
  if (!fs.existsSync(p)) {
    throw new Error(`${what} not found at ${p}. Build it before running pulumi (see infrastructure/README.md).`);
  }
}

const workerSha256 = crypto.createHash("sha256").update(fs.readFileSync(workerBundle)).digest("hex");

// Cloudflare applies `_headers` (CSP, frame-ancestors, HSTS for the SPA) only when its contents are sent
// as assets.config.headers. The provider's directory upload would publish it as a plain file instead,
// so it is read here and the assets are uploaded from a copy without it. Wrangler dev reads the file itself.
const HEADERS_FILE = "_headers";
const headersPath = path.join(assetsDir, HEADERS_FILE);
if (!fs.existsSync(headersPath)) {
  throw new Error(`${HEADERS_FILE} not found in ${assetsDir}; it comes from web/public/${HEADERS_FILE}.`);
}
const assetHeaders = fs.readFileSync(headersPath, "utf8");
const uploadDir = path.join(__dirname, ".build", "assets");
fs.rmSync(uploadDir, { recursive: true, force: true });
fs.cpSync(assetsDir, uploadDir, { recursive: true, filter: (src) => path.relative(assetsDir, src) !== HEADERS_FILE });

// ---- Worker ----------------------------------------------------------------

// Production keeps the bare name. Renaming a deployed script creates a new Worker.
const scriptName = env === "production" ? "expense-tracker" : `expense-tracker-${env}`;
const secret = (key: string) => config.requireSecret(key);

// Public beta settings are all optional: a deploy must not fail on a missing key after migrations have run, and
// the Worker treats a missing binding as the restrictive value. Blank values are omitted too, because Cloudflare
// doesn't document whether a binding may have empty text.
const isSet = (key: string) => Boolean(config.get(key)?.trim());
const optionalText = (name: string, key: string) =>
  isSet(key) ? [{ type: "plain_text", name, text: config.get(key) }] : [];
const optionalSecret = (name: string, key: string) =>
  isSet(key) ? [{ type: "secret_text", name, text: config.getSecret(key) }] : [];

const worker = new cloudflare.WorkersScript("worker", {
  accountId,
  scriptName,
  mainModule: path.basename(workerBundle),
  contentFile: workerBundle,
  contentSha256: workerSha256,
  compatibilityDate: config.get("compatibilityDate") ?? "2026-11-01",
  compatibilityFlags: ["nodejs_compat"],
  assets: {
    directory: uploadDir,
    config: {
      headers: assetHeaders,
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*", "/auth/*", "/privacy", "/terms"],
    },
  },
  bindings: [
    { type: "ai", name: "AI" },
    { type: "d1", name: "DB", id: d1DatabaseId },
    { type: "queue", name: "RECEIPT_QUEUE", queueName: receiptQueueName },
    { type: "plain_text", name: "APP_ORIGIN", text: appOrigin },
    { type: "plain_text", name: "DEFAULT_CURRENCY", text: config.get("defaultCurrency") ?? "SGD" },
    // Testers share Google accounts across environments, so non-production folders carry the env name.
    // Only names folders created from now on; existing folders keep theirs (rename them in Drive).
    {
      type: "plain_text",
      name: "DRIVE_FOLDER_NAME",
      text: config.get("driveFolderName") ?? (env === "production" ? "Expense Receipts" : `Expense Receipts (${env})`),
    },
    { type: "secret_text", name: "GOOGLE_CLIENT_ID", text: secret("googleClientId") },
    { type: "secret_text", name: "GOOGLE_CLIENT_SECRET", text: secret("googleClientSecret") },
    { type: "secret_text", name: "TOKEN_ENC_KEY", text: secret("tokenEncKey") },
    { type: "secret_text", name: "SESSION_SECRET", text: secret("sessionSecret") },
    ...optionalSecret("OWNER_EMAIL", "ownerEmail"),
    ...optionalSecret("BLOCKED_EMAILS", "blockedEmails"),
    ...optionalText("MAX_USERS", "maxUsers"),
    ...optionalText("DAILY_UPLOAD_LIMIT", "dailyUploadLimit"),
    // Where the hosted privacy policy and terms are (spec, "Privacy and terms"). Their copy changes without a deploy.
    { type: "plain_text", name: "LEGAL_BASE_URL", text: config.require("legalBaseUrl") },
  ],
  // No invocation logs: they hold request URLs, and the OAuth callback's URL holds a code. Also in wrangler.jsonc.
  observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
});

// One receipt per invocation so CPU budget and failures stay isolated.
new cloudflare.QueueConsumer(
  "receipts-consumer",
  {
    accountId,
    queueId: receiptQueueId,
    type: "worker",
    scriptName: worker.scriptName,
    deadLetterQueue: receiptDlqName,
    settings: { batchSize: 1, maxRetries: 3 },
  },
  { dependsOn: [worker] },
);

// Daily re-send of receipts parked for the AI quota (or a failed queue send), five minutes after the
// 00:00 UTC Workers AI reset. Keep in sync with PARK_CRON in worker/src/pipeline/timing.ts and wrangler.jsonc.
new cloudflare.WorkersCronTrigger(
  "receipts-park-cron",
  {
    accountId,
    scriptName: worker.scriptName,
    schedules: [{ cron: "5 0 * * *" }],
  },
  { dependsOn: [worker] },
);

// ---- Routing ---------------------------------------------------------------

const domain = customDomain
  ? new cloudflare.WorkersCustomDomain("custom-domain", {
      accountId,
      hostname: customDomain,
      service: worker.scriptName,
      zoneName: config.require("zoneName"),
    })
  : undefined;

new cloudflare.WorkersScriptSubdomain(
  "workers-dev",
  {
    accountId,
    scriptName: worker.scriptName,
    // Keep workers.dev on unless a custom domain takes over.
    enabled: !customDomain,
  },
  // Turn workers.dev off only once the domain is attached.
  { dependsOn: domain ? [domain] : [] },
);

export const workerName = worker.scriptName;
export { appOrigin };
