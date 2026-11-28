// 28 Nov prod test (ADDVET), items 3 and 14 — pure, no stack needed:
//   3  OLIGOVET's COA p.3 prints "60 g" / "150 g" / "125 g" (its font has no µ: the PDF itself shows no µ —
//      checked on the page image); the COC prints "60 µg". µ / μ / mcg are one unit, and two sources of one
//      ingredient that differ 1000× or more are a probable unit error: the suspicious side is the impossible one
//   14 the same amount printed twice (15,000 IU vs 15000 IU., one with no basis) is no disagreement; the list
//      shows only real ones, with their count
import { makeAssert } from "./helpers.js";
import { compareAmounts, sameAmount, parseAmount, normUnit } from "../../src/services/catalogues/compositionCompare.js";
import { reviewView } from "../../src/services/catalogues/compositionReview.js";

const { assert, counts } = makeAssert();

console.log("3 · units");
assert("µ (micro sign), μ (Greek mu), mcg and ug are one unit", ["µg", "μg", "mcg", "ug", "MCG"].every((u) => normUnit(u) === "µg"));
assert("IU, I.U., IU. are one unit", ["IU", "I.U.", "IU.", "i.u"].every((u) => normUnit(u) === "iu"));
assert("\"60 μg\" = \"60 mcg\" = \"0.06 mg\"", sameAmount("60 μg", "60 mcg") && sameAmount("60 µg", "0.06 mg"));
assert("\"60 µg\" ≠ \"60 g\"", !sameAmount("60 µg", "60 g"));
const b12 = compareAmounts({ amount: "60 µg", basis: "Each 1 mL contains" }, { amount: "60 g", basis: null });
assert("B12: 60 µg (COC) vs 60 g (COA, no basis): compared on the COC's basis, a probable unit error", b12?.unitError === true && b12.ratio === 1e6, b12);
assert("…and the suspicious side is the COA's 60 g (60 g in 1 mL can't be)", b12.suspect === "b", b12);
const biotin = compareAmounts({ amount: "125 g", basis: "Each 1 mL contains" }, { amount: "125 μg", basis: "Each 1 mL contains" });
assert("Biotin: 125 g vs 125 μg → the 125 g side is suspicious, whichever order", biotin.unitError && biotin.suspect === "a", biotin);
const real = compareAmounts({ amount: "0.1 mg/mL" }, { amount: "0.64 g", basis: "per 100 mL" });
assert("a real disagreement (10 vs 640 mg per 100 mL, 64×) is no unit error", real && !real.unitError && real.suspect === null && real.text === "10 mg vs 640 mg per 100 mL", real);
const both = compareAmounts({ amount: "5 g", basis: "per 1 kg" }, { amount: "5 mg", basis: "per 1 kg" });
assert("neither side impossible (5 g vs 5 mg per kg): the larger is the suspicious one", both.unitError && both.suspect === "a", both);
assert("\"15000 IU.\" parses (trailing dot)", parseAmount("15000 IU.")?.unit === "iu" && parseAmount("15000 IU.").value === 15000);

console.log("14 · equal values merged");
const src = { file: "ADDVET OMAN COC 10-26.pdf", page: 3 };
assert("15,000 IU vs 15,000 IU (same file, one basis null) → no disagreement", reviewView({ ingredient: "Vitamin A", values: [{ amountRaw: "15,000 IU", basis: "Each 1 mL contains", source: src }, { amountRaw: "15,000 IU", basis: null, source: src }] }) === null);
assert("15,000 IU vs 15000 IU. → none either", reviewView({ ingredient: "Vitamin A", values: [{ amountRaw: "15,000 IU", basis: "Each 1 mL contains" }, { amountRaw: "15000 IU.", basis: "Each 1 mL contains" }] }) === null);
const kept = reviewView({ ingredient: "Vitamin B12", values: [{ amountRaw: "60 μg", basis: "Each 1 mL contains" }, { amountRaw: "60 μg", basis: null }, { amountRaw: "60 g", basis: null }] });
assert("three values, two equal → one real disagreement with two values, flagged as a unit error, suspect = 60 g", kept && kept.values.length === 2 && kept.unitError && kept.values[kept.suspect].amountRaw === "60 g", kept);

console.log(`\n📊 RESULTS: ${counts.passed} passed / ${counts.failed} failed / ${counts.passed + counts.failed} total`);
process.exit(counts.failed ? 1 : 0);
