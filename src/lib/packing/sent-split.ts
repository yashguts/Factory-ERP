import { dispatchPhaseOf } from "@/lib/bom/bom-sections";

/**
 * Dispatches are recorded per ITEM, but a packing list can carry the same item
 * under several headings (Rail Clip under Buffer Channel, Rail Brackets,
 * Machine, …). Each sent piece must be credited to exactly ONE of those lines:
 * crediting the full sent qty to every line makes an edit add it once per
 * heading, which is how a real requirement of 64 was saved as 190.
 *
 * Invariant: for every item on the list, Σ (sent credited to its lines) = sent.
 */
export interface SentLine {
  key: string;
  item_id: string | null;
  part_title: string;
  qty: number;
}

export type SentBaseline = Record<string, number>;

const baseKey = (l: SentLine) => `${l.key}|${l.item_id}`;

function groupByItem(lines: SentLine[]): Map<string, SentLine[]> {
  const m = new Map<string, SentLine[]>();
  for (const l of lines) {
    if (!l.item_id) continue;
    const arr = m.get(l.item_id) ?? [];
    arr.push(l);
    m.set(l.item_id, arr);
  }
  return m;
}

/** First-phase headings ship first, so they absorb sent qty first; list order after that. */
function shippingOrder(lines: SentLine[]): SentLine[] {
  const first = lines.filter((l) => dispatchPhaseOf(l.part_title) === "first");
  const rest = lines.filter((l) => dispatchPhaseOf(l.part_title) !== "first");
  return [...first, ...rest];
}

/** Credit each item's sent qty across its lines. Taken once from the SAVED
 *  quantities and then held fixed, so typing in one box never shifts another. */
export function sentBaseline(lines: SentLine[], sentByItem: Record<string, number>): SentBaseline {
  const out: SentBaseline = {};
  for (const [itemId, itemLines] of groupByItem(lines)) {
    let left = sentByItem[itemId] ?? 0;
    for (const l of shippingOrder(itemLines)) {
      const take = Math.min(Math.max(0, l.qty), left);
      out[baseKey(l)] = take;
      left -= take;
    }
  }
  return out;
}

/** Sent qty per line key for the list as it stands now. Whatever the baseline
 *  leaves uncredited (over-dispatch, a deleted line, a newly added item) goes to
 *  the item's first line, keeping the invariant above. */
export function splitSent(
  lines: SentLine[],
  sentByItem: Record<string, number>,
  baseline: SentBaseline,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [itemId, itemLines] of groupByItem(lines)) {
    let left = sentByItem[itemId] ?? 0;
    if (left <= 0) continue;
    for (const l of itemLines) {
      const take = Math.min(baseline[baseKey(l)] ?? 0, left);
      out[l.key] = take;
      left -= take;
    }
    if (left > 0) {
      const target = shippingOrder(itemLines)[0];
      out[target.key] += left;
    }
  }
  return out;
}
