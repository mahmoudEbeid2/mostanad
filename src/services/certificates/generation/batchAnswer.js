// Part C of the 28 Nov add-on: what stays protected — lab results, batch / lot number, batch size,
// production and expiry dates — is never estimated and never copied from a design's sample. When it is
// missing, the drafts are still made with everything else filled, and:
//   1. ONE Arabic message lists what is missing, per product and certificate (missingMessageAr);
//   2. the person answers in one chat line — "ADDHEPA باتش MADADD2610001 إنتاج 01/10/2026 — pH 6.4 assay 99%"
//      — parsed HERE by code (parseBatchLine), never by the model: every value is a piece of the person's
//      own words; dates are read day/month/year; an expiry may be computed from a real production date
//      and the product's validity (Phase 3);
//   3. the drafts get a new version with those values (applyAnswer) — the same edit a person makes.
// Batch facts a real manufacturing order or lab report of the drop prints fill the same way (fromDocuments).
import { prisma } from "../../../lib/prisma.js";
import { editValues } from "../certificates/editService.js";
import { listFields } from "../templates/fieldService.js";
import { applyFormat, resolveField } from "./valueResolver.js";
import { isCountryLine } from "../templates/partyBlocks.js";
import { inSpec } from "../labResults/specCheck.js";
import { NO_RESULT, rowName, emptyResultsLineAr, emptyResultsBlock } from "../labResults/emptyResults.js";

const ROLE_AR = { batchNo: "رقم التشغيلة", productionDate: "تاريخ الإنتاج", expiryDate: "تاريخ الانتهاء", batchSize: "حجم التشغيلة" };
const BLOCKING = new Set(["missing", "sample_value"]);
const normTest = (s) => String(s || "").toLowerCase().replace(/ﬁ/g, "fi").replace(/\s*(result|النتيجة|نتيجة)\s*$/i, "").replace(/[^a-z0-9؀-ۿ]+/g, "");

/** What a field holds, for the answer → { role: batchNo|productionDate|expiryDate|batchSize|result|other, test? } */
export function fieldRole(f) {
  // the shipment's consignee (an HC's party block): asked once for the request, never per product
  if (f.source?.kind === "invoice" && /^customer/.test(String(f.source.path || ""))) return { role: "consignee" };
  const path = f.source?.kind === "item" ? String(f.source.path || "") : "";
  if (["batchNo", "productionDate", "expiryDate"].includes(path)) return { role: path };
  const label = String(f.label || "");
  if (/\b(batch|lot)\s*size\b|حجم/i.test(label)) return { role: "batchSize" };
  if (f.isLabResult) return { role: "result", test: label.replace(/\s*result\s*$/i, "").trim() || f.key };
  if (f.isBatchFact) {
    if (/expir|exp\.?\s*date|انتهاء/i.test(label)) return { role: "expiryDate" };
    if (/produc|manufact|mfg|إنتاج|انتاج/i.test(label)) return { role: "productionDate" };
    if (/batch|lot|تشغيلة/i.test(label)) return { role: "batchNo" };
  }
  return { role: "other" };
}

/**
 * The drafts' blocking places → [{ certificateId, product, code, items: [{ key, label, role, test? }], empty }]
 * A COA's results / batch size nobody gave are items like any other (28 Nov prod test); `empty` lists them
 * only while the override flag (CERT_EMPTY_RESULTS_NONBLOCKING) is on.
 */
export async function missingFor(certificateIds) {
  const certs = await prisma.certificate.findMany({ where: { id: { in: certificateIds } }, include: { certificateType: { select: { code: true } }, product: { select: { id: true, name: true } } } });
  const out = [];
  for (const c of certs) {
    const v = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: c.id, versionNumber: c.currentVersion } }, select: { values: true } });
    const fields = await listFields(c.templateVersionId);
    const items = [];
    const empty = [];
    for (const f of fields) {
      const val = v?.values?.[f.key];
      if (!val) continue;
      // an empty COA result is a missing item (28 Nov prod test); `empty` only while the override is on
      if ((val.flags || []).includes(NO_RESULT) && !emptyResultsBlock()) {
        empty.push({ key: f.key, label: f.label, name: rowName(f), ...fieldRole(f) });
        continue;
      }
      if (!(val.flags || []).some((x) => BLOCKING.has(x) || x === NO_RESULT)) continue;
      items.push({ key: f.key, label: f.label, ...fieldRole(f) });
    }
    if (items.length || empty.length) out.push({ certificateId: c.id, productId: c.product?.id || null, product: c.product?.name || "—", code: c.certificateType.code, items, empty });
  }
  return out;
}

/** The ONE message: what's missing, per product, and how to answer in one line */
export function missingMessageAr(all) {
  if (!all.length) return null;
  // the consignee: one question for the shipment (no invoice of the files covers it — the design's
  // sample consignee is never printed)
  const consigneeCodes = [...new Set(all.filter((m) => m.items.some((i) => i.role === "consignee")).map((m) => m.code))];
  const ask = consigneeCodes.length
    ? `المستلم (Consignee) في ${consigneeCodes.join("، ")} مش في أي فاتورة من الملفات — ومبنطبعش اللي في نموذج الشهادة. ابعته مرة واحدة في سطر، مثلاً:\nالمستلم: اسم الشركة — العنوان — الدولة — التليفون`
    : null;
  // the COA results nobody gave (empty cells): one line per product (the one-line answer fills them)
  const emptyBy = new Map();
  for (const m of all) for (const r of m.empty || []) emptyBy.set(m.product, [...(emptyBy.get(m.product) || []), r.name]);
  const emptyLines = [...emptyBy].map(([product, names]) => `• ${product} (COA): ${emptyResultsLineAr(names)}`);
  const list = all.map((m) => ({ ...m, items: m.items.filter((i) => i.role !== "consignee") })).filter((m) => m.items.length);
  if (!list.length) return [...emptyLines, ...(emptyLines.length && ask ? [""] : []), ...(ask ? [ask] : [])].join("\n") || null;
  const byProduct = new Map();
  for (const m of list) {
    if (!byProduct.has(m.product)) byProduct.set(m.product, []);
    byProduct.get(m.product).push(m);
  }
  const lines = [];
  for (const [product, ms] of byProduct) {
    const batch = new Set();
    const tests = new Set();
    const other = new Set();
    for (const m of ms) for (const it of m.items) {
      if (ROLE_AR[it.role]) batch.add(ROLE_AR[it.role]);
      else if (it.role === "result") tests.add(it.test);
      else other.add(it.label);
    }
    const parts = [...batch];
    if (tests.size) parts.push(`نتايج التحليل: ${[...tests].join("، ")}`);
    if (other.size) parts.push(`و${[...other].join("، ")}`);
    lines.push(`• ${product} (${[...new Set(ms.map((m) => m.code))].join("، ")}): ${parts.join("، ")}`);
  }
  const first = [...byProduct.keys()][0];
  return [
    "الشهادات اتعملت وكل البيانات اللي في الملفات اتملت. فاضل بيانات التشغيلة ونتايج التحليل — دي مبنكتبهاش من عندنا ولا من نموذج الشهادة:",
    ...lines,
    `ابعتهم في سطر واحد لكل منتج، مثلاً: ${first} باتش MADADD2610001 إنتاج 01/10/2026 حجم 1200 KG — pH 6.4 assay 99%`,
    ...(emptyLines.length ? ["", ...emptyLines] : []),
    ...(ask ? ["", ask] : []),
  ].join("\n");
}

// ── the consignee, answered once ─────────────────────────────────────────────────────────
const PHONE_PART = /^(?:(?:tel|phone|mob(?:ile)?|تليفون|تلفون|موبايل|هاتف)\s*[:.]?\s*)?(\+?\d[\d\s()\-]{5,}\d)$/i;

/**
 * "المستلم: MADHOOB TRADING GROUP — Mawaleh South, Muscat, P.O Box 437 — Sultanate of Oman — +968 2689 0441"
 * → { customerName, customerAddress?, customerCountry?, customerPhone? } | null. Every value is a piece of
 * the person's line: the first part is the name; a phone-shaped part the phone; a part that is only a
 * country (or "country: …") the country; the rest the address, in order.
 */
export function parseConsigneeLine(text) {
  const m = String(text || "").match(/(?:المستلم|المرسل\s*إليه|المستورد|consignee|buyer|importer)\s*[:：]?\s*([\s\S]+)/i);
  if (!m) return null;
  const parts = m[1].split(/\s+[—–-]\s+|\n|[;؛]/).map((s) => s.trim().replace(/^[,،]+|[,،]+$/g, "").trim()).filter(Boolean);
  if (!parts.length) return null;
  const out = { customerName: parts.shift() };
  const address = [];
  for (const p of parts) {
    const ph = p.match(PHONE_PART);
    if (ph && !out.customerPhone) {
      out.customerPhone = ph[1].trim();
      continue;
    }
    const labelled = /^(?:الدولة|البلد|country)\s*[:.]?\s*/i.test(p);
    const c = p.replace(/^(?:الدولة|البلد|country)\s*[:.]?\s*/i, "");
    if (!out.customerCountry && (labelled || isCountryLine(c))) {
      out.customerCountry = c;
      continue;
    }
    address.push(p.replace(/^(?:العنوان|address)\s*[:.]?\s*/i, ""));
  }
  if (address.length) out.customerAddress = address.join(", ");
  return out;
}

const CONSIGNEE_KEYS = ["customerName", "customerAddress", "customerCountry", "customerPhone"];

/**
 * The shipment's consignee on its request (the invoice the certificates are made from): a direct request
 * takes it as given; a real invoice keeps what it says and only gains what it lacks. → the new header
 */
export async function setRequestConsignee(invoiceId, consignee) {
  const inv = await prisma.invoice.findUnique({ where: { id: invoiceId }, select: { origin: true, header: true } });
  if (!inv) return null;
  const header = { ...(inv.header || {}) };
  for (const k of CONSIGNEE_KEYS) if (consignee[k] && (inv.origin === "direct" || !header[k])) header[k] = consignee[k];
  await prisma.invoice.update({ where: { id: invoiceId }, data: { header } });
  return header;
}

/**
 * The consignee answered → each draft's consignee places refilled from its request (a new version, as a
 * person's edit). → [{ certificateId, product, code, filled: [label], skipped? }]
 */
export async function applyConsignee({ companyId, userId = null, certificateIds, consignee, dryRun = false }) {
  const certs = await prisma.certificate.findMany({ where: { id: { in: certificateIds }, companyId }, include: { product: { select: { name: true } }, certificateType: { select: { code: true } } } });
  const headers = new Map();
  const results = [];
  for (const c of certs) {
    const fields = (await listFields(c.templateVersionId)).filter((f) => !f.groupKey && fieldRole(f).role === "consignee");
    if (!fields.length) continue;
    if (c.status === "final") {
      results.push({ certificateId: c.id, product: c.product?.name || null, code: c.certificateType.code, filled: [], skipped: "final" });
      continue;
    }
    if (!headers.has(c.invoiceId)) {
      const inv = await prisma.invoice.findUnique({ where: { id: c.invoiceId }, select: { header: true } });
      headers.set(c.invoiceId, dryRun ? { ...(inv?.header || {}), ...consignee } : await setRequestConsignee(c.invoiceId, consignee));
    }
    const ctx = { invoice: headers.get(c.invoiceId) || {} };
    const v = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: c.id, versionNumber: c.currentVersion } }, select: { values: true } });
    const changes = {};
    const filled = [];
    for (const f of fields) {
      const value = resolveField(f, ctx).value;
      if (!value || v?.values?.[f.key]?.value === value) continue;
      changes[f.key] = value;
      filled.push(f.label);
    }
    if (!dryRun && Object.keys(changes).length) await editValues(c.id, companyId, userId, { expectedVersion: c.currentVersion, changes });
    results.push({ certificateId: c.id, product: c.product?.name || null, code: c.certificateType.code, filled, changes: dryRun ? changes : undefined });
  }
  return results;
}

// ── the one-line answer ───────────────────────────────────────────────────────────────────
const DATE = String.raw`(\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}|\d{1,2}[\/.\-]\d{4}|\d{4}-\d{2}-\d{2})`;
const RE = {
  batchNo: /(?:باتش|التشغيلة|تشغيلة|لوط|batch\s*(?:no\.?|number|#)?|lot\s*(?:no\.?|#)?)\s*[:#]?\s*(?!size\b)([A-Za-z0-9][A-Za-z0-9\-\/]{2,})/i,
  productionDate: new RegExp(String.raw`(?:الإنتاج|الانتاج|إنتاج|انتاج|production(?:\s*date)?|prod\.?|mfg\.?|mfd\.?|manufactur\w*(?:\s*date)?)\s*[:]?\s*` + DATE, "i"),
  expiryDate: new RegExp(String.raw`(?:الانتهاء|انتهاء|صلاحية|الصلاحية|expiry(?:\s*date)?|exp\.?)\s*[:]?\s*` + DATE, "i"),
  batchSize: /(?:حجم(?:\s*التشغيلة)?|batch\s*size|lot\s*size|(?<![a-z])size)\s*[:]?\s*([\d.,]+\s*(?:kg|KG|Kg|g|L|l|lt|liters?|litres?|لتر|كجم|كيلو|ton|طن|units?|vials?|bottles?)?)/i,
};
const RESULT_VALUE = String.raw`(-?\d+(?:[.,]\d+)?\s*(?:%|ppm|mg\/?\w*|IU\/?\w*|cfu\/?\w*)?|conforms?|complies|positive|negative|pass(?:es)?|sterile|non[- ]?pyrogenic|absent|مطابق(?:ة)?|سلبي|إيجابي|N\/A|n\.a\.|not\s+applicable|لا\s+ينطبق)`;
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A test's name and its short forms, longest first: "Appearance / colour" → [it, "Appearance", "colour"]; "Assay (Vit E)" → [it, "Assay"] */
export function testAliases(t) {
  const name = String(t || "").trim();
  const out = new Set([name]);
  const head = name.split(/\s*[/(،,]\s*/)[0].trim();
  if (head.length >= 2) out.add(head);
  for (const part of name.split(/\s*\/\s*/)) if (part.trim().length >= 2 && !/[()]/.test(part)) out.add(part.trim());
  // "Identification test" → identification, "pH value" → pH
  const first = head.split(/\s+/)[0];
  if (/^(appearance|identification|identity|assay|ph|sterility|pyrogens?|endotoxins?|moisture|density|colou?r|odou?r|solubility|clarity)$/i.test(first || "")) out.add(first);
  return [...out].filter(Boolean).sort((a, b) => b.length - a.length);
}

const MONTHS_EN = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "01/10/2026" (day first) / "10/2026" / "2026-10-01" → ISO date, or null */
export function isoOf(s) {
  const t = String(s || "").trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/);
  if (m) {
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    const d = Number(m[1]);
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  m = t.match(/^(\d{1,2})[\/.\-](\d{4})$/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) return `${m[2]}-${String(Number(m[1])).padStart(2, "0")}-01`;
  // a month by name: "Oct-26", "Oct 2026", "October-2026" (27 Nov QA: the MO prints PRODUCTION DATE Oct-26)
  m = t.match(/^([A-Za-z]{3,9})\.?[\s\-\/,]+(\d{2}|\d{4})$/);
  const mon = m ? MONTHS_EN.findIndex((x) => m[1].toLowerCase().startsWith(x)) : -1;
  if (mon >= 0) return `${m[2].length === 2 ? `20${m[2]}` : m[2]}-${String(mon + 1).padStart(2, "0")}-01`;
  return null;
}

/**
 * One chat line → per product: { product|null, batchNo, productionDate, expiryDate, batchSize, results: { normTest: value } }
 * products: known names (the longest one written in a part wins); tests: the test names still missing.
 */
export function parseBatchLine(text, { products = [], tests = [] } = {}) {
  const out = [];
  const segments = String(text || "").split(/[\n;؛]+/).map((s) => s.trim()).filter(Boolean);
  const names = [...products].sort((a, b) => b.length - a.length);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    const product = names.find((n) => lower.includes(String(n).toLowerCase())) || null;
    const rest = product ? seg.replace(new RegExp(escapeRe(product), "i"), " ") : seg;
    const a = { product, results: {} };
    for (const [k, re] of Object.entries(RE)) {
      const m = rest.match(re);
      if (m) a[k] = m[1].trim();
    }
    for (const t of new Set(tests)) {
      // the test's name or a short form of it ("Appearance / colour" → appearance, "Assay (Vit E)" → assay)
      for (const name of testAliases(t)) {
        const m = rest.match(new RegExp(`(?:^|[\\s—\\-–,،:(])${escapeRe(name)}\\s*[:=]?\\s*${RESULT_VALUE}(?=$|[\\s,،;؛)—–])`, "i"));
        if (m) {
          a.results[normTest(t)] = m[1].trim();
          break;
        }
      }
    }
    if (a.batchNo || a.productionDate || a.expiryDate || a.batchSize || Object.keys(a.results).length) out.push(a);
  }
  return out;
}

/** "36 months from the production date" / "3 years" / "24 شهر" → months, or null */
export function validityMonths(v) {
  const m = String(v || "").match(/(\d+)\s*(months?|month|شهر|شهور|أشهر|years?|year|سنة|سنوات|سنين)/i);
  if (!m) return null;
  return /year|سن/i.test(m[2]) ? Number(m[1]) * 12 : Number(m[1]);
}
const addMonths = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
};

/** One certificate's changes from an answer → { changes: { key: printed }, filled: [label], computed: [label] } */
async function changesFor(cert, answer, values) {
  const fields = await listFields(cert.templateVersionId);
  const product = cert.productId ? await prisma.product.findUnique({ where: { id: cert.productId }, select: { validity: true } }) : null;
  const prodIso = answer.productionDate ? isoOf(answer.productionDate) : null;
  let expIso = answer.expiryDate ? isoOf(answer.expiryDate) : null;
  const computed = [];
  // expiry = a real production date + the product's validity (only when the person didn't give it)
  if (!expIso && prodIso && validityMonths(product?.validity)) {
    expIso = addMonths(prodIso, validityMonths(product.validity));
    computed.push("expiryDate");
  }
  const changes = {};
  const filled = [];
  const computedKeys = {}; // key → the formula (shown «محسوب» with it)
  const warnings = []; // a result outside its specification (27 Nov QA: pH 7.5 against "3.0 – 6.0" passed silently)
  const roles = {}; // key → its role (batchNo, productionDate…): where a document-given value came from
  for (const f of fields) {
    const cur = values?.[f.key];
    if (!cur || cur.kind === "group" || cur.origin === "manual") continue; // never over what a person typed
    const { role, test } = fieldRole(f);
    let raw = null;
    if (role === "batchNo") raw = answer.batchNo;
    else if (role === "batchSize") raw = answer.batchSize;
    else if (role === "productionDate") raw = prodIso;
    else if (role === "expiryDate") raw = expIso;
    else if (role === "result") raw = answer.results?.[normTest(test)] ?? null;
    if (!raw) continue;
    // a date typed without a day ("10/2026") is printed as typed where the format would add one (retest 1 Dec: values exactly as typed)
    const typed = role === "productionDate" ? answer.productionDate : role === "expiryDate" && !computed.includes("expiryDate") ? answer.expiryDate : null;
    const fmt = f.format || { date: "DD/MM/YYYY" };
    const noDay = typed && !/^\d{4}-\d{2}-\d{2}$/.test(String(typed).trim()) && !/^\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}$/.test(String(typed).trim());
    const printed = role === "productionDate" || role === "expiryDate" ? (noDay && /D/.test(String(fmt.date || "")) ? String(typed).trim() : applyFormat(raw, fmt).value) : raw;
    changes[f.key] = printed;
    roles[f.key] = role;
    filled.push(f.label);
    if (role === "result") {
      const specKey = f.specFieldKey || f.key.replace(/^result_/, "spec_");
      const spec = values?.[specKey]?.value;
      if (spec && inSpec(printed, spec) === false) warnings.push({ key: f.key, label: test || f.label, value: printed, spec });
    }
    if (role === "expiryDate" && computed.includes("expiryDate")) computedKeys[f.key] = `${prodIso} + ${validityMonths(product.validity)} شهر (${product.validity})`;
  }
  return { changes, filled, computed, computedKeys, warnings, roles };
}

/**
 * Apply a parsed answer to drafts. answers: parseBatchLine's output. A part naming a product goes to
 * that product's drafts; one part without a product goes to the drafts when they are all one product.
 * → [{ certificateId, product, filled: [label], computed, skipped? }]
 */
export async function applyAnswer({ companyId, userId = null, certificateIds, answers, dryRun = false }) {
  const certs = await prisma.certificate.findMany({ where: { id: { in: certificateIds }, companyId }, include: { product: { select: { name: true } } } });
  const productNames = new Set(certs.map((c) => c.product?.name).filter(Boolean));
  const results = [];
  for (const c of certs) {
    const mine = answers.find((a) => a.product && c.product?.name && a.product.toLowerCase() === c.product.name.toLowerCase()) || (answers.length === 1 && !answers[0].product && productNames.size <= 1 ? answers[0] : null);
    if (!mine) {
      results.push({ certificateId: c.id, product: c.product?.name || null, filled: [], skipped: answers.some((a) => !a.product) && productNames.size > 1 ? "which_product" : "not_named" });
      continue;
    }
    if (c.status === "final") {
      results.push({ certificateId: c.id, product: c.product?.name || null, filled: [], skipped: "final" });
      continue;
    }
    const v = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: c.id, versionNumber: c.currentVersion } }, select: { values: true } });
    const { changes, filled, computed, computedKeys, warnings, roles } = await changesFor(c, mine, v?.values);
    // dryRun: what the card shows before the person presses it
    if (!dryRun && Object.keys(changes).length) {
      const out = await editValues(c.id, companyId, userId, { expectedVersion: c.currentVersion, changes });
      // a computed expiry says so, with its formula as the evidence (Phase 3: «محسوب»); a result outside its
      // specification carries `out_of_spec` (shown on the certificate; finalize needs a comment — reviewService)
      // a value a document gave (fromDocuments) names its file and page (acceptance #5: not "typed by hand")
      const sourced = mine.sources ? Object.keys(changes).filter((k) => !computedKeys[k] && mine.sources[roles[k]]) : [];
      if (Object.keys(computedKeys).length || warnings.length || sourced.length) {
        const row = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: c.id, versionNumber: out.version } }, select: { id: true, values: true } });
        if (row) {
          const values = { ...row.values };
          for (const k of sourced) if (values[k]) values[k] = { ...values[k], origin: "document", provenance: { ...(values[k].provenance || {}), ...mine.sources[roles[k]] } };
          for (const [k, formula] of Object.entries(computedKeys)) if (values[k]) values[k] = { ...values[k], provenance: { ...(values[k].provenance || {}), kind: "computed", formula } };
          for (const w of warnings) if (values[w.key]) values[w.key] = { ...values[w.key], flags: [...new Set([...(values[w.key].flags || []), "out_of_spec"])], spec: w.spec };
          await prisma.certificateVersion.update({ where: { id: row.id }, data: { values } });
        }
      }
    }
    results.push({ certificateId: c.id, product: c.product?.name || null, filled, computed, warnings, changes: dryRun ? changes : undefined });
  }
  return results;
}

/**
 * Batch facts a real manufacturing order / lab report of the company prints (harvest, confirmed) → the
 * drafts of those products, as if typed (one batch per product only: two batches → left for the person).
 * → applyAnswer's result
 */
export async function fromDocuments({ companyId, certificateIds }) {
  const certs = await prisma.certificate.findMany({ where: { id: { in: certificateIds }, companyId }, select: { productId: true, product: { select: { name: true } } } });
  const answers = [];
  for (const pid of new Set(certs.map((c) => c.productId).filter(Boolean))) {
    const facts = await prisma.harvestedFact.findMany({ where: { companyId, productId: pid, perBatch: true, reviewStatus: "confirmed", sourceType: { in: ["mo", "lab"] } } });
    const batches = new Set(facts.map((f) => f.batchNo).filter(Boolean));
    if (batches.size !== 1) continue;
    // a batch size only where a document prints "Batch Size" — an MO's QUANTITY column is a count of units
    // (27 Nov QA: OLIGOVET's 2400 became its batch size; its own COA says 240 KG)
    const pick = (k) => facts.find((f) => f.key === k && (k !== "batchSize" || /batch\s*size/i.test(f.snippet || "")))?.value ?? null;
    // a date the document gives once for all its lines (the MO's header "PRODUCTION DATE Oct-26") holds for
    // every batch line of that document, with the same evidence
    const docDate = async (k) => {
      if (pick(k)) return pick(k);
      // (the same MO dropped three times is three stored files: every copy of it must agree)
      const files = [...new Set(facts.map((f) => f.fileId).filter(Boolean))];
      const names = [...new Set(facts.map((f) => f.fileName).filter(Boolean))];
      if (!files.length || names.length !== 1) return null;
      const all = await prisma.harvestedFact.findMany({ where: { companyId, fileId: { in: files }, key: k, reviewStatus: "confirmed" }, select: { value: true } });
      const distinct = new Set(all.map((f) => String(f.value).trim()));
      return distinct.size === 1 ? [...distinct][0] : null;
    };
    const results = Object.fromEntries(facts.filter((f) => f.key.startsWith("result:")).map((f) => [normTest(f.key.slice(7)), String(f.value)]));
    // where each value is printed: its own fact, else the document's header fact of that key (same file)
    const factOf = async (k) => facts.find((f) => f.key === k) || (await prisma.harvestedFact.findFirst({ where: { companyId, key: k, reviewStatus: "confirmed", fileId: { in: facts.map((f) => f.fileId).filter(Boolean) } } }));
    const src = (f) => (f ? { kind: "document", source: f.sourceType, file: f.fileName || null, page: f.page ?? null, quote: f.snippet ? String(f.snippet).slice(0, 200) : null } : null);
    const batchFact = facts.find((f) => f.batchNo) || null;
    const sources = Object.fromEntries(Object.entries({ batchNo: src(batchFact), productionDate: src(await factOf("productionDate")), expiryDate: src(await factOf("expiryDate")), batchSize: src(await factOf("batchSize")) }).filter(([, v]) => v));
    answers.push({ product: certs.find((c) => c.productId === pid)?.product?.name || null, batchNo: [...batches][0], productionDate: await docDate("productionDate"), expiryDate: await docDate("expiryDate"), batchSize: pick("batchSize"), results, sources });
  }
  if (!answers.length) return Object.assign([], { notes: [] });
  const results = await applyAnswer({ companyId, certificateIds, answers: answers.filter((a) => a.product) });
  // the document's batch number shaped unlike the design's sample (MADADD2610001 vs MADADD02610001): both shown,
  // printed as the document prints it — the person says once if the company writes it differently
  const notes = [];
  const certRows = await prisma.certificate.findMany({ where: { id: { in: certificateIds } }, select: { templateVersionId: true } });
  const samples = await prisma.templateField.findMany({ where: { versionId: { in: [...new Set(certRows.map((c) => c.templateVersionId))] }, source: { path: ["path"], equals: "batchNo" } }, select: { sampleValue: true } });
  const shape = (s) => String(s || "").replace(/[A-Za-z]/g, "A").replace(/\d/g, "9");
  for (const a of answers) {
    const s = samples.find((x) => x.sampleValue && /^[A-Za-z]+/.exec(x.sampleValue)?.[0] === /^[A-Za-z]+/.exec(a.batchNo || "")?.[0]);
    if (s && shape(s.sampleValue) !== shape(a.batchNo)) notes.push(`رقم التشغيلة في أمر التصنيع ${a.batchNo} وشكله في نموذج الشهادة ${s.sampleValue} — اتكتب زي أمر التصنيع. لو الشركة بتكتبه بشكل تاني قولنا مرة واحدة.`);
  }
  return Object.assign(results, { notes: [...new Set(notes)] });
}

// ── a field's label in Arabic (27 Nov QA: the chat card listed "comp 13 name") ─────────────────────────────
const LABEL_AR = [
  [/^Ingredient (\d+) amount$/i, (m) => `كمية المكوّن ${m[1]}`],
  [/^Ingredient (\d+) unit$/i, (m) => `وحدة المكوّن ${m[1]}`],
  [/^Ingredient (\d+)$/i, (m) => `المكوّن ${m[1]}`],
  [/^Composition basis$/i, () => "أساس التركيبة"],
  [/^Batch (?:number|no\.?)$/i, () => "رقم التشغيلة"],
  [/^Batch size$/i, () => "حجم التشغيلة"],
  [/^(?:Manufacturing|Production) date$/i, () => "تاريخ الإنتاج"],
  [/^Expiry date$/i, () => "تاريخ الانتهاء"],
  [/^Document number$/i, () => "رقم الشهادة"],
  [/^Issue date$/i, () => "تاريخ الإصدار"],
  [/^Product name$/i, () => "اسم المنتج"],
  [/^Consignee name$/i, () => "اسم المستلم"],
  [/^Consignee address(?: \(line \d+\))?$/i, () => "عنوان المستلم"],
  [/^Consignee (?:country)$/i, () => "دولة المستلم"],
  [/^Consignee (?:phone)$/i, () => "تليفون المستلم"],
  [/^Exporter name$/i, () => "اسم المصدّر"],
  [/^(.+) result$/i, (m) => `نتيجة ${m[1]}`],
  [/^(.+) specification$/i, (m) => `مواصفة ${m[1]}`],
];
/** A template field's label → Arabic (a known label), else the label itself (never its key) */
/**
 * Where a stored value came from, for the card (28 Nov prod test: "filled on every certificate: Batch size,
 * pH result…" while they were empty) → { kind: file | product | company | request | person | data_check |
 * estimate | date | rule | other, file?, page? } | null (fixed text / the number — nothing was filled)
 */
export function whereFrom(v) {
  const p = v?.provenance || {};
  if (p.file || p.fileName) return { kind: "file", file: p.file || p.fileName, page: p.page ?? null };
  if (p.estimated || (v?.flags || []).includes("estimated")) return { kind: "estimate" };
  if (["manual", "chat"].includes(v?.origin)) return { kind: "person" };
  if (v?.origin === "data_check") return { kind: "data_check" };
  if (p.kind === "rule" || p.kind === "computed") return { kind: "rule" };
  const k = v?.source?.kind;
  if (k === "static" || k === "docnumber") return null;
  return { kind: { product: "product", company: "company", invoice: "request", item: "request", today: "date" }[k] || "other" };
}

/** A version's filled places grouped by where they came from → [{ from, fields: [label] }] (empty ones never listed) */
export function filledFrom(values, labelOf) {
  const groups = new Map();
  for (const [k, v] of Object.entries(values || {})) {
    const has = v?.kind === "group" ? (v.rows || []).length > 0 : String(v?.value ?? "").trim() !== "";
    if (!has) continue;
    const from = whereFrom(v);
    if (!from) continue;
    const id = JSON.stringify(from);
    groups.set(id, { from, fields: [...new Set([...(groups.get(id)?.fields || []), labelOf(k)])] });
  }
  return [...groups.values()];
}

export function fieldLabelAr(f) {
  const label = String(f?.label || "").trim();
  for (const [re, ar] of LABEL_AR) {
    const m = label.match(re);
    if (m) return ar(m);
  }
  return label || String(f?.key || "").replace(/_/g, " ");
}
