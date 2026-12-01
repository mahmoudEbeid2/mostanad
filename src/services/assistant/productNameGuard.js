import { prisma } from "../../lib/prisma.js";
import { matchProductIds } from "../products/productSearchService.js";

// QA 1 Dec: "ضيف ADDHEPA" in All companies searched companies only ("0 of 0") and offered ADDHEPA as a NEW
// company — it is an ADDVET product. A name that is an existing product (any company; its name with or without
// punctuation, or a confirmed alias; case-insensitive) is never offered as a company.

const SAME_NAME = ["exact", "nopunct", "alias"];

/** The products this name is, in every company → [{ productId, name, pack, companyId, company }] (empty: none) */
export async function productsNamed(name) {
  const q = String(name || "").trim();
  if (q.length < 2) return [];
  const hits = await matchProductIds(null, q);
  const ids = [...hits].filter(([, h]) => SAME_NAME.includes(h.reason)).map(([id]) => id);
  if (!ids.length) return [];
  const rows = await prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, packaging: true, company: { select: { id: true, name: true } } }, orderBy: { name: "asc" }, take: 20 });
  return rows.map((p) => ({ productId: p.id, name: p.name, pack: p.packaging || null, companyId: p.company.id, company: p.company.name, ref: { type: "product", id: p.id, name: p.name } }));
}

/** What the model is told when the name is a product, not a company */
export function productNotCompanyNote(name, products) {
  const where = [...new Set(products.map((p) => p.company))].join(", ");
  const packs = products.map((p) => [p.name, p.pack].filter(Boolean).join(" · ")).join(", ");
  return `"${name}" is not a company: it is a product of ${where} (${packs}). Say so, and ask what the user wants to do with it: show it, add a pack, or make certificates for it. Never offer to add it as a company.`;
}
