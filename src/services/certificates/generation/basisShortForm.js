// 27 Nov (owner), COA: the "Analysis" cell keeps the design's own label ("Constituents") and its basis
// place gets the source's short form — "Constituents (per Litre)" / "(per mL)", derived from the basis
// unit — never the COC's whole line ("Constituents Each 1 L contains" crossed into Specifications). Pure.
import { parseBasis } from "../../catalogues/extraction/numbers.js";

const WORD = { L: "Litre", mL: "mL", g: "gm", kg: "kg" };

/**
 * "Each 1 L contains:" → "(per Litre)"; "Each 100 mL contains" → "(per 100 mL)".
 * sample: the design's own text in that place ("(per gm)"); without its brackets the value has none.
 * A basis whose unit isn't read is returned as it is.
 */
export function basisShortForm(value, sample = "(") {
  const b = parseBasis(value);
  const word = b && WORD[b.unit];
  if (!word) return value;
  const q = b.quantity === 1 ? "" : `${String(b.quantity)} `;
  const short = `per ${q}${word}`;
  return /^\s*\(/.test(String(sample ?? "(")) || !String(sample ?? "").trim() ? `(${short})` : short;
}
