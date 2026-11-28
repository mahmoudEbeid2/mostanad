// 28 Nov prod test (ADDVET), item 6 — pure: the chat card lists exactly what was filled from where and what
// is still empty. A COA whose results are empty never says "0 items still missing" (they are missing items,
// item 1), and nothing empty is listed as filled.
import { makeAssert } from "./helpers.js";
import { whereFrom, filledFrom, missingMessageAr } from "../../src/services/certificates/generation/batchAnswer.js";
import { countBlocking } from "../../src/services/certificates/generation/batchService.js";

const { assert, counts } = makeAssert();
const values = {
  product_name: { value: "OLIGOVET", source: { kind: "product", path: "name" }, origin: "auto", flags: [] },
  appearance_spec: { value: "Light brown liquid", source: { kind: "product", path: "specifications.values.Appearance" }, origin: "auto", provenance: { file: "ADDVET OMAN COA 10-26.pdf", page: 3 }, flags: [] },
  batch_no: { value: "MADADD02610003", source: { kind: "item", path: "batchNo" }, origin: "document", provenance: { file: "MADADD2610001.pdf", page: 1 }, flags: [] },
  batch_size: { value: "", source: { kind: "manual" }, origin: "auto", flags: ["no_result"] },
  ph_result: { value: "", source: { kind: "manual" }, origin: "auto", flags: ["no_result"] },
  assay_result: { value: "", source: { kind: "manual" }, origin: "auto", flags: ["no_result"] },
  issue_date: { value: "28/11/2026", source: { kind: "today" }, origin: "auto", flags: [] },
  title: { value: "CERTIFICATE OF ANALYSIS", source: { kind: "static" }, origin: "auto", flags: [] },
  document_no: { value: "", source: { kind: "docnumber" }, origin: "auto", flags: ["number_on_finalize"] },
};
const label = (k) => ({ batch_size: "Batch size", ph_result: "pH result", assay_result: "Assay result", product_name: "Product name", appearance_spec: "Appearance", batch_no: "Batch number", issue_date: "Issue date" })[k] || k;
const filled = filledFrom(values, label);
const all = filled.flatMap((g) => g.fields);
assert("nothing empty is listed as filled (Batch size, pH result, Assay result)", !["Batch size", "pH result", "Assay result"].some((l) => all.includes(l)), filled);
assert("a value from a file names the file and page", filled.some((g) => g.from.kind === "file" && g.from.file === "ADDVET OMAN COA 10-26.pdf" && g.from.page === 3 && g.fields.includes("Appearance")), filled);
assert("the batch number from the MO names it", filled.some((g) => g.from.file === "MADADD2610001.pdf" && g.fields.includes("Batch number")));
assert("product record / today's date are their own sources", filled.some((g) => g.from.kind === "product" && g.fields.includes("Product name")) && filled.some((g) => g.from.kind === "date"));
assert("fixed text and the number given on approval are no \"filled\" values", !all.includes("title") && !all.includes("document_no"));
assert("whereFrom: a person's value is the person's", whereFrom({ value: "x", origin: "manual" }).kind === "person");
assert("the 3 empty results are 3 blocking items (never \"0 items still missing\")", countBlocking(values) === 3);
const msg = missingMessageAr([{ certificateId: "c", product: "OLIGOVET", code: "COA", items: [{ key: "batch_size", label: "Batch size", role: "batchSize" }, { key: "ph_result", label: "pH result", role: "result", test: "pH" }], empty: [] }]);
assert("the drafts' message lists them as missing items", /OLIGOVET \(COA\): حجم التشغيلة، نتايج التحليل: pH/.test(msg), msg);

console.log(`\n📊 RESULTS: ${counts.passed} passed / ${counts.failed} failed / ${counts.passed + counts.failed} total`);
process.exit(counts.failed ? 1 : 0);
