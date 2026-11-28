// 28 Nov (owner, second decision), COA: a test whose result is unknown keeps its row and its cell stays
// EMPTY — no "N/A", no inference, no row taken off, nothing re-flowed: the design prints exactly as its
// source (signature, table height, footer). An unknown batch size keeps its header line with an empty
// value. The place is flagged `no_result`, the card / drafts' message list it, and a one-line answer fills it.
// 28 Nov (prod test, ADDVET): a COA with every result empty could be approved. An empty result / batch size
// is a MISSING item: counted in the flags, listed as still missing everywhere, and it blocks review and
// finalize. CERT_EMPTY_RESULTS_NONBLOCKING=true (off; the owner hasn't decided an override) brings back
// the informational rule.
// "N/A" stays only for a test the product type doesn't have (Sterility / Pyrogen on an oral product). Pure.

export const NO_RESULT = "no_result";
/** Whether an empty COA result blocks (the default; the override flag is off) */
export const emptyResultsBlock = () => process.env.CERT_EMPTY_RESULTS_NONBLOCKING !== "true";
const BATCH_SIZE = /\b(batch|lot)\s*size\b|حجم/i;

export const isBatchSizeField = (f) => BATCH_SIZE.test(String(f?.label || ""));
/** A place left empty (never blocking) when its value is unknown */
export const isResultPlace = (f) => f?.isLabResult === true || isBatchSizeField(f);
/** The rule is the COA's */
export const leavesResultsEmpty = (typeCode) => String(typeCode || "").toUpperCase() === "COA";

/** The person's name for a place ("pH", "Assay", "Batch size") */
export const rowName = (f) => String(f?.label || f?.key || "").replace(/\s*(result|النتيجة|نتيجة)\s*$/i, "").trim();

/** One line for the card and the editor: «نتايج ناقصة: pH، Assay — ابعتها في سطر وتتملى» */
export function emptyResultsLineAr(names) {
  const list = [...new Set((names || []).filter(Boolean))];
  return list.length ? `نتايج ناقصة: ${list.join("، ")} — ابعتها في سطر وتتملى` : null;
}

/** A stored version's empty result places → [key] */
export const emptyResultKeys = (values) => Object.entries(values || {}).filter(([, v]) => (v?.flags || []).includes(NO_RESULT)).map(([k]) => k);

// what an empty place would otherwise say — `no_result` replaces it (one flag per empty result)
const NOT_BLOCKING = new Set(["missing", "empty_optional", "sample_value", "unconfirmed"]);

/**
 * The stored values of a COA (in place): each result place / batch size with no value is `no_result`
 * (the cell printed empty; blocking unless the override is on); one with a value loses the flag.
 */
export function markEmptyResults(fields, values, typeCode) {
  if (!leavesResultsEmpty(typeCode)) return [];
  const out = [];
  for (const f of fields || []) {
    const v = values?.[f.key];
    if (!v || typeof v !== "object" || !isResultPlace(f)) continue;
    const flags = (v.flags || []).filter((x) => x !== NO_RESULT);
    if (String(v.value ?? "").trim()) {
      v.flags = flags;
      continue;
    }
    v.flags = [...new Set([...flags.filter((x) => !NOT_BLOCKING.has(x)), NO_RESULT])];
    out.push(f.key);
  }
  return out;
}
