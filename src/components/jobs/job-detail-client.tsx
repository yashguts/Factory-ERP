"use client";

import { useState, useMemo, useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table, TableHeader, TableBody, TableRow, TableHead, TableCell,
} from "@/components/ui/table";
import { Tabs } from "@/components/ui/tabs";
import { EmptyState } from "@/components/ui/empty-state";
import { Search, ArrowUpDown, Pencil, Columns2, PanelRightClose, Trash2, Loader2, Truck, AlertTriangle, CheckCircle2, FileClock, ExternalLink, Settings2, Lock, LockOpen } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { deleteJob, setJobBomAudited } from "@/lib/actions/jobs";
import { BOM_SECTIONS, PHASE_ORDER, dispatchPhaseOf } from "@/lib/bom/bom-sections";
import { shouldRenderSection, driveTypeLabel } from "@/lib/bom/section-gating";
import { GadDrawingPanel } from "@/components/jobs/gad-drawing-panel";
import { DispatchPanel } from "@/components/jobs/dispatch-panel";
import { DispatchModal } from "@/components/jobs/dispatch-modal";
import { SiteSurveyCard } from "@/components/jobs/site-survey-card";
import type { JobDispatchSummary, DispatchSummaryLine } from "@/lib/actions/dispatch";
import { downloadBalancePdf } from "@/lib/export/dispatch-pdf";
import { dispatchStat, toneChip } from "@/lib/dispatch-status";
import type { Job, JobStatus, JobStage, JobGadVersion, JobStatusChange } from "@/lib/supabase/types";
import { gadAlert, acknowledgedRev } from "@/lib/jobs/gad-alert";
import { useOperator } from "@/lib/jobs/use-operator";
import { changeJobStatus, acknowledgeStatusAlert, getJobStatusHistory } from "@/lib/actions/job-status";
import { alertKind, reasonRequired, ALERT_META, statusLabel } from "@/lib/jobs/status-alert";
import { getR1JobPanel, type R1JobPanel } from "@/lib/actions/r1-bom-sync";
import { RicardoPanel } from "@/components/jobs/ricardo-panel";
import { useToast } from "@/components/ui/toast";
import { ReleaseJobModal } from "@/components/jobs/release-job-modal";
import { lockJobInCrm, relockJob, releaseJob } from "@/lib/actions/crm-lock";

const RELOCK_BEFORE_UNHOLD = "Lock the job again before taking it off Hold";

const STATUS_LABELS: Record<JobStatus, string> = {
  new: "New",
  in_production: "In Production",
  hold: "Hold",
};

// "Full material" is the 2nd (final) dispatch phase — see Jobs list note.
const STAGE_LABELS: Record<JobStage, string> = {
  new: "New",
  first_phase: "1st phase",
  full_material: "2nd phase",
};

interface BomLineWithItem {
  id: string;
  item_id: string | null;
  required_quantity: number;
  issued_quantity: number;
  wastage_percent: number;
  sort_order: number;
  source_col_index: number | null;
  category: string | null;
  variant: string | null;
  value_text: string | null;
  item: {
    id: string;
    code: string;
    name: string;
    item_type: string;
    category_id: string | null;
    uom_id: string;
    category: { name: string } | null;
    uom: { abbreviation: string } | null;
  } | null;
}

interface BomSectionLine {
  category: string;
  variant: string;
  value_text: string | null;
  required_quantity: number;
}

interface Props {
  job: Job;
  bomLines: BomLineWithItem[];
  bomHeaderId: string | null;
  bomSectionLines: BomSectionLine[];
  dispatch: JobDispatchSummary;
  /** On-hand stock per item id, scoped to this job's BOM. */
  stockByItem: Record<string, number>;
  /** GAD upload history, newest revision first. */
  gadVersions: JobGadVersion[];
}

type SortKey = "code" | "name" | "category" | "required" | "dispatched";
type SortDir = "asc" | "desc";
type ViewTab = "balance" | "sections" | "items";

export function JobDetailClient({ job, bomLines, bomHeaderId, bomSectionLines, dispatch, stockByItem, gadVersions }: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [auditing, startAudit] = useTransition();
  const { ensureOperator } = useOperator();
  const [showDispatch, setShowDispatch] = useState(false);
  const toast = useToast();
  // CRM drawing/SMR lock (079). Its own transition so a slow CRM round trip
  // doesn't grey out the status dropdown and Delete.
  const [lockBusy, startLock] = useTransition();
  const [showRelease, setShowRelease] = useState(false);
  const lockState = job.crm_lock_state;
  // Packing List R1 header (Draft/Final/Audited chip on the Edit Items button).
  // Client-fetched so the (parallel-owned) server page needs no new props.
  const [r1Panel, setR1Panel] = useState<R1JobPanel | null>(null);
  useEffect(() => {
    let alive = true;
    getR1JobPanel(job.id)
      .then((p) => {
        if (alive) setR1Panel(p);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [job.id]);
  const [bomSearch, setBomSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("code");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  const hasItemBom = bomLines.some((l) => l.item_id != null);
  const hasSectionBom = bomSectionLines.length > 0 || bomLines.some((l) => l.category != null);
  // Balance ("what's left to send?") is the factory's daily question — it opens
  // first whenever the job has item lines; jobs with nothing defined yet fall
  // back to the section view.
  const [viewTab, setViewTab] = useState<ViewTab>(
    dispatch.lines.length > 0 ? "balance" : "sections",
  );
  // Balance view: also show the fully-sent lines (default hides them).
  const [showSentRows, setShowSentRows] = useState(false);

  // Live dispatch progress from recorded dispatches, keyed for the BOM views:
  // per BOM line (id -> dispatched qty) and per section (category -> status).
  // Same numbers the Dispatch panel shows — presentation only.
  const dispByLine = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of dispatch.lines) m.set(l.job_bom_line_id, l.dispatched);
    return m;
  }, [dispatch]);
  const sectionStat = useMemo(() => {
    const byCat = new Map<string, { remaining: number }[]>();
    for (const l of dispatch.lines) {
      const arr = byCat.get(l.category) ?? [];
      arr.push({ remaining: l.remaining });
      byCat.set(l.category, arr);
    }
    const m = new Map<string, ReturnType<typeof dispatchStat>>();
    for (const [cat, lines] of byCat.entries()) m.set(cat, dispatchStat(lines));
    return m;
  }, [dispatch]);

  // Split-screen with the GAD drawing on the right. Auto-on if a
  // drawing is already attached so the user sees it immediately.
  const [splitView, setSplitView] = useState<boolean>(!!job.gad_drawing_url);

  const [statusHistory, setStatusHistory] = useState<JobStatusChange[]>([]);
  useEffect(() => {
    let alive = true;
    getJobStatusHistory(job.id).then((h) => { if (alive) setStatusHistory(h); }).catch(() => {});
    return () => { alive = false; };
  }, [job.id, job.status]);
  const statusOpenAlert = statusHistory.find((h) => h.alert_kind && !h.acknowledged_at) ?? null;

  const handleStatusChange = async (newStatus: JobStatus) => {
    const from = job.status as JobStatus;
    if (from === newStatus) return;
    const operator = await ensureOperator();
    if (!operator) return; // name is mandatory: no name, no action
    let reason: string | null = null;
    if (reasonRequired(from, newStatus)) {
      const k = alertKind(from, newStatus);
      const r = window.prompt(`Reason for "${k ? ALERT_META[k].label : "this change"}" (required):`, "");
      if (r === null || !r.trim()) { window.alert("Status change cancelled — a reason is required."); return; }
      reason = r.trim();
    }
    startTransition(async () => {
      const res = await changeJobStatus(job.id, newStatus, operator, reason);
      if (!res.ok) window.alert(`Could not change status: ${res.error}`);
      router.refresh();
    });
  };

  // "Mark Audited (with changes)" — acknowledge the current GAD revision so the
  // drift alert clears across every surface. Records who audited (operator).
  const handleMarkAudited = async () => {
    const operator = await ensureOperator();
    if (!operator) return; // name is mandatory: no name, no action
    startAudit(async () => {
      const res = await setJobBomAudited(job.id, true, operator);
      if (!res.ok) {
        alert(`Could not mark audited: ${res.error}`);
        return;
      }
      router.refresh();
    });
  };

  const handleAckStatus = async (changeId: string) => {
    const operator = await ensureOperator();
    if (!operator) return; // name is mandatory: no name, no action
    startTransition(async () => {
      const res = await acknowledgeStatusAlert(changeId, operator);
      if (!res.ok) window.alert(`Could not acknowledge: ${res.error}`);
      else getJobStatusHistory(job.id).then(setStatusHistory).catch(() => {});
      router.refresh();
    });
  };

  const handleDelete = async () => {
    // Two-step destructive guard: must type the exact job number.
    const typed = window.prompt(
      `Permanently delete job "${job.job_number}"?\n\n` +
        "This removes the job, all its BOM lines and the GAD drawing. " +
        "The action cannot be undone.\n\n" +
        `Type "${job.job_number}" to confirm:`,
    );
    if (typed === null) return; // cancelled
    if (typed.trim() !== job.job_number) {
      alert(
        "Job number did not match. Delete cancelled.",
      );
      return;
    }
    // Deleting also releases the job's drawing/SMR lock in the CRM, which
    // records who released it.
    const operator = await ensureOperator();
    if (!operator) return; // name is mandatory: no name, no action
    startTransition(async () => {
      const result = await deleteJob(job.id, operator);
      if (!result.ok) {
        alert(`Could not delete job: ${result.error}`);
        return;
      }
      router.push("/jobs");
    });
  };

  // "Release job" — CRM unlocks the drawing + SMR, the job goes on Hold here.
  const handleRelease = async (reason: string) => {
    const operator = await ensureOperator();
    if (!operator) return; // name is mandatory: no name, no action
    startLock(async () => {
      try {
        const res = await releaseJob(job.id, reason, operator);
        if (!res.ok) {
          toast.error(res.error);
          return;
        }
        setShowRelease(false);
        if (res.warning) toast.error(res.warning);
        else toast.success(`${job.job_number} released — the CRM can now change its drawing and SMR. The job is on Hold.`);
        router.refresh();
      } catch {
        toast.error(`Could not release ${job.job_number}. Please try again.`);
      }
    });
  };

  // "Lock again" (after a release) and "Lock now" (CRM lock never confirmed).
  const handleLock = async (again: boolean) => {
    const operator = await ensureOperator();
    if (!operator) return; // name is mandatory: no name, no action
    startLock(async () => {
      try {
        const res = again ? await relockJob(job.id, operator) : await lockJobInCrm(job.id, operator);
        if (!res.ok) {
          toast.error(res.error);
        } else if (res.state === "locked") {
          toast.success(
            again
              ? `${job.job_number} locked again — the CRM can no longer change its drawing or SMR. The job is still on Hold.`
              : `${job.job_number}: drawing and SMR are now locked in the CRM.`,
          );
        } else {
          toast.info(res.message);
        }
        router.refresh();
      } catch {
        toast.error(`Could not lock ${job.job_number}. Please try again.`);
      }
    });
  };

  // Section-based BOM: group all bom lines (item-based + legacy variant) by category → phase
  const sectionData = useMemo(() => {
    // Build a map of category → display lines from ALL sources
    const catLines = new Map<string, Array<{ label: string; value: string }>>();

    // 1) Item-based BOM lines (new picker format + Excel imports)
    for (const line of bomLines) {
      if (!line.item_id || !line.item) continue;
      const cat = line.category ?? "Uncategorized";
      const arr = catLines.get(cat) ?? [];
      arr.push({
        label: `${line.item.code} — ${line.item.name}`,
        value: `${Number(line.required_quantity).toLocaleString()} ${line.item.uom?.abbreviation ?? ""}`.trim(),
      });
      catLines.set(cat, arr);
    }

    // 2) Legacy variant-based lines (no item_id)
    for (const l of bomSectionLines) {
      if (!l.category) continue;
      // skip if this category already has item-based lines (avoid mixing)
      if (catLines.has(l.category)) continue;
      const arr = catLines.get(l.category) ?? [];
      const display = l.value_text
        ? l.value_text
        : l.required_quantity
          ? Number(l.required_quantity).toLocaleString()
          : "";
      if (!display) continue;
      arr.push({ label: l.variant, value: display });
      catLines.set(l.category, arr);
    }

    // Group by phase using BOM_SECTIONS ordering
    const phases: Array<{
      phase: string;
      sections: Array<{
        category: string;
        lines: Array<{ label: string; value: string }>;
      }>;
    }> = [];

    for (const phase of PHASE_ORDER) {
      const sections = BOM_SECTIONS.filter(
        (s) =>
          s.phase === phase &&
          shouldRenderSection(s, job.door_type, job.drive_type) &&
          catLines.has(s.category) &&
          (catLines.get(s.category)?.length ?? 0) > 0,
      );

      if (sections.length > 0) {
        phases.push({
          phase,
          sections: sections.map((s) => ({
            category: s.category,
            lines: catLines.get(s.category) ?? [],
          })),
        });
      }
    }

    // Also include categories not in BOM_SECTIONS (e.g. custom categories)
    const knownCats = new Set(BOM_SECTIONS.map((s) => s.category));
    const extraCats = Array.from(catLines.entries()).filter(
      ([cat, lines]) => !knownCats.has(cat) && lines.length > 0,
    );
    if (extraCats.length > 0) {
      phases.push({
        phase: "Other",
        sections: extraCats.map(([cat, lines]) => ({ category: cat, lines })),
      });
    }

    return phases;
  }, [bomLines, bomSectionLines, job.door_type, job.drive_type]);

  // Item-based BOM filtering/sorting
  const itemBomLines = useMemo(
    () => bomLines.filter((l) => l.item_id != null),
    [bomLines],
  );

  // Real "shipped %" from recorded dispatches. job.progress is a dead legacy
  // field (~0 on every job), so we compute completion from the dispatch
  // summary instead: Σ dispatched (capped per line so over-dispatch can't
  // exceed 100%) / Σ required across the item BOM.
  const shipped = useMemo(() => {
    let req = 0;
    let disp = 0;
    for (const l of itemBomLines) {
      const r = Number(l.required_quantity) || 0;
      req += r;
      disp += Math.min(dispByLine.get(l.id) ?? 0, r);
    }
    return { req, disp, pct: req > 0 ? Math.round((disp / req) * 100) : 0 };
  }, [itemBomLines, dispByLine]);

  // Stock readiness per dispatch phase: of the material still to ship
  // (required − dispatched), how much is NOT coverable from current on-hand
  // stock. Stock is a global balance, not reserved per job, so this is "in
  // stock now", optimistic when jobs compete for the same item.
  const readiness = useMemo(() => {
    const phases = {
      first: { lines: 0, short: 0, shortUnits: 0 },
      second: { lines: 0, short: 0, shortUnits: 0 },
    };
    for (const l of itemBomLines) {
      const remaining = Math.max(0, Number(l.required_quantity) - (dispByLine.get(l.id) ?? 0));
      if (remaining <= 0) continue;
      const have = stockByItem[l.item_id ?? ""] ?? 0;
      const short = Math.max(0, remaining - have);
      const ph = dispatchPhaseOf(l.category ?? "") === "first" ? "first" : "second";
      phases[ph].lines += 1;
      if (short > 0) {
        phases[ph].short += 1;
        phases[ph].shortUnits += short;
      }
    }
    return phases;
  }, [itemBomLines, dispByLine, stockByItem]);

  const filteredBom = useMemo(() => {
    // Multi-token fuzzy match across code / name / category.
    const tokens = bomSearch
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) return itemBomLines;
    return itemBomLines.filter((line) => {
      const item = line.item;
      if (!item) return false;
      const haystack = [item.code, item.name, item.category?.name]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      for (const t of tokens) {
        if (!haystack.includes(t)) return false;
      }
      return true;
    });
  }, [itemBomLines, bomSearch]);

  const sortedBom = useMemo(() => {
    const copy = [...filteredBom];
    copy.sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case "code":
          cmp = (a.item?.code ?? "").localeCompare(b.item?.code ?? "");
          break;
        case "name":
          cmp = (a.item?.name ?? "").localeCompare(b.item?.name ?? "");
          break;
        case "category":
          cmp = (a.item?.category?.name ?? "").localeCompare(b.item?.category?.name ?? "");
          break;
        case "required":
          cmp = a.required_quantity - b.required_quantity;
          break;
        case "dispatched":
          cmp = (dispByLine.get(a.id) ?? 0) - (dispByLine.get(b.id) ?? 0);
          break;
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
    return copy;
  }, [filteredBom, sortKey, sortDir, dispByLine]);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir(sortDir === "asc" ? "desc" : "asc");
    else { setSortKey(key); setSortDir("asc"); }
  };

  const SortHeader = ({ label, sortField }: { label: string; sortField: SortKey }) => (
    <TableHead
      className="cursor-pointer select-none hover:bg-[var(--muted)] transition-colors"
      onClick={() => handleSort(sortField)}
    >
      <span className="inline-flex items-center gap-1">
        {label}
        <ArrowUpDown size={12} className={sortKey === sortField ? "text-[var(--primary)]" : "opacity-30"} />
      </span>
    </TableHead>
  );

  const MetaItem = ({ label, value }: { label: string; value: string | null | undefined }) => (
    <div>
      <dt className="text-xs text-[var(--muted-foreground)]">{label}</dt>
      <dd className="text-sm font-medium">{value || "-"}</dd>
    </div>
  );

  // Compact toolbar button for the navy header (matches the R1 builder's look).
  const HeaderBtn = ({
    onClick,
    title,
    primary,
    danger,
    disabled,
    children,
  }: {
    onClick: () => void;
    title?: string;
    primary?: boolean;
    danger?: boolean;
    disabled?: boolean;
    children: React.ReactNode;
  }) => (
    <button
      type="button"
      onClick={onClick}
      title={title}
      disabled={disabled}
      className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium cursor-pointer disabled:opacity-50 transition-colors ${
        primary
          ? "bg-[#2563eb] text-white hover:bg-[#1d4ed8]"
          : danger
            ? "bg-white/10 text-red-200 hover:bg-red-500/30"
            : "bg-white/10 text-white hover:bg-white/20"
      }`}
    >
      {children}
    </button>
  );

  const statusPill: Record<JobStatus, string> = {
    new: "bg-white/15 text-white",
    in_production: "bg-amber-400/25 text-amber-100",
    hold: "bg-red-500/30 text-red-100",
  };

  return (
    <div className={splitView ? undefined : "max-w-[1000px] mx-auto"}>
      {/* Identity header — navy bar matching the Packing List R1 builder, so
          the job and its list read as one product. Everything the header used
          to spread across cards (title, status, spec line, progress) lives
          here in three compact rows. */}
      <header className="rounded-lg px-3.5 py-2.5 mb-3" style={{ background: "#223344", color: "#fff" }}>
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <button
              type="button"
              onClick={() => (window.history.length > 1 ? router.back() : router.push("/jobs"))}
              className="text-[11px] opacity-80 hover:opacity-100 cursor-pointer"
            >
              ← Jobs
            </button>
            <h1 className="text-[15px] font-semibold leading-tight flex items-center gap-2 flex-wrap">
              <span className="font-mono">{job.job_number}</span>
              <span className="font-normal opacity-90 truncate max-w-[40ch]">
                · {job.customer_name || "No customer"}
              </span>
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none ${statusPill[job.status]}`}>
                {STATUS_LABELS[job.status]}
              </span>
              {lockState === "locked" && (
                <span
                  className="inline-flex items-center gap-0.5 rounded-full bg-white/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-white"
                  title="This job's drawing and site measurement report are locked in the CRM while it is in the factory. Use Release job to let the CRM change them."
                >
                  <Lock className="h-2.5 w-2.5" /> CRM locked
                </span>
              )}
              {lockState === "released" && (
                <span
                  className="inline-flex items-center gap-0.5 rounded-full bg-amber-400/25 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-100"
                  title="Released to the CRM — its drawing and SMR can be changed there. Lock it again when the new GAD is uploaded."
                >
                  <LockOpen className="h-2.5 w-2.5" /> Released
                </span>
              )}
              {r1Panel?.hasR1 && r1Panel.status === "final" && (
                <span
                  className="rounded-full bg-emerald-400/25 px-1.5 py-0.5 text-[10px] font-medium leading-none text-emerald-100"
                  title={r1Panel.auditedAt ? "Packing List R1: Final & Audited" : "Packing List R1: Final"}
                >
                  R1 {r1Panel.auditedAt ? "✓ Audited" : "Final"}
                </span>
              )}
            </h1>
            <p className="text-[10px] opacity-85 leading-tight truncate">
              {[
                job.spec_string,
                job.structure_included && job.structure_included !== "NA" ? job.structure_included : null,
                job.location,
                job.brand,
                job.mobile_number,
              ]
                .filter(Boolean)
                .join(" · ") || "no spec yet"}
            </p>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <HeaderBtn primary onClick={() => setShowDispatch(true)} title="Record a dispatch for this job">
              <Truck className="h-3.5 w-3.5" /> Dispatch
            </HeaderBtn>
            <HeaderBtn
              onClick={() => router.push(`/jobs/${job.id}/items`)}
              title="The Packing List R1 is this job's item list — edits there update MRP, dispatch and this page"
            >
              <Pencil className="h-3.5 w-3.5" /> Packing List R1
            </HeaderBtn>
            <HeaderBtn
              onClick={() => router.push(`/jobs/${job.id}/edit`)}
              title="Edit the job details + elevator specification (floors, drive type, capacity, structure, dates)"
            >
              <Settings2 className="h-3.5 w-3.5" /> Edit Details
            </HeaderBtn>
            <HeaderBtn
              onClick={() => setSplitView((v) => !v)}
              title={splitView ? "Hide drawing pane" : "Show drawing pane (split view)"}
            >
              {splitView ? <PanelRightClose className="h-3.5 w-3.5" /> : <Columns2 className="h-3.5 w-3.5" />}
              {splitView ? "Hide Drawing" : "Drawing"}
            </HeaderBtn>
            {/* Only a confirmed lock can be released; while 'pending' the banner's
                "Lock now" is the only step that makes sense. */}
            {lockState === "locked" && (
              <HeaderBtn
                onClick={() => setShowRelease(true)}
                disabled={lockBusy}
                title="Let the CRM change this job's drawing / SMR. Puts the job on Hold and needs a reason."
              >
                <LockOpen className="h-3.5 w-3.5" /> Release job
              </HeaderBtn>
            )}
            <select
              value={job.status}
              onChange={(e) => handleStatusChange(e.target.value as JobStatus)}
              disabled={isPending}
              title={lockState === "released" ? RELOCK_BEFORE_UNHOLD : "Job status"}
              className="rounded bg-white/10 px-1.5 py-1 text-[11px] font-medium text-white cursor-pointer border-0 focus:outline-none focus:ring-1 focus:ring-white/50 disabled:opacity-50 [&>option]:text-black"
            >
              {/* Released to the CRM: the job waits on Hold until it is locked
                  again (the server refuses it too — this says so up front). */}
              {(Object.keys(STATUS_LABELS) as JobStatus[]).map((s) => (
                <option
                  key={s}
                  value={s}
                  disabled={lockState === "released" && s !== "hold"}
                  title={lockState === "released" && s !== "hold" ? RELOCK_BEFORE_UNHOLD : undefined}
                >
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </select>
            <HeaderBtn danger onClick={handleDelete} disabled={isPending} title="Delete this job permanently">
              {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            </HeaderBtn>
          </div>
        </div>
        {hasItemBom && (
          <div className="mt-2 flex items-center gap-2">
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/20">
              <div
                className="h-full rounded-full transition-all"
                style={{
                  width: `${Math.min(100, shipped.pct)}%`,
                  background: shipped.pct >= 100 ? "#34d399" : "#60a5fa",
                }}
              />
            </div>
            <span className="shrink-0 text-[10px] opacity-85 tabular-nums">
              {shipped.pct}% dispatched · {shipped.disp.toLocaleString()}/{shipped.req.toLocaleString()} units
            </span>
          </div>
        )}
      </header>

      {showRelease && (
        <ReleaseJobModal
          jobNumber={job.job_number}
          alreadyOnHold={job.status === "hold"}
          busy={lockBusy}
          onConfirm={handleRelease}
          onCancel={() => setShowRelease(false)}
        />
      )}

      {/* Released to the CRM — the drawing / SMR may be changing, so the job
          waits on Hold until the factory locks it again. */}
      {lockState === "released" && (
        <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3">
          <div className="flex items-start gap-3">
            <LockOpen size={18} className="mt-0.5 shrink-0 text-amber-600" />
            <div className="flex-1 text-sm text-amber-900">
              <div className="font-semibold">
                Released to the CRM
                {job.crm_released_by && job.crm_released_by !== "unknown" ? ` by ${job.crm_released_by}` : ""}
                {job.crm_released_at && (
                  // Fixed time zone so the server render and the browser agree on the day.
                  <span suppressHydrationWarning>
                    {` on ${new Date(job.crm_released_at).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" })}`}
                  </span>
                )}
                {job.crm_release_reason ? ` — ${job.crm_release_reason}` : ""}.
              </div>
              <div className="mt-0.5 text-amber-800">
                Drawing and SMR can be changed in the CRM. Upload the new GAD here when it is ready,
                then lock the job again. It can only be locked once the CRM has it back at
                Production Initiated.
              </div>
            </div>
            <Button size="sm" onClick={() => handleLock(true)} disabled={lockBusy} className="shrink-0">
              {lockBusy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Lock className="h-4 w-4 mr-1" />}
              Lock again
            </Button>
          </div>
        </div>
      )}

      {/* The CRM has not confirmed the lock (it was unreachable, or doesn't have
          this job) — say so plainly and offer the retry. */}
      {lockState === "pending" && (
        <div className="mb-4 flex items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--muted)] px-4 py-2 text-sm text-[var(--muted-foreground)]">
          <Lock size={15} className="shrink-0" />
          <span className="flex-1">
            CRM lock not confirmed yet — this job&apos;s drawing and SMR may still be changeable in the CRM.
          </span>
          <Button size="sm" variant="secondary" onClick={() => handleLock(false)} disabled={lockBusy} className="shrink-0">
            {lockBusy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : null}
            Lock now
          </Button>
        </div>
      )}

      {/* GAD-changed-after-BOM alert — the drawing moved past what the BOM was
          reconciled against. Review the new drawing, then Mark Audited. */}
      {gadAlert(job) && (
        <div className="mb-4 rounded-lg border border-red-300 bg-red-50 px-4 py-3">
          <div className="flex items-start gap-3">
            <AlertTriangle size={18} className="mt-0.5 shrink-0 text-red-600" />
            <div className="flex-1 text-sm text-red-800">
              <div className="font-semibold">GAD changed after the BOM was defined</div>
              <div className="mt-0.5 text-red-700">
                The drawing is now <strong>rev {job.gad_revision_no}</strong>, but the BOM was last
                reconciled at <strong>rev {acknowledgedRev(job) ?? 0}</strong>. Review the new drawing
                against the BOM (and any cut programs / procurement / dispatch), then mark it audited.
              </div>
            </div>
            <Button size="sm" onClick={handleMarkAudited} disabled={auditing} className="shrink-0">
              {auditing ? (
                <Loader2 className="h-4 w-4 mr-1 animate-spin" />
              ) : (
                <CheckCircle2 className="h-4 w-4 mr-1" />
              )}
              Mark Audited
            </Button>
          </div>
        </div>
      )}

      {/* Job status open alert — a production-critical status change (set by
          Sales/CRM) awaiting factory acknowledgement. */}
      {statusOpenAlert && (
        <div className={`mb-4 rounded-lg border px-4 py-3 ${statusOpenAlert.alert_kind === "held" ? "border-red-300 bg-red-50" : statusOpenAlert.alert_kind === "reverted" ? "border-amber-300 bg-amber-50" : statusOpenAlert.alert_kind === "started" ? "border-emerald-300 bg-emerald-50" : "border-blue-300 bg-blue-50"}`}>
          <div className="flex items-start gap-3">
            <AlertTriangle size={18} className="mt-0.5 shrink-0 text-amber-600" />
            <div className="flex-1 text-sm">
              <div className="font-semibold">
                {ALERT_META[statusOpenAlert.alert_kind!].icon} {ALERT_META[statusOpenAlert.alert_kind!].label} — needs acknowledgement
              </div>
              <div className="mt-0.5 text-[var(--muted-foreground)]">
                {statusLabel(statusOpenAlert.from_status)} → {statusLabel(statusOpenAlert.to_status)}
                {statusOpenAlert.changed_by && statusOpenAlert.changed_by !== "unknown" ? ` · by ${statusOpenAlert.changed_by}` : ""}
                {` · ${new Date(statusOpenAlert.changed_at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}`}
              </div>
              {statusOpenAlert.reason && (
                <div className="mt-1 text-sm"><span className="font-medium">Reason:</span> {statusOpenAlert.reason}</div>
              )}
            </div>
            <Button size="sm" onClick={() => handleAckStatus(statusOpenAlert.id)} disabled={isPending} className="shrink-0">
              <CheckCircle2 className="h-4 w-4 mr-1" /> Acknowledge
            </Button>
          </div>
        </div>
      )}

      {/* GAD version history — every uploaded drawing is kept. Auto-open when the
          alert is active so the reviewer can compare the current vs. baseline.
          (Kept near the top ONLY while the drift alert is active; otherwise it
          renders with the reference material at the bottom of the page.) */}
      {gadVersions.length > 0 && gadAlert(job) && (
        <details open className="mb-4 card-surface overflow-hidden p-0">
          <summary className="flex cursor-pointer select-none items-center gap-2 px-3 py-2 text-sm font-medium">
            <FileClock size={15} className="text-[var(--muted-foreground)]" />
            GAD version history
            <span className="text-xs text-[var(--muted-foreground)]">({gadVersions.length})</span>
          </summary>
          <div className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
            {gadVersions.map((v) => {
              const ack = acknowledgedRev(job);
              return (
                <div key={v.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <span className="shrink-0 font-mono font-semibold">rev {v.revision_no}</span>
                  {v.is_current && <Badge variant="green">Current</Badge>}
                  {ack === v.revision_no && <Badge variant="blue">BOM based on this</Badge>}
                  <span className="min-w-0 flex-1 truncate text-[var(--muted-foreground)]" title={v.filename}>
                    {v.filename}
                  </span>
                  <span className="shrink-0 text-xs text-[var(--muted-foreground)]">
                    {new Date(v.uploaded_at).toLocaleDateString("en-IN")}
                    {v.uploaded_by && v.uploaded_by !== "unknown" ? ` · ${v.uploaded_by}` : ""}
                  </span>
                  <a
                    href={v.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 text-[var(--primary)] hover:underline"
                  >
                    <ExternalLink size={13} /> View
                  </a>
                </div>
              );
            })}
          </div>
        </details>
      )}

      {/* Split layout: when on, the detail body scrolls on the left and
          the GAD drawing on the right (each independently). */}
      <div
        className={
          splitView
            ? "grid grid-cols-2 gap-3 h-[calc(100vh-200px)] min-h-0"
            : "contents"
        }
      >
        <div className={splitView ? "overflow-y-auto pr-2" : "contents"}>

      {/* Operational strip — the working facts, one quiet line: material
          stages, the MRP date, and whether what's left can ship from stock. */}
      <div className="mb-3 flex flex-wrap items-center gap-1.5 text-[11px]">
        {(
          [
            ["Sent", STAGE_LABELS[job.stage ?? "new"]],
            ["Required", job.requirement_stage ? STAGE_LABELS[job.requirement_stage] : "—"],
            [
              "Req. dispatch",
              job.requirement_dispatch_date
                ? new Date(job.requirement_dispatch_date).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })
                : "—",
            ],
          ] as const
        ).map(([label, value]) => (
          <span
            key={label}
            className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--card)] px-1.5 py-0.5"
          >
            <span className="text-[var(--muted-foreground)]">{label}</span>
            <span className="font-medium">{value}</span>
          </span>
        ))}
        {hasItemBom &&
          (["first", "second"] as const).map((ph) => {
            const r = readiness[ph];
            if (r.lines === 0) return null;
            const label = ph === "first" ? "1st ph. stock" : "2nd ph. stock";
            return r.short === 0 ? (
              <span
                key={ph}
                className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-emerald-700"
                title="Everything still to ship in this phase is coverable from current stock (not reserved)"
              >
                {label} <span className="font-medium">ready</span>
              </span>
            ) : (
              <span
                key={ph}
                className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-amber-700"
                title="Of the material still to ship in this phase, this much is not coverable from current stock (not reserved)"
              >
                {label}{" "}
                <span className="font-medium">
                  {r.short} short · {r.shortUnits.toLocaleString()}u
                </span>
              </span>
            );
          })}
      </div>

      {/* Ricardo jobs: contract value, transport scope + customer payments,
          read live from the Ricardo CRM. Renders nothing for LT jobs. */}
      <RicardoPanel jobNumber={job.job_number} />

      {/* Everything else about the job — spec fields, legacy dates, remark —
          tucked away but never lost. */}
      <details className="mb-3 card-surface overflow-hidden p-0">
        <summary className="flex cursor-pointer select-none items-center gap-2 px-3 py-1.5 text-xs font-medium text-[var(--muted-foreground)]">
          <FileClock size={13} />
          More details
        </summary>
        <div className="border-t border-[var(--border)] p-3">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-6">
            <MetaItem label="Spec" value={job.spec_string} />
            <MetaItem label="Stops" value={job.floors?.toString()} />
            <MetaItem label="Drive Type" value={driveTypeLabel(job.drive_type)} />
            <MetaItem label="Capacity" value={job.capacity} />
            <MetaItem label="Structure" value={job.structure_included} />
            <MetaItem label="Location" value={job.location} />
            <MetaItem label="Mobile" value={job.mobile_number} />
            <MetaItem
              label="Created"
              value={`${new Date(job.created_at).toLocaleDateString("en-IN")}${
                job.created_by && job.created_by !== "unknown" ? ` · ${job.created_by}` : ""
              }`}
            />
            {job.door_type && <MetaItem label="Door Type" value={job.door_type} />}
            {job.door_finish && <MetaItem label="Door Finish" value={job.door_finish} />}
            {job.brand && <MetaItem label="Brand" value={job.brand} />}
            {job.order_date && (
              <MetaItem label="Order Date" value={new Date(job.order_date).toLocaleDateString("en-IN")} />
            )}
            {job.expected_delivery && (
              <MetaItem label="Expected Delivery" value={new Date(job.expected_delivery).toLocaleDateString("en-IN")} />
            )}
            {job.planned_start && (
              <MetaItem label="Planned Start" value={new Date(job.planned_start).toLocaleDateString("en-IN")} />
            )}
            {job.planned_end && (
              <MetaItem label="Planned End" value={new Date(job.planned_end).toLocaleDateString("en-IN")} />
            )}
          </div>
          {job.remark && (
            <p className="mt-3 text-sm">
              <span className="font-medium">Remark:</span>{" "}
              <span className="text-[var(--muted-foreground)]">{job.remark}</span>
            </p>
          )}
        </div>
      </details>

      {/* Dispatch */}
      <DispatchPanel
        jobId={job.id}
        summary={dispatch}
        onNewDispatch={() => setShowDispatch(true)}
        jobNumber={job.job_number}
        customerName={job.customer_name}
        location={job.location}
      />
      {showDispatch && (
        <DispatchModal
          jobId={job.id}
          jobNumber={job.job_number}
          customerName={job.customer_name}
          location={job.location}
          onClose={() => setShowDispatch(false)}
          onSaved={() => router.refresh()}
        />
      )}

      {/* Site survey from Construction — right under Dispatches: the site's
          readiness is what the dispatch decision (and the clearance line
          above) rests on. */}
      <SiteSurveyCard jobId={job.id} />

      {/* BOM Section */}
      <div>
        <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
          <div className="flex items-center gap-3">
            <h2 className="text-base font-semibold">Job Items</h2>
            {(dispatch.lines.length > 0 || hasSectionBom || hasItemBom) && (
              <Tabs
                variant="segmented"
                value={viewTab}
                onChange={(v) => setViewTab(v as ViewTab)}
                tabs={[
                  ...(dispatch.lines.length > 0
                    ? [{ value: "balance", label: "Balance", count: dispatch.lines.filter((l) => l.remaining > 0).length }]
                    : []),
                  ...(hasSectionBom ? [{ value: "sections", label: "By Section", count: bomSectionLines.length }] : []),
                  ...(hasItemBom ? [{ value: "items", label: "By Item", count: itemBomLines.length }] : []),
                ]}
              />
            )}
          </div>
          {((viewTab === "items" && hasItemBom) || viewTab === "balance") && (
            <div className="relative w-64">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)] z-10" />
              <Input
                size="sm"
                placeholder={viewTab === "balance" ? "Search balance items..." : "Search BOM items..."}
                value={bomSearch}
                onChange={(e) => setBomSearch(e.target.value)}
                className="pl-9"
              />
            </div>
          )}
        </div>

        {/* Balance view — the operational heart: what's still LEFT to send.
            Data comes straight from the dispatch summary (required − sent per
            line), so it's always consistent with the modal and with MRP. */}
        {viewTab === "balance" && (() => {
          const q = bomSearch.trim().toLowerCase();
          const matches = (l: DispatchSummaryLine) =>
            !q || [l.item_name, l.item_code, l.category].some((s) => (s ?? "").toLowerCase().includes(q));
          const all = dispatch.lines.filter(matches);
          const pending = all.filter((l) => l.remaining > 0);
          const done = all.filter((l) => l.remaining <= 0);
          const unitsLeft = pending.reduce((a, l) => a + l.remaining, 0);
          const phaseRows = (phase: "first" | "second") => {
            const rows = (showSentRows ? all : pending).filter((l) => l.phase === phase);
            const byCat = new Map<string, DispatchSummaryLine[]>();
            for (const l of rows) {
              const arr = byCat.get(l.category) ?? [];
              arr.push(l);
              byCat.set(l.category, arr);
            }
            return [...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0]));
          };
          return (
            <div>
              {/* Summary strip */}
              <div className="flex items-center gap-3 flex-wrap mb-3 text-sm">
                {pending.length === 0 ? (
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--success)]">
                    <CheckCircle2 className="h-4 w-4" /> All materials dispatched
                  </span>
                ) : (
                  <>
                    <Badge variant="warning" className="text-xs">
                      {pending.length} item{pending.length === 1 ? "" : "s"} pending
                    </Badge>
                    <span className="text-[var(--muted-foreground)] text-xs">
                      {unitsLeft.toLocaleString()} units left ·{" "}
                      1st phase: {pending.filter((l) => l.phase === "first").length} ·{" "}
                      2nd phase: {pending.filter((l) => l.phase === "second").length}
                    </span>
                  </>
                )}
                <label className="inline-flex items-center gap-1.5 text-xs text-[var(--muted-foreground)] cursor-pointer ml-auto">
                  <input
                    type="checkbox"
                    checked={showSentRows}
                    onChange={(e) => setShowSentRows(e.target.checked)}
                    className="cursor-pointer"
                  />
                  Show fully-sent items ({done.length})
                </label>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void downloadBalancePdf({ jobNumber: job.job_number, customerName: job.customer_name, location: job.location }, dispatch.lines)}
                  title="Print the balance list — everything still left to send"
                >
                  <FileClock className="h-3.5 w-3.5 mr-1.5" /> Print balance
                </Button>
              </div>

              {all.length === 0 ? (
                <div className="card-surface">
                  <EmptyState
                    icon={<Truck size={26} />}
                    title={q ? "No items match your search" : "Nothing here yet"}
                    description={q ? undefined : "Fill the Packing List R1 to define what this job needs."}
                  />
                </div>
              ) : (
                <div className="space-y-4">
                  {(["first", "second"] as const).map((phase) => {
                    const groups = phaseRows(phase);
                    if (groups.length === 0) return null;
                    return (
                      <div key={phase}>
                        <h3 className="text-sm font-semibold text-[var(--muted-foreground)] uppercase tracking-wider mb-2">
                          {phase === "first" ? "1st phase" : "2nd phase"}
                        </h3>
                        <div className="card-surface overflow-hidden">
                          <Table density="dense">
                            <TableHeader>
                              <TableRow>
                                <TableHead className="w-28">Code</TableHead>
                                <TableHead>Item</TableHead>
                                <TableHead className="w-44">Section</TableHead>
                                <TableHead className="text-right w-24">Required</TableHead>
                                <TableHead className="text-right w-20">Sent</TableHead>
                                <TableHead className="text-right w-24">Left</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {groups.flatMap(([cat, rows]) =>
                                rows.map((l) => {
                                  const doneRow = l.remaining <= 0;
                                  return (
                                    <TableRow key={l.job_bom_line_id} className={doneRow ? "opacity-60" : ""}>
                                      <TableCell className="font-mono text-xs text-[var(--muted-foreground)]">
                                        {l.item_code ?? "—"}
                                      </TableCell>
                                      <TableCell className="font-medium">{l.item_name ?? "(item)"}</TableCell>
                                      <TableCell className="text-xs text-[var(--muted-foreground)]">{cat}</TableCell>
                                      <TableCell className="text-right tabular-nums">{l.required.toLocaleString()}</TableCell>
                                      <TableCell className="text-right tabular-nums text-[var(--muted-foreground)]">
                                        {l.dispatched.toLocaleString()}
                                      </TableCell>
                                      <TableCell
                                        className={`text-right tabular-nums font-semibold ${
                                          doneRow ? "text-[var(--success)]" : "text-[var(--warning)]"
                                        }`}
                                      >
                                        {doneRow ? "✓ 0" : `${l.remaining.toLocaleString()}${l.uom ? ` ${l.uom}` : ""}`}
                                      </TableCell>
                                    </TableRow>
                                  );
                                }),
                              )}
                            </TableBody>
                          </Table>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* The rules of the road — so the flow's guarantees stay known */}
              <p className="mt-3 text-[11px] text-[var(--muted-foreground)] leading-relaxed max-w-3xl">
                Recording a dispatch <span className="font-medium">deducts stock and reduces MRP demand</span> automatically
                (undo restores both). Partial quantities accumulate across dispatches. At dispatch time you can{" "}
                <span className="font-medium">revise a wrong requirement</span> (&ldquo;balance not required&rdquo;),{" "}
                <span className="font-medium">swap the item</span> actually sent, or add extra items — everything lands in
                the dated history below with a reprintable dispatch list.
              </p>
            </div>
          );
        })()}

        {/* Section View */}
        {viewTab === "sections" && (
          hasSectionBom ? (
            <div className="space-y-4">
              {sectionData.map((phase) => (
                <div key={phase.phase}>
                  <h3 className="text-sm font-semibold text-[var(--muted-foreground)] uppercase tracking-wider mb-2">
                    {phase.phase}
                  </h3>
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                    {phase.sections.map((sec) => (
                      <div
                        key={sec.category}
                        className="card-surface p-3"
                      >
                        <h4 className="font-medium text-sm mb-2 flex items-center gap-2 flex-wrap">
                          {sec.category}
                          <Badge
                            variant={dispatchPhaseOf(sec.category) === "first" ? "blue" : "neutral"}
                            title="Dispatch phase"
                          >
                            {dispatchPhaseOf(sec.category) === "first" ? "1st phase" : "2nd phase"}
                          </Badge>
                          {(() => {
                            const st = sectionStat.get(sec.category);
                            return st ? (
                              <span
                                className={`text-[10px] font-medium uppercase tracking-wide rounded-full px-1.5 py-0.5 border ${toneChip(st.tone)}`}
                                title="Dispatch progress"
                              >
                                {st.label}
                              </span>
                            ) : null;
                          })()}
                        </h4>
                        <div className="grid grid-cols-1 gap-y-1">
                          {sec.lines.map((line, li) => (
                            <div key={li} className="flex justify-between text-sm py-0.5">
                              <span className="text-[var(--muted-foreground)] truncate mr-2">
                                {line.label}
                              </span>
                              <span className="font-medium whitespace-nowrap">
                                {line.value}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="card-surface">
              <EmptyState
                icon={<Pencil size={26} />}
                title="No section-based BOM data yet"
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => router.push(`/jobs/${job.id}/items`)}
                  >
                    <Pencil className="h-4 w-4 mr-1" />
                    Fill Packing List R1
                  </Button>
                }
              />
            </div>
          )
        )}

        {/* Item View */}
        {viewTab === "items" && (
          hasItemBom ? (
            <div className="card-surface overflow-hidden">
              <Table density="compact">
                <TableHeader sticky>
                  <TableRow>
                    <SortHeader label="Code" sortField="code" />
                    <SortHeader label="Item" sortField="name" />
                    <SortHeader label="Category" sortField="category" />
                    <SortHeader label="Required" sortField="required" />
                    <SortHeader label="Dispatched" sortField="dispatched" />
                    <TableHead className="text-right">Remaining</TableHead>
                    <TableHead className="text-right">In stock</TableHead>
                    <TableHead className="text-right">Short</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sortedBom.map((line) => {
                    const dispatched = dispByLine.get(line.id) ?? 0;
                    const remaining = line.required_quantity - dispatched;
                    const stock = stockByItem[line.item_id ?? ""] ?? 0;
                    const short = Math.max(0, remaining - stock);
                    return (
                      <TableRow key={line.id}>
                        <TableCell className="font-mono text-xs">{line.item?.code ?? "-"}</TableCell>
                        <TableCell className="font-medium">
                          <span className="inline-flex items-center gap-2 flex-wrap">
                            {line.item?.name ?? "-"}
                            {dispatchPhaseOf(line.category ?? "") === "first" && (
                              <Badge variant="blue" title="First-phase dispatch item">
                                1st phase
                              </Badge>
                            )}
                          </span>
                        </TableCell>
                        <TableCell>{line.item?.category?.name ?? "-"}</TableCell>
                        <TableCell className="text-right font-medium">
                          {Number(line.required_quantity).toLocaleString()}{" "}
                          <span className="text-xs text-[var(--muted-foreground)]">{line.item?.uom?.abbreviation}</span>
                        </TableCell>
                        <TableCell className="text-right">{dispatched.toLocaleString()}</TableCell>
                        <TableCell className="text-right font-medium">
                          <span className={remaining > 0 ? "text-[var(--warning)]" : "text-[var(--success)]"}>
                            {remaining > 0 ? remaining.toLocaleString() : "Done"}
                          </span>
                        </TableCell>
                        <TableCell className="text-right text-[var(--muted-foreground)]">
                          {stock.toLocaleString()}
                        </TableCell>
                        <TableCell className="text-right font-medium">
                          {short > 0 ? (
                            <span className="text-[var(--destructive)]">{short.toLocaleString()}</span>
                          ) : (
                            <span className="text-[var(--success)]">—</span>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          ) : (
            <div className="card-surface">
              <EmptyState
                title="No item-based BOM data"
                description="Import from Excel to populate."
              />
            </div>
          )
        )}
      </div>

      {/* ——— Reference material: full audit trails, out of the daily path ——— */}
      {statusHistory.length > 0 && (
        <details className="mt-4 card-surface overflow-hidden p-0">
          <summary className="flex cursor-pointer select-none items-center gap-2 px-3 py-1.5 text-xs font-medium text-[var(--muted-foreground)]">
            <FileClock size={13} />
            Status history
            <span>({statusHistory.length})</span>
          </summary>
          <div className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
            {statusHistory.map((h) => (
              <div key={h.id} className="flex items-center gap-3 px-3 py-1.5 text-xs">
                <span className="w-32 shrink-0 text-[var(--muted-foreground)]">
                  {new Date(h.changed_at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}
                </span>
                <span className="shrink-0">
                  {statusLabel(h.from_status)} <span className="text-[var(--muted-foreground)]">→</span>{" "}
                  <strong>{statusLabel(h.to_status)}</strong>
                </span>
                {h.alert_kind && (
                  <Badge variant={ALERT_META[h.alert_kind].tone === "red" ? "red" : ALERT_META[h.alert_kind].tone === "green" ? "green" : "amber"}>
                    {ALERT_META[h.alert_kind].short}
                  </Badge>
                )}
                {h.reason && <span className="truncate italic text-[var(--muted-foreground)]">“{h.reason}”</span>}
                <span className="ml-auto shrink-0 text-[var(--muted-foreground)]">
                  {h.changed_by === "system (backfill)" ? "initial" : h.changed_by || "—"}
                  {h.acknowledged_at ? ` · ✓ ${h.acknowledged_by || ""}` : ""}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}

      {gadVersions.length > 0 && !gadAlert(job) && (
        <details className="mt-3 card-surface overflow-hidden p-0">
          <summary className="flex cursor-pointer select-none items-center gap-2 px-3 py-1.5 text-xs font-medium text-[var(--muted-foreground)]">
            <FileClock size={13} />
            GAD version history
            <span>({gadVersions.length})</span>
          </summary>
          <div className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
            {gadVersions.map((v) => {
              const ack = acknowledgedRev(job);
              return (
                <div key={v.id} className="flex items-center gap-3 px-3 py-1.5 text-xs">
                  <span className="shrink-0 font-mono font-semibold">rev {v.revision_no}</span>
                  {v.is_current && <Badge variant="green">Current</Badge>}
                  {ack === v.revision_no && <Badge variant="blue">BOM based on this</Badge>}
                  <span className="min-w-0 flex-1 truncate text-[var(--muted-foreground)]" title={v.filename}>
                    {v.filename}
                  </span>
                  <span className="shrink-0 text-[var(--muted-foreground)]">
                    {new Date(v.uploaded_at).toLocaleDateString("en-IN")}
                    {v.uploaded_by && v.uploaded_by !== "unknown" ? ` · ${v.uploaded_by}` : ""}
                  </span>
                  <a
                    href={v.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 text-[var(--primary)] hover:underline"
                  >
                    <ExternalLink size={13} /> View
                  </a>
                </div>
              );
            })}
          </div>
        </details>
      )}

        </div>

        {splitView && (
          <div className="h-[calc(100vh-200px)]">
            <GadDrawingPanel
              jobId={job.id}
              initialUrl={job.gad_drawing_url}
              initialFilename={job.gad_drawing_filename}
              initialUploadedAt={job.gad_drawing_uploaded_at}
              onClose={() => setSplitView(false)}
            />
          </div>
        )}
      </div>
    </div>
  );
}
