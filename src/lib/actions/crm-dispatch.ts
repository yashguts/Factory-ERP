"use server";

import { createClient as createCrmClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { crmEnv, routeOf, touch } from "@/lib/jobs/crm-lock-server";
import { readCrmAnswer, type CrmMove } from "@/lib/jobs/crm-dispatch";

/**
 * Tell the Ricardo CRM about one SAVED dispatch, so the job moves to "Material
 * Dispatched" there (owner request, 30 Dec 2026; migration 084). The Dispatch
 * window calls this right after createDispatch, and the dispatch row's "Send to
 * CRM" button calls it again when there was no answer.
 *
 * Kept OUT of createDispatch on purpose: the CRM can take 8 seconds to fail, and
 * a dispatch that was saved but looked like an error would be recorded twice.
 *
 * The CRM decides whether the job moves (its erp_mark_dispatched holds the
 * rules) and never moves a job twice for one dispatch, so this is safe to
 * repeat. Never throws; anything but a clear answer leaves the row 'pending'.
 */
const CALL_TIMEOUT_MS = 8000;

export async function sendDispatchToCrm(dispatchId: string): Promise<CrmMove> {
  const failed = (detail: string): CrmMove => ({ state: "pending", detail });
  if (!dispatchId) return failed("Missing dispatch.");

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("job_dispatches")
    .select("id, job_id, dispatch_date, phase_scope, job:jobs(job_number)")
    .eq("id", dispatchId)
    .maybeSingle();
  if (error || !data) {
    if (error) console.error("[crm-dispatch] could not read the dispatch:", error.message);
    return failed("Could not read this dispatch, so the CRM was not told.");
  }
  const job = Array.isArray(data.job) ? data.job[0] : data.job;
  const route = routeOf((job as { job_number: string } | null)?.job_number);

  // The LT Elevator CRM has no such call, and some jobs belong to no CRM.
  const move: CrmMove =
    route?.crm === "Ricardo CRM"
      ? await callCrm(route.key, data.id, data.dispatch_date, data.phase_scope)
      : { state: "na", detail: null };

  const { error: ue } = await supabase
    .from("job_dispatches")
    .update({
      crm_move_state: move.state,
      crm_move_detail: move.detail,
      crm_move_at: new Date().toISOString(),
    })
    .eq("id", dispatchId);
  // The CRM's answer still stands; the row just keeps offering "Send to CRM".
  if (ue) console.error("[crm-dispatch] could not record the CRM's answer:", ue.message);

  touch(data.job_id);
  return move;
}

async function callCrm(key: string, id: string, date: string, scope: string): Promise<CrmMove> {
  const env = crmEnv("Ricardo CRM");
  if (!env.url || !env.anonKey || !env.secret) {
    return { state: "pending", detail: "The Ricardo CRM connection is not configured, so it was not told." };
  }
  try {
    const { data, error } = await createCrmClient(env.url, env.anonKey)
      .rpc("erp_mark_dispatched", {
        p_secret: env.secret,
        p_dispatch_id: id,
        p_job_key: key,
        p_dispatch_date: date,
        p_phase_scope: scope,
      })
      .abortSignal(AbortSignal.timeout(CALL_TIMEOUT_MS));
    if (error) console.error("[crm-dispatch] erp_mark_dispatched error:", error.message);
    const move = error ? null : readCrmAnswer(data);
    if (move) return move;
  } catch (e) {
    console.error("[crm-dispatch] Ricardo CRM unreachable:", e);
  }
  return { state: "pending", detail: "The Ricardo CRM did not answer." };
}
