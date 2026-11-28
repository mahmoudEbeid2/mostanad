// 28 Nov prod test, item 4: every stored COA of a company read again by its table's COLUMNS (code only, no
// AI) — each product's Appearance and test specifications as the specification column prints them. Lists
// what differs from the product; --apply writes a product value only when it was filled automatically
// (harvest / intake) or holds a result word, never one a person typed.
//   node scripts/rereadCoaTables.mjs --company <id>            dry run: product | field | now → read
//   node scripts/rereadCoaTables.mjs --company <id> --apply
import { prisma } from "../src/lib/prisma.js";
import * as fileStore from "../src/services/certificates/storage/fileStore.js";
import { readPdfLayout } from "../src/services/catalogues/pdfLayout.js";
import { coaColumns, unlabelledTest, RESULT_ONLY } from "../src/services/harvest/coaColumns.js";
import { cleanSpec } from "../src/services/harvest/productForm.js";

const APPLY = process.argv.includes("--apply");
const at = process.argv.indexOf("--company");
const companyId = at > 0 ? process.argv[at + 1] : null;
if (!companyId) throw new Error("--company <id> is required");
const RESULT_WORD = /\b(?:conforms?|complies|comply|passe[sd]?)\b/i;
const automatic = (prov) => !prov || ["harvest", "intake", "catalogue", "import"].includes(prov.source) || ["C", "D"].includes(prov.tier);

// the stored COA files of the company, and which product each page is
const facts = await prisma.harvestedFact.findMany({ where: { companyId, certCode: "COA", fileId: { not: null } }, select: { fileId: true, fileName: true, page: true, productId: true, productName: true, pack: true } });
const files = new Map();
for (const f of facts) {
  const pages = files.get(f.fileId) || { name: f.fileName, pages: new Map() };
  if (f.page && (f.productId || f.productName) && !pages.pages.has(f.page)) pages.pages.set(f.page, { productId: f.productId, productName: f.productName, pack: f.pack });
  files.set(f.fileId, pages);
}
const products = await prisma.product.findMany({ where: { companyId }, select: { id: true, name: true, packaging: true, appearance: true, specifications: true, fieldProvenance: true } });
const byName = (name, pack) => products.filter((p) => p.name.toUpperCase().replace(/\s+/g, "") === String(name || "").toUpperCase().replace(/\s+/g, "") || p.name.toUpperCase().startsWith(String(name || "").toUpperCase() + " "));
const changes = [];
for (const [fileId, file] of files) {
  let layout;
  try {
    layout = (await readPdfLayout((await fileStore.readFile(fileId)).buffer)).pages;
  } catch (err) {
    console.log(`${file.name}: not read (${err.message})`);
    continue;
  }
  for (const page of layout) {
    const who = file.pages.get(page.n);
    const rows = coaColumns(page);
    if (!who || !rows) continue;
    // every pack of the product the page names (OLIGOVET 100mL and OLIGOVET 1 L share one COA page)
    const targets = who.productId ? products.filter((p) => p.id === who.productId || byName(who.productName).some((x) => x.id === p.id)) : byName(who.productName);
    for (const r of rows.filter((x) => x.kind === "test")) {
      const test = (r.test || unlabelledTest(r.spec) || "").trim();
      const spec = cleanSpec(r.spec);
      if (!test || !spec || RESULT_ONLY.test(spec)) continue;
      for (const p of targets) {
        const now = p.specifications?.values?.[test] ?? null;
        if (now !== spec) changes.push({ p, field: `specifications.${test}`, now, read: spec, file: file.name, page: page.n, may: !now || RESULT_WORD.test(now) || automatic(p.fieldProvenance?.[`specifications.values.${test}`]) });
        if (/^Appearance$/i.test(test) && p.appearance !== spec) changes.push({ p, field: "appearance", now: p.appearance, read: spec, file: file.name, page: page.n, may: !p.appearance || RESULT_WORD.test(p.appearance) || automatic(p.fieldProvenance?.appearance) });
      }
    }
  }
}
const seen = new Set();
for (const c of changes) {
  const k = `${c.p.id}|${c.field}`;
  if (seen.has(k)) continue;
  seen.add(k);
  console.log(`${c.p.name} ${c.p.packaging || ""} | ${c.field} | ${JSON.stringify(c.now)} → ${JSON.stringify(c.read)} | ${c.file} p.${c.page}${c.may ? "" : " | kept (a person's value)"}`);
  if (!APPLY || !c.may) continue;
  const fresh = await prisma.product.findUnique({ where: { id: c.p.id }, select: { specifications: true, fieldProvenance: true } });
  const prov = { tier: "C", source: "harvest", file: c.file, page: c.page, reread: "coa_columns", at: new Date().toISOString() };
  if (c.field === "appearance") await prisma.product.update({ where: { id: c.p.id }, data: { appearance: c.read, fieldProvenance: { ...(fresh.fieldProvenance || {}), appearance: prov } } });
  else {
    const test = c.field.slice("specifications.".length);
    await prisma.product.update({ where: { id: c.p.id }, data: { specifications: { type: fresh.specifications?.type || "string", values: { ...(fresh.specifications?.values || {}), [test]: c.read } }, fieldProvenance: { ...(fresh.fieldProvenance || {}), [`specifications.values.${test}`]: prov } } });
  }
}
console.log(`${files.size} COA files, ${seen.size} product values differ${APPLY ? " — the automatic ones written" : " (dry run — --apply writes the automatic ones)"}`);
await prisma.$disconnect();
