-- Format rules report (spec, "Learning from corrections", L2). Read-only, one SELECT. Unlike the correction
-- report, its rows hold merchant keys, which are personal data: read it, never paste it into docs or logs.
-- The operator runs it (agents never run --remote commands). --file imports without returning rows,
-- so pass the file as --command, and never put a semicolon in this file. Keep the "=": the file starts
-- with "--", which wrangler would otherwise read as a flag. From worker/:
--   pnpm exec wrangler d1 execute expense-production --remote --command="$(cat scripts/format-rules.sql)"
--
-- One row per rule, most taught first, with `other` (corrections no rule describes) last.
--   teaching_users    distinct users with a correction or confirmed contribution
--   owner_only        every contribution is the owner's
--   label_signatures  distinct layouts seen (summary-line labels), and several mean the format may need splitting
-- Approve a rule by hand with: UPDATE format_rules SET approved_at = '<ISO time>' WHERE id = '<rule_id>'
SELECT
  r.merchant_key,
  r.mime_type,
  r.currency,
  r.kind,
  r.evidence,
  r.approved_at IS NOT NULL AS approved,
  r.disabled_at IS NOT NULL AS disabled,
  COUNT(DISTINCT CASE WHEN c.outcome IN ('correction', 'confirmed') THEN c.user_id END) AS teaching_users,
  MIN(c.is_owner) = 1 AS owner_only,
  SUM(c.outcome = 'correction') AS corrections,
  SUM(c.outcome = 'confirmed') AS confirmed,
  SUM(c.outcome = 'rejected') AS rejected,
  COUNT(DISTINCT c.label_signature) AS label_signatures,
  MIN(c.created_at) AS first_seen,
  MAX(c.created_at) AS last_seen,
  r.id AS rule_id
FROM format_rules AS r
JOIN format_rule_contributions AS c ON c.rule_id = r.id
GROUP BY r.id
ORDER BY r.kind = 'other', teaching_users DESC, corrections DESC, r.merchant_key, r.kind
