// 28 Nov prod test (ADDVET), item 4 — pure: a COA's table is read by its columns. OLIGOVET p.3 laid out as
// its PDF prints it (positions from the file): the Appearance specification is "Light brown liquid", never
// "Light brown liquid Conforms Positive to HPLC test"; a result word or a number in the result column never
// reaches a specification; the label-less "Positive to HPLC test" row is Identification; the constituents
// block is no test.
import { makeAssert } from "./helpers.js";
import { coaColumns, RESULT_ONLY } from "../../src/services/harvest/coaColumns.js";
import { harvestPage } from "../../src/services/harvest/harvestRules.js";
import { cleanSpec } from "../../src/services/harvest/productForm.js";

const { assert, counts } = makeAssert();
const run = (s, x, y) => ({ s, x, y, w: s.length * 4, h: 8 });
const page = {
  n: 3,
  items: [
    run("CERTIFICATE OF ANALYSIS", 262, 90),
    run("Product Name:", 51, 160), run("OLIGOVET", 140, 160),
    run("ANALYSIS", 54, 230), run("SPECIFICATIONS", 184, 230), run("RESULTS", 431, 230),
    run("Appearance", 54, 250), run("Light brown liquid", 184, 250), run("Conforms", 431, 250),
    run("Positive to HPLC test", 184, 261), run("Positive", 431, 261),
    run("pH", 54, 272), run("3.0 – 6.0", 184, 272), run("4.1", 431, 272),
    run("Vitamin A, retinol palmitate", 184, 283), run("15000 IU.", 431, 283),
    run("Constituents (per ml)", 54, 294), run("Vitamin B12, cyanocobalamin", 184, 294), run("60 g", 431, 294),
    run("Biotin", 184, 305), run("125 g", 431, 305),
    run("Sterility", 54, 316), run("Sterile", 184, 316), run("Conforms", 431, 316),
    run("Assay", 54, 327), run("90-110% of the labeled amount of constituents", 184, 327), run("101.6%", 431, 327),
    run("Producer", 54, 338), run("AFAQ Additives Feed Company", 184, 338), run("-", 431, 338),
  ],
};
const rows = coaColumns(page);
const tests = rows.filter((r) => r.kind === "test");
assert("the table is found by its header (SPECIFICATIONS + RESULTS)", Array.isArray(rows) && rows.length >= 7, rows);
assert("Appearance: spec \"Light brown liquid\", result \"Conforms\"", tests[0].test === "Appearance" && tests[0].spec === "Light brown liquid" && tests[0].result === "Conforms", tests[0]);
assert("the label-less row is its own row: spec \"Positive to HPLC test\", result \"Positive\"", tests[1].test === null && tests[1].spec === "Positive to HPLC test" && tests[1].result === "Positive", tests[1]);
assert("the constituents block (and the row before its label) is no test", rows.filter((r) => r.kind === "constituent").map((r) => r.spec).join("|") === "Vitamin A, retinol palmitate|Vitamin B12, cyanocobalamin|Biotin", rows);
assert("the table stops at Producer", !rows.some((r) => /AFAQ/.test(r.spec)));
assert("no specification holds a result-column value", tests.every((r) => !/Conforms|Positive$|101\.6|4\.1/.test(r.spec)), tests);

const facts = harvestPage({ text: page.items.map((i) => i.s).join(" "), kind: "certificate", certCode: "COA", layout: page });
const fact = (k) => facts.find((f) => f.key === k)?.value;
assert("harvest: appearance = \"Light brown liquid\"", fact("appearance") === "Light brown liquid", facts.filter((f) => f.entity === "product"));
assert("harvest: spec:Identification = \"Positive to HPLC test\" (its specification column)", fact("spec:Identification") === "Positive to HPLC test");
assert("harvest: results stay results (per batch): Appearance Conforms, pH 4.1, Assay 101.6%", fact("result:Appearance") === "Conforms" && fact("result:pH") === "4.1" && fact("result:Assay") === "101.6%");
assert("harvest: no spec fact holds a result word", facts.filter((f) => f.key.startsWith("spec:")).every((f) => !RESULT_ONLY.test(f.value) && !/\bConforms\b/.test(f.value)));
assert("the text-only fallback (a scan) is cleaned too", cleanSpec("Light brown liquid Conforms Positive to HPLC test") === "Light brown liquid");
assert("a value that is only a result is no specification", ["Conforms", "Positive", "4.1", "101.6%", "60 g"].every((v) => RESULT_ONLY.test(v)) && !RESULT_ONLY.test("Positive to HPLC test") && !RESULT_ONLY.test("3.0 – 6.0"));

console.log(`\n📊 RESULTS: ${counts.passed} passed / ${counts.failed} failed / ${counts.passed + counts.failed} total`);
process.exit(counts.failed ? 1 : 0);
