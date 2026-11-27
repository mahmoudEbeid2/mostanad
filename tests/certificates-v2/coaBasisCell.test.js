// 27 Nov (owner), the COA "Analysis" cell: "Constituents Each 1 L contains" crossed into Specifications.
//   1 the COA keeps the design's label and prints the basis in the source's short form, "(per Litre)" /
//     "(per mL)", from the basis unit; a COC keeps the whole line (pure)
//   2 text never crosses a cell border: a value too long for its cell is shrunk, then wrapped inside it;
//     the acceptance's check (cellCrossings) finds a value that crosses one. The real path: a PDF with a
//     ruled table → pdf2htmlEX → prepare → the renderer. Needs the cert-renderer and pdf2htmlEX.
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { makeAssert } from "./helpers.js";
import { basisShortForm } from "../../src/services/certificates/generation/basisShortForm.js";
import { resolveWithNeed } from "../../src/services/certificates/generation/batchService.js";
import * as pdf2htmlex from "../../src/services/certificates/conversion/pdf2htmlexClient.js";
import * as renderer from "../../src/services/certificates/engine/rendererClient.js";
import { sanitizeTemplateHtml } from "../../src/services/certificates/sanitize/htmlSanitizer.js";
import { runPrepare, renderFilled, fillDef } from "../../src/services/certificates/templates/prepareEngine.js";

const { assert, counts } = makeAssert();

console.log("1 · the basis in the source's short form");
assert("Each 1 L contains: → (per Litre)", basisShortForm("Each 1 L contains:") === "(per Litre)");
assert("Each 1 Litre contains → (per Litre)", basisShortForm("Each 1 Litre contains") === "(per Litre)");
assert("Each 1 mL contains / Contains per ml → (per mL)", basisShortForm("Each 1 mL contains") === "(per mL)" && basisShortForm("Contains per ml:") === "(per mL)");
assert("Each 100 mL contains → (per 100 mL)", basisShortForm("Each 100 mL contains") === "(per 100 mL)");
assert("Each 1 gm / 1 kg → (per gm) / (per kg)", basisShortForm("Each 1 gm contains") === "(per gm)" && basisShortForm("Each 1 Kg contains") === "(per kg)");
assert("a design place without brackets gets none", basisShortForm("Each 1 L contains", "per gm") === "per Litre");
assert("a basis whose unit isn't read stays as it is", basisShortForm("Each tablet contains") === "Each tablet contains");
const basis = { key: "composition_basis", label: "Composition basis", sampleValue: "(per gm)", role: "composition_basis", required: false, source: { kind: "product", path: "compositionBasis" } };
const product = { compositionBasis: "Each 1 L contains", activeIngredients: [{ name: "Sorbitol" }] };
assert("COA: the basis place prints (per Litre)", resolveWithNeed(basis, { product, typeCode: "COA" }, null).value === "(per Litre)");
assert("COC: the whole line stays", resolveWithNeed(basis, { product, typeCode: "COC" }, null).value === "Each 1 L contains");
assert("COA: a person's answer is shortened the same way", resolveWithNeed(basis, { product: {}, typeCode: "COA" }, { id: "n", value: "Each 1 mL contains", status: "provided" }).value === "(per mL)");

console.log("2 · text stays inside its cell");
const textOf = (html) => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
try {
  // a two-column ruled table: «Constituents (per gm)» | «Specifications», a tall first row
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 300]);
  const line = (x1, y1, x2, y2) => page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 1, color: rgb(0, 0, 0) });
  for (const x of [30, 160, 370]) line(x, 270, x, 150);
  for (const y of [270, 200, 150]) line(30, y, 370, y);
  page.drawText("Constituents (per gm)", { x: 36, y: 255, size: 11, font });
  page.drawText("Specifications", { x: 166, y: 255, size: 11, font });
  page.drawText("Sorbitol", { x: 36, y: 185, size: 11, font });
  page.drawText("400,000 mg", { x: 166, y: 185, size: 11, font });
  const html = sanitizeTemplateHtml((await pdf2htmlex.convert(Buffer.from(await doc.save()))).html);
  const { lines } = await renderer.analyse(html);
  const head = lines.find((l) => /Constituents \(per gm\)/.test(l.text));
  assert("the design's «Constituents (per gm)» line is read", !!head, lines.map((l) => l.text));
  const start = head.text.indexOf("(per gm)");
  const field = { ...basis, lineId: head.id, page: 1, charStart: start, charEnd: start + "(per gm)".length };
  const prep = await runPrepare(html, [field]);
  const def = fillDef({ ...field, ...prep.geometry.composition_basis });

  const short = await renderFilled(prep.preparedHtml, [def], { composition_basis: "(per Litre)" });
  assert("«Constituents (per Litre)» printed at the design's size", /Constituents \(per Litre\)/.test(textOf(short.html)) && !short.flags.composition_basis?.length, short.flags);
  assert("the check finds nothing crossing", (await renderer.cellCrossings(short.html)).length === 0);

  const longer = await renderFilled(prep.preparedHtml, [def], { composition_basis: "Each 1 L contains" });
  const lf = longer.flags.composition_basis || [];
  assert("«Each 1 L contains» is fitted inside the cell (shrunk or wrapped), never overflowing", (lf.includes("shrunk") || lf.includes("wrapped")) && !lf.includes("overflow"), lf);
  assert("…and crosses no border", (await renderer.cellCrossings(longer.html)).length === 0, await renderer.cellCrossings(longer.html));

  const long = await renderFilled(prep.preparedHtml, [def], { composition_basis: "(per Litre of finished solution)" });
  const wf = long.flags.composition_basis || [];
  assert("a longer text wraps inside the cell", wf.includes("wrapped") && !wf.includes("overflow"), wf);
  assert("…and crosses no border", (await renderer.cellCrossings(long.html)).length === 0, await renderer.cellCrossings(long.html));

  // forced narrower, the wrapped text runs past the row's bottom rule: the check sees that border too
  const squeezed = long.html.replace(/(data-field="composition_basis"[^>]*style="[^"]*?)width:\s*[\d.]+px/, "$1width: 30px");
  const below = await renderer.cellCrossings(squeezed);
  assert("the check reports a wrapped value running past the row's rule", squeezed !== long.html && below.some((c) => c.why.some((w) => /^border at y=/.test(w))), below);

  const tooLong = await renderFilled(prep.preparedHtml, [def], { composition_basis: "(per Litre of the finished oral solution as supplied to the customer in its bottle)" });
  assert("a text with no room in its cell is `overflow` (blocking), never wrapped past the row's rule", (tooLong.flags.composition_basis || []).includes("overflow"), tooLong.flags);

  // the acceptance's check on a render that does cross (the 27 Nov certificate: the long line forced in)
  const forced = short.html.replace("(per Litre)", "Each 1 L contains and more words");
  const crossed = await renderer.cellCrossings(forced);
  assert("the check reports a value crossing into Specifications", crossed.some((c) => c.key === "composition_basis" && c.why.some((w) => /^border|^text/.test(w))), crossed);
} catch (err) {
  assert(`no crash: ${err.message}`, false, err.stack);
}
console.log(`\n📊 RESULTS: ${counts.passed} passed / ${counts.failed} failed / ${counts.passed + counts.failed} total`);
process.exit(counts.failed ? 1 : 0);
