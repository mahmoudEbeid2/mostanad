// 28 Nov prod test (ADDVET), item 5 — pure: a multi-product certificate's product list (HC / FSC "attached
// list") is filled from the request's lines on every path, and an empty list or an empty required cell in a
// row is flagged missing (never empty without a flag), even when the design marked the table optional.
// (Prod check: the 10-product HCs of 27 Nov — 62995164, 6665e2b7, 6c466f7e — hold 10 rows and print them.)
import { makeAssert } from "./helpers.js";
import { resolveGroup } from "../../src/services/certificates/generation/valueResolver.js";
import { countBlocking } from "../../src/services/certificates/generation/batchService.js";

const { assert, counts } = makeAssert();
const group = { key: "products", source: { kind: "invoice_lines" }, required: false };
const cells = [
  { key: "row_product_name", required: true, source: { kind: "row", path: "product.name" } },
  { key: "row_cell_4", required: false, source: { kind: "row", path: "product.packaging" } },
];
const lines = ["ADDMECTIN 1%", "SULFAPRIM", "OLIGOVET", "ADDOXY 200-LA", "ADD-E120", "AMINOVITA", "H-DURIN", "H-RESPI", "CURCUMARIN", "ADDHEPA"].map((name, i) => ({ lineNo: i + 1, product: { name, packaging: i < 4 ? "100mL" : "1L" } }));
const ten = resolveGroup(group, cells, { lines });
assert("10 request lines → 10 rows, names and packs filled, no flag", ten.rows.length === 10 && ten.rows[9].row_product_name === "ADDHEPA" && ten.rows[0].row_cell_4 === "100mL" && !ten.flags.length, ten);
const none = resolveGroup(group, cells, { lines: [] });
assert("no lines → the list is flagged missing, even on a table marked optional", none.rows.length === 0 && none.flags.includes("missing"), none);
assert("…and it counts as a blocking place", countBlocking({ products: { kind: "group", flags: none.flags } }) === 1);
const noName = resolveGroup(group, cells, { lines: [{ product: { name: "", packaging: "1L" } }] });
assert("a row whose required cell (the product name) is empty → missing", noName.flags.includes("missing"), noName);
const noPack = resolveGroup(group, cells, { lines: [{ product: { name: "OLIGOVET", packaging: "" } }] });
assert("an optional cell left empty flags nothing", !noPack.flags.includes("missing"), noPack);
const manual = resolveGroup({ key: "notes", source: { kind: "manual" } }, cells, {});
assert("a manual table (typed by a person) isn't flagged by the resolver", !manual.flags.includes("missing"));

console.log(`\n📊 RESULTS: ${counts.passed} passed / ${counts.failed} failed / ${counts.passed + counts.failed} total`);
process.exit(counts.failed ? 1 : 0);
