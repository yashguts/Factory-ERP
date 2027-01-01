/**
 * Canonical names for things the factory writes several ways (owner rules).
 *
 * MIRROR SHEET — "White Mirror", "Silver Mirror", "SS Mirror", "Mirror" and
 * "Grade 430 Mirror" are ONE sheet: "White Silver Mirror" (RM-037 / RM-031).
 * The 2026-08-28 merge cleaned item NAMES only; items.finish and the finish
 * fan-out list kept the old spellings, so every new panel re-created the
 * duplicates. Anything that writes or matches a finish must go through here.
 * NOT the same sheet: Black / Golden / Rose Gold Mirror, and "Silver Mirror
 * Etchaing JE-131" (RM-206).
 *
 * "C" PANELS — P3C-300 / P3-300 and P6C-350 / P6-350 are the same panel
 * (owner, 2026-12-31). Items are stored without the C.
 * NOT P2C: P2C and P2 are DIFFERENT panels. They were merged on 2026-12-31 and
 * separated again on 2027-01-01 (owner) — never strip the C from P2C.
 */
export const MIRROR_FINISH = "White Silver Mirror";

const MIRROR_ALIASES = new Set([
  "mirror",
  "white mirror",
  "silver mirror",
  "mirror silver",
  "white silver mirror",
  "white mirror silver",
  "grade 430 mirror",
  "ss 430 mirror",
  "430 mirror",
]);

/** Map a written finish to its canonical name (unknown finishes pass through
 *  trimmed; null stays null). Matched case/space-insensitively. */
export function canonicalFinish(finish: string | null): string | null {
  if (finish == null) return null;
  const trimmed = finish.trim();
  if (!trimmed) return null;
  const key = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (MIRROR_ALIASES.has(key) || MIRROR_ALIASES.has(key.replace(/^ss /, ""))) return MIRROR_FINISH;
  return trimmed;
}

/** "P6C 350 STD" / "P6C-350 STD" → "P6-350 STD". P2C and other names are unchanged. */
export function canonicalPanelLabel(label: string): string {
  return label.trim().replace(/^(P(?!2C)\d+)C[\s-]+(?=\d)/i, (_m, p: string) => `${p.toUpperCase()}-`);
}

// Only the unambiguous spellings: a bare "Mirror" can be a real product.
const MIRROR_IN_NAME =
  /white mirror silver|white silver mirror|grade 430 mirror|white mirror|silver mirror(?!\s*etch)/gi;

/** Canonical form of a full item name about to be saved. */
export function canonicalItemName(name: string): string {
  return canonicalPanelLabel(name).replace(MIRROR_IN_NAME, MIRROR_FINISH);
}

/** Let people keep typing the old names in item searches. Not for PROGRAM
 *  searches — program names legitimately still contain "P6C". */
export function canonicalItemQuery(query: string): string {
  return query
    .replace(/\b(P(?!2C)\d+)C(?=[\s-]*\d|\s|$)/gi, "$1")
    .replace(MIRROR_IN_NAME, MIRROR_FINISH)
    .replace(/\bss mirror\b/gi, MIRROR_FINISH);
}
