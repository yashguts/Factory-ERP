// "A dispatch here moves the job in the Ricardo CRM" (migration 084) — the parts
// the screens and the server action share. Outside lib/actions/crm-dispatch.ts
// because a "use server" file may only export async functions.

/** What the CRM did with a dispatch. See job_dispatches.crm_move_state. */
export type CrmMoveState = "pending" | "moved" | "already" | "not_moved" | "na";

export interface CrmMove {
  state: CrmMoveState;
  /** Ready-to-show sentence; null when there is nothing to say ('na'). */
  detail: string | null;
}

const STATE_OF = new Map<unknown, CrmMoveState>([
  ["MOVED", "moved"],
  ["ALREADY", "already"],
  ["NOT_MOVED", "not_moved"],
]);

/**
 * Read the CRM's answer strictly: only a status it is known to give, with its
 * sentence, counts. Null for anything else, so an odd answer stays 'pending'
 * and can be sent again (the CRM never moves a job twice for one dispatch).
 */
export function readCrmAnswer(data: unknown): CrmMove | null {
  const a = data as { status?: unknown; detail?: unknown } | null;
  const state = STATE_OF.get(a?.status);
  if (!state || typeof a?.detail !== "string" || !a.detail) return null;
  return { state, detail: a.detail };
}

/**
 * Can pressing "Send to CRM" still change something? Not for a 1st-phase
 * dispatch the CRM has answered: it moves only when the rest goes.
 */
export function canResendToCrm(state: CrmMoveState | null, phaseScope: string): boolean {
  return state === "pending" || (state === "not_moved" && phaseScope !== "first");
}
