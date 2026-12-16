-- L1 correction report (spec, "Learning from corrections"). Read-only, one SELECT, aggregates only:
-- no merchants, amounts, emails or user IDs, so its output can be pasted into a doc.
-- The operator runs it (agents never run --remote commands). --file imports without returning rows,
-- so pass the file as --command, and never put a semicolon in this file. Keep the "=": the file starts
-- with "--", which wrangler would otherwise read as a flag. From worker/:
--   pnpm exec wrangler d1 execute expense-production --remote --command="$(cat scripts/correction-report.sql)"
--
-- Population: entries from a receipt, source ai or ai_edited, explicitly reviewed (reviewed_at set),
-- whose receipt kept a parsed extraction. Entries created from an invalid_output review form have a
-- partial extraction and NULL confidence (the consumer always stores one): they are counted apart.
-- Deleted entries are gone and not counted.
--
-- Rows: section, metric, total, n, pct (= n / total).
--   population  reviewed / unreviewed / invalid_output / flagged / quieted / quieted_unreviewed / any_field_edited
--   field       per field: n = entries whose final value differs from the extraction
--   reason      per review reason: n = entries where total, date and currency were all unchanged
--               (the flag was unnecessary for the fields the checks protect)
--   quieted     per review reason L3 quieted (receipts.suppressed_reasons): n = entries where total, date and currency
--               were all unchanged (quieting was right), so total - n are errors L3 let through unflagged
--   rules       applied / not_applied: reviewed entries whose receipt had format rules applied (receipts.applied_rule_ids)
--               or not, n = total, date or currency differs from the model's reading (on applied ones, a kept fix
--               counts: the model was wrong). Rule outcomes are in scripts/format-rules.sql
--   prompt      per receipts.prompt_version ('none' before L2a): n = total, date or currency edited
--   unflagged   core_field_edited: reviewed entries with no review reason and none quieted whose total, date or
--               currency was edited (errors no check caught)
WITH base AS (
  SELECT
    l.merchant, l.txn_date, l.txn_time, l.currency, l.total_minor, l.tax_minor, l.confidence, l.reviewed_at,
    c.slug AS category_slug, r.raw_extraction AS raw, r.review_reasons AS reasons, r.suppressed_reasons AS quieted,
    coalesce(r.prompt_version, 'none') AS prompt,
    CASE WHEN r.applied_rule_ids IS NOT NULL AND json_valid(r.applied_rule_ids) AND json_array_length(r.applied_rule_ids) > 0 THEN 1 ELSE 0 END AS ruled,
    -- Minor-unit scale of the extracted currency: overrides from src/agent/money.ts, else 2 decimals.
    CASE
      WHEN upper(json_extract(r.raw_extraction, '$.currency')) IN ('JPY','KRW','VND','CLP','ISK','UGX','PYG','XAF','XOF') THEN 1
      WHEN upper(json_extract(r.raw_extraction, '$.currency')) IN ('BHD','KWD','OMR','JOD','TND','LYD','IQD') THEN 1000
      ELSE 100
    END AS scale
  FROM ledger_entries l
  JOIN receipts r ON r.id = l.receipt_id AND r.user_id = l.user_id
  JOIN categories c ON c.id = l.category_id
  WHERE l.source IN ('ai', 'ai_edited') AND r.raw_extraction IS NOT NULL AND json_valid(r.raw_extraction)
),
reviewed AS (
  SELECT *,
    -- lower() folds ASCII only: a non-ASCII case change counts as an edit.
    lower(trim(json_extract(raw, '$.merchant'))) IS NOT lower(trim(merchant)) AS merchant_edited,
    json_extract(raw, '$.txn_date') IS NOT txn_date AS date_edited,
    json_extract(raw, '$.txn_time') IS NOT txn_time AS time_edited,
    upper(json_extract(raw, '$.currency')) IS NOT currency AS currency_edited,
    CAST(round(json_extract(raw, '$.total') * scale) AS INTEGER) IS NOT total_minor AS total_edited,
    CASE WHEN json_extract(raw, '$.tax') IS NULL THEN tax_minor IS NOT NULL
         ELSE CAST(round(json_extract(raw, '$.tax') * scale) AS INTEGER) IS NOT tax_minor END AS tax_edited,
    -- An unknown slug was stored as "other": keeping "other" still counts as a category edit.
    lower(trim(json_extract(raw, '$.category_slug'))) IS NOT category_slug AS category_edited,
    CASE WHEN json_valid(reasons) AND json_array_length(reasons) > 0 THEN 1 ELSE 0 END AS flagged,
    CASE WHEN json_valid(quieted) AND json_array_length(quieted) > 0 THEN 1 ELSE 0 END AS quiet
  FROM base
  WHERE reviewed_at IS NOT NULL AND confidence IS NOT NULL
),
scored AS (
  SELECT *,
    (date_edited OR currency_edited OR total_edited) AS core_edited,
    (merchant_edited OR date_edited OR time_edited OR currency_edited OR total_edited OR tax_edited OR category_edited) AS any_edited
  FROM reviewed
),
-- D1 caps compound SELECTs, so the fixed metrics are one aggregate row unpivoted through json_each.
agg AS (
  SELECT
    count(*) AS n,
    coalesce(sum(flagged), 0) AS flagged,
    coalesce(sum(any_edited), 0) AS any_edited,
    coalesce(sum(merchant_edited), 0) AS merchant,
    coalesce(sum(date_edited), 0) AS txn_date,
    coalesce(sum(time_edited), 0) AS txn_time,
    coalesce(sum(currency_edited), 0) AS currency,
    coalesce(sum(total_edited), 0) AS total,
    coalesce(sum(tax_edited), 0) AS tax,
    coalesce(sum(category_edited), 0) AS category,
    coalesce(sum(quiet), 0) AS quiet,
    coalesce(sum(ruled), 0) AS ruled,
    coalesce(sum(ruled AND core_edited), 0) AS ruled_core,
    coalesce(sum(NOT ruled AND core_edited), 0) AS unruled_core,
    coalesce(sum(NOT flagged AND NOT quiet), 0) AS unflagged,
    coalesce(sum(NOT flagged AND NOT quiet AND core_edited), 0) AS unflagged_core,
    (SELECT count(*) FROM base WHERE reviewed_at IS NULL AND confidence IS NOT NULL
       AND json_valid(quieted) AND json_array_length(quieted) > 0) AS quiet_unreviewed,
    (SELECT count(*) FROM base WHERE reviewed_at IS NULL AND confidence IS NOT NULL) AS unreviewed,
    (SELECT count(*) FROM base WHERE reviewed_at IS NOT NULL AND confidence IS NULL) AS invalid_output
  FROM scored
),
fixed AS (
  SELECT json_extract(m.value, '$[0]') AS section, json_extract(m.value, '$[1]') AS metric,
    json_extract(m.value, '$[2]') AS total, json_extract(m.value, '$[3]') AS n, json_extract(m.value, '$[4]') AS ord
  FROM agg, json_each(json_array(
    json_array('population', 'reviewed', NULL, agg.n, 1),
    json_array('population', 'unreviewed', NULL, agg.unreviewed, 2),
    json_array('population', 'invalid_output', NULL, agg.invalid_output, 3),
    json_array('population', 'flagged', agg.n, agg.flagged, 4),
    json_array('population', 'quieted', agg.n, agg.quiet, 5),
    json_array('population', 'quieted_unreviewed', NULL, agg.quiet_unreviewed, 6),
    json_array('population', 'any_field_edited', agg.n, agg.any_edited, 7),
    json_array('field', 'merchant', agg.n, agg.merchant, 10),
    json_array('field', 'txn_date', agg.n, agg.txn_date, 11),
    json_array('field', 'txn_time', agg.n, agg.txn_time, 12),
    json_array('field', 'currency', agg.n, agg.currency, 13),
    json_array('field', 'total', agg.n, agg.total, 14),
    json_array('field', 'tax', agg.n, agg.tax, 15),
    json_array('field', 'category', agg.n, agg.category, 16),
    json_array('rules', 'applied', agg.ruled, agg.ruled_core, 26),
    json_array('rules', 'not_applied', agg.n - agg.ruled, agg.unruled_core, 27),
    json_array('unflagged', 'core_field_edited', agg.unflagged, agg.unflagged_core, 30)
  )) m
),
rows AS (
  SELECT section, metric, total, n, ord FROM fixed
  UNION ALL
  SELECT 'reason', j.value, count(*), sum(NOT s.core_edited), 20
  FROM scored s, json_each(CASE WHEN s.flagged THEN s.reasons ELSE '[]' END) j
  GROUP BY j.value
  UNION ALL
  SELECT 'quieted', j.value, count(*), sum(NOT s.core_edited), 25
  FROM scored s, json_each(CASE WHEN s.quiet THEN s.quieted ELSE '[]' END) j
  GROUP BY j.value
  UNION ALL
  SELECT 'prompt', prompt, count(*), sum(core_edited), 28
  FROM scored
  GROUP BY prompt
)
SELECT section, metric, total, n,
  CASE WHEN total > 0 THEN round(100.0 * n / total, 1) END AS pct
FROM rows
ORDER BY ord, metric
