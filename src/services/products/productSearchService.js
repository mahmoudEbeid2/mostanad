import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { normalizeName } from "../certificates/matching/productMatcher.js";
import { splitNamePack, packKey } from "../certificates/matching/packNormalizer.js";

// Product search — ONE implementation for the New request page (GET /products/search) and the assistant
// (productSearch.js reads its layers from here). One company always (a system user names it).
// The layers, in rank order; each hit says which one found it (`reason`):
//   1. exact   — the product code or the full name (or the name without its pack), case-, space- and
//                punctuation-insensitive: "H RESPI" = "H-RESPI", "ADDE120" = "ADD-E120"
//   2. alias   — a name a person confirmed for the product (invoice names, Arabic included)
//   3. name    — the name starts with / contains the query
//   4. similar — similar spelling (pg_trgm), "oligvet" → OLIGOVET
//   5. ingredient — every part of the query names an active ingredient ("vit e selenium" → ADD-E120),
//                with simple synonyms (vit = vitamin, B12 = cyanocobalamin, E = tocopherol)
// Arabic and Latin are folded the same way on both sides: أ/إ/آ/ٱ → ا, ة → ه, ى → ي, tatweel and
// short vowels dropped, Arabic-Indic digits → 0-9.
// A product sold in several packs is several rows (OLIGOVET 1 L, OLIGOVET 100 mL): a hit is the NAME
// (name + brand) with every pack under it, each pack its own product id.

// exact = the same name with its punctuation ("H-RESPI"); nopunct = the same letters without dash / spaces ("hrespi" —
// retest 1 Dec: it showed «Exact name»); translit = an Arabic spelling of the Latin name («اوليجوفيت» → OLIGOVET)
export const REASONS = ["exact", "nopunct", "alias", "name", "translit", "similar", "ingredient", "recent"];
const RANK = Object.fromEntries(REASONS.map((r, i) => [r, i]));
const SIMILAR_MIN = 0.35; // "oligvet" ~ 0.45 against OLIGOVET; unrelated names stay under 0.3
const MAX_LIMIT = 50;

const FOLD_FROM = "أإآٱةى٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹ـ";
const FOLD_TO = "ااااهي01234567890123456789"; // tatweel (last) has no counterpart: dropped
const TASHKEEL = /[ً-ْ]/g;
export const fold = (s) =>
  [...String(s || "").normalize("NFKC").toLowerCase()]
    .map((c) => {
      const i = FOLD_FROM.indexOf(c);
      return i < 0 ? c : FOLD_TO[i] || "";
    })
    .join("")
    .replace(TASHKEEL, "")
    .replace(/\s+/g, " ")
    .trim();
/** letters and digits only: "H-RESPI" = "h respi" = "hrespi" */
export const keyOf = (s) => fold(s).replace(/[^\p{L}\p{N}]+/gu, "");

// the same folding in SQL, as literals so the expression indexes (migration 20261130100000) match it
const FROM_SQL = Prisma.raw(`'${FOLD_FROM}'`);
const TO_SQL = Prisma.raw(`'${FOLD_TO}'`);
const NAME_F = Prisma.sql`translate(lower(p."name"), ${FROM_SQL}, ${TO_SQL})`;
const KEY = (expr) => Prisma.sql`regexp_replace(${expr}, '[^[:alnum:]]+', '', 'g')`;
const ALIAS_F = Prisma.sql`translate(a."alias_norm", ${FROM_SQL}, ${TO_SQL})`;
const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// ── ingredients ──────────────────────────────────────────────────────────────
const SYNONYMS = {
  vit: ["vitamin"],
  vitamin: ["vitamin"],
  b1: ["vitamin b1", "thiamine"],
  b2: ["vitamin b2", "riboflavin"],
  b6: ["vitamin b6", "pyridoxine"],
  b12: ["vitamin b12", "cyanocobalamin", "cobalamin"],
  e: ["vitamin e", "tocopherol"],
  a: ["vitamin a", "retinol"],
  d3: ["vitamin d3", "cholecalciferol"],
  k3: ["vitamin k3", "menadione"],
  c: ["vitamin c", "ascorbic"],
  se: ["selenium", "selenite"],
  selenium: ["selenium", "selenite"],
  zn: ["zinc"],
  fe: ["iron", "ferrous", "ferric"],
};
const VITAMIN_LETTER = /^(a|b\d{0,2}|c|d\d?|e|k\d?|h)$/;

/** "vit e selenium" → [["vitamin e", "tocopherol"], ["selenium", "selenite"]] — every concept must be found */
export function ingredientConcepts(q) {
  const words = fold(q).split(/[\s,+&/]+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if ((w === "vit" || w === "vitamin" || w === "فيتامين") && VITAMIN_LETTER.test(words[i + 1] || "")) {
      const letter = words[++i];
      out.push([`vitamin ${letter}`, ...(SYNONYMS[letter] || []).filter((x) => !x.startsWith("vitamin"))]);
      continue;
    }
    if (w === "vit" || w === "vitamin" || w === "and" || w === "with") continue;
    if (w.length < 2 && !SYNONYMS[w]) continue;
    out.push([...new Set([w, ...(SYNONYMS[w] || [])])]);
  }
  return out;
}
const ingredientText = (list) => (Array.isArray(list) ? list : []).map((x) => fold(typeof x === "string" ? x : x?.name || "")).join(" | ");
const matchesConcepts = (text, concepts) => concepts.length > 0 && concepts.every((alts) => alts.some((a) => text.includes(a)));

/** "Vitamin E 120 mg, Selenium 0.5 mg per 1 mL" — the composition in one short line */
export function ingredientsLine(list, basis) {
  const items = (Array.isArray(list) ? list : []).map((x) => (typeof x === "string" ? x : [x?.name, x?.concentration || x?.amount].filter(Boolean).join(" "))).filter(Boolean);
  if (!items.length) return null;
  const shown = items.slice(0, 4).join(", ") + (items.length > 4 ? ` +${items.length - 4}` : "");
  const b = String(basis || "").trim();
  return b ? `${shown} — ${/^(per|each|in)\b/i.test(b) ? b : `per ${b}`}` : shown;
}

// ── existing certificates ────────────────────────────────────────────────────
const VALID_KEY = /valid|expir.*cert|cert.*expir/i;
function parseValidTo(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  let m;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})/))) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  if ((m = s.match(/^(\d{1,2})[/.-](\d{4})$/))) return new Date(Date.UTC(+m[2], +m[1], 0)); // 03/2027 → its last day
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** productIds → Map(productId → [{ certificateId, type, status, validTo?, validToRaw?, expired }]) — the latest per type */
export async function existingCertificates(productIds) {
  const out = new Map();
  if (!productIds.length) return out;
  const certs = await prisma.certificate.findMany({
    where: { productId: { in: productIds }, status: { in: ["draft", "final"] }, isExperimentSample: false },
    orderBy: [{ createdAt: "desc" }],
    select: { id: true, productId: true, status: true, reviewStatus: true, currentVersion: true, finalizedAt: true, certificateType: { select: { code: true } } },
  });
  const latest = new Map();
  for (const c of certs) {
    const k = `${c.productId}|${c.certificateType.code}`;
    const have = latest.get(k);
    // an approved one wins over a newer draft (the draft is a revision in progress)
    if (!have || (have.status !== "final" && c.status === "final")) latest.set(k, c);
  }
  const finals = [...latest.values()].filter((c) => c.status === "final" && c.currentVersion);
  const versions = finals.length
    ? await prisma.certificateVersion.findMany({ where: { OR: finals.map((c) => ({ certificateId: c.id, versionNumber: c.currentVersion })) }, select: { certificateId: true, values: true } })
    : [];
  const valuesOf = new Map(versions.map((v) => [v.certificateId, v.values || {}]));
  const now = Date.now();
  for (const c of latest.values()) {
    let validTo = null;
    let validToRaw = null;
    for (const [k, v] of Object.entries(valuesOf.get(c.id) || {})) {
      if (!VALID_KEY.test(k) || /batch|product_exp|expiry_date$/i.test(k)) continue;
      const d = parseValidTo(v?.value);
      if (d) {
        validTo = d.toISOString().slice(0, 10);
        validToRaw = String(v.value);
        break;
      }
    }
    const row = {
      certificateId: c.id,
      type: c.certificateType.code,
      status: c.status === "final" ? "approved" : c.reviewStatus || "draft",
      ...(c.finalizedAt ? { approvedAt: c.finalizedAt } : {}),
      ...(validTo ? { validTo, validToRaw, expired: Date.parse(validTo) < now } : {}),
    };
    out.set(c.productId, [...(out.get(c.productId) || []), row]);
  }
  for (const list of out.values()) list.sort((a, b) => a.type.localeCompare(b.type));
  return out;
}

// ── forms ────────────────────────────────────────────────────────────────────
const INJECTABLE = /inject|i\.?m\.?\b|i\.?v\.?\b|s\.?c\.?\b|intramuscular|intravenous|subcutan|parenteral|حقن/i;
const ORAL = /oral|drinking water|feed|powder|solution|liquid|bolus|tablet|premix|فم|شرب/i;
export function formOf(p) {
  const text = [p.routeOfAdmin, p.dosageForm, p.physicalForm].filter(Boolean).join(" ");
  if (INJECTABLE.test(text)) return "injectable";
  if (ORAL.test(text)) return "oral";
  return null;
}

// ── the search ───────────────────────────────────────────────────────────────
const SELECT = {
  id: true,
  name: true,
  productCode: true,
  packaging: true,
  physicalForm: true,
  dosageForm: true,
  routeOfAdmin: true,
  activeIngredients: true,
  compositionBasis: true,
  brandId: true,
  brand: { select: { name: true } },
  updatedAt: true,
};
const baseName = (p) => splitNamePack(p.name).name || p.name;
const packOf = (p) => p.packaging || splitNamePack(p.name).pack || null;

/**
 * The product ids that match `q` in one company, each with its best layer.
 * → Map(productId → { reason, score, alias? })
 */
export async function matchProductIds(companyId, q) {
  const hits = new Map();
  const add = (id, reason, score = 1, extra = {}) => {
    const h = hits.get(id);
    if (!h || RANK[reason] < RANK[h.reason] || (RANK[reason] === RANK[h.reason] && score > h.score)) hits.set(id, { reason, score, ...extra });
  };
  const f = fold(q);
  const key = keyOf(q);
  if (!key) return hits;
  const scope = companyId ? Prisma.sql`p."company_id" = ${companyId}` : Prisma.sql`true`;
  const like = `%${likeEscape(f)}%`;
  const keyLike = `%${likeEscape(key)}%`;
  // the name without its pack: "OLIGOVET 1L" asked as "oligovet 1 l" or "OLIGOVET"
  const split = splitNamePack(q);
  const nameKey = split.pack ? keyOf(split.name) : null;
  const rows = await prisma.$queryRaw`
    SELECT p."id", p."name", p."packaging",
           (${KEY(Prisma.sql`lower(coalesce(p."product_code", ''))`)} = ${key}) AS "byCode",
           (${KEY(NAME_F)} = ${key}) AS "byName",
           (${NAME_F} LIKE ${like} OR ${KEY(NAME_F)} LIKE ${keyLike}) AS "contains",
           greatest(similarity(${NAME_F}, ${f}), word_similarity(${f}, ${NAME_F})) AS "sim"
    FROM "products" p
    WHERE ${scope}
      AND (${KEY(Prisma.sql`lower(coalesce(p."product_code", ''))`)} = ${key}
           OR ${KEY(NAME_F)} LIKE ${keyLike}
           OR ${NAME_F} LIKE ${like}
           OR ${NAME_F} % ${f}
           OR ${f} <% ${NAME_F}
           ${nameKey ? Prisma.sql`OR ${KEY(NAME_F)} LIKE ${`${likeEscape(nameKey)}%`}` : Prisma.empty})
    ORDER BY "sim" DESC
    LIMIT 200`;
  for (const r of rows) {
    const sim = Number(r.sim) || 0;
    const base = keyOf(splitNamePack(r.name).name);
    const baseF = fold(splitNamePack(r.name).name);
    if (r.byCode || fold(r.name) === f || baseF === f || (nameKey && baseF === fold(split.name))) add(r.id, "exact", 1);
    else if (r.byName || base === key || (nameKey && base === nameKey)) add(r.id, "nopunct", 1);
    else if (r.contains) add(r.id, "name", keyOf(r.name).startsWith(key) ? 0.95 : 0.8 + sim * 0.1);
    else if (sim >= SIMILAR_MIN) add(r.id, "similar", sim);
  }
  // names a person confirmed (Arabic invoice names too) — exact, or a close spelling of one
  const aliasF = fold(normalizeName(q));
  if (aliasF) {
    const aliases = await prisma.$queryRaw`
      SELECT a."product_id" AS "productId", a."alias_norm" AS "alias", similarity(${ALIAS_F}, ${aliasF}) AS "sim"
      FROM "product_aliases" a
      WHERE ${companyId ? Prisma.sql`a."company_id" = ${companyId}` : Prisma.sql`true`} AND a."confirmed_at" IS NOT NULL
        AND (${ALIAS_F} = ${aliasF} OR ${ALIAS_F} % ${aliasF} OR ${ALIAS_F} LIKE ${`%${likeEscape(aliasF)}%`})
      LIMIT 50`;
    for (const a of aliases) {
      const sim = Number(a.sim) || 0;
      if (fold(a.alias) === aliasF || fold(a.alias).includes(aliasF)) add(a.productId, "alias", 1, { alias: a.alias });
      else if (sim >= SIMILAR_MIN) add(a.productId, "similar", sim * 0.95, { alias: a.alias });
    }
  }
  // an Arabic spelling of a Latin name: the consonants compared («اوليجوفيت» → l g f t = OLIGOVET), when nothing
  // stronger was found
  if (ARABIC.test(q) && ![...hits.values()].some((h) => ["exact", "nopunct", "alias"].includes(h.reason))) {
    const want = skeleton(splitNamePack(q).name);
    if (want.length >= 3) {
      const names = await prisma.product.findMany({ where: companyId ? { companyId } : {}, select: { id: true, name: true }, take: 3000 });
      for (const p of names) {
        const got = skeleton(splitNamePack(p.name).name);
        if (!got) continue;
        if (got === want) add(p.id, "translit", 0.9);
        else if (want.length >= 5 && Math.abs(got.length - want.length) <= 1 && editDistance(got, want) <= 1) add(p.id, "translit", 0.75);
      }
    }
  }
  // ingredients — only when the name layers left room for it
  const concepts = ingredientConcepts(q);
  if (concepts.length && f.length >= 3) {
    const first = concepts[0].map((a) => `%${likeEscape(a)}%`);
    const withIngredients = await prisma.$queryRaw`
      SELECT p."id", p."active_ingredients" AS "ai"
      FROM "products" p
      WHERE ${scope} AND p."active_ingredients" IS NOT NULL
        AND translate(lower(p."active_ingredients"::text), ${FROM_SQL}, ${TO_SQL}) LIKE ANY (${first})
      LIMIT 500`;
    for (const r of withIngredients) if (matchesConcepts(ingredientText(r.ai), concepts)) add(r.id, "ingredient", 0.5);
  }
  return hits;
}

// ── Arabic → Latin, by consonants ────────────────────────────────────────────
const ARABIC = /[؀-ۿ]/;
// one class per sound both alphabets write: vowels (and و / ي / ا used as vowels) dropped, f = v = ف, k = c = q = ك ق خ,
// g = j = ج غ, s = z = ص ز ث ش, t = ط, d = ض ذ ظ, h dropped (th, ph, sh, ch, ه ح)
const AR_MAP = { ب: "b", پ: "b", ت: "t", ث: "s", ج: "g", ح: "", خ: "k", د: "d", ذ: "d", ر: "r", ز: "s", س: "s", ش: "s", ص: "s", ض: "d", ط: "t", ظ: "d", ع: "", غ: "g", ف: "f", ڤ: "f", ق: "k", ك: "k", ل: "l", م: "m", ن: "n", ه: "", ة: "", و: "", ي: "", ى: "", ا: "", أ: "", إ: "", آ: "", ء: "", ئ: "", ؤ: "" };
const LATIN_MAP = { a: "", e: "", i: "", o: "", u: "", y: "", w: "", h: "", v: "f", p: "b", c: "k", q: "k", j: "g", z: "s", x: "ks" };
/** The consonant skeleton of a name in either alphabet: "OLIGOVET" and «اوليجوفيت» → "lgft"; doubles collapse */
export function skeleton(s) {
  const out = [...fold(s).replace(/ph/g, "f")]
    .map((c) => (c in AR_MAP ? AR_MAP[c] : c in LATIN_MAP ? LATIN_MAP[c] : /[a-z0-9]/.test(c) ? c : ""))
    .join("");
  return out.replace(/(.)\1+/g, "$1");
}
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** The company's recent / most-used products (empty query): the lines of its last requests and invoices, then the newest */
async function recentProductIds(companyId, take) {
  const used = await prisma.$queryRaw`
    SELECT i."product_id" AS "id", count(*)::int AS "n", max(v."created_at") AS "last"
    FROM "invoice_items" i JOIN "invoices" v ON v."id" = i."invoice_id"
    WHERE v."company_id" = ${companyId} AND i."product_id" IS NOT NULL AND v."created_at" > now() - interval '180 days'
    GROUP BY i."product_id" ORDER BY max(v."created_at") DESC, count(*) DESC LIMIT ${take * 3}`;
  const ids = used.map((r) => r.id);
  if (ids.length < take) {
    const newest = await prisma.product.findMany({ where: { companyId, id: { notIn: ids } }, orderBy: { updatedAt: "desc" }, take: take * 3 - ids.length, select: { id: true } });
    ids.push(...newest.map((p) => p.id));
  }
  return new Map(ids.map((id, i) => [id, { reason: "recent", score: 1 - i / 1000 }]));
}

/**
 * GET /products/search — one company's products for a query, grouped by name + brand with their packs.
 * filters: form ("oral" | "injectable"), hasCertificate (true / false). An empty query → recent products.
 * → { query, total, results: [{ key, name, brand, form, reason, alias?, score, ingredients, packs: [{ productId, pack, code }],
 *      certificates: [{ productId, pack, type, status, validTo?, expired? }] }] }
 */
export async function searchProducts({ companyId, q = "", form = null, hasCertificate = null, limit = 20 }) {
  const size = Math.min(Math.max(Number(limit) || 20, 1), MAX_LIMIT);
  const query = String(q || "").trim().slice(0, 120);
  const hits = query.length ? await matchProductIds(companyId, query) : await recentProductIds(companyId, size);
  if (!hits.size) return { query, total: 0, results: [] };
  const products = await prisma.product.findMany({ where: { id: { in: [...hits.keys()] }, ...(companyId ? { companyId } : {}) }, select: SELECT });
  // every pack of a name that was found joins its group (a hit on OLIGOVET 1 L shows 100 mL too)
  const bases = [...new Set(products.map((p) => keyOf(baseName(p))))];
  const firstWords = [...new Set(products.map((p) => baseName(p).split(/\s+/)[0]).filter(Boolean))].slice(0, 40);
  const siblings = firstWords.length
    ? await prisma.product.findMany({ where: { ...(companyId ? { companyId } : {}), id: { notIn: products.map((p) => p.id) }, OR: firstWords.map((w) => ({ name: { startsWith: w, mode: "insensitive" } })) }, select: SELECT, take: 300 })
    : [];
  const all = [...products, ...siblings.filter((s) => bases.includes(keyOf(baseName(s))))];

  const groups = new Map();
  for (const p of all) {
    const k = `${keyOf(baseName(p))}|${p.brandId || ""}`;
    const g = groups.get(k) || { key: k, name: baseName(p), brand: p.brand?.name || null, products: [], hit: null };
    g.products.push(p);
    const h = hits.get(p.id);
    if (h && (!g.hit || RANK[h.reason] < RANK[g.hit.reason] || (RANK[h.reason] === RANK[g.hit.reason] && h.score > g.hit.score))) g.hit = h;
    groups.set(k, g);
  }
  let list = [...groups.values()].filter((g) => g.hit);
  const certs = await existingCertificates(list.flatMap((g) => g.products.map((p) => p.id)));
  list = list.map((g) => {
    const packs = g.products
      .map((p) => ({ productId: p.id, pack: packOf(p), code: p.productCode || null }))
      .sort((a, b) => (packKey(a.pack) || "").localeCompare(packKey(b.pack) || "", undefined, { numeric: true }));
    const lead = g.products.find((p) => p.activeIngredients) || g.products[0];
    const certificates = g.products.flatMap((p) => (certs.get(p.id) || []).map((c) => ({ productId: p.id, pack: packOf(p), ...c })));
    return {
      key: g.key,
      name: g.name,
      brand: g.brand,
      form: g.products.map(formOf).find(Boolean) || null,
      physicalForm: lead.physicalForm || lead.dosageForm || null,
      reason: g.hit.reason,
      ...(g.hit.alias ? { alias: g.hit.alias } : {}),
      score: Math.round(g.hit.score * 1000) / 1000,
      ingredients: ingredientsLine(lead.activeIngredients, lead.compositionBasis),
      packs,
      certificates,
    };
  });
  if (form) list = list.filter((g) => g.form === form);
  if (hasCertificate === true) list = list.filter((g) => g.certificates.some((c) => c.status === "approved"));
  if (hasCertificate === false) list = list.filter((g) => !g.certificates.some((c) => c.status === "approved"));
  list.sort((a, b) => RANK[a.reason] - RANK[b.reason] || b.score - a.score || a.name.localeCompare(b.name));
  return { query, total: list.length, results: list.slice(0, size) };
}
