// A COA's analysis table read by its COLUMNS (28 Nov prod test, ADDVET OLIGOVET p.3: the flattened text
// gave "Light brown liquid Conforms Positive to HPLC test" as the Appearance specification — the result
// column and the next, unlabelled row ran into it). The header row names the columns (TEST / ANALYSIS,
// SPECIFICATION, RESULT, METHOD); every printed run belongs to the column its left edge falls in, so a
// result word or a number in the result column never reaches a specification. Pure: a page of
// readPdfLayout ({ items: [{ s, x, y, w, h }] }) → rows, or null when the page has no such table.

const HEAD = {
  test: /^(?:tests?|analysis|analyses|parameters?|items?|characteristics?)$/i,
  spec: /^(?:specifications?|limits?|requirements?|acceptance\s+criteria|standards?)$/i,
  result: /^(?:results?|observations?|findings?|values?\s+found)$/i,
  method: /^(?:methods?|test\s+methods?|references?)$/i,
};
const STOP = /^(?:producer|we\s+certify|notes?:?|remarks?:?|conclusion|approved\s+by|qc\s+manager|signature)/i;
const LINE = 3.5; // points: runs on one printed line
// what only a result column prints — never a specification on its own
export const RESULT_ONLY = /^(?:conforms?|complies|comply|passe[sd]?|positive|negative|absent|present|not\s+detected|-?\d+(?:[.,]\d+)?\s*(?:%|mg|g|µg|μg|mcg|iu|cfu(?:\/\w+)?)?\.?)$/i;

/** The header row: { y, cols: [{ kind, x }] } sorted by x, or null (a specification and a result column are needed) */
function header(items) {
  const byLine = new Map();
  for (const it of items) {
    const kind = Object.keys(HEAD).find((k) => HEAD[k].test(it.s.trim()));
    if (!kind) continue;
    const y = Math.round(it.y / LINE);
    byLine.set(y, [...(byLine.get(y) || []), { kind, x: it.x, y: it.y }]);
  }
  for (const cols of byLine.values()) {
    const kinds = new Set(cols.map((c) => c.kind));
    if (kinds.has("spec") && kinds.has("result")) return { y: Math.max(...cols.map((c) => c.y)), cols: cols.sort((a, b) => a.x - b.x) };
  }
  return null;
}

/** page → [{ test, spec, result, method }] in printed order (test null: a row printed without its label), or null */
export function coaColumns(page) {
  const items = (page?.items || []).filter((it) => !it.r && String(it.s || "").trim());
  const head = header(items);
  if (!head) return null;
  // a column starts a little left of its heading (headings are often indented or centred over their cells)
  const starts = head.cols.map((c, i) => ({ kind: c.kind, from: i === 0 ? -Infinity : c.x - Math.min(12, (c.x - head.cols[i - 1].x) / 3) }));
  const colOf = (x) => [...starts].reverse().find((c) => x >= c.from)?.kind || starts[0].kind;
  const below = items.filter((it) => it.y > head.y + 1).sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const it of below) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(it.y - last.y) <= LINE) last.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  }
  const rows = [];
  for (const line of lines) {
    if (STOP.test(line.items.map((i) => i.s).join(" ").trim())) break;
    const cell = { test: [], spec: [], result: [], method: [] };
    for (const it of line.items.sort((a, b) => a.x - b.x)) cell[colOf(it.x)].push(it.s.trim());
    const text = (k) => cell[k].join(" ").replace(/\s+-\s*(?=[a-zα-ω])/gi, "-").replace(/\s+/g, " ").trim();
    const t = text("test");
    const s = text("spec");
    const r = text("result");
    const m = text("method");
    if (!t && !s && !r && !m) continue;
    const prev = rows[rows.length - 1];
    // a line with no label continues the row above while that row still waits for its result (a spec on two
    // lines); a line with its own spec AND result is a row of its own, even without a label
    if (!t && prev && (!prev.result || (!r && s))) {
      if (s) prev.spec = [prev.spec, s].filter(Boolean).join(" ");
      if (r) prev.result = [prev.result, r].filter(Boolean).join(" ");
      if (m) prev.method = [prev.method, m].filter(Boolean).join(" ");
      continue;
    }
    if (t && prev && !prev.test && !prev.result && !s && !r) {
      prev.test = t; // a label printed after its row's first line
      continue;
    }
    rows.push({ test: t || null, spec: s, result: r, method: m, y: line.y });
  }
  // a block of label-less rows around "Constituents (per ml)" is the composition, not tests
  const kind = rows.map((r) => (/^constituents?\b|^composition\b|^active\s+ingredients?\b/i.test(r.test || "") ? "constituent" : r.test ? "test" : null));
  for (let i = 0; i < rows.length; i++) {
    if (kind[i] !== "constituent") continue;
    for (let j = i - 1; j >= 0 && kind[j] === null; j--) kind[j] = "constituent";
    for (let j = i + 1; j < rows.length && kind[j] === null; j++) kind[j] = "constituent";
  }
  return rows.map(({ y, ...row }, i) => ({ ...row, kind: kind[i] || "test" }));
}

/** "Positive to HPLC test" printed without its label is the Identification row */
export const unlabelledTest = (spec) => (/\b(?:HPLC|TLC|UV|IR|identif\w*|positive\s+to)\b/i.test(String(spec || "")) ? "Identification" : null);
