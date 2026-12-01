// The customer (consignee) a chat request names in passing — "… العميل TEST Buyer في عمان", "customer ACME Ltd in Oman"
// (retest 1 Dec: the country was taken, the name dropped, and the HC said "Missing: Consignee name").
// Pure: the name is a piece of the person's own words, cut at the country / the end of the clause.

const LEAD = /(?:^|[\s،,(])(?:لل?عميل|العميل|عميل|للمستلم|المستلم|customer|consignee|buyer|client)\s*[:：]?\s*/i;
// where the name stops: "في عمان", "in Oman", "to Oman", a comma, a dash, a new line, the next clause ("و")
const STOP = /\s+(?:في|فى|ب|الى|إلى|لـ|in|to|at|from|و)(?=\s)|\s+[—–-]\s+|[،,.;؛\n(]/i;

/** "… العميل TEST Buyer في عمان" → "TEST Buyer"; none → null */
export function customerIn(text) {
  const s = String(text || "");
  const m = LEAD.exec(s);
  if (!m) return null;
  const rest = s.slice(m.index + m[0].length);
  const stop = STOP.exec(rest);
  const name = (stop ? rest.slice(0, stop.index) : rest).trim().replace(/^["'«“]+|["'»”]+$/g, "").trim();
  return name.length >= 2 && name.length <= 120 ? name : null;
}
