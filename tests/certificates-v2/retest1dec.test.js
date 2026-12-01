// 1 Dec production retest of the certificates flow (ADDVET) — what was still broken:
//   A  the one-line values sent from a certificate's page: parsed by label, dates as typed
//   B  a pack named in one spelling decides it; two products asked together are no choice; the customer named in passing
//   C  paste / search: «hrespi» is "without dash" (not "exact"), Arabic spellings, the paste uses the same search
//   E  an oral product's injectable-only SPECIFICATION is N/A too; the shipment's lot size names its unit
// Pure parts need nothing; the search parts need the local database (no API).
import { makeAssert, finish, createCompany, cleanupCompany, prisma } from "./helpers.js";
import { parseBatchLine, testAliases } from "../../src/services/certificates/generation/batchAnswer.js";
import { customerIn } from "../../src/services/assistant/customerLine.js";
import { severalExact } from "../../src/services/assistant/productSearch.js";
import { skeleton, matchProductIds } from "../../src/services/products/productSearchService.js";
import { notApplicable, isSpecField } from "../../src/services/certificates/labResults/applicability.js";
import { shipmentTsv } from "../../src/services/certificates/workflow/designerService.js";
import { previewLines } from "../../src/services/certificates/workflow/requestService.js";
import { listAliases, deleteAlias, confirmAlias } from "../../src/services/certificates/matching/productAliases.js";

const { assert, counts } = makeAssert();

console.log("A · the one-line values");
const line = "batch TEST-B2, size 500 L, mfg 10/2026, exp 10/2028, appearance complies, identification positive, pH 7.0, assay 101%";
const [a] = parseBatchLine(line, { products: ["ADD-E120"], tests: ["Appearance / colour", "Identification", "pH", "Assay (Vit E)"] });
assert("batch, size, mfg, exp read by their labels, as typed", a?.batchNo === "TEST-B2" && a.batchSize === "500 L" && a.productionDate === "10/2026" && a.expiryDate === "10/2028", a);
assert("the 4 results by a short form of the test's name", a?.results.appearancecolour === "complies" && a.results.identification === "positive" && a.results.ph === "7.0" && a.results.assayvite === "101%", a?.results);
assert("test aliases: «Appearance / colour» → Appearance, colour; «Assay (Vit E)» → Assay", testAliases("Appearance / colour").includes("Appearance") && testAliases("Assay (Vit E)").includes("Assay"));
assert("a result word stops at its own value («pH 7.0,» never «7.0, assay»)", parseBatchLine("pH 7.0, assay 101%", { tests: ["pH", "Assay"] })[0]?.results.ph === "7.0");

console.log("B · chat");
assert("«… العميل TEST Buyer في عمان» → TEST Buyer", customerIn("اعمل شهادات ADD-E120 1L و OLIGOVET 100mL، العميل TEST Buyer في عمان") === "TEST Buyer");
assert("«customer ACME Ltd in Oman» → ACME Ltd", customerIn("customer ACME Ltd in Oman") === "ACME Ltd");
assert("no customer named → null", customerIn("ADD-E120 1L و OLIGOVET 100mL") === null);
const r = (name, strongFor) => ({ name, via: ["exact_name"], strongFor });
assert("two products searched together are no choice", severalExact([r("ADD-E120", ["ADD-E120 1L"]), r("OLIGOVET", ["OLIGOVET 100mL"])]) === false);
assert("one spelling with two exact matches is a choice", severalExact([r("OLIGOVET", ["OLIGOVET"]), r("OLIGOVET", ["OLIGOVET"])]) === true);

console.log("C · Arabic spelling");
assert("«اوليجوفيت» and OLIGOVET share their consonants", skeleton("اوليجوفيت") === skeleton("OLIGOVET"));
assert("«كركمارين» and CURCUMARIN share their consonants", skeleton("كركمارين") === skeleton("CURCUMARIN"));
assert("digits stay (ADD-E120 ≠ ADD-E100)", skeleton("ADD-E120") !== skeleton("ADD-E100"));

console.log("E · COA and shipment");
const oral = { name: "ADD-E120", physicalForm: "Liquid", productType: "Feed supplement", routeOfAdmin: "Oral, in drinking water" };
const spec = { key: "spec_sterility", label: "Sterility specification" };
assert("a specification place is told from its result", isSpecField(spec) && !isSpecField({ key: "result_sterility", label: "Sterility result", isLabResult: true }));
assert("oral: Sterility specification → N/A", notApplicable(spec, oral)?.value === "N/A");
assert("oral: Pyrogen specification → N/A", notApplicable({ key: "spec_pyrogen", label: "Pyrogen specification" }, oral)?.value === "N/A");
assert("oral: the pH specification is untouched", notApplicable({ key: "spec_ph", label: "pH specification" }, oral) === null);
assert("an injectable keeps its Sterility specification", notApplicable(spec, { name: "X", dosageForm: "Injectable solution", routeOfAdmin: "I.M." }) === null);
const tab = (rows) => rows.map((x) => x.join("\t")).join("\n");
assert("lot size: the unit in the header when the lines share it", shipmentTsv([{ description: "H-RESPI", packing: "5 L", lot: "B1", lotNumber: "500", lotUnit: "L", lotSize: "500 L" }], tab).startsWith("Description\tPacking size\tLot\tLot size (L)\nH-RESPI\t5 L\tB1\t500"));

console.log("C · search and paste (database)");
const co = await createCompany("rt1dec");
try {
  const mk = (name, packaging) => prisma.product.create({ data: { companyId: co.id, name, packaging } });
  const h1 = await mk("H-RESPI", "1 L");
  const h5 = await mk("H-RESPI", "5 L");
  const o100 = await mk("OLIGOVET", "100 mL");
  await mk("OLIGOVET", "1 L");
  const c = await mk("CURCUMARIN", "1 L");
  const hits = await matchProductIds(co.id, "hrespi");
  assert("«hrespi» → H-RESPI, «without dash» (not «exact»)", hits.get(h1.id)?.reason === "nopunct" && hits.get(h5.id)?.reason === "nopunct", [...hits.values()]);
  const exact = await matchProductIds(co.id, "H-RESPI");
  assert("«H-RESPI» → exact", exact.get(h1.id)?.reason === "exact");
  const ar = await matchProductIds(co.id, "اوليجوفيت");
  assert("«اوليجوفيت» → OLIGOVET by its Arabic spelling", ar.get(o100.id)?.reason === "translit", [...ar.entries()]);
  const ar2 = await matchProductIds(co.id, "كركمارين");
  assert("«كركمارين» → CURCUMARIN", ar2.get(c.id)?.reason === "translit");
  const { lines } = await previewLines({ companyId: co.id, text: "hrespi 5L\nOLIGOVET 100ml\nhrespi" });
  assert("paste «hrespi 5L» → H-RESPI 5 L", lines[0].status === "matched" && lines[0].productId === h5.id, lines[0]);
  assert("paste «OLIGOVET 100ml» → the 100 mL pack", lines[1].status === "matched" && lines[1].productId === o100.id, lines[1]);
  assert("paste «hrespi» (no pack) → which pack, one button per pack", lines[2].status === "ambiguous" && lines[2].candidates.length === 2, lines[2]);
  // the product's other names: listed and removed
  await confirmAlias({ companyId: co.id, name: "اتش ريسبي", productId: h1.id });
  const names = await listAliases({ companyId: co.id, productId: h1.id });
  assert("a product's names are listed", names?.length === 1 && names[0].name === "اتش ريسبي", names);
  const viaAlias = await matchProductIds(co.id, "اتش ريسبي");
  assert("…and found by", viaAlias.get(h1.id)?.reason === "alias");
  assert("…and removed", (await deleteAlias({ companyId: co.id, productId: h1.id, aliasId: names[0].id })) && !(await listAliases({ companyId: co.id, productId: h1.id })).length);
  assert("another company's product has no names here", (await listAliases({ companyId: co.id, productId: "00000000-0000-0000-0000-000000000000" })) === null);
} finally {
  await finish(counts, () => cleanupCompany(co.id));
}
