"use client";

import { useState, useEffect, useTransition, useRef, useCallback } from "react";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Search, Loader2, X, Plus, Truck, Info } from "lucide-react";
import { useToast } from "@/components/ui/toast";
import { searchItems, type SearchableItem } from "@/lib/actions/items";
import {
  getJobDispatchSummary,
  createDispatch,
  type JobDispatchSummary,
  type PhaseScope,
} from "@/lib/actions/dispatch";
import { sendDispatchToCrm } from "@/lib/actions/crm-dispatch";
import { getR1DispatchView } from "@/lib/actions/r1-bom-sync";
import { getLatestPackingPrint } from "@/lib/actions/packing-print";
import { downloadDispatchNotePdf } from "@/lib/export/dispatch-pdf";
import { useSiteClearancePrompt } from "@/components/jobs/site-clearance-prompt";

interface Props {
  jobId: string;
  jobNumber: string;
  /** Optional letterhead details for the auto-printed dispatch list. */
  customerName?: string | null;
  location?: string | null;
  onClose: () => void;
  onSaved: () => void;
}

interface Row {
  _key: string;
  job_bom_line_id: string | null;
  item_id: string | null;
  item_code: string | null;
  item_name: string | null;
  uom: string | null;
  category: string | null;
  /** Dispatch phase of the line (null for ad-hoc extras). */
  phase: "first" | "second" | null;
  required: number | null; // null = ad-hoc (not in BOM)
  dispatched: number;
  remaining: number | null;
  qty: number; // dispatch now
  // When sending less than what's left, the user ticks this to say "the rest
  // isn't needed" — revising the BOM requirement down instead of a partial.
  closeLine: boolean;
  /** User pulled a greyed-out row (other phase / nothing left) into this
   *  dispatch anyway — "+ Include". */
  forced: boolean;
  // Extra (ad-hoc) items only: total needed for the job. When set, the unsent
  // balance (needed − qty) is tracked as due (the item is added to the BOM).
  needed?: number | null;
}

/** Is this row live for the selected scope — right phase AND something left? */
function isActiveRow(r: Row, sc: PhaseScope): boolean {
  if (r.job_bom_line_id == null) return true; // extras are always live
  const inScope = sc === "full" || r.phase === sc;
  return inScope && (r.remaining ?? 0) > 0;
}

const todayISO = () => new Date().toISOString().slice(0, 10);
const makeKey = () => Math.random().toString(36).slice(2);

/** A real BOM line being sent for LESS than what's left — the only case where
 *  "partial vs requirement revised" is an open question. */
function isUnderDispatch(r: Row): boolean {
  return (
    r.job_bom_line_id != null &&
    r.remaining != null &&
    r.qty >= 0 &&
    r.qty < r.remaining
  );
}
/** If the user closes the line, the requirement is revised to what's actually
 *  been provided (prior dispatched + this dispatch). */
const revisedRequiredFor = (r: Row) => r.dispatched + r.qty;

const SCOPE_LABEL: Record<PhaseScope, string> = {
  first: "1st phase only",
  second: "2nd phase only",
  full: "Entire job",
};

// While the site-clearance pop-up is open, Escape / backdrop must only close
// the pop-up (= "No"), never this modal — that would lose the user's form.
const ignoreClose = () => {};

export function DispatchModal({ jobId, jobNumber, customerName, location, onClose, onSaved }: Props) {
  const toast = useToast();
  const [summary, setSummary] = useState<JobDispatchSummary | null>(null);
  // True when the rows come from the job's Packing List R1 (the item source of
  // truth since 2026-07-03) — drives the part-grouped display + labels.
  const [fromR1, setFromR1] = useState(false);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState<PhaseScope>("first");
  const [date, setDate] = useState(todayISO());
  const [note, setNote] = useState("");
  // Driver details for this shipment — fed to the Construction team so they can
  // call the driver and confirm the site delivery date.
  const [driverName, setDriverName] = useState("");
  const [driverPhone, setDriverPhone] = useState("");
  const [vehicleNumber, setVehicleNumber] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const { confirmSiteClearance, clearanceDialog, clearancePromptOpen } = useSiteClearancePrompt();

  // Every packing-list line is ALWAYS in the list (the modal renders the exact
  // R1 format); the scope only decides which rows are live. Out-of-phase or
  // fully-sent rows render greyed with "+ Include" to pull them in anyway.
  const buildRows = useCallback((s: JobDispatchSummary, sc: PhaseScope): Row[] =>
    s.lines.map((l) => {
      const inScope = sc === "full" || l.phase === sc;
      const live = inScope && l.remaining > 0;
      return {
        _key: makeKey(),
        job_bom_line_id: l.job_bom_line_id,
        item_id: l.item_id,
        item_code: l.item_code,
        item_name: l.item_name,
        uom: l.uom,
        category: l.category,
        phase: l.phase,
        required: l.required,
        dispatched: l.dispatched,
        remaining: l.remaining,
        qty: live ? l.remaining : 0, // default: dispatch what's left
        closeLine: false,
        forced: false,
      };
    }), [],
  );

  useEffect(() => {
    let active = true;
    Promise.all([getJobDispatchSummary(jobId), getR1DispatchView(jobId)])
      .then(([s, r1]) => {
        if (!active) return;
        // Since the R1 cutover (2026-07-03), the Packing List R1 is the job's
        // item list — the marking flow lists ITS items. Legacy BOM leftovers
        // (already-dispatched history, unresolved unmapped items) stay out of
        // the picker; their history/status math elsewhere is untouched. Jobs
        // without an R1 list keep the full legacy view.
        if (r1.hasR1) {
          const onR1 = new Set(r1.itemIds);
          s = { ...s, lines: s.lines.filter((l) => l.item_id != null && onR1.has(l.item_id) && (l.required ?? 0) > 0) };
        }
        setFromR1(r1.hasR1);
        setSummary(s);
        setRows(buildRows(s, "first"));
        setLoading(false);
      })
      .catch((e) => {
        if (!active) return;
        setError(e instanceof Error ? e.message : "Failed to load");
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [jobId, buildRows]);

  const changeScope = (sc: PhaseScope) => {
    setScope(sc);
    // Reset BOM rows to the new scope's defaults (extras are kept as-is).
    setRows((rs) =>
      rs.map((r) => {
        if (r.job_bom_line_id == null) return r;
        const live = (sc === "full" || r.phase === sc) && (r.remaining ?? 0) > 0;
        return { ...r, qty: live ? (r.remaining ?? 0) : 0, closeLine: false, forced: false };
      }),
    );
  };

  const updateRow = (key: string, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r) => (r._key === key ? { ...r, ...patch } : r)));
  const removeRow = (key: string) =>
    setRows((rs) => rs.filter((r) => r._key !== key));
  // Add an extra item (not on the BOM) dispatched with the job. Search-and-pick
  // drops a ready-to-go row in the "extra items" list straight away (qty 1) and
  // the search clears, so the user can keep picking to add several missed/extra
  // items quickly. Picking the same item again just bumps its qty (no duplicate
  // rows); the qty is then editable inline.
  const addItem = (it: SearchableItem) =>
    setRows((rs) => {
      const existing = rs.find(
        (r) => r.job_bom_line_id == null && r.item_id === it.id,
      );
      if (existing)
        return rs.map((r) =>
          r._key === existing._key ? { ...r, qty: (r.qty || 0) + 1 } : r,
        );
      return [
        ...rs,
        {
          _key: makeKey(),
          job_bom_line_id: null,
          item_id: it.id,
          item_code: it.code,
          item_name: it.name,
          uom: it.uom_abbreviation,
          category: null,
          phase: null,
          required: null,
          dispatched: 0,
          remaining: null,
          qty: 1,
          closeLine: false,
          forced: false,
        },
      ];
    });

  const dispatchRows = rows.filter((r) => r.item_id && r.qty > 0);
  // qty-0 real BOM lines, ticked "not required" → revise the requirement down to
  // what's already been provided, without dispatching anything.
  const reviseOnlyRows = rows.filter(
    (r) => r.item_id && r.qty === 0 && r.closeLine && isUnderDispatch(r),
  );
  const sendRows = [...dispatchRows, ...reviseOnlyRows];
  const totalQty = dispatchRows.reduce((a, r) => a + r.qty, 0);

  // BOM lines (from the job's BOM) render in the scrollable list; extra items
  // added at dispatch time (no BOM line) render in their own always-visible
  // section under the search so picks register immediately and qty is editable.
  const bomRows = rows.filter((r) => r.job_bom_line_id != null);
  const extraRows = rows.filter((r) => r.job_bom_line_id == null);

  /** Cross-check this dispatch against the newest printed packing list (≤72h).
   *  The printed list is the dispatcher's declared "material going out" — any
   *  item-wise difference (qty changed / extra / missing) is shown for an
   *  explicit OK before recording. No print in the window → no prompt. */
  const confirmAgainstPrint = async (): Promise<boolean> => {
    if (dispatchRows.length === 0) return true; // revise-only save, nothing physical
    let print;
    try {
      print = await getLatestPackingPrint(jobId);
    } catch {
      return true; // the check must never block a dispatch
    }
    if (!print || print.lines.length === 0) return true;

    // Aggregate both sides by item (an item can appear on several lines).
    const printedQty = new Map<string, { name: string; qty: number }>();
    for (const l of print.lines) {
      const ex = printedQty.get(l.item_id);
      printedQty.set(l.item_id, {
        name: l.name ?? l.code ?? "(item)",
        qty: (ex?.qty ?? 0) + Number(l.qty),
      });
    }
    const sendQty = new Map<string, { name: string; qty: number }>();
    for (const r of dispatchRows) {
      if (!r.item_id) continue;
      const ex = sendQty.get(r.item_id);
      sendQty.set(r.item_id, {
        name: r.item_name ?? r.item_code ?? "(item)",
        qty: (ex?.qty ?? 0) + r.qty,
      });
    }

    const diffs: string[] = [];
    for (const [id, s] of sendQty) {
      const p = printedQty.get(id);
      if (!p) diffs.push(`• ${s.name}: NOT on the printed list (dispatching ${s.qty})`);
      else if (Math.abs(p.qty - s.qty) > 1e-9)
        diffs.push(`• ${s.name}: printed ${p.qty}, dispatching ${s.qty}`);
    }
    for (const [id, p] of printedQty) {
      if (!sendQty.has(id)) diffs.push(`• ${p.name}: printed ${p.qty}, NOT in this dispatch`);
    }
    if (diffs.length === 0) return true;

    const shown = diffs.slice(0, 15);
    const more = diffs.length - shown.length;
    return window.confirm(
      `This dispatch differs from the packing list printed on ${new Date(print.printed_at).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}:\n\n` +
        shown.join("\n") +
        (more > 0 ? `\n…and ${more} more difference${more === 1 ? "" : "s"}` : "") +
        `\n\nDispatch anyway?`,
    );
  };

  const save = () => {
    setError(null);
    if (sendRows.length === 0) {
      setError("Add at least one item to dispatch, or set one to 0 and tick “not required”.");
      return;
    }
    if (driverPhone && driverPhone.length !== 10) {
      setError("Driver phone must be exactly 10 digits (or left blank).");
      return;
    }
    startTransition(async () => {
      if (!(await confirmAgainstPrint())) return;
      // Construction's site clearance — the LAST question before saving. Soft:
      // "Yes" saves exactly as before, "No" returns to the form untouched.
      // Skipped for a revise-only save (nothing physical is going out).
      if (dispatchRows.length > 0 && !(await confirmSiteClearance({ jobId, jobNumber }))) return;
      const res = await createDispatch({
        job_id: jobId,
        dispatch_date: date,
        phase_scope: scope,
        note,
        driver_name: driverName,
        driver_phone: driverPhone,
        vehicle_number: vehicleNumber,
        lines: sendRows.map((r) => ({
          job_bom_line_id: r.job_bom_line_id,
          item_id: r.item_id,
          category: r.category,
          qty: Math.max(0, r.qty),
          // A ticked under-dispatch (partial OR qty 0) revises the BOM requirement.
          revised_required:
            r.closeLine && isUnderDispatch(r) ? revisedRequiredFor(r) : null,
          // Ad-hoc item with a "needed" total → track the unsent balance as due.
          required:
            r.job_bom_line_id == null && r.needed != null && r.needed > 0 ? r.needed : null,
        })),
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      // Tell the CRM before anything else asks a question. The dispatch is saved
      // whatever comes back; no answer leaves "Send to CRM" on the dispatch.
      const crm = res.id ? await sendDispatchToCrm(res.id).catch(() => null) : null;
      const reviseNote = reviseOnlyRows.length
        ? ` ${reviseOnlyRows.length} item${reviseOnlyRows.length === 1 ? "" : "s"} marked not required.`
        : "";
      toast.success(
        dispatchRows.length > 0
          ? `Dispatch recorded for Job ${jobNumber} — ${SCOPE_LABEL[scope]}, ${dispatchRows.length} item${dispatchRows.length === 1 ? "" : "s"}, ${totalQty.toLocaleString()} qty.${reviseNote}${crm?.state === "moved" ? ` ${crm.detail}` : ""}`
          : `Job ${jobNumber} updated — ${reviseOnlyRows.length} item${reviseOnlyRows.length === 1 ? "" : "s"} no longer required.`,
      );
      if (res.id && (!crm || crm.state === "pending")) {
        toast.warning(
          `${crm?.detail ?? "The CRM did not answer."} The dispatch is saved. Press "Send to CRM" on it to try again.`,
        );
      } else if (crm?.state === "not_moved") {
        (scope === "first" ? toast.info : toast.warning)(`CRM not moved: ${crm.detail}`);
      }
      // Offer the dispatch-note PDF (owner 2026-08-28: ask, don't auto-download
      // — not every dispatch needs the printout). Best-effort: a print hiccup
      // never blocks the record, which is already saved at this point.
      if (
        dispatchRows.length > 0 &&
        window.confirm(
          `Dispatch recorded for Job ${jobNumber}.\n\nDownload the dispatch note PDF?`,
        )
      ) {
        try {
          await downloadDispatchNotePdf({
            info: { jobNumber, customerName, location },
            dispatchDate: date,
            phaseScope: scope,
            note,
            driver: {
              name: driverName.trim() || null,
              phone: driverPhone.trim() || null,
              vehicle: vehicleNumber.trim() || null,
            },
            lines: dispatchRows.map((r) => ({
              code: r.item_code,
              name: r.item_name,
              category: r.category,
              qty: r.qty,
              adhoc: r.job_bom_line_id == null,
            })),
          });
        } catch {
          /* printing must never block the dispatch record */
        }
      }
      onSaved();
      onClose();
    });
  };

  const modal = (
    <Modal
      title={`Dispatch — Job ${jobNumber}`}
      onClose={clearancePromptOpen ? ignoreClose : onClose}
      className="max-w-4xl"
    >
      <div className="space-y-4">
        {error && (
          <div className="p-3 text-sm bg-[var(--destructive-bg)] text-[var(--destructive)] rounded-md border border-[var(--destructive-border)]">
            {error}
          </div>
        )}

        {/* Date + scope */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-sm font-medium mb-1">Dispatch date</label>
            <Input size="sm" type="date" value={date} max={todayISO()} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">What is going out?</label>
            <Select size="sm" value={scope} onChange={(e) => changeScope(e.target.value as PhaseScope)}>
              <option value="first">{SCOPE_LABEL.first}</option>
              <option value="second">{SCOPE_LABEL.second}</option>
              <option value="full">{SCOPE_LABEL.full}</option>
            </Select>
            <p className="text-[11px] text-[var(--muted-foreground)] mt-1">
              {scope === "first"
                ? "1st phase = structure material: rails, brackets, door frames, sills, linton, controller stand…"
                : scope === "second"
                  ? "2nd phase = finishing material: doors, cabin, COP/LOP and everything else."
                  : `Everything still pending on this job's ${fromR1 ? "packing list" : "BOM"}.`}
            </p>
          </div>
        </div>

        {/* Driver details — travel with the shipment and go to the Construction
            team, who call the driver to confirm the site delivery date. */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-sm font-medium mb-1">Driver name</label>
            <Input
              size="sm"
              value={driverName}
              onChange={(e) => setDriverName(e.target.value)}
              placeholder="Driver's name"
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Driver phone</label>
            <Input
              size="sm"
              type="tel"
              inputMode="numeric"
              maxLength={10}
              value={driverPhone}
              onChange={(e) => setDriverPhone(e.target.value.replace(/\D/g, "").slice(0, 10))}
              placeholder="10-digit mobile"
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Vehicle number</label>
            <Input
              size="sm"
              value={vehicleNumber}
              onChange={(e) => setVehicleNumber(e.target.value)}
              placeholder="e.g., KA01AB1234"
            />
          </div>
        </div>

        {loading ? (
          <div className="py-12 text-center text-sm text-[var(--muted-foreground)]">
            <Loader2 className="h-5 w-5 mx-auto animate-spin mb-2" />
            Loading items…
          </div>
        ) : (
          <>
            {/* The packing list itself, in the exact R1 builder format — PART
                header bars, compact rows. Rows outside the selected phase or
                with nothing left to send render greyed, each with "+ Include"
                to pull it into this dispatch anyway. */}
            <div className="max-h-[50vh] overflow-y-auto space-y-2 pr-0.5">
              {bomRows.length === 0 ? (
                <div className="rounded-md border border-[var(--border)] px-3 py-8 text-center text-sm text-[var(--muted-foreground)]">
                  Nothing on this job&rsquo;s packing list yet. Use the search below to add items.
                </div>
              ) : (
                (() => {
                  const groups = new Map<string, Row[]>();
                  for (const r of bomRows) {
                    const k = r.category?.trim() || "Other items";
                    const arr = groups.get(k) ?? [];
                    arr.push(r);
                    groups.set(k, arr);
                  }
                  return [...groups.entries()].map(([cat, rs], gi) => {
                    const sending = rs.filter((r) => r.qty > 0).length;
                    return (
                      <section
                        key={cat}
                        className="rounded-lg border overflow-hidden bg-white"
                        style={{ borderColor: "#e5e7eb" }}
                      >
                        <h3
                          className="flex items-center gap-2 px-3 py-1.5 text-[12px] font-semibold border-b"
                          style={{ background: "#eef2f6", borderColor: "#e5e7eb" }}
                        >
                          <span
                            className="rounded px-1 py-px text-[9px] tracking-wider text-white"
                            style={{ background: "#223344" }}
                          >
                            PART {gi + 1}
                          </span>
                          <span className="uppercase">{cat}</span>
                          <span className="ml-auto text-[10px] font-normal text-[#6b7280]">
                            {sending}/{rs.length} to send
                          </span>
                        </h3>
                        <div className="divide-y divide-[var(--border)]">
                          {rs.map((row) => {
                            const live = isActiveRow(row, scope) || row.forced;
                            if (!live) {
                              const allSent = (row.remaining ?? 0) <= 0;
                              const reason = allSent
                                ? `all sent · ${row.dispatched.toLocaleString()}/${(row.required ?? 0).toLocaleString()}`
                                : row.phase === "first"
                                  ? "1st phase item"
                                  : "2nd phase item";
                              return (
                                <div key={row._key} className="flex items-center gap-2 px-3 py-1.5">
                                  <div className="min-w-0 flex-1 opacity-55">
                                    <span className="text-sm truncate">{row.item_name ?? "(item)"}</span>
                                    {row.item_code && (
                                      <span className="ml-2 font-mono text-[11px] text-[var(--muted-foreground)]">
                                        {row.item_code}
                                      </span>
                                    )}
                                  </div>
                                  <span
                                    className={`shrink-0 text-[11px] ${
                                      allSent ? "text-[var(--success)]" : "text-[var(--muted-foreground)] opacity-70"
                                    }`}
                                  >
                                    {reason}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateRow(row._key, { forced: true, qty: Math.max(0, row.remaining ?? 0) })
                                    }
                                    title="Include this item in this dispatch anyway"
                                    className="shrink-0 inline-flex items-center gap-0.5 rounded border border-dashed border-[var(--border)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--primary)] hover:bg-[var(--muted)] cursor-pointer"
                                  >
                                    <Plus className="h-3 w-3" /> Include
                                  </button>
                                </div>
                              );
                            }
                            return (
                              <DispatchRow
                                key={row._key}
                                row={row}
                                onPick={(it) =>
                                  updateRow(row._key, {
                                    item_id: it.id,
                                    item_code: it.code,
                                    item_name: it.name,
                                    uom: it.uom_abbreviation,
                                  })
                                }
                                onClear={() =>
                                  updateRow(row._key, {
                                    item_id: null,
                                    item_code: null,
                                    item_name: null,
                                    uom: null,
                                  })
                                }
                                onQty={(q) => updateRow(row._key, { qty: q })}
                                onClose={(v) => updateRow(row._key, { closeLine: v })}
                                onRemove={() => updateRow(row._key, { qty: 0, closeLine: false, forced: false })}
                              />
                            );
                          })}
                        </div>
                      </section>
                    );
                  });
                })()
              )}
            </div>

            {/* Extra items added at dispatch time (not on the BOM). Kept OUTSIDE
                the scrollable/overflow-hidden box above so the search results
                dropdown isn't clipped, and every added item stays visible with an
                editable qty right where you're working. */}
            <div className="rounded-md border border-[var(--border)]">
              <div className="px-3 py-2.5">
                <label className="flex items-center gap-1 text-[11px] font-medium text-[var(--muted-foreground)] mb-1.5">
                  <Plus className="h-3 w-3" /> Add extra items dispatched with the job (not on the {fromR1 ? "packing list" : "BOM"})
                </label>
                <ItemSearch
                  onPick={addItem}
                  inline
                  limit={30}
                  placeholder="Search all inventory by name or code — pick several to add…"
                />
              </div>
              {extraRows.length > 0 && (
                <div className="border-t border-[var(--border)] divide-y divide-[var(--border)]">
                  {extraRows.map((row) => (
                    <ExtraItemRow
                      key={row._key}
                      row={row}
                      onQty={(q) => updateRow(row._key, { qty: q })}
                      onNeeded={(n) => updateRow(row._key, { needed: n })}
                      onRemove={() => removeRow(row._key)}
                    />
                  ))}
                </div>
              )}
            </div>

          </>
        )}

        {/* note */}
        <div>
          <label className="block text-sm font-medium mb-1">
            Note <span className="text-[var(--muted-foreground)] font-normal text-xs">(optional)</span>
          </label>
          <Input size="sm" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g., vehicle no., LR no., partial — balance next week" />
        </div>

        {/* The rule is intentional (Phase 0): recording a dispatch never
            touches stock. Saying it here removes the main post-save confusion. */}
        <p className="flex items-start gap-1.5 text-[11px] text-[var(--muted-foreground)]">
          <Info className="h-3.5 w-3.5 shrink-0 mt-px" />
          This records what left the factory, advances the job&rsquo;s dispatch
          status, and <span className="font-semibold">deducts the dispatched items
          from stock</span> (undoing the dispatch restores them).
        </p>

        <div className="flex items-center justify-between gap-2 pt-3 border-t border-[var(--border)]">
          <span className="text-xs text-[var(--muted-foreground)]">
            {dispatchRows.length} item{dispatchRows.length === 1 ? "" : "s"} · {totalQty.toLocaleString()} total qty
            {reviseOnlyRows.length > 0 && ` · ${reviseOnlyRows.length} not required`}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={onClose} disabled={isPending}>
              Cancel
            </Button>
            <Button onClick={save} disabled={isPending || sendRows.length === 0}>
              {isPending ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Truck className="h-3.5 w-3.5 mr-1.5" />}
              Mark dispatched
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );

  return (
    <>
      {modal}
      {/* A sibling, not a child: the Modal box is transformed, which would
          trap the pop-up's fixed overlay inside it. */}
      {clearanceDialog}
    </>
  );
}

/* ------------------------------------------------------------------ */

function DispatchRow({
  row,
  onPick,
  onClear,
  onQty,
  onClose,
  onRemove,
}: {
  row: Row;
  onPick: (it: SearchableItem) => void;
  onClear: () => void;
  onQty: (q: number) => void;
  onClose: (v: boolean) => void;
  onRemove: () => void;
}) {
  const overdraw = row.remaining != null && row.qty > row.remaining;
  const fullyDone = row.remaining === 0 && row.qty === 0;
  // Sending less than what's left: is the rest still needed (partial) or not
  // (revise the requirement)? This is the case the UI must make explicit.
  const under = isUnderDispatch(row);
  const dropped = under ? (row.remaining as number) - row.qty : 0;
  const revisedTo = revisedRequiredFor(row);
  return (
    <div className={fullyDone ? "opacity-55" : ""}>
      <div className="grid grid-cols-[1fr_auto_auto] gap-2 px-3 py-2 items-center">
      <div className="min-w-0">
        {row.item_id ? (
          <div className="flex items-center gap-2 min-w-0">
            <div className="min-w-0">
              <div className="text-sm font-medium truncate">{row.item_name}</div>
              <div className="text-[11px] text-[var(--muted-foreground)] flex items-center gap-2 flex-wrap">
                <span className="font-mono">{row.item_code}</span>
                {row.category && <span className="italic">{row.category}</span>}
              </div>
            </div>
            <button
              type="button"
              onClick={onClear}
              title="Change item"
              className="p-0.5 rounded text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--muted)] cursor-pointer shrink-0"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : (
          <ItemSearch onPick={onPick} />
        )}
      </div>

      <div className="w-52 text-right text-xs tabular-nums">
        {row.required != null ? (
          <>
            <span
              className={
                row.remaining
                  ? "text-[var(--warning)] font-medium"
                  : "text-[var(--success)] font-medium"
              }
            >
              {(row.remaining ?? 0).toLocaleString()} remaining
            </span>
            <span className="block text-[10px] text-[var(--muted-foreground)]">
              {row.required.toLocaleString()} required ·{" "}
              {row.dispatched.toLocaleString()} dispatched
            </span>
          </>
        ) : (
          <span className="text-[var(--muted-foreground)] italic">ad-hoc</span>
        )}
      </div>

      <div className="w-28 flex items-center justify-end gap-1.5">
        <input
          type="number"
          min={0}
          step="any"
          value={row.qty || ""}
          onChange={(e) => onQty(e.target.value ? Number(e.target.value) : 0)}
          disabled={!row.item_id}
          className={`w-16 h-8 px-2 text-sm text-right rounded-md border bg-[var(--background)] focus:outline-none focus:ring-2 focus:ring-[var(--primary)] disabled:opacity-50 ${
            overdraw ? "border-[var(--warning)]" : "border-[var(--border)]"
          }`}
          title={overdraw ? "More than the remaining quantity" : undefined}
        />
        <span className="w-7 text-[11px] text-[var(--muted-foreground)] text-center shrink-0">{row.uom || "—"}</span>
        <button
          type="button"
          onClick={onRemove}
          title="Remove"
          className="p-1 rounded text-[var(--muted-foreground)] hover:text-[var(--destructive)] hover:bg-[var(--destructive-bg)] cursor-pointer"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      </div>

      {under && (
        <div className="px-3 pb-2 -mt-0.5">
          <label className="inline-flex items-start gap-1.5 text-[11px] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={row.closeLine}
              onChange={(e) => onClose(e.target.checked)}
              className="mt-px cursor-pointer accent-[var(--primary)]"
            />
            <span className={row.closeLine ? "text-[var(--success)] font-medium" : "text-[var(--muted-foreground)]"}>
              {row.closeLine ? (
                row.qty === 0 ? (
                  <>
                    Not required — requirement set to{" "}
                    <b>{revisedTo.toLocaleString()}</b>. The {dropped.toLocaleString()} leaves MRP.
                  </>
                ) : (
                  <>
                    Requirement revised to{" "}
                    <b>{revisedTo.toLocaleString()}</b> — the other{" "}
                    {dropped.toLocaleString()} leaves MRP.
                  </>
                )
              ) : row.qty === 0 ? (
                <>
                  Sending none. Tick if this item is <b>no longer required</b>{" "}
                  (sets the requirement to {revisedTo.toLocaleString()}).
                </>
              ) : (
                <>
                  Dispatching {row.qty.toLocaleString()} of{" "}
                  {(row.remaining as number).toLocaleString()} remaining. Tick if
                  the other <b>{dropped.toLocaleString()}</b> is no longer needed
                  (revise the requirement).
                </>
              )}
            </span>
          </label>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */

/** A single extra item added at dispatch time (not on the job's BOM). Shown in
 *  its own list under the search with an editable quantity. */
function ExtraItemRow({
  row,
  onQty,
  onNeeded,
  onRemove,
}: {
  row: Row;
  onQty: (q: number) => void;
  onNeeded: (n: number | null) => void;
  onRemove: () => void;
}) {
  const needed = row.needed ?? 0;
  const due = needed > row.qty ? needed - row.qty : 0;
  return (
    <div>
      <div className="grid grid-cols-[1fr_auto] gap-2 px-3 py-2 items-center">
        <div className="min-w-0">
          <div className="text-sm font-medium truncate">{row.item_name}</div>
          <div className="text-[11px] text-[var(--muted-foreground)] flex items-center gap-2 flex-wrap">
            <span className="font-mono">{row.item_code}</span>
            <span className="italic text-[var(--primary)]">extra item</span>
          </div>
        </div>
        <div className="flex items-end justify-end gap-1.5">
          <label className="flex flex-col items-center">
            <span className="text-[9px] uppercase tracking-wide text-[var(--muted-foreground)]">Needed</span>
            <input
              type="number"
              min={0}
              step="any"
              value={row.needed ?? ""}
              placeholder="—"
              onChange={(e) => onNeeded(e.target.value ? Number(e.target.value) : null)}
              title="Total needed for this job. Leave blank for a one-off; fill it to track the unsent balance as still due."
              className="w-14 h-8 px-2 text-sm text-right rounded-md border border-[var(--border)] bg-[var(--background)] focus:outline-none focus:ring-2 focus:ring-[var(--primary)]"
            />
          </label>
          <label className="flex flex-col items-center">
            <span className="text-[9px] uppercase tracking-wide text-[var(--muted-foreground)]">Sending</span>
            <input
              type="number"
              min={0}
              step="any"
              value={row.qty || ""}
              onChange={(e) => onQty(e.target.value ? Number(e.target.value) : 0)}
              className="w-16 h-8 px-2 text-sm text-right rounded-md border border-[var(--border)] bg-[var(--background)] focus:outline-none focus:ring-2 focus:ring-[var(--primary)]"
            />
          </label>
          <span className="w-7 pb-1.5 text-[11px] text-[var(--muted-foreground)] text-center shrink-0">{row.uom || "—"}</span>
          <button
            type="button"
            onClick={onRemove}
            title="Remove"
            className="p-1 mb-1 rounded text-[var(--muted-foreground)] hover:text-[var(--destructive)] hover:bg-[var(--destructive-bg)] cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      {due > 0 && (
        <div className="-mt-1 px-3 pb-1.5 text-[11px] text-[var(--warning)]">
          {due.toLocaleString()} will stay <b>due</b> on this job (tracked for a later dispatch).
        </div>
      )}
    </div>
  );
}

/** Compact inventory search for swapping / adding a dispatch item. Searches the
 *  ENTIRE inventory (no category scope). With `inline`, results render in normal
 *  flow instead of an absolute dropdown — used inside the modal's extra-items
 *  section so the results aren't clipped by the scrollable box above. */
function ItemSearch({
  onPick,
  placeholder = "Search an item to dispatch…",
  inline = false,
  limit = 20,
}: {
  onPick: (it: SearchableItem) => void;
  placeholder?: string;
  inline?: boolean;
  limit?: number;
}) {
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<SearchableItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(null);

  const doSearch = useCallback(
    (q: string) => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (!q.trim()) {
        setResults([]);
        return;
      }
      debounceRef.current = setTimeout(async () => {
        const seq = ++seqRef.current;
        setLoading(true);
        try {
          const data = await searchItems(q, undefined, limit);
          if (seqRef.current === seq) setResults(data);
        } finally {
          if (seqRef.current === seq) setLoading(false);
        }
      }, 250);
    },
    [limit],
  );

  useEffect(() => {
    if (open) doSearch(search);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [open, search, doSearch]);

  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open]);

  return (
    <div ref={containerRef} className="relative">
      <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-[var(--muted-foreground)] pointer-events-none" />
      <input
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        placeholder={placeholder}
        className="w-full h-8 pl-8 pr-7 text-sm rounded-md border border-[var(--border)] bg-[var(--background)] focus:outline-none focus:ring-2 focus:ring-[var(--primary)]"
      />
      {loading && <Loader2 className="absolute right-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 animate-spin text-[var(--muted-foreground)]" />}
      {open && search.trim() && (
        <div
          className={
            inline
              ? "mt-1 w-full rounded-md border border-[var(--border)] bg-[var(--card)] max-h-60 overflow-y-auto"
              : "absolute z-50 mt-1 w-full min-w-[380px] rounded-md border border-[var(--border)] bg-[var(--card)] shadow-lg max-h-72 overflow-y-auto"
          }
        >
          {results.length === 0 ? (
            <div className="px-3 py-3 text-center text-xs text-[var(--muted-foreground)]">
              {loading ? "Searching…" : "No items found"}
            </div>
          ) : (
            results.map((it) => (
              <button
                key={it.id}
                type="button"
                onClick={() => {
                  onPick(it);
                  setSearch("");
                  if (!inline) setOpen(false);
                }}
                className="w-full text-left px-3 py-2 text-sm cursor-pointer border-b border-[var(--border)] last:border-0 hover:bg-[var(--muted)]"
              >
                <div className="font-medium leading-snug break-words">{it.name}</div>
                <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--muted-foreground)]">
                  <span className="font-mono">{it.code}</span>
                  {it.category_name && <span className="italic">{it.category_name}</span>}
                  <span className="ml-auto tabular-nums shrink-0">
                    {it.total_stock.toLocaleString()} {it.uom_abbreviation || ""} in stock
                  </span>
                </div>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
