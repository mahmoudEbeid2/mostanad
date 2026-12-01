// One-off, idempotent (retest 1 Dec: «اوليجوفيت», «كركمارين» found nothing). The Arabic names the system already
// holds for a product become its confirmed names (aliases), editable on the product page:
//   1. a generated label's Arabic product name (labelData.productName.translations.ar) of that product;
//   2. an invoice line written in Arabic that a person matched to the product (matchMethod "user").
// A name already confirmed for ANOTHER product is left alone and listed.
//   node scripts/seedArabicAliases.mjs                    dry run: lists what would be added
//   node scripts/seedArabicAliases.mjs --apply            writes them (origin seeded_label / seeded_invoice)
//   node scripts/seedArabicAliases.mjs --company <id>     one company only
import { prisma } from "../src/lib/prisma.js";
import { normalizeName } from "../src/services/certificates/matching/productMatcher.js";
import { splitNamePack } from "../src/services/certificates/matching/packNormalizer.js";

const APPLY = process.argv.includes("--apply");
const at = process.argv.indexOf("--company");
const companyId = at > 0 ? process.argv[at + 1] : null;
const ARABIC = /[؀-ۿ]/;
const scope = companyId ? { companyId } : {};

const found = new Map(); // `${companyId}|${aliasNorm}` → { companyId, productId, name, origin }
const add = (cId, productId, raw, origin) => {
  const name = splitNamePack(String(raw || "").trim()).name;
  if (!ARABIC.test(name)) return;
  const aliasNorm = normalizeName(name);
  if (aliasNorm.length < 2 || aliasNorm.length > 200) return;
  const k = `${cId}|${aliasNorm}`;
  if (!found.has(k)) found.set(k, { companyId: cId, productId, name: aliasNorm, origin });
};

for (const l of await prisma.generatedLabel.findMany({ where: { ...scope, productId: { not: null } }, select: { companyId: true, productId: true, labelData: true } })) {
  add(l.companyId, l.productId, l.labelData?.productName?.translations?.ar, "seeded_label");
}
for (const i of await prisma.invoiceItem.findMany({ where: { productId: { not: null }, matchMethod: "user", invoice: { ...scope, origin: { not: "direct" } } }, select: { productId: true, data: true, invoice: { select: { companyId: true } } } })) {
  add(i.invoice.companyId, i.productId, i.data?.name, "seeded_invoice");
}

let added = 0;
let skipped = 0;
for (const a of found.values()) {
  const existing = await prisma.productAlias.findUnique({ where: { companyId_aliasNorm: { companyId: a.companyId, aliasNorm: a.name } }, select: { productId: true, confirmedAt: true } });
  if (existing?.confirmedAt && existing.productId === a.productId) continue;
  if (existing?.confirmedAt) {
    skipped++;
    console.log(`skip «${a.name}»: already a name of another product (${existing.productId})`);
    continue;
  }
  added++;
  console.log(`${a.companyId.slice(0, 8)} «${a.name}» → product ${a.productId} (${a.origin})`);
  if (APPLY) {
    await prisma.productAlias.upsert({
      where: { companyId_aliasNorm: { companyId: a.companyId, aliasNorm: a.name } },
      create: { companyId: a.companyId, aliasNorm: a.name, productId: a.productId, origin: a.origin, confirmedAt: new Date() },
      update: { productId: a.productId, origin: a.origin, confirmedAt: new Date() },
    });
  }
}
console.log(`${found.size} Arabic names found, ${added} ${APPLY ? "added" : "would be added (dry run — --apply writes)"}, ${skipped} left (another product's name)`);
await prisma.$disconnect();
