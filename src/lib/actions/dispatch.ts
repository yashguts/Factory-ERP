"use server";

import { createClient } from "@/lib/supabase/server";
import { createCacheClient } from "@/lib/supabase/cache-client";
import { revalidatePath, revalidateTag, unstable_cache } from "next/cache";
import { dispatchPhaseOf, linePhase, type DispatchPhase } from "@/lib/bom/bom-sections";
import { fetchAllRanged } from "@/lib/supabase/fetch-all";
import { recordTransaction } from "@/lib/actions/inventory";
import { postsInventory } from "@/lib/inventory/cutover";
import type { CrmMoveState } from "@/lib/jobs/crm-dispatch";
import type { ClearanceScope, SiteClearance, SiteClearanceRead } from "@/lib/site-clearance";

/* ------------------------------------------------------------------ *
 * Job dispatch.
 *
 * A job ships in one or more dispatches over time: first phase early,
 * second phase later, sometimes partial quantities, sometimes the whole
 * job at once. Each dispatch is a dated event with line items; the actual
 * item/qty sent can differ from the job's BOM, so dispatch lines are
 * editable and tracked independently. "Remaining" per BOM line =
 * required − sum(all dispatched against that line).
 *
 * Phase 0: NO inventory effect (stock is managed by another team). We only
 * record what went out. Inventory deduction can be layered on later.
 * ------------------------------------------------------------------ */

export type PhaseScope = "first" | "second" | "full";

function flatten<T>(rel: unknown): T | null {
  if (!rel) return null;
  if (Array.isArray(rel)) return (rel[0] ?? null) as T | null;
  return rel as T;
}

/* ------------------------------------------------------------------ *
 * Inventory deduction on dispatch (owner-enabled 2026-06-17, replacing the
 * earlier "dispatch ≠ inventory" rule). FORWARD-ONLY: only dispatches created
 * after this shipped post stock — the 43 historical dispatches are never touched.
 * Idempotent: posting is keyed by reference_type='dispatch' + reference_id, so a
 * re-run is a no-op; undo posts a 'dispatch_undo' adjustment that restores stock,
 * guarded against double-reversal. Negative stock is allowed (a real signal).
 * ------------------------------------------------------------------ */

type Db = Awaited<ReturnType<typeof createClient>>;

/** Every category id in the "Cabin" subtree. Cabin items are inventory-managed by
 *  the Cabin Job "ready" flow, NOT by dispatch, so dispatch must never deduct them. */
async function cabinCategoryIdSet(supabase: Db): Promise<Set<string>> {
  const { data: cats } = await supabase.from("item_categories").select("id, name, parent_id");
  const childrenOf = new Map<string, string[]>();
  for (const c of cats ?? []) {
    if (c.parent_id) {
      const a = childrenOf.get(c.parent_id as string) ?? [];
      a.push(c.id as string);
      childrenOf.set(c.parent_id as string, a);
    }
  }
  const root = (cats ?? []).find((c) => c.name === "Cabin" && c.parent_id === null);
  const ids = new Set<string>();
  if (root) {
    const stack = [root.id as string];
    while (stack.length) {
      const id = stack.pop() as string;
      ids.add(id);
      for (const ch of childrenOf.get(id) ?? []) stack.push(ch);
    }
  }
  return ids;
}

/** Warehouse ids by the three known store names. */
async function resolveStores(supabase: Db): Promise<{ finished: string | null; main: string | null; raw: string | null }> {
  const { data } = await supabase.from("warehouses").select("id, name");
  const byName = new Map((data ?? []).map((w: any) => [w.name as string, w.id as string]));
  return {
    finished: byName.get("Finished Goods") ?? null,
    main: byName.get("Main Store") ?? null,
    raw: byName.get("Raw Material Store") ?? null,
  };
}

/** Post a stock-OUT for each dispatched line, from the warehouse the item is
 *  actually stocked in (prefer Finished Goods → Main Store → Raw → default
 *  Finished Goods, letting it go negative). No-op if already posted. */
async function postDispatchInventory(supabase: Db, dispatchId: string): Promise<void> {
  // Cutover: a dispatch dated before go-live never moves stock (already in the
  // baseline). Gate INSIDE the helper so no caller can bypass it.
  const { data: head } = await supabase
    .from("job_dispatches")
    .select("dispatch_date")
    .eq("id", dispatchId)
    .maybeSingle();
  if (!postsInventory(head?.dispatch_date as string)) return;

  const { data: existing } = await supabase
    .from("inventory_transactions")
    .select("id")
    .eq("reference_type", "dispatch")
    .eq("reference_id", dispatchId)
    .limit(1);
  if (existing && existing.length > 0) return; // already posted

  const { data: lines } = await supabase
    .from("job_dispatch_lines")
    .select("item_id, qty")
    .eq("dispatch_id", dispatchId)
    .not("item_id", "is", null);
  let items = (lines ?? []).filter((l: any) => l.item_id && Number(l.qty) > 0);
  if (items.length === 0) return;

  // Cabin items are consumed when their Cabin Job is marked ready — never by a
  // job-order/R1 dispatch. Drop any cabin-subtree line here so dispatch can't
  // double-deduct a cabin panel (belt-and-braces: cabin items aren't dispatchable
  // R1 lines today, but a few legacy BOM lines point at cabin items).
  const preIds = [...new Set(items.map((l: any) => l.item_id as string))];
  const cabinCatIds = await cabinCategoryIdSet(supabase);
  if (cabinCatIds.size) {
    const { data: itemCats } = await supabase.from("items").select("id, category_id").in("id", preIds);
    const cabinItemIds = new Set(
      (itemCats ?? [])
        .filter((r) => r.category_id && cabinCatIds.has(r.category_id as string))
        .map((r) => r.id as string),
    );
    if (cabinItemIds.size) items = items.filter((l: any) => !cabinItemIds.has(l.item_id as string));
  }
  if (items.length === 0) return;

  const stores = await resolveStores(supabase);
  const itemIds = [...new Set(items.map((l: any) => l.item_id as string))];
  const { data: inv } = await supabase
    .from("inventory")
    .select("item_id, warehouse_id, quantity")
    .in("item_id", itemIds);
  const byItem = new Map<string, { warehouse_id: string; quantity: number }[]>();
  for (const r of inv ?? []) {
    const arr = byItem.get(r.item_id as string) ?? [];
    arr.push({ warehouse_id: r.warehouse_id as string, quantity: Number(r.quantity) });
    byItem.set(r.item_id as string, arr);
  }
  const pref = (w: string) => (w === stores.finished ? 3 : w === stores.main ? 2 : w === stores.raw ? 1 : 0);
  const fallback = stores.finished ?? stores.main ?? stores.raw;
  const pickWarehouse = (itemId: string): string | null => {
    const rows = byItem.get(itemId) ?? [];
    const withStock = rows.filter((r) => r.quantity > 0);
    const pool = withStock.length ? withStock : rows;
    if (pool.length === 0) return fallback;
    pool.sort((a, b) => pref(b.warehouse_id) - pref(a.warehouse_id) || b.quantity - a.quantity);
    return pool[0].warehouse_id;
  };

  // Aggregate qty per (item, warehouse) so several lines for one item post once.
  const agg = new Map<string, { item_id: string; warehouse_id: string; qty: number }>();
  for (const l of items) {
    const wid = pickWarehouse(l.item_id as string);
    if (!wid) continue;
    const key = `${l.item_id}|${wid}`;
    const ex = agg.get(key) ?? { item_id: l.item_id as string, warehouse_id: wid, qty: 0 };
    ex.qty += Number(l.qty);
    agg.set(key, ex);
  }
  for (const a of agg.values()) {
    await recordTransaction({
      item_id: a.item_id,
      warehouse_id: a.warehouse_id,
      transaction_type: "dispatch_out",
      quantity: a.qty,
      reference_type: "dispatch",
      reference_id: dispatchId,
      notes: "Dispatched",
    });
  }
}

/** Reverse a dispatch's stock deductions (undo). No-op if already reversed. */
async function reverseDispatchInventory(supabase: Db, dispatchId: string): Promise<void> {
  // Cutover: a pre-cutover dispatch's stock effect is part of the locked
  // baseline — never reverse it (even on delete/undo of an old record).
  const { data: head } = await supabase
    .from("job_dispatches")
    .select("dispatch_date")
    .eq("id", dispatchId)
    .maybeSingle();
  if (!postsInventory(head?.dispatch_date as string)) return;

  const { data: undone } = await supabase
    .from("inventory_transactions")
    .select("id")
    .eq("reference_type", "dispatch_undo")
    .eq("reference_id", dispatchId)
    .limit(1);
  if (undone && undone.length > 0) return; // already reversed

  // Net what this dispatch actually removed: the original dispatch_out posts
  // MINUS any later per-line qty corrections (signed adjustments tagged
  // dispatch_correction). Restoring the net keeps undo exact after an edit —
  // e.g. posted −26, corrected +4 → undo restores 22, not 26.
  const { data: posts } = await supabase
    .from("inventory_transactions")
    .select("item_id, warehouse_id, quantity, reference_type")
    .in("reference_type", ["dispatch", "dispatch_correction"])
    .eq("reference_id", dispatchId);
  const removed = new Map<string, { item_id: string; warehouse_id: string; net: number }>();
  for (const p of posts ?? []) {
    const key = `${p.item_id}|${p.warehouse_id}`;
    const ex = removed.get(key) ?? { item_id: p.item_id as string, warehouse_id: p.warehouse_id as string, net: 0 };
    // dispatch rows are dispatch_out (removed |q|); correction rows are signed
    // adjustments (positive = restored, so they reduce what's left to restore).
    ex.net += p.reference_type === "dispatch" ? Math.abs(Number(p.quantity)) : -Number(p.quantity);
    removed.set(key, ex);
  }
  for (const p of removed.values()) {
    if (Math.abs(p.net) < 1e-9) continue;
    await recordTransaction({
      item_id: p.item_id,
      warehouse_id: p.warehouse_id,
      transaction_type: "adjustment",
      quantity: p.net, // signed: restores exactly what remains removed
      reference_type: "dispatch_undo",
      reference_id: dispatchId,
      notes: "Dispatch undone — stock restored",
    });
  }
}

/** A job BOM line with its running dispatch state (for the dispatch picker). */
export interface DispatchSummaryLine {
  job_bom_line_id: string;
  item_id: string | null;
  item_code: string | null;
  item_name: string | null;
  uom: string | null;
  category: string;
  phase: DispatchPhase;
  required: number;
  dispatched: number; // cumulative across all prior dispatches
  remaining: number;
}

export interface DispatchHistoryLine {
  id: string;
  item_id: string | null;
  item_code: string | null;
  item_name: string | null;
  label: string | null;
  category: string | null;
  phase: DispatchPhase;
  qty: number;
  /** True when this line was not tied to a BOM line (added at dispatch time). */
  adhoc: boolean;
}

export interface DispatchHistory {
  id: string;
  dispatch_date: string;
  phase_scope: PhaseScope;
  note: string | null;
  /** Who is driving this shipment + contact, for the Construction team to call. */
  driver_name: string | null;
  driver_phone: string | null;
  vehicle_number: string | null;
  /** Completion: the date the material was actually received on site (NULL = not
   *  delivered yet), and who recorded it. Set by the office or by Construction. */
  delivered_date: string | null;
  delivered_by: string | null;
  /** What the Ricardo CRM did with this dispatch (migration 084); null = recorded
   *  before the ERP told it. */
  crm_move_state: CrmMoveState | null;
  crm_move_detail: string | null;
  created_at: string;
  lines: DispatchHistoryLine[];
}

export interface JobDispatchSummary {
  lines: DispatchSummaryLine[];
  dispatches: DispatchHistory[];
}

/** A delivery confirmation the Construction module (LT AMC) posted back for one
 *  dispatch — "the driver will deliver on <date>". Alert-until-acknowledged.
 *  Read UNCACHED (written outside the ERP, so the cached summary never sees it). */
export interface DeliveryConfirmation {
  id: string;
  dispatch_id: string | null;
  confirmed_date: string | null;
  confirmed_time: string | null;
  driver_name: string | null;
  driver_phone: string | null;
  note: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
}

export async function getJobDispatchSummary(jobId: string): Promise<JobDispatchSummary> {
  // Cached — job detail (a hot page) reads this. Correctness comes from the
  // jobs/bom-lines tags that every dispatch mutation already revalidates, so
  // the numbers are always fresh after a dispatch.
  return unstable_cache(_getJobDispatchSummaryUncached, ["job-dispatch-summary", jobId], {
    revalidate: 600,
    tags: ["jobs", "bom-lines"],
  })(jobId);
}

async function _getJobDispatchSummaryUncached(
  jobId: string,
): Promise<JobDispatchSummary> {
  const supabase = createCacheClient();

  // The BOM chain and the dispatch chain only need jobId — independent
  // two-step reads, run concurrently so the worst case is 2 round-trips, not 4.
  const [lines, { disp, dlines }] = await Promise.all([
    (async (): Promise<DispatchSummaryLine[]> => {
      // BOM lines (item-based, real sections) for the job.
      const { data: header } = await supabase
        .from("job_bom_headers")
        .select("id")
        .eq("job_id", jobId)
        .limit(1)
        .maybeSingle();

      let lines: DispatchSummaryLine[] = [];
      if (header) {
        const { data: bl, error } = await supabase
          .from("job_bom_lines")
          .select(
            `id, category, required_quantity, item_id, dispatch_phase,
             item:items!job_bom_lines_item_id_fkey(code, name, uom:units_of_measurement!items_uom_id_fkey(abbreviation))`,
          )
          .eq("job_bom_id", header.id)
          .not("category", "is", null)
          .order("sort_order");
        if (error) throw error;
        lines = (bl ?? []).map((r: any) => {
          const it = flatten<any>(r.item);
          const uom = it ? flatten<any>(it.uom) : null;
          const category = (r.category as string) ?? "";
          const required = Number(r.required_quantity ?? 0);
          return {
            job_bom_line_id: r.id as string,
            item_id: (r.item_id as string | null) ?? null,
            item_code: (it?.code as string) ?? null,
            item_name: (it?.name as string) ?? null,
            uom: (uom?.abbreviation as string) ?? null,
            category,
            // Line-level phase override (owner's phase sheet) falls back to the
            // section default — drives the modal scope, Balance tab and prints.
            phase: linePhase(r.dispatch_phase as number | null, category),
            required,
            dispatched: 0,
            remaining: required,
          };
        });
      }
      return lines;
    })(),
    (async () => {
      // Dispatch events + their lines.
      const { data: disp } = await supabase
        .from("job_dispatches")
        .select("id, dispatch_date, phase_scope, note, driver_name, driver_phone, vehicle_number, delivered_date, delivered_by, crm_move_state, crm_move_detail, created_at")
        .eq("job_id", jobId)
        .order("dispatch_date", { ascending: false })
        .order("created_at", { ascending: false });
      const dispatchIds = (disp ?? []).map((d: any) => d.id as string);

      let dlines: any[] = [];
      if (dispatchIds.length > 0) {
        const { data: dl } = await supabase
          .from("job_dispatch_lines")
          .select(
            `id, dispatch_id, job_bom_line_id, item_id, category, label, qty,
             item:items!job_dispatch_lines_item_id_fkey(code, name)`,
          )
          .in("dispatch_id", dispatchIds);
        dlines = dl ?? [];
      }
      return { disp, dlines };
    })(),
  ]);

  // Cumulative dispatched per BOM line → fill remaining.
  const byLine = new Map<string, number>();
  for (const d of dlines) {
    if (d.job_bom_line_id)
      byLine.set(
        d.job_bom_line_id,
        (byLine.get(d.job_bom_line_id) ?? 0) + Number(d.qty),
      );
  }
  for (const ln of lines) {
    ln.dispatched = byLine.get(ln.job_bom_line_id) ?? 0;
    ln.remaining = Math.max(0, ln.required - ln.dispatched);
  }

  // History, grouped by dispatch.
  const linesByDispatch = new Map<string, DispatchHistoryLine[]>();
  for (const d of dlines) {
    const it = flatten<any>(d.item);
    const cat = (d.category as string | null) ?? null;
    const arr = linesByDispatch.get(d.dispatch_id) ?? [];
    arr.push({
      id: d.id as string,
      item_id: (d.item_id as string | null) ?? null,
      item_code: (it?.code as string) ?? null,
      item_name: (it?.name as string) ?? null,
      label: (d.label as string | null) ?? null,
      category: cat,
      phase: dispatchPhaseOf(cat ?? ""),
      qty: Number(d.qty),
      adhoc: !d.job_bom_line_id,
    });
    linesByDispatch.set(d.dispatch_id, arr);
  }

  const dispatches: DispatchHistory[] = (disp ?? []).map((d: any) => ({
    id: d.id as string,
    dispatch_date: d.dispatch_date as string,
    phase_scope: d.phase_scope as PhaseScope,
    note: (d.note as string | null) ?? null,
    driver_name: (d.driver_name as string | null) ?? null,
    driver_phone: (d.driver_phone as string | null) ?? null,
    vehicle_number: (d.vehicle_number as string | null) ?? null,
    delivered_date: (d.delivered_date as string | null) ?? null,
    delivered_by: (d.delivered_by as string | null) ?? null,
    crm_move_state: (d.crm_move_state as CrmMoveState | null) ?? null,
    crm_move_detail: (d.crm_move_detail as string | null) ?? null,
    created_at: d.created_at as string,
    lines: linesByDispatch.get(d.id) ?? [],
  }));

  return { lines, dispatches };
}

export type DispatchSaveResult =
  | { ok: true; id: string }
  | { ok: false; error: string };

export interface DispatchLineInput {
  job_bom_line_id: string | null;
  item_id: string | null;
  category: string | null;
  label?: string | null;
  qty: number;
  /**
   * When set, the BOM line's required_quantity is REVISED to this value (a true
   * correction — "we only ever needed 7, not 10"), so the dropped amount leaves
   * MRP. Left undefined for an ordinary partial dispatch, where the un-sent
   * balance stays required. Only meaningful for real BOM lines (job_bom_line_id).
   */
  revised_required?: number | null;
  /**
   * For an AD-HOC item (no job_bom_line_id): the TOTAL needed for this job. When
   * given, the item is added to the job's BOM with this requirement and this
   * dispatch links to it — so the un-sent balance (needed − qty) is tracked as
   * "due" on later dispatches and in MRP. Omitted = a one-off, not tracked.
   */
  required?: number | null;
}

export async function createDispatch(input: {
  job_id: string;
  dispatch_date: string;
  phase_scope: PhaseScope;
  note?: string | null;
  /** Driver details for this shipment — captured for the Construction team. */
  driver_name?: string | null;
  driver_phone?: string | null;
  vehicle_number?: string | null;
  lines: DispatchLineInput[];
}): Promise<DispatchSaveResult> {
  if (!input.job_id) return { ok: false, error: "Missing job." };
  if (!input.dispatch_date)
    return { ok: false, error: "Pick a dispatch date." };

  // Driver phone: NULL or exactly 10 digits (mirrors jobs.mobile_number and the
  // DB CHECK). Validate here so the user gets a clear message, not a raw 23514.
  const driverName = input.driver_name?.trim() || null;
  const vehicleNumber = input.vehicle_number?.trim() || null;
  const driverPhone = input.driver_phone?.trim() || null;
  if (driverPhone && !/^[0-9]{10}$/.test(driverPhone))
    return { ok: false, error: "Driver phone must be exactly 10 digits (or left blank)." };

  // Lines actually being dispatched (qty > 0). A qty-0 line ships nothing but may
  // still carry a requirement revision (the "0 — not required at all" case).
  const dispatchLines = (input.lines ?? []).filter(
    (l) => Number(l.qty) > 0 && (l.item_id || (l.label && l.label.trim())),
  );
  // Requirement revisions come from BOTH partial dispatches ("the rest isn't
  // needed") and qty-0 "not required" lines — read from the FULL input so a 0-qty
  // revise still applies even though nothing ships.
  const revisions = (input.lines ?? []).filter(
    (l) => l.job_bom_line_id && l.revised_required != null && Number.isFinite(l.revised_required as number),
  );
  if (dispatchLines.length === 0 && revisions.length === 0)
    return {
      ok: false,
      error: "Add at least one item to dispatch, or mark one as not required.",
    };

  const supabase = await createClient();

  // Create a dispatch EVENT only when something is actually going out.
  let dispatchId: string | null = null;
  if (dispatchLines.length > 0) {
    const { data: head, error: he } = await supabase
      .from("job_dispatches")
      .insert({
        job_id: input.job_id,
        dispatch_date: input.dispatch_date,
        phase_scope: input.phase_scope,
        note: input.note?.trim() || null,
        driver_name: driverName,
        driver_phone: driverPhone,
        vehicle_number: vehicleNumber,
      })
      .select("id")
      .single();
    if (he) return { ok: false, error: he.message };

    // Ad-hoc items given a "needed" total become TRACKED: add them to the job's
    // BOM (required = needed) and link this dispatch to them, so the un-sent
    // balance shows as due later. Done before building the dispatch rows so they
    // carry the new job_bom_line_id. Best-effort — a hiccup here must not lose the
    // dispatch (the line just stays a plain ad-hoc one).
    const trackable = dispatchLines.filter(
      (l) => !l.job_bom_line_id && l.item_id && l.required != null && Number(l.required) > 0,
    );
    if (trackable.length > 0) {
      try {
        let { data: hdr } = await supabase
          .from("job_bom_headers")
          .select("id")
          .eq("job_id", input.job_id)
          .limit(1)
          .maybeSingle();
        if (!hdr) {
          const { data: created } = await supabase
            .from("job_bom_headers")
            .insert({ job_id: input.job_id })
            .select("id")
            .single();
          hdr = created ?? null;
        }
        if (hdr) {
          for (const l of trackable) {
            const cat = l.category?.trim() || "Additional Items";
            const { data: bl } = await supabase
              .from("job_bom_lines")
              .insert({
                job_bom_id: (hdr as { id: string }).id,
                category: cat,
                item_id: l.item_id,
                required_quantity: Math.max(Number(l.required), Number(l.qty)),
                sort_order: 9999,
              })
              .select("id")
              .single();
            if (bl) {
              l.job_bom_line_id = (bl as { id: string }).id;
              l.category = cat;
            }
          }
        }
      } catch (e) {
        console.error("dispatch: tracking ad-hoc items failed", e);
      }
    }

    const rows = dispatchLines.map((l) => ({
      dispatch_id: head.id as string,
      job_bom_line_id: l.job_bom_line_id ?? null,
      item_id: l.item_id ?? null,
      category: l.category ?? null,
      label: l.label?.trim() || null,
      qty: Number(l.qty),
    }));
    const { error: le } = await supabase.from("job_dispatch_lines").insert(rows);
    if (le) {
      // Best-effort rollback so we never leave an empty dispatch header behind.
      await supabase.from("job_dispatches").delete().eq("id", head.id);
      return { ok: false, error: le.message };
    }
    dispatchId = head.id as string;
  }

  // Apply requirement revisions: a partial "rest not needed", or a qty-0 "not
  // required" → required lowered to the already-provided amount (0 if nothing was
  // ever dispatched), so the dropped balance leaves MRP. Best-effort.
  if (revisions.length > 0) {
    await Promise.all(
      revisions.map((l) =>
        supabase
          .from("job_bom_lines")
          .update({ required_quantity: Math.max(0, Number(l.revised_required)) })
          .eq("id", l.job_bom_line_id as string),
      ),
    );
  }

  // Stage advance + stock deduction happen ONLY when something was actually
  // dispatched (a pure requirement revision changes neither).
  if (dispatchId) {
    const rank = (s: string | null | undefined) =>
      s === "full_material" ? 2 : s === "first_phase" ? 1 : 0;
    const target = input.phase_scope === "first" ? "first_phase" : "full_material";
    const { data: jobRow } = await supabase
      .from("jobs")
      .select("stage")
      .eq("id", input.job_id)
      .maybeSingle();
    if (rank(target) > rank(jobRow?.stage as string | null)) {
      await supabase.from("jobs").update({ stage: target }).eq("id", input.job_id);
    }
    // Deduct dispatched items from stock (forward-only, idempotent, best-effort).
    try {
      await postDispatchInventory(supabase, dispatchId);
    } catch (e) {
      console.error("dispatch inventory post failed", dispatchId, e);
    }
  }

  // A dispatch (netting) OR a requirement revision both change MRP demand — refresh.
  revalidateTag("bom-lines");
  revalidateTag("jobs");
  revalidatePath(`/jobs/${input.job_id}`);
  revalidatePath("/jobs");
  revalidatePath("/mrp");
  return { ok: true, id: dispatchId ?? "" };
}

/**
 * Set or change the driver details on an ALREADY-RECORDED dispatch. Covers two
 * real cases: the driver info arrived after the material left, and the driver
 * changed later. No stock/stage effect — just updates the header. Any field left
 * blank clears that field. cx_erp_snapshot always returns the CURRENT driver, so
 * the Construction team sees the change on its next sync.
 */
export async function updateDispatchDriver(
  dispatchId: string,
  input: {
    driver_name?: string | null;
    driver_phone?: string | null;
    vehicle_number?: string | null;
  },
  jobId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!dispatchId) return { ok: false, error: "Missing dispatch id." };
  const driverName = input.driver_name?.trim() || null;
  const vehicleNumber = input.vehicle_number?.trim() || null;
  const driverPhone = input.driver_phone?.trim() || null;
  if (driverPhone && !/^[0-9]{10}$/.test(driverPhone))
    return { ok: false, error: "Driver phone must be exactly 10 digits (or left blank)." };

  const supabase = await createClient();
  const { error } = await supabase
    .from("job_dispatches")
    .update({
      driver_name: driverName,
      driver_phone: driverPhone,
      vehicle_number: vehicleNumber,
    })
    .eq("id", dispatchId);
  if (error) return { ok: false, error: error.message };

  // Driver isn't demand/stock — but the cached dispatch summary carries it, so
  // bust the same tags the other dispatch mutations do.
  revalidateTag("bom-lines");
  revalidateTag("jobs");
  revalidatePath(`/jobs/${jobId}`);
  revalidatePath("/jobs");
  return { ok: true };
}

/**
 * Mark a dispatch as DELIVERED (material received on site) on a date, or clear it
 * (pass null to undo). This is the COMPLETION signal — distinct from the
 * scheduling "delivery confirmation". Set by the office here, or by Construction
 * via cx_mark_dispatch_delivered. No stock/stage effect.
 */
export async function setDispatchDelivered(
  dispatchId: string,
  deliveredDate: string | null,
  deliveredBy: string | null,
  jobId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!dispatchId) return { ok: false, error: "Missing dispatch id." };
  const date = deliveredDate?.trim() || null;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date))
    return { ok: false, error: "Delivered date must be a valid date." };
  const supabase = await createClient();
  const { error } = await supabase
    .from("job_dispatches")
    .update({
      delivered_date: date,
      // Clearing the date clears the recorder too.
      delivered_by: date ? deliveredBy?.trim() || null : null,
    })
    .eq("id", dispatchId);
  if (error) return { ok: false, error: error.message };
  revalidateTag("bom-lines");
  revalidateTag("jobs");
  revalidatePath(`/jobs/${jobId}`);
  revalidatePath("/jobs");
  return { ok: true };
}

export async function deleteDispatch(
  dispatchId: string,
  jobId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!dispatchId) return { ok: false, error: "Missing dispatch id." };
  const supabase = await createClient();
  // Restore the stock this dispatch deducted BEFORE deleting it (the reversal
  // reads the dispatch's inventory transactions by reference_id; they survive the
  // delete, but we reverse first so a failure leaves the dispatch intact). Idempotent.
  try {
    await reverseDispatchInventory(supabase, dispatchId);
  } catch (e) {
    console.error("dispatch inventory reversal failed", dispatchId, e);
  }
  const { error } = await supabase
    .from("job_dispatches")
    .delete()
    .eq("id", dispatchId);
  if (error) return { ok: false, error: error.message };
  // Un-dispatching restores demand to MRP — bust the same caches.
  revalidateTag("bom-lines");
  revalidateTag("jobs");
  revalidatePath(`/jobs/${jobId}`);
  revalidatePath("/jobs");
  revalidatePath("/mrp");
  return { ok: true };
}

/**
 * Correct one line's quantity on an ALREADY-RECORDED dispatch (a marking error —
 * e.g. 26 entered when only 22 were sent). Updates the line and posts the stock
 * DELTA as a signed adjustment tagged `dispatch_correction` + the dispatch id,
 * so the ledger shows an auditable correction and a later full undo restores
 * exactly the net (reverseDispatchInventory nets these corrections). The item's
 * "remaining to dispatch" recomputes automatically (required − Σ dispatched).
 * Cutover-gated and cabin-guarded like every other dispatch stock effect.
 *
 * Correcting to 0 means "this item was never sent": the line is REMOVED (the
 * table only holds qty > 0) and its stock comes back through the same
 * correction entry. The last line can't go this way — that is an Undo.
 */
export async function updateDispatchLineQty(
  dispatchLineId: string,
  newQty: number,
  jobId: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!dispatchLineId) return { ok: false, error: "Missing dispatch line id." };
  if (!Number.isFinite(newQty) || newQty < 0)
    return { ok: false, error: "Quantity must be 0 or more." };
  const supabase = await createClient();

  const { data: line } = await supabase
    .from("job_dispatch_lines")
    .select("id, dispatch_id, item_id, qty")
    .eq("id", dispatchLineId)
    .maybeSingle();
  if (!line) return { ok: false, error: "Dispatch line not found." };
  const oldQty = Number(line.qty);
  const delta = newQty - oldQty; // positive = more was sent; negative = less
  if (Math.abs(delta) < 1e-9) return { ok: true };

  if (newQty === 0) {
    const { count, error: ce } = await supabase
      .from("job_dispatch_lines")
      .select("id", { count: "exact", head: true })
      .eq("dispatch_id", line.dispatch_id as string);
    if (ce) return { ok: false, error: ce.message };
    if ((count ?? 0) <= 1)
      return {
        ok: false,
        error: "This is the only item in this dispatch. Use Undo on the dispatch to remove it.",
      };
  }
  // .select() so a line someone else just removed is caught here — otherwise the
  // stock correction below would post a second time.
  const table = supabase.from("job_dispatch_lines");
  const { data: changed, error: ue } = await (newQty === 0
    ? table.delete().eq("id", dispatchLineId).select("id")
    : table.update({ qty: newQty }).eq("id", dispatchLineId).select("id"));
  if (ue) return { ok: false, error: ue.message };
  if (!changed || changed.length === 0)
    return { ok: false, error: "This item was already removed from the dispatch. Reload the page." };

  // Stock correction — best-effort (the qty fix must stand even if posting hiccups).
  try {
    const dispatchId = line.dispatch_id as string;
    const itemId = line.item_id as string | null;
    const { data: head } = await supabase
      .from("job_dispatches")
      .select("dispatch_date")
      .eq("id", dispatchId)
      .maybeSingle();
    // Only correct stock when the dispatch itself posted (post-cutover, item
    // mapped, not a cabin item — cabin stock never moves on dispatch).
    if (itemId && postsInventory(head?.dispatch_date as string)) {
      const cabinCatIds = await cabinCategoryIdSet(supabase);
      const { data: it } = await supabase
        .from("items")
        .select("category_id")
        .eq("id", itemId)
        .maybeSingle();
      const isCabin = !!it?.category_id && cabinCatIds.has(it.category_id as string);
      if (!isCabin) {
        // Post to the warehouse the dispatch drew this item from (fall back to
        // the standard preference order for ad-hoc/edge cases).
        const { data: posted } = await supabase
          .from("inventory_transactions")
          .select("warehouse_id")
          .eq("reference_type", "dispatch")
          .eq("reference_id", dispatchId)
          .eq("item_id", itemId)
          .limit(1);
        let warehouseId = posted?.[0]?.warehouse_id as string | undefined;
        if (!warehouseId) {
          const stores = await resolveStores(supabase);
          warehouseId = stores.finished ?? stores.main ?? stores.raw ?? undefined;
        }
        if (warehouseId) {
          await recordTransaction({
            item_id: itemId,
            warehouse_id: warehouseId,
            transaction_type: "adjustment",
            quantity: -delta, // sent LESS than marked → restore; sent MORE → deduct
            reference_type: "dispatch_correction",
            reference_id: dispatchId,
            notes: `Dispatch qty corrected ${oldQty} → ${newQty}`,
          });
        }
      }
    }
  } catch (e) {
    console.error("dispatch qty correction stock post failed", dispatchLineId, e);
  }

  // Corrected qty changes remaining-to-dispatch → MRP demand; same caches as record/undo.
  revalidateTag("bom-lines");
  revalidateTag("jobs");
  revalidatePath(`/jobs/${jobId}`);
  revalidatePath("/jobs");
  revalidatePath("/mrp");
  return { ok: true };
}

export type DispatchStatus = "none" | "partial" | "full";

/** Per-job dispatch status for the jobs list (none / partial / full). */
export async function getJobsDispatchStatus(
  jobIds: string[],
): Promise<Record<string, DispatchStatus>> {
  if (jobIds.length === 0) return {};
  // Cached on the jobs list (hot). Key by the sorted id set; tags bust on any
  // dispatch change so badges stay correct.
  const key = [...jobIds].sort().join(",");
  return unstable_cache(_getJobsDispatchStatusUncached, ["jobs-dispatch-status", key], {
    revalidate: 600,
    tags: ["jobs", "bom-lines"],
  })(jobIds);
}

async function _getJobsDispatchStatusUncached(
  jobIds: string[],
): Promise<Record<string, DispatchStatus>> {
  const out: Record<string, DispatchStatus> = {};
  for (const id of jobIds) out[id] = "none";
  if (jobIds.length === 0) return out;

  const supabase = createCacheClient();

  // Fast path (migration 077): one DB query computes every job's status with
  // the same rules as the code below (verified identical across all jobs,
  // 2026-11-19). It also sends the ids in the request BODY — the reads below
  // put ~450 ids in the URL, which is slow and can overflow header limits.
  // Any failure falls through to the original method, unchanged.
  const fast = await supabase.rpc("erp_jobs_dispatch_status", { p_job_ids: jobIds });
  if (!fast.error && fast.data && typeof fast.data === "object" && !Array.isArray(fast.data)) {
    for (const [jobId, status] of Object.entries(fast.data as Record<string, string>)) {
      if (jobId in out && (status === "partial" || status === "full")) out[jobId] = status;
    }
    return out;
  }
  if (fast.error) console.error("erp_jobs_dispatch_status failed — using paged reads", fast.error);

  // Dispatches and BOM headers both only need jobIds — independent reads,
  // one round-trip each, fetch concurrently.
  const [{ data: disp }, { data: allHeaders }] = await Promise.all([
    supabase.from("job_dispatches").select("id, job_id, phase_scope").in("job_id", jobIds),
    supabase.from("job_bom_headers").select("id, job_id").in("job_id", jobIds),
  ]);
  if (!disp || disp.length === 0) return out;

  // Jobs with an explicit "entire job" dispatch on record.
  const fullScopeJobs = new Set(
    disp.filter((d: any) => d.phase_scope === "full").map((d: any) => d.job_id as string),
  );

  const dispJobIds = [...new Set(disp.map((d: any) => d.job_id as string))];
  const dispIds = disp.map((d: any) => d.id as string);

  // Only dispatched jobs' BOMs matter — keep the line fetch scoped as before.
  const dispJobSet = new Set(dispJobIds);
  const headers = (allHeaders ?? []).filter((h: any) =>
    dispJobSet.has(h.job_id as string),
  );
  const headerToJob = new Map(
    headers.map((h: any) => [h.id as string, h.job_id as string]),
  );
  const headerIds = headers.map((h: any) => h.id as string);

  // BOM lines and dispatch lines are independent of each other (lines keyed by
  // headerIds, dispatch lines by dispIds) — fetch concurrently.
  // Page both reads: across many dispatched jobs either total can exceed the
  // 1000-row PostgREST cap, which silently truncated the set and made jobs whose
  // un-dispatched lines fell past the cutoff look fully dispatched (CLAUDE.md §8).
  const [bl, dl] = await Promise.all([
    headerIds.length > 0
      ? fetchAllRanged<{ id: string; job_bom_id: string; required_quantity: number }>(
          (from, to, withCount) =>
            supabase
              .from("job_bom_lines")
              .select("id, job_bom_id, required_quantity", withCount ? { count: "exact" } : {})
              .in("job_bom_id", headerIds)
              .not("category", "is", null)
              .order("id")
              .range(from, to),
        )
      : Promise.resolve([] as { id: string; job_bom_id: string; required_quantity: number }[]),
    fetchAllRanged<{ job_bom_line_id: string | null; qty: number }>(
      (from, to, withCount) =>
        supabase
          .from("job_dispatch_lines")
          .select("job_bom_line_id, qty", withCount ? { count: "exact" } : {})
          .in("dispatch_id", dispIds)
          .order("id")
          .range(from, to),
    ),
  ]);

  const requiredByLine = new Map<string, number>();
  const linesByJob = new Map<string, string[]>();
  for (const l of bl) {
    const job = headerToJob.get(l.job_bom_id as string);
    if (!job) continue;
    requiredByLine.set(l.id as string, Number(l.required_quantity ?? 0));
    const arr = linesByJob.get(job) ?? [];
    arr.push(l.id as string);
    linesByJob.set(job, arr);
  }
  const dispatchedByLine = new Map<string, number>();
  for (const d of dl) {
    if (d.job_bom_line_id)
      dispatchedByLine.set(
        d.job_bom_line_id as string,
        (dispatchedByLine.get(d.job_bom_line_id as string) ?? 0) +
          Number(d.qty),
      );
  }

  for (const job of dispJobIds) {
    const lineIds = linesByJob.get(job) ?? [];
    if (lineIds.length === 0) {
      // No BOM to measure completeness against. An explicit "entire job"
      // dispatch is the user saying nothing is pending — count it as full
      // (how no-BOM jobs like RNLBLR-0054 get marked fully dispatched);
      // phase-scoped dispatches stay partial.
      out[job] = fullScopeJobs.has(job) ? "full" : "partial";
      continue;
    }
    const open = lineIds.some(
      (id) =>
        (requiredByLine.get(id) ?? 0) - (dispatchedByLine.get(id) ?? 0) >
        0.0001,
    );
    out[job] = open ? "partial" : "full";
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * Delivery confirmations (Construction module → ERP).
 *
 * The Construction team (LT AMC) calls the driver whose details the factory put
 * on the dispatch, then posts back "the driver will deliver on <date>" via the
 * cx_record_delivery_confirmation RPC (migration 072). Those land in
 * cx_delivery_confirmations. Read UNCACHED here: they are written outside the
 * ERP, so getJobDispatchSummary's jobs/bom-lines cache tags never bust on them.
 * ------------------------------------------------------------------ */

/** Every delivery confirmation posted for this job's dispatches, newest first. */
export async function getJobDeliveryConfirmations(
  jobId: string,
): Promise<DeliveryConfirmation[]> {
  if (!jobId) return [];
  const supabase = createCacheClient();
  const { data } = await supabase
    .from("cx_delivery_confirmations")
    .select(
      "id, dispatch_id, confirmed_date, confirmed_time, driver_name, driver_phone, note, confirmed_by, confirmed_at, acknowledged_at, acknowledged_by",
    )
    .eq("job_id", jobId)
    .order("created_at", { ascending: false });
  return (data ?? []).map((r: any) => ({
    id: r.id as string,
    dispatch_id: (r.dispatch_id as string | null) ?? null,
    confirmed_date: (r.confirmed_date as string | null) ?? null,
    confirmed_time: (r.confirmed_time as string | null) ?? null,
    driver_name: (r.driver_name as string | null) ?? null,
    driver_phone: (r.driver_phone as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    confirmed_by: (r.confirmed_by as string | null) ?? null,
    confirmed_at: (r.confirmed_at as string | null) ?? null,
    acknowledged_at: (r.acknowledged_at as string | null) ?? null,
    acknowledged_by: (r.acknowledged_by as string | null) ?? null,
  }));
}

/** Acknowledge one delivery confirmation (the factory office has seen it). */
export async function acknowledgeDeliveryConfirmation(
  id: string,
  jobId: string,
  acknowledgedBy?: string | null,
): Promise<{ ok: boolean; error?: string }> {
  if (!id) return { ok: false, error: "Missing confirmation id." };
  const supabase = await createClient();
  const { error } = await supabase
    .from("cx_delivery_confirmations")
    .update({
      acknowledged_at: new Date().toISOString(),
      acknowledged_by: acknowledgedBy?.trim() || null,
    })
    .eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath(`/jobs/${jobId}`);
  return { ok: true };
}

/* ------------------------------------------------------------------ *
 * Site clearance (Construction module → ERP).
 *
 * A Construction supervisor or manager gives "dispatch clearance" when the
 * site is ready; cx_record_clearance (migration 069) records it in
 * cx_dispatch_clearances. A CX Manager or admin may revoke it later;
 * cx_record_clearance_revocation (migration 075) stamps revoked_at on the row.
 * A row not revoked = cleared; no rows = pending; only revoked rows = revoked
 * (pending again, with a notice the office acknowledges). The factory gets a
 * soft Yes/No warning when it dispatches an uncleared job (never a block — see
 * lib/site-clearance.ts). Read UNCACHED, like the delivery confirmations
 * above: the rows are written outside the ERP, so none of our cache tags would
 * ever bust on them.
 * ------------------------------------------------------------------ */

function toSiteClearance(r: any): SiteClearance {
  return {
    id: r.id as string,
    job_id: r.job_id as string,
    code: (r.code as string | null) ?? null,
    recommended_scope: (r.recommended_scope as ClearanceScope | null) ?? null,
    note: (r.note as string | null) ?? null,
    cleared_by: (r.cleared_by as string | null) ?? null,
    cleared_at: (r.cleared_at as string | null) ?? null,
    created_at: r.created_at as string,
    acknowledged_at: (r.acknowledged_at as string | null) ?? null,
    acknowledged_by: (r.acknowledged_by as string | null) ?? null,
    revoked_at: (r.revoked_at as string | null) ?? null,
    revoked_by: (r.revoked_by as string | null) ?? null,
    revoke_reason: (r.revoke_reason as string | null) ?? null,
    revoke_acknowledged_at: (r.revoke_acknowledged_at as string | null) ?? null,
    revoke_acknowledged_by: (r.revoke_acknowledged_by as string | null) ?? null,
  };
}

/** Clearance rows for these jobs, newest first. `*` rather than a column list
 *  so this read works both before and after migration 075 adds the revocation
 *  columns (missing ones map to null = not revoked): deploy order can't break
 *  the pop-up. */
async function readClearances(
  supabase: ReturnType<typeof createCacheClient>,
  jobIds: string[],
): Promise<SiteClearanceRead> {
  const { data, error } = await supabase
    .from("cx_dispatch_clearances")
    .select("*")
    .in("job_id", jobIds)
    .order("cleared_at", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false });
  if (error) return { ok: false, error: error.message };
  return { ok: true, clearances: (data ?? []).map(toSiteClearance) };
}

const clearanceReadFailed = (e: unknown): SiteClearanceRead => ({
  ok: false,
  error: e instanceof Error ? e.message : "Could not read site clearance.",
});

/** Every site clearance Construction has given for this job, newest first.
 *  `ok: false` only when the read itself failed (callers then warn as if
 *  pending — a failed check must never block a dispatch). */
export async function getJobSiteClearances(jobId: string): Promise<SiteClearanceRead> {
  if (!jobId) return { ok: true, clearances: [] };
  try {
    return await readClearances(createCacheClient(), [jobId]);
  } catch (e) {
    return clearanceReadFailed(e);
  }
}

/** The same read for a job known only by its number — a cabin job links to
 *  its Job Order by job_number (trimmed, case-insensitive; see cabin-jobs.ts).
 *  No matching Job Order = nothing cleared = pending. */
export async function getSiteClearancesByJobNumber(jobNumber: string): Promise<SiteClearanceRead> {
  const target = (jobNumber ?? "").trim().toLowerCase();
  if (!target) return { ok: true, clearances: [] };
  try {
    const supabase = createCacheClient();
    const { data: jobs, error } = await supabase
      .from("jobs")
      .select("id, job_number")
      .ilike("job_number", jobNumber.trim());
    if (error) return { ok: false, error: error.message };
    const jobIds = (jobs ?? [])
      .filter((j: any) => ((j.job_number as string) ?? "").trim().toLowerCase() === target)
      .map((j: any) => j.id as string);
    if (jobIds.length === 0) return { ok: true, clearances: [] };
    return await readClearances(supabase, jobIds);
  } catch (e) {
    return clearanceReadFailed(e);
  }
}

/** Acknowledge a clearance-revocation notice (the factory office has seen that
 *  Construction revoked it). Informational only — nothing is blocked either way.
 *  Only a revoked, not-yet-acknowledged row is stamped, so a second click or a
 *  second device never overwrites the first acknowledger (still ok: nothing to do). */
export async function acknowledgeClearanceRevocation(
  id: string,
  jobId: string,
  acknowledgedBy?: string | null,
): Promise<{ ok: boolean; error?: string }> {
  if (!id) return { ok: false, error: "Missing clearance id." };
  const supabase = await createClient();
  const { error } = await supabase
    .from("cx_dispatch_clearances")
    .update({
      revoke_acknowledged_at: new Date().toISOString(),
      revoke_acknowledged_by: acknowledgedBy?.trim() || null,
    })
    .eq("id", id)
    .not("revoked_at", "is", null)
    .is("revoke_acknowledged_at", null);
  if (error) return { ok: false, error: error.message };
  revalidatePath(`/jobs/${jobId}`);
  return { ok: true };
}
