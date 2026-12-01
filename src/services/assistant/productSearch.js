import { prisma } from "../../lib/prisma.js";
import { searchCatalogues } from "../catalogues/searchService.js";
import { matchProductIds, keyOf } from "../products/productSearchService.js";
import { splitNamePack, packKey, samePack } from "../certificates/matching/packNormalizer.js";

// Product search for the assistant (C1). Since 30 Nov its name layers are the New request page's
// (products/productSearchService.js — one implementation), then the catalogue text:
//   1. exact product code / name, punctuation-insensitive   score 1.00
//   2. a confirmed alias (Arabic included)                  score 0.95
//   3. name prefix / contains                               score ≤ 0.90
//   4. similar spelling (pg_trgm)                           score ≤ 0.85
//   5. ingredients ("vit e selenium")                       score 0.50
//   6. catalogue full text (catalogue blocks linked
//      to a product)                                        score ≤ 0.60
// Several spellings (Arabic, English, close spellings) are searched together and
// merged per product, keeping the best score. Always scoped: one company, or —
// for a system user with "All companies" only — every company, with the company
// named on each result. The plain products list (ILIKE) is not touched.

const TOP = 20; // Phase 7: "vita" found 5 of 12 — every match, a page at a time
const companyWhere = (companyId) => (companyId ? { companyId } : {});

/**
 * → { verdict: "exact"|"close"|"none", several?: true, results: [{ productId, name, productCode, brand, company?, score, via[], matchedQuery, snippet? }], notes[] }
 */
export async function searchProductsForAssistant({ companyId = null, queries = [], limit = TOP, page = 1 }) {
  const terms = [...new Set(queries.map((q) => String(q || "").trim()).filter((q) => q.length >= 2))].slice(0, 6);
  const notes = [];
  if (!terms.length) return { verdict: "none", results: [], notes: ["Give at least one name or code of 2+ characters."] };
  const hits = new Map(); // productId → { score, via:Set, matchedQuery, snippet }
  const add = (productId, score, via, q, extra = {}) => {
    if (!productId) return;
    const h = hits.get(productId) || { score: 0, via: new Set(), matchedQuery: q, strong: new Set() };
    h.via.add(via);
    if (STRONG.includes(via)) h.strong.add(q);
    if (score > h.score) Object.assign(h, { score, matchedQuery: q, ...extra });
    hits.set(productId, h);
  };

  for (const q of terms) {
    // "OLIGOVET 1L": the name AND the pack of one product is an exact match of that pack only (28 Nov prod test —
    // the same rule as the Requests page); the product's other packs stay close
    const split = splitNamePack(q);
    if (split.pack && split.name) {
      const named = await prisma.product.findMany({ where: { ...companyWhere(companyId), name: { startsWith: split.name, mode: "insensitive" } }, select: { id: true, name: true, packaging: true }, take: 50 });
      for (const p of named) {
        if (keyOf(splitNamePack(p.name).name) !== keyOf(split.name)) continue;
        if (samePack(p.packaging || splitNamePack(p.name).pack, split.pack)) add(p.id, 1, "name_pack", q);
        else add(p.id, 0.7, "other_pack", q);
      }
    }
    // the name layers are the New request page's search (one implementation, 30 Nov): exact code / name
    // (punctuation-insensitive), confirmed aliases (Arabic too), name prefix / contains, similar spelling, ingredients
    const found = await matchProductIds(companyId, q);
    for (const [id, h] of found) {
      if (h.reason === "exact" || h.reason === "nopunct") add(id, 1, "exact_name", q);
      else if (h.reason === "translit") add(id, Math.round(0.88 * h.score * 1000) / 1000, "arabic_spelling", q);
      else if (h.reason === "alias") add(id, 0.95, "alias", q);
      else if (h.reason === "name") add(id, Math.round(Math.min(0.9, h.score) * 1000) / 1000, "name_words", q);
      else if (h.reason === "similar") add(id, Math.round(0.85 * h.score * 1000) / 1000, "name", q);
      else if (h.reason === "ingredient") add(id, 0.5, "ingredient", q);
    }

    if (companyId) {
      try {
        const { results } = await searchCatalogues(companyId, q, { limit: 10 });
        for (const b of results) if (b.productId) add(b.productId, b.match === "phrase" ? 0.6 : b.match === "words" ? 0.5 : 0.4, "catalogue", q, { snippet: b.snippet ? b.snippet.slice(0, 200) : null, cataloguePage: b.page });
      } catch (err) {
        if (err.code !== "QUERY_REQUIRED") throw err;
      }
    }
  }
  if (!companyId) notes.push("Catalogue text was not searched: it needs one company.");

  // a pack named in one spelling ("OLIGOVET 100mL") decides the pack even when another spelling had none
  // ("OLIGOVET"): the other packs of that name are not exact (retest 1 Dec: "2 exact matches — choose one", then a loop)
  const packed = [...hits].filter(([, h]) => h.via.has("name_pack")).map(([id]) => id);
  if (packed.length) {
    const rows = await prisma.product.findMany({ where: { id: { in: [...hits.keys()] }, ...companyWhere(companyId) }, select: { id: true, name: true, companyId: true } });
    const base = (r) => `${r.companyId}|${keyOf(splitNamePack(r.name).name)}`;
    const named = new Set(rows.filter((r) => packed.includes(r.id)).map(base));
    for (const r of rows) {
      const h = hits.get(r.id);
      if (!h || h.via.has("name_pack") || !named.has(base(r))) continue;
      for (const v of STRONG) h.via.delete(v);
      h.strong.clear();
      h.via.add("other_pack");
      h.score = Math.min(h.score, 0.7);
    }
  }

  const all = [...hits.entries()].sort((a, b) => b[1].score - a[1].score);
  const size = Math.min(Math.max(1, limit), 50);
  const from = (Math.max(1, page) - 1) * size;
  const ranked = all.slice(from, from + size);
  const products = await prisma.product.findMany({
    where: { id: { in: ranked.map(([id]) => id) }, ...companyWhere(companyId) },
    select: { id: true, name: true, productCode: true, packaging: true, brand: { select: { name: true } }, company: { select: { id: true, name: true } } },
  });
  const byId = new Map(products.map((p) => [p.id, p]));
  const results = ranked
    .filter(([id]) => byId.has(id))
    .map(([id, h]) => {
      const p = byId.get(id);
      return {
        productId: id,
        name: p.name,
        productCode: p.productCode || null,
        // a pack variant is its own product row for now (QA 27 Nov re-test: "OLIGOVET / OLIGOVET"): the pack names it
        pack: packOf(p),
        brand: p.brand?.name || null,
        ...(companyId ? {} : { company: p.company.name, companyId: p.company.id }),
        score: h.score,
        via: [...h.via],
        matchedQuery: h.matchedQuery,
        strongFor: [...h.strong],
        ...(h.snippet ? { snippet: h.snippet, cataloguePage: h.cataloguePage } : {}),
        ref: { type: "product", id, name: p.name },
      };
    });
  // every match counted; the rows also as a table (its "shown of total" and «عرض المزيد» are the chat's)
  const more = Math.max(0, all.length - (from + ranked.length));
  // a name the product has in several packs, asked with no pack: ambiguous — the person picks the pack(s) on the
  // buttons (28 Nov prod test: "OLIGOVET" became OLIGOVET 1 L "exact match" though 100mL exists too)
  const packs = terms.some((t) => splitNamePack(t).pack) ? null : packsOfOne(results);
  if (packs) notes.push(`${packs.name} exists in ${packs.ids.length} packs (${packs.packs.join(", ")}) and no pack was named: ask which pack — the person is shown one button per pack. Never pick one yourself and never take them all.`);
  return { verdict: verdictOf(results), ...(severalExact(results) || packs ? { several: true } : {}), ...(packs ? { packsOfOne: packs } : {}), results, total: all.length, more, nextPage: more ? Math.max(1, page) + 1 : null, notes };
}

const packOf = (p) => p.packaging || splitNamePack(p.name).pack || null;

/**
 * The exact matches are one product in several packs (same name, same company, each pack once):
 * → { name, ids, packs } | null. Then nothing is ambiguous: no pack named = every pack.
 */
export function packsOfOne(results) {
  const strong = results.filter((r) => r.via.some((v) => STRONG.includes(v)));
  if (!strong.length) return null;
  const base = (r) => `${r.companyId || ""}|${splitNamePack(r.name).name.toLowerCase().replace(/\s+/g, "")}`;
  if (new Set(strong.map(base)).size !== 1) return null;
  // the same name with its pack in it ("OLIGOVET 1L") is a pack of it too
  const group = results.filter((r) => base(r) === base(strong[0]));
  if (group.length < 2) return null;
  const packs = group.map((r) => r.pack || splitNamePack(r.name).pack || null);
  const keys = packs.map((p) => (p ? packKey(p) : null));
  if (keys.some((k) => !k) || new Set(keys).size !== keys.length) return null;
  return { name: splitNamePack(strong[0].name).name, ids: group.map((r) => r.productId), packs };
}

const STRONG = ["code", "alias", "exact_name", "name_pack"];

/**
 * "exact": matched by its exact code, a saved alias or its exact full name (case-,
 * space- and Arabic-spelling-insensitive). Anything else that matched is "close": a
 * similar spelling (DOXYVET → MOXYVET) is never presented as the product asked for.
 * "none": nothing matched.
 */
export function verdictOf(results) {
  if (!results.length) return "none";
  return results[0].via.some((v) => STRONG.includes(v)) ? "exact" : "close";
}

/** Several products match exactly (the same name in two companies, a code printed twice): ask which. */
// per spelling: "ADD-E120 1L" and "OLIGOVET 100mL" searched together are two products asked, not a choice (retest 1 Dec)
export const severalExact = (results) => {
  const strong = results.filter((r) => r.via.some((v) => STRONG.includes(v)));
  if (strong.length < 2) return false;
  if (!strong.every((r) => Array.isArray(r.strongFor))) return true;
  const per = new Map();
  for (const r of strong) for (const q of r.strongFor) per.set(q, (per.get(q) || 0) + 1);
  return [...per.values()].some((n) => n > 1);
};
