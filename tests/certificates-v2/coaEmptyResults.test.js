// 28 Nov (owner, second decision), the COA rule (pure, no stack needed):
//   1 a COA test whose result is unknown — and an unknown batch size — keeps its row, its cell EMPTY and
//     flagged no_result; a value clears the flag; other types are never touched. Since the 28 Nov prod test
//     no_result BLOCKS (a missing item), unless CERT_EMPTY_RESULTS_NONBLOCKING=true (the override, off)
//   2 "N/A" is never printed for an unknown value; only a test the product type doesn't have prints it
//   3 the card's one line, and the drafts' message, list the empty results
//   4 experiment mode: a batch size is pack × quantity, never the count with a volume unit
import { makeAssert } from "./helpers.js";
import { markEmptyResults, emptyResultKeys, emptyResultsLineAr, rowName, NO_RESULT } from "../../src/services/certificates/labResults/emptyResults.js";
import { resolveWithNeed, isNA, isBlocking, countBlocking } from "../../src/services/certificates/generation/batchService.js";
import { missingMessageAr } from "../../src/services/certificates/generation/batchAnswer.js";
import { batchFacts, guardBatchSize, isBatchSize } from "../../src/services/certificates/experiment/experimentFill.js";

const { assert, counts } = makeAssert();

const F = [
  { key: "batch_size", label: "Batch size", required: true },
  { key: "batch_number", label: "Batch number", required: true, isBatchFact: true },
  { key: "spec_ph", label: "pH specification" },
  { key: "result_ph", label: "pH result", isLabResult: true, required: true },
  { key: "result_assay", label: "Assay result", isLabResult: true, required: true },
  { key: "result_appearance", label: "Appearance result", isLabResult: true },
];
const vals = (o) => Object.fromEntries(F.map((f) => [f.key, { value: o[f.key] ?? "", flags: f.required ? ["missing"] : ["empty_optional"] }]));

console.log("1 · empty cells, missing (blocking) unless the override is on");
const coa = vals({ result_assay: "99%", batch_number: "B1" });
assert("COA: unknown results and batch size are marked; known ones and the batch number aren't", JSON.stringify(markEmptyResults(F, coa, "COA")) === JSON.stringify(["batch_size", "result_ph", "result_appearance"]));
assert("an empty result is no_result (one flag, not also missing), still empty", coa.result_ph.value === "" && coa.result_ph.flags.includes(NO_RESULT) && !coa.result_ph.flags.includes("missing") && !coa.result_appearance.flags.includes("empty_optional"), coa.result_ph);
delete process.env.CERT_EMPTY_RESULTS_NONBLOCKING;
assert("no_result blocks by default (28 Nov prod test)", isBlocking(NO_RESULT));
assert("a COA with every result empty counts each empty place (never flagCount 0)", countBlocking(coa) === 5, countBlocking(coa)); // 3 empty places + the fixture's 2 "missing" (batch number, assay)
process.env.CERT_EMPTY_RESULTS_NONBLOCKING = "true";
assert("the override flag (off by default) makes it informational again", !isBlocking(NO_RESULT) && countBlocking(coa) === 2);
delete process.env.CERT_EMPTY_RESULTS_NONBLOCKING;
assert("the batch number (not a result place) is untouched", JSON.stringify(coa.batch_number.flags) === JSON.stringify(["missing"]));
assert("its specification is untouched", JSON.stringify(coa.spec_ph.flags) === JSON.stringify(["empty_optional"]));
assert("emptyResultKeys lists them", JSON.stringify(emptyResultKeys(coa)) === JSON.stringify(["batch_size", "result_ph", "result_appearance"]));
coa.result_ph.value = "5.2";
markEmptyResults(F, coa, "COA");
assert("given later: the flag goes", !coa.result_ph.flags.includes(NO_RESULT));
const coc = vals({});
assert("a COC / HC is never touched", markEmptyResults(F, coc, "COC").length === 0 && coc.result_ph.flags.includes("missing") && markEmptyResults(F, vals({}), "HC").length === 0);

console.log("2 · never N/A");
assert("N/A, n/a, N.A., Not applicable, غير متاح read as N/A", ["N/A", "n/a", "N.A.", "Not applicable", "غير متاح"].every(isNA));
assert("Complies, NA-free text, empty are not", !isNA("Complies") && !isNA("Nana") && !isNA(""));
const oral = { name: "H-DURIN", physicalForm: "LIQUID", productType: "Supplement" };
const ster = { key: "result_sterility", label: "Sterility result", isLabResult: true, required: true, source: { kind: "static", value: "" } };
const r1 = resolveWithNeed(ster, { product: oral, typeCode: "COA" }, null);
assert("Sterility on an oral product: \"N/A\" by rule — the only N/A printed", r1.value === "N/A" && r1.provenance?.rule === "not_applicable_oral" && !r1.flags.includes("missing"), r1);
const inj = resolveWithNeed(ster, { product: { name: "ADDOXY", productType: "Injectable solution" }, typeCode: "COA" }, null);
assert("…an injectable's Sterility is never N/A", inj.value === "" && inj.provenance?.rule !== "not_applicable_oral", inj);
const naField = { key: "result_ph", label: "pH result", isLabResult: true, required: true, source: { kind: "static", value: "N/A" } };
const reg = { key: "reg_no", label: "Registration No.", required: true, source: { kind: "product", path: "registrationNumber" } };
const r2 = resolveWithNeed(reg, { product: { registrationNumber: "N/A" }, typeCode: "COC" }, null);
assert("an \"N/A\" from the product is dropped — a required place is then missing, never printed \"N/A\"", r2.value === "" && r2.provenance?.droppedNA === true && r2.flags.includes("missing"), r2);
const r3 = resolveWithNeed(naField, { product: {}, typeCode: "COA" }, { id: "n1", value: "N/A", status: "provided" });
assert("a person's own \"N/A\" stands", r3.value === "N/A");
const r4 = resolveWithNeed(naField, { product: {}, typeCode: "COA" }, { id: "n2", value: "N/A", status: "resolved_ai" });
assert("the AI's \"N/A\" doesn't", r4.value === "");

console.log("3 · the one line");
assert("rowName drops «result»", rowName({ label: "pH result" }) === "pH" && rowName({ label: "Assay Result" }) === "Assay");
assert("the card's line", emptyResultsLineAr(["pH", "Assay", "pH"]) === "نتايج ناقصة: pH، Assay — ابعتها في سطر وتتملى");
assert("nothing empty → no line", emptyResultsLineAr([]) === null);
// (the override's wording: `empty` is filled only while it is on — missingFor)
const msg = missingMessageAr([{ certificateId: "c", product: "ADDHEPA", code: "COA", items: [], empty: [{ name: "pH" }, { name: "Assay" }] }]);
assert("the drafts' message lists it per product, even with nothing blocking", msg === "• ADDHEPA (COA): نتايج ناقصة: pH، Assay — ابعتها في سطر وتتملى", msg);

console.log("4 · experiment batch size");
const f = batchFacts({ quantity: 2400, packing: "100 mL" });
assert("2400 × 100 mL → 240 L; the count is in units", f.total === "240 L" && f.quantity === "2400 units", f);
assert("\"2400 L\" for 2400 bottles → 240 L", guardBatchSize("2400 L", f) === "240 L");
assert("a plausible batch size the model gave stays", guardBatchSize("1200 L", f) === "1200 L");
assert("no pack: the count in units", guardBatchSize("2400 L", batchFacts({ quantity: "2,400" })) === "2400 units");
assert("«Batch Size» and «حجم التشغيلة» are batch sizes", isBatchSize({ label: "Batch Size" }) && isBatchSize({ label: "حجم التشغيلة" }) && !isBatchSize({ label: "Batch No." }));

console.log(`\n📊 RESULTS: ${counts.passed} passed / ${counts.failed} failed / ${counts.passed + counts.failed} total`);
process.exit(counts.failed ? 1 : 0);
