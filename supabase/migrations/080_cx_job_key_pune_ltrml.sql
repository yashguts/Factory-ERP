-- =====================================================================
-- 080 — cx_job_key_of recognises the PUNE and LT-R&ML prefixes
--
-- The construction feed (cx_erp_snapshot and the cx_record_* RPCs) finds an
-- ERP job by cx_job_key_of(job_number). It knew the Ricardo prefixes
-- RNL*/REB*/ANZ/LKO and the LT prefixes IN-XX / foreign CC, so jobs from the
-- Ricardo CRM's PUNE city and the LT CRM's LT-R&ML office never reached the
-- construction app. This mirrors the app-side fix to ricardoKeyOf /
-- ltCrmKeyOf (commit 06ac86f, 2026-11-23):
--   PUNE-0002     -> PUNE|2
--   LT-R&ML-0361  -> LT-R&ML|361
-- The legacy ERP spelling LTR&ML-342 still resolves to NULL on purpose.
--
-- The function is IMMUTABLE and backs the expression index idx_jobs_cx_key,
-- so the index is rebuilt after the change. Every key that resolved before
-- resolves to the same value now; only new matches are added.
--
-- Rollback: re-run the function body from 069_cx_construction_feed.sql, then
-- REINDEX INDEX public.idx_jobs_cx_key.
-- =====================================================================

create or replace function public.cx_job_key_of(p_job_number text)
returns text
language sql
immutable
as $function$
  select case
    when s ~ '^IN-[A-Z]{2,3}-0*[0-9]+$'
      then regexp_replace(s, '^(IN-[A-Z]{2,3})-0*([0-9]+)$', '\1|\2')
    when s ~ '^(AU|BD|BT|LK|MY|NP|NZ)-0*[0-9]+$'
      then regexp_replace(s, '^([A-Z]{2})-0*([0-9]+)$', '\1|\2')
    when s ~ '^LT-R&ML-0*[0-9]+$'
      then regexp_replace(s, '^(LT-R&ML)-0*([0-9]+)$', '\1|\2')
    when s ~ '^(RNL|REB|ANZ|LKO)[A-Z]*[[:space:]-]*0*[0-9]+$'
      then regexp_replace(s, '^([A-Z]+)[[:space:]-]*0*([0-9]+)$', '\1|\2')
    when s ~ '^PUNE[[:space:]-]*0*[0-9]+$'
      then regexp_replace(s, '^(PUNE)[[:space:]-]*0*([0-9]+)$', '\1|\2')
    else null
  end
  from (select upper(btrim(coalesce(p_job_number, ''))) as s) t;
$function$;

comment on function public.cx_job_key_of(text) is
  'Normalises an ERP job_number to the cross-system key UPPER(prefix)||''|''||number-without-leading-zeros, for both the LT ELEVATOR (IN-XX-#### / foreign CC-#### / LT-R&ML-####) and Ricardo (RNL*/REB*/ANZ/LKO/PUNE) grammars. NULL when neither grammar matches.';

reindex index public.idx_jobs_cx_key;
