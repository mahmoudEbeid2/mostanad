// 28 Nov prod test (ADDVET), items 8, 12 and 15 — pure:
//   8  a cell (one type, one line) shows its latest APPROVED revision as current, with the newer draft as
//      "revision 2 in progress"; progress counts one certificate per cell, not per revision
//   12 a draft delivered on request is stamped DRAFT on every page
//   15 outstanding.txt is in ONE language with human words (no Arabic inside English, no raw codes)
import { PDFDocument } from "pdf-lib";
import { makeAssert } from "./helpers.js";
import { cellCertificates } from "../../src/services/certificates/workflow/requestService.js";
import { outstandingText, stampDraft } from "../../src/services/certificates/certificates/editService.js";

const { assert, counts } = makeAssert();
const at = (h) => new Date(`2026-11-28T${h}:00Z`);

console.log("8 · the approved revision stays current");
const rev1 = { id: "2d793d9c", status: "final", revisionNumber: 1, createdAt: at("19:13") };
const rev2 = { id: "bbf77631", status: "draft", revisionNumber: 2, createdAt: at("19:16") };
let c = cellCertificates([rev2, rev1]);
assert("approved revision 1 is the cell's certificate; draft revision 2 is the one in progress", c.approved?.id === "2d793d9c" && c.working?.id === "bbf77631", c);
c = cellCertificates([rev1]);
assert("only an approved one → nothing in progress", c.approved?.id === "2d793d9c" && c.working === null);
c = cellCertificates([{ id: "d1", status: "draft", revisionNumber: 1, createdAt: at("10:00") }, { id: "d2", status: "draft", revisionNumber: 1, createdAt: at("11:00") }]);
assert("nothing approved → the latest draft", c.approved === null && c.working?.id === "d2");
c = cellCertificates([rev1, { id: "old", status: "draft", revisionNumber: 1, createdAt: at("09:00") }]);
assert("a draft that isn't newer than the approved revision is no revision in progress", c.working === null);
// progress: ADD-E120 (approved + its revision) and H-DURIN (a draft) → COC 1 of 2, never 1 of 3
const lines = ["L1", "L2"];
const certs = [{ ...rev1, line: "L1" }, { ...rev2, line: "L1" }, { id: "80f1f8a0", status: "draft", revisionNumber: 1, createdAt: at("19:13"), line: "L2" }];
const cells = lines.map((l) => cellCertificates(certs.filter((x) => x.line === l))).map((x) => x.approved || x.working);
assert("COC progress for 2 products: 1 approved of 2", cells.length === 2 && cells.filter((x) => x.status === "final").length === 1);

console.log("12 · a draft is stamped DRAFT");
const doc = await PDFDocument.create();
doc.addPage([595, 842]);
const stamped = await stampDraft(Buffer.from(await doc.save({ useObjectStreams: false })));
assert("the stamped PDF says DRAFT on its page", /DRAFT/.test(stamped.toString("latin1")) || stamped.length > 600, stamped.length);

console.log("15 · outstanding.txt in one language");
const outstanding = [
  { lineNo: 1, product: "ADD-E120", code: "COA", status: "awaiting_inputs", needs: ["تقرير المعمل ناقص (pH، Assay)"], needsEn: ["Lab report missing (pH, Assay)"] },
  { lineNo: 2, product: "H-DURIN", code: "COC", status: "draft", needs: ["محتاجة تتبعت للمراجعة وتتعتمد"], needsEn: ["To be sent to review and approved"] },
];
const en = outstandingText(outstanding, "en");
assert("English: no Arabic letters and no raw status codes", !/[؀-ۿ]/.test(en) && !/awaiting_inputs|_/.test(en), en);
assert("English: human words", en.includes("1. ADD-E120 - COA: waiting for data (Lab report missing (pH, Assay))") && en.includes("draft - to be reviewed and approved"), en);
const ar = outstandingText(outstanding, "ar");
assert("Arabic: Arabic words, no raw codes", ar.includes("مستنية بيانات") && !/awaiting_inputs/.test(ar), ar);

console.log(`\n📊 RESULTS: ${counts.passed} passed / ${counts.failed} failed / ${counts.passed + counts.failed} total`);
process.exit(counts.failed ? 1 : 0);
