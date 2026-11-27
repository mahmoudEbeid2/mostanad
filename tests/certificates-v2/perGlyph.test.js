// 28 Nov: a design laid out glyph by glyph (Illustrator's pair kerning, written by pdf2htmlEX as empty spacer
// spans between letters) is detected at preparation and every value written there gets the same pair offsets.
// Needs the cert-renderer (npm run dev:test).
import { makeAssert } from "./helpers.js";
import { runPrepare, renderFilled, fillDef } from "../../src/services/certificates/templates/prepareEngine.js";

const { assert, counts } = makeAssert();

// one line, its first word kerned between L and Y (and A and V) like the FSC's "L_YSINE", "FSCA_VIV"
const design = `<!DOCTYPE html><html><head><style>
  body{margin:0} .pf{position:relative;width:600px;height:120px;background:#fff;overflow:hidden}
  .t{position:absolute;white-space:pre;font-family:Arial,sans-serif;font-size:24px;line-height:1;color:#222}
  ._{display:inline-block;color:transparent} ._2{margin-left:-3.5px}
</style></head><body>
<div class="pf" data-page="1">
  <div class="t" data-line="p1-l1" style="left:20px;top:20px">Item: L<span class="_ _2"></span>YSINE FSCA<span class="_ _2"></span>VIV</div>
  <div class="t" data-line="p1-l2" style="left:20px;top:70px">Plain: MUCOTHOL</div>
</div></body></html>`;

const fields = [
  { key: "item", page: 1, lineId: "p1-l1", charStart: 6, charEnd: 20, sampleValue: "LYSINE FSCAVIV", align: "left" },
  { key: "plain", page: 1, lineId: "p1-l2", charStart: 7, charEnd: 15, sampleValue: "MUCOTHOL", align: "left" },
];

const r = await runPrepare(design, fields);
console.log("1 · preparation");
assert("the gate passes (round trip of the kerned sample, pixel diff ≤ 0.05 %)", r.report.passed === true, { pixel: r.report.pixelDiffPct, failing: r.report.checks.filter((c) => !c.passed) });
assert("the kerned place is detected, with its pairs", JSON.stringify([...(r.report.fields.item.perGlyph || [])].sort()) === JSON.stringify(["AV", "LY"]), r.report.fields.item.perGlyph);
assert("a plain place is not", r.report.fields.plain.perGlyph === null && !r.report.perGlyph.includes("plain"), r.report.perGlyph);
assert("the prepared file carries the pairs on the place, nothing temporary", /data-kerns="[^"]*LY/.test(r.preparedHtml) && !/data-kern-seen/.test(r.preparedHtml));

console.log("2 · a new value");
const defs = fields.map((f) => fillDef({ ...f, ...r.geometry[f.key] }));
const out = await renderFilled(r.preparedHtml, defs, { item: "OLYMPIA AVL", plain: "LYNX" });
const itemSpan = out.html.match(/<span[^>]*data-field="item"[^>]*>([\s\S]*?)<\/span><\/div>/)?.[1] || "";
assert("a pair the design kerned gets its offset in a new value (OLYMPIA: LY, AVL: AV)", (itemSpan.match(/data-kern/g) || []).length === 2, itemSpan);
assert("…the value's text is unchanged", itemSpan.replace(/<[^>]+>/g, "") === "OLYMPIA AVL");
const plainSpan = out.html.match(/<span[^>]*data-field="plain"[^>]*>([\s\S]*?)<\/span>/)?.[1] || "";
assert("a place the design didn't kern never gets an offset", !/data-kern/.test(plainSpan), plainSpan);

console.log(`\n📊 RESULTS: ${counts.passed} passed / ${counts.failed} failed / ${counts.passed + counts.failed} total`);
process.exit(counts.failed ? 1 : 0);
