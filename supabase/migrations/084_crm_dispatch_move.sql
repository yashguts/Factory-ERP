-- =====================================================================
-- 084: a dispatch recorded here moves the job in the Ricardo CRM.
--
-- Why. The factory records every dispatch in the ERP, but the CRM never
-- heard of it, so somebody had to click the job through to "Material
-- Dispatched" there by hand. RNLAHM-37 left on 28 Dec 2026 and was still
-- at Production Initiated in the CRM on 30 Dec.
--
-- What. After a dispatch is saved, the app tells the CRM once
-- (erp_mark_dispatched, secret-gated like erp_set_job_locks). The CRM
-- decides whether the job moves and says why when it does not. This
-- migration only gives the ERP somewhere to remember the answer, so the
-- dispatch row can show it:
--
--   crm_move_state
--     pending   = the CRM has not answered yet (not sent, or unreachable).
--                 Default, so no new dispatch is silently taken as sent.
--     moved     = the CRM moved the job to Material Dispatched.
--     already   = the CRM had it there already, or further on.
--     not_moved = the CRM left the job where it is; crm_move_detail says why.
--     na        = not a Ricardo CRM job number, so there is nobody to tell.
--     NULL      = recorded before this link existed.
--
-- The LT Elevator CRM has no such call yet; its jobs are 'na'.
--
-- Additive and rerunnable: the dispatches recorded before it stay NULL.
-- cx_erp_snapshot (the Construction feed) does not read these columns.
-- CRM side: 20261230180000_erp_dispatch_move.sql. Apply that one first, then
-- this one, and only then deploy the app (it reads these columns).
--
-- Rollback (after the app no longer reads them):
--   alter table public.job_dispatches drop column crm_move_state,
--     drop column crm_move_detail, drop column crm_move_at;
-- =====================================================================

alter table public.job_dispatches
  add column if not exists crm_move_state  text,
  add column if not exists crm_move_detail text,
  add column if not exists crm_move_at     timestamptz;

-- Set apart from ADD COLUMN on purpose: existing rows keep NULL.
alter table public.job_dispatches alter column crm_move_state set default 'pending';

do $do$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'job_dispatches_crm_move_state_check'
       and conrelid = 'public.job_dispatches'::regclass
  ) then
    alter table public.job_dispatches
      add constraint job_dispatches_crm_move_state_check
      check (crm_move_state in ('pending', 'moved', 'already', 'not_moved', 'na'));
  end if;
end
$do$;

comment on column public.job_dispatches.crm_move_state is
  'What the Ricardo CRM did with this dispatch: pending (no answer yet) | moved (job now at Material Dispatched) | already | not_moved (see crm_move_detail) | na (not a Ricardo CRM job). NULL = recorded before the link existed.';
comment on column public.job_dispatches.crm_move_detail is
  'The CRM''s own sentence about it, shown on the dispatch.';
comment on column public.job_dispatches.crm_move_at is
  'When the CRM last answered.';
