import { prisma } from "../../../lib/prisma.js";
import { CertError, notFound } from "../errors.js";
import * as fileStore from "../storage/fileStore.js";
import { startGeneration, isBlocking } from "../generation/batchService.js";
import { usableTemplates } from "../generation/planService.js";
import { selectTemplates } from "../generation/templateSelector.js";
import { readinessMap } from "../templates/readinessService.js";
import { isLabResult } from "../inference/policy.js";
import { NO_RESULT } from "../labResults/emptyResults.js";
import { displayPack, packKey, samePack, splitNamePack } from "../matching/packNormalizer.js";
import { matchProductIds, REASONS } from "../../products/productSearchService.js";
import { COUNTRIES } from "../../assistant/countries.js";
import { applyConsignee } from "../generation/batchAnswer.js";

const STRONG_REASONS = ["exact", "nopunct", "alias"];

// the destination chosen on the New request page is the consignee's country when the customer names none
// (retest 1 Dec: Oman chosen, the HC said «Consignee country — empty»)
const destinationName = (code) => (code ? COUNTRIES.find((c) => c[0] === String(code).toUpperCase())?.[2] || null : null);
const withDestination = (header, code) => (header?.customerCountry || !destinationName(code) ? header : { ...header, customerCountry: destinationName(code) });

// The client's request → matrix (Dossira_Certificate_Workflow_EN §1, §3, §5): a request starts
// from an invoice, or from pasted names / a list / products picked from the catalogue. Its lines
// keep their order; an unclear name or pack is flagged for a person. One row per product × pack
// (and lot), one status cell per certificate asked (COA, COC, HC, FSC by default):
//   awaiting_inputs → draft → in_review → awaiting_authorization → approved → exported
// with what each cell still needs (a missing lab report holds only that COA).
// A request is an internal "direct" record (hidden from invoice lists), like every no-invoice run.

export const DEFAULT_CODES = ["COA", "COC", "HC", "FSC"];
export const CELL_STATUS = ["awaiting_inputs", "draft", "in_review", "awaiting_authorization", "approved", "exported"];
const clean = (v) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim());

/** "ADD-E120\nSULFARIM 100 mL" / "A, B" → [{ name }] in the order written */
export const linesFromText = (text) =>
  String(text || "")
    .split(/\r?\n|;|,(?![^(]*\))/)
    .map((s) => s.replace(/^\s*(?:\d+[.)-]\s*)?/, "").trim())
    .filter(Boolean)
    .map((name) => ({ name }));

/** One requested line → its product, or why a person must choose: { productId, status: matched | ambiguous | unmatched, candidates } */
async function matchLine(companyId, line) {
  if (line.productId) {
    const p = await prisma.product.findFirst({ where: { id: line.productId, companyId }, select: { id: true, name: true, packaging: true } });
    if (!p) throw new CertError("NOT_FOUND", "Product not found!", 404);
    return { productId: p.id, name: p.name, status: "matched", candidates: [] };
  }
  // Phase 4: name AND pack — "OLIGOVET 1L" is never linked to OLIGOVET 100 mL; the asked pack stays on the line.
  // The name is found by the New request page's own search (retest 1 Dec: pasted "hrespi 5L" wasn't found while the
  // search box found H-RESPI): exact → without dash → alias → prefix → Arabic spelling → similar → ingredient.
  const split = splitNamePack(clean(line.name) || "");
  const name = split.name;
  if (!name) return { productId: null, name: "", status: "unmatched", candidates: [], pack: null };
  const pack = clean(line.packing) ? displayPack(line.packing) : split.pack;
  const hits = await matchProductIds(companyId, name);
  if (!hits.size) return { productId: null, name, status: "unmatched", candidates: [], pack };
  const rows = await prisma.product.findMany({ where: { companyId, id: { in: [...hits.keys()] } }, select: { id: true, name: true, packaging: true, productCode: true } });
  const rank = (p) => REASONS.indexOf(hits.get(p.id).reason);
  rows.sort((a, b) => rank(a) - rank(b) || hits.get(b.id).score - hits.get(a.id).score);
  const packOf = (p) => p.packaging || splitNamePack(p.name).pack;
  const exact = rows.filter((p) => STRONG_REASONS.includes(hits.get(p.id).reason));
  const view = (p) => ({ id: p.id, name: p.name, packaging: p.packaging, productCode: p.productCode, reason: hits.get(p.id).reason });
  if (exact.length) {
    // one name (every pack of it) — the strongest layer only
    const top = exact.filter((p) => rank(p) === rank(exact[0]));
    if (pack) {
      const byPack = top.filter((p) => samePack(packOf(p), pack));
      if (byPack.length === 1) return { productId: byPack[0].id, name: byPack[0].name, status: "matched", candidates: [], pack, reason: hits.get(byPack[0].id).reason };
      // the product exists, not in this pack: a new pack of it (one click), or another pack if that was meant
      if (!byPack.length) return { productId: null, name, status: "new_pack", candidates: top.slice(0, 8).map(view), pack };
      return { productId: null, name, status: "ambiguous", candidates: byPack.slice(0, 8).map(view), pack };
    }
    if (top.length === 1) return { productId: top[0].id, name: top[0].name, status: "matched", candidates: [], pack: packOf(top[0]) || null, reason: hits.get(top[0].id).reason };
    return { productId: null, name, status: "ambiguous", candidates: top.slice(0, 8).map(view), pack };
  }
  // only a close name: a person confirms it (the asked pack first)
  const close = pack ? [...rows.filter((p) => samePack(packOf(p), pack)), ...rows.filter((p) => !samePack(packOf(p), pack))] : rows;
  return { productId: null, name, status: "ambiguous", candidates: close.slice(0, 8).map(view), pack };
}

/**
 * POST /certificate-requests/:id/lines/:lineId/new-pack { fromProductId } — «أضف عبوة جديدة لنفس المنتج»:
 * a pack variant of the product — its composition, composition basis (the basis never depends on the pack)
 * and descriptive data copied, its package the asked one — and the line linked to it.
 */
export async function addPackVariant(id, companyId, lineId, { fromProductId }) {
  const inv = await loadRequest(id, companyId);
  const line = inv.items.find((i) => i.id === lineId);
  if (!line) throw notFound("Request line");
  const pack = line.data?.packing ? displayPack(line.data.packing) : null;
  if (!pack) throw new CertError("PACK_REQUIRED", "This line names no pack size", 400);
  const src = await prisma.product.findFirst({ where: { id: fromProductId, companyId: inv.companyId } });
  if (!src) throw notFound("Product");
  const existing = await prisma.product.findMany({ where: { companyId: inv.companyId, name: src.name }, select: { id: true, packaging: true } });
  let variant = existing.find((p) => samePack(p.packaging, pack));
  if (!variant) {
    const COPY = ["name", "productCode", "description", "indications", "targetSpecies", "physicalForm", "appearance", "activeIngredients", "validity", "compositionBasis", "dosage", "mixingInstructions", "withdrawalPeriod", "contraindications", "userSafety", "storage", "registrationNumber", "origin", "producer", "specifications", "routeOfAdmin", "dosageForm", "strength", "productType", "prescriptionStatus", "categoryId", "brandId", "productForm"]; // productForm: the COC's «Product Form» (27 Nov QA: a variant made then lacked it)
    const data = Object.fromEntries(COPY.filter((k) => src[k] !== null && src[k] !== undefined).map((k) => [k, src[k]]));
    variant = await prisma.product.create({ data: { ...data, companyId: inv.companyId, packaging: pack, sourceProductId: src.id, fieldProvenance: { ...(src.fieldProvenance || {}), packaging: { tier: "manual", source: "request", note: `pack variant of ${src.packaging || src.name}`, at: new Date().toISOString() } } } });
  }
  return resolveLine(id, companyId, lineId, { productId: variant.id });
}

/**
 * POST /certificate-requests { companyId, text? | lines?: [{ productId? | name, packing?, lotNo?, lotSize?, lotUnit?, quantity? }],
 *   certificateCodes? (default COA, COC, HC, FSC), country?, customer?, language?, templateIds? } → the request with its matrix
 * customer: the consignee an HC / FSC prints; language: the output language asked for (kept on the request);
 * templateIds: a chosen template per type — it is used for that type instead of the most specific one
 */
export async function createRequest({ companyId, userId = null, text = null, lines = [], certificateCodes = null, country = null, customer = null, language = null, templateIds = [], issueDate = null, sourceInvoiceId = null, rememberDefaults = false, meta = null, reviewed = false }) {
  const wanted = [...(lines || []), ...linesFromText(text)];
  if (!wanted.length) throw new CertError("LINES_REQUIRED", "Paste the product names, or choose the products", 400);
  if (wanted.length > 200) throw new CertError("TOO_MANY_LINES", "At most 200 lines in one request", 400);
  const codes = [...new Set((certificateCodes?.length ? certificateCodes : DEFAULT_CODES).map((c) => String(c).toUpperCase()))];
  const types = await prisma.certificateType.findMany({ where: { companyId, code: { in: codes }, isActive: true }, select: { id: true, code: true } });
  const chosen = await chosenTemplates(companyId, templateIds, types);
  if (issueDate && (!/^\d{4}-\d{2}-\d{2}$/.test(issueDate) || Number.isNaN(new Date(issueDate).getTime()))) throw new CertError("INVALID_DATE", "issueDate is YYYY-MM-DD (or empty for today)", 400);
  // New request page (30 Nov): the lines of an uploaded invoice — the invoice is the company's
  const fromInvoice = sourceInvoiceId ? await prisma.invoice.findFirst({ where: { id: sourceInvoiceId, companyId }, select: { id: true, header: true } }) : null;
  if (sourceInvoiceId && !fromInvoice) throw notFound("Invoice");
  const matched = [];
  for (const l of wanted) matched.push({ line: l, m: await matchLine(companyId, l) });
  const source = await fileStore.putFile({ companyId, kind: "direct_request", buffer: Buffer.from(JSON.stringify({ kind: "certificate_request", lines: wanted, codes, by: userId, at: new Date().toISOString() }, null, 2)), mimeType: "application/json", originalName: `request ${wanted.length} products.json`, ext: "json" });
  const today = new Date().toISOString().slice(0, 10);
  const invoice = await prisma.invoice.create({
    data: {
      companyId,
      origin: "direct",
      status: matched.every((x) => x.m.status === "matched") ? "ready" : "review",
      sourceFileId: source.id,
      country: clean(country)?.toUpperCase().slice(0, 2) || null,
      certificateTypeIds: types.map((t) => t.id),
      // meta (28 Nov, a chat drop): { conversationId, intakeBatchIds } — a second drop of the conversation adds to it
      header: {
        invoiceNumber: null,
        invoiceDate: { iso: today, raw: today },
        direct: true,
        ...withDestination(consigneeOf(customer), clean(country)?.toUpperCase().slice(0, 2) || null),
        ...(fromInvoice ? { invoiceNumber: fromInvoice.header?.invoiceNumber || null } : {}),
        request: { codes, ...(language ? { language } : {}), ...(chosen.length ? { templateIds: chosen } : {}), ...(issueDate ? { issueDate } : {}), ...(fromInvoice ? { sourceInvoiceId: fromInvoice.id } : {}), ...(meta || {}) },
      },
      headerExtracted: {},
      uploadedByUserId: userId,
      ...(reviewed ? { reviewedAt: new Date(), reviewedByUserId: userId } : {}),
      items: {
        create: matched.map(({ line, m }, i) => ({
          lineNo: i + 1,
          productId: m.productId,
          matchStatus: m.status === "matched" ? "matched" : "unmatched",
          matchMethod: "user",
          dataExtracted: {},
          data: { name: m.name || clean(line.name) || "", code: null, batchNo: clean(line.lotNo), productionDate: null, expiryDate: null, quantity: clean(line.quantity), unit: null, packing: m.pack || (clean(line.packing) ? displayPack(line.packing) : null), extra: { lotSize: clean(line.lotSize), lotUnit: clean(line.lotUnit), asked: clean(line.name), match: m.status, candidates: m.candidates } },
        })),
      },
    },
  });
  // «Remember for <company>»: the settings become the company's defaults on the New request page
  if (rememberDefaults) await saveRequestDefaults(companyId, { customer: consigneeOf(customer), country: clean(country)?.toUpperCase().slice(0, 2) || null, language: language || null, codes });
  return getRequest(invoice.id, companyId);
}

/** The New request page's defaults of a company: { customer, country, language, codes } (certificateSettings.requestDefaults) */
export async function saveRequestDefaults(companyId, defaults) {
  const co = await prisma.company.findUnique({ where: { id: companyId }, select: { certificateSettings: true } });
  if (!co) throw notFound("Company");
  await prisma.company.update({ where: { id: companyId }, data: { certificateSettings: { ...(co.certificateSettings || {}), requestDefaults: { ...defaults, savedAt: new Date().toISOString() } } } });
}

/**
 * POST /certificate-requests/preview { companyId, text } — the pasted names matched before the request is
 * opened (New request page, «Paste names»): one row per name, in the order written; a name in several packs
 * is `ambiguous` with one candidate per pack — it never blocks the other lines. Nothing is written.
 * → { lines: [{ asked, pack, status: matched | ambiguous | new_pack | unmatched, productId?, name?, candidates[] }] }
 */
export async function previewLines({ companyId, text }) {
  const wanted = linesFromText(text);
  if (!wanted.length) throw new CertError("LINES_REQUIRED", "Paste the product names", 400);
  if (wanted.length > 200) throw new CertError("TOO_MANY_LINES", "At most 200 lines in one request", 400);
  const lines = [];
  for (const l of wanted) {
    const m = await matchLine(companyId, l);
    lines.push({ asked: l.name, pack: m.pack || null, status: m.status, ...(m.productId ? { productId: m.productId, name: m.name, reason: m.reason || null } : {}), candidates: m.candidates || [] });
  }
  return { lines };
}

const consigneeOf = (c) => Object.fromEntries(["customerName", "customerAddress", "customerCountry", "customerPhone"].map((k) => [k, clean(c?.[k])]).filter(([, v]) => v));

/** The templates chosen on the form: the company's, active, of a type asked for, one per type — else 400 */
async function chosenTemplates(companyId, ids = [], types = []) {
  if (!ids?.length) return [];
  const rows = await prisma.certificateTemplate.findMany({ where: { id: { in: ids }, companyId, archivedAt: null }, select: { id: true, name: true, certificateTypeId: true, activeVersionId: true } });
  for (const id of ids) {
    const t = rows.find((r) => r.id === id);
    if (!t) throw new CertError("TEMPLATE_NOT_FOUND", "A chosen template isn't one of this company's", 400);
    if (!t.activeVersionId) throw new CertError("TEMPLATE_NOT_READY", `Template «${t.name}» has no active version`, 400);
    if (!types.some((x) => x.id === t.certificateTypeId)) throw new CertError("TEMPLATE_TYPE_NOT_ASKED", `Template «${t.name}» is of a type this request doesn't ask for`, 400);
  }
  const perType = new Set(rows.map((r) => r.certificateTypeId));
  if (perType.size !== rows.length) throw new CertError("TEMPLATE_TWICE", "Choose at most one template per certificate type", 400);
  return rows.map((r) => r.id);
}

/** The conversation's open request for this company (the latest), or null — a second drop adds to it */
export async function conversationRequest({ companyId, conversationId }) {
  if (!conversationId) return null;
  return prisma.invoice.findFirst({ where: { companyId, origin: "direct", header: { path: ["request", "conversationId"], equals: conversationId } }, orderBy: { createdAt: "desc" }, select: { id: true, header: true } });
}

// QA 27 Nov (re-test): the same ADDVET files dropped 4 times made 4 identical requests. A drop of
// the same files (by content) for the same company soon after an earlier one reuses its request.
export const SAME_FILES_HOURS = Number(process.env.EXPRESS_SAME_FILES_HOURS) || 24;

/** The request an earlier Express drop of the same files made for this company (within SAME_FILES_HOURS), or null */
export async function sameFilesRequest({ companyId, batchId, hours = SAME_FILES_HOURS }) {
  const shasOf = (items) => [...new Set(items.filter((i) => !i.parentId && i.sha256).map((i) => i.sha256))].sort().join(",");
  const mine = shasOf(await prisma.intakeItem.findMany({ where: { batchId }, select: { parentId: true, sha256: true } }));
  if (!mine) return null;
  const since = new Date(Date.now() - hours * 3600_000);
  const earlier = await prisma.intakeBatch.findMany({ where: { id: { not: batchId }, mode: "express", createdAt: { gte: since } }, orderBy: { createdAt: "desc" }, take: 50, select: { id: true, express: true, items: { select: { parentId: true, sha256: true } } } });
  for (const b of earlier) {
    const requestId = b.express?.generation?.requestId;
    if (!requestId || shasOf(b.items) !== mine) continue;
    const inv = await prisma.invoice.findFirst({ where: { id: requestId, companyId, origin: "direct" }, select: { id: true, header: true } });
    if (inv) return inv;
  }
  return null;
}

/**
 * Item 11 (28 Nov): the same products asked again for the same company soon after (other files, or
 * by name only) — the latest request made within `hours` whose products are exactly these, or null.
 * The card says so and offers «افتح الطلب» / «طلب جديد»; nothing is made twice silently.
 */
export async function sameProductsRequest({ companyId, productIds, exceptIds = [], hours = SAME_FILES_HOURS }) {
  const mine = [...new Set(productIds.filter(Boolean))].sort().join(",");
  if (!mine) return null;
  const since = new Date(Date.now() - hours * 3600_000);
  const recent = await prisma.invoice.findMany({ where: { companyId, origin: "direct", createdAt: { gte: since }, id: { notIn: exceptIds } }, orderBy: { createdAt: "desc" }, take: 30, select: { id: true, header: true, items: { select: { productId: true } } } });
  return recent.find((r) => [...new Set(r.items.map((i) => i.productId).filter(Boolean))].sort().join(",") === mine) || null;
}

/**
 * Add lines (products not on the request yet) and certificate types to a request.
 * lines: [{ productId, packing?, quantity?, lotNo? }] → { newItemIds, newCodes }
 */
export async function addToRequest(id, companyId, { lines = [], certificateCodes = [], intakeBatchId = null }) {
  const inv = await loadRequest(id, companyId);
  const have = new Set(inv.items.map((i) => `${i.productId}|${packKey(i.data?.packing)}`));
  const fresh = lines.filter((l) => l.productId && !have.has(`${l.productId}|${packKey(l.packing)}`));
  const codes = inv.header?.request?.codes || DEFAULT_CODES;
  const newCodes = [...new Set(certificateCodes.map((c) => String(c).toUpperCase()))].filter((c) => !codes.includes(c));
  const newItemIds = [];
  let lineNo = inv.items.reduce((n, i) => Math.max(n, i.lineNo || 0), 0);
  for (const l of fresh) {
    const m = await matchLine(companyId, l);
    const row = await prisma.invoiceItem.create({ data: { invoiceId: id, lineNo: ++lineNo, productId: m.productId, matchStatus: m.status === "matched" ? "matched" : "unmatched", matchMethod: "user", dataExtracted: {}, data: { name: m.name || "", code: null, batchNo: clean(l.lotNo), productionDate: null, expiryDate: null, quantity: clean(l.quantity), unit: null, packing: m.pack || (clean(l.packing) ? displayPack(l.packing) : null), extra: { asked: m.name, match: m.status, candidates: m.candidates } } } });
    newItemIds.push(row.id);
  }
  const allCodes = [...codes, ...newCodes];
  const types = await prisma.certificateType.findMany({ where: { companyId: inv.companyId, code: { in: allCodes }, isActive: true }, select: { id: true } });
  const header = { ...inv.header, request: { ...(inv.header?.request || {}), codes: allCodes, intakeBatchIds: [...new Set([...(inv.header?.request?.intakeBatchIds || []), ...(intakeBatchId ? [intakeBatchId] : [])])] } };
  await prisma.invoice.update({ where: { id }, data: { header, certificateTypeIds: types.map((t) => t.id) } });
  return { newItemIds, newCodes };
}

async function loadRequest(id, companyId) {
  const inv = await prisma.invoice.findUnique({ where: { id }, include: { items: { orderBy: { lineNo: "asc" }, include: { product: { select: { id: true, name: true, packaging: true, brandId: true } } } } } });
  if (!inv || (companyId && inv.companyId !== companyId) || inv.origin !== "direct") throw notFound("Certificate request");
  return inv;
}

/**
 * PATCH /certificate-requests/:id { issueDate?: "YYYY-MM-DD" | null, customer?, country? } — one issue date for all its
 * certificates (Phase 3); a customer / destination changed later reaches the request's DRAFTS only (an approved or final
 * certificate keeps what it printed — a change there is a new revision).
 */
export async function setRequestOptions(id, companyId, { issueDate, customer, country } = {}, userId = null) {
  const inv = await loadRequest(id, companyId);
  if (issueDate !== undefined && issueDate !== null && (typeof issueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(issueDate) || Number.isNaN(new Date(issueDate).getTime()))) throw new CertError("INVALID_DATE", "issueDate is YYYY-MM-DD (or null for today)", 400);
  let header = { ...inv.header, ...(issueDate !== undefined ? { request: { ...(inv.header?.request || {}), issueDate: issueDate || null } } : {}) };
  const code = country !== undefined ? clean(country)?.toUpperCase().slice(0, 2) || null : inv.country;
  const partyChanged = customer !== undefined || country !== undefined;
  if (customer !== undefined) {
    for (const k of PARTY_KEYS) delete header[k];
    header = { ...header, ...consigneeOf(customer) };
  }
  // a country that only came from the old destination follows the new one
  if (country !== undefined && customer === undefined && header.customerCountry === destinationName(inv.country)) delete header.customerCountry;
  if (partyChanged) header = withDestination(header, code);
  await prisma.invoice.update({ where: { id }, data: { header, ...(country !== undefined ? { country: code } : {}) } });
  if (partyChanged) {
    const drafts = await prisma.certificate.findMany({ where: { invoiceId: id, status: "draft" }, select: { id: true } });
    const party = Object.fromEntries(PARTY_KEYS.map((k) => [k, header[k] || ""]));
    if (drafts.length) await applyConsignee({ companyId: inv.companyId, userId, certificateIds: drafts.map((d) => d.id), consignee: party });
  }
  return getRequest(id, companyId);
}
const PARTY_KEYS = ["customerName", "customerAddress", "customerCountry", "customerPhone"];

/** PATCH /certificate-requests/:id/lines/:lineId { productId } — a person picks the product of an unclear line */
export async function resolveLine(id, companyId, lineId, { productId }) {
  const inv = await loadRequest(id, companyId);
  const line = inv.items.find((i) => i.id === lineId);
  if (!line) throw notFound("Request line");
  const p = await prisma.product.findFirst({ where: { id: productId, companyId: inv.companyId }, select: { id: true, name: true } });
  if (!p) throw notFound("Product");
  await prisma.invoiceItem.update({ where: { id: lineId }, data: { productId: p.id, matchStatus: "matched", data: { ...line.data, name: p.name, extra: { ...(line.data?.extra || {}), match: "matched", candidates: [] } } } });
  const open = await prisma.invoiceItem.count({ where: { invoiceId: id, matchStatus: { not: "matched" } } });
  if (!open && inv.status === "review") await prisma.invoice.update({ where: { id }, data: { status: "ready", reviewedAt: new Date() } });
  return getRequest(id, companyId);
}

/** POST /certificate-requests/:id/generate — drafts for every matched line × asked type that has a ready template */
export async function generateRequest(id, companyId, userId) {
  const inv = await loadRequest(id, companyId);
  // New request page (30 Nov): an unclear line never blocks the others — the matched lines are made now,
  // an unclear one once its product is chosen (a later «Make the certificates» makes only what isn't made yet)
  const matched = inv.items.filter((i) => i.matchStatus === "matched");
  if (!matched.length) throw new CertError("LINES_UNCLEAR", "Choose the product of every unclear line first", 409, { lines: inv.items.map((i) => i.id) });
  if (inv.status === "review") await prisma.invoice.update({ where: { id }, data: { status: "ready", reviewedAt: new Date() } });
  // an older request: the destination's country joins its consignee before the drafts are made
  const header = withDestination(inv.header || {}, inv.country);
  if (header !== inv.header) await prisma.invoice.update({ where: { id }, data: { header } });
  const made = await prisma.certificateItem.findMany({ where: { certificate: { invoiceId: id, status: { notIn: ["failed", "void"] } } }, select: { invoiceItemId: true } });
  if (!made.length) return startGeneration(id, inv.companyId, userId);
  const done = new Set(made.map((m) => m.invoiceItemId));
  const fresh = matched.filter((i) => !done.has(i.id)).map((i) => i.id);
  if (!fresh.length) throw new CertError("NOTHING_TO_GENERATE", "Every line already has its certificates", 409);
  return startGeneration(id, inv.companyId, userId, { only: { itemIds: fresh, codes: [] } });
}

// ── the matrix ───────────────────────────────────────────────────────────────
const MISSING_AR = {
  no_type: "الشركة مفيهاش النوع ده",
  no_template: "مفيش قالب شغّال للنوع ده",
  not_ready: "القالب فيه أماكن متغيرة مش متحددة",
  unmatched: "اختار المنتج الأول",
  not_generated: "لسه متعملتش — دوس «طلّع الشهادات»",
  failed: "فشلت وهي بتتعمل",
  lab_report: "تقرير المعمل ناقص",
  composition: "التركيبة ناقصة في المنتج",
  value: "ناقص",
  layout: "كلام أطول من مكانه في التصميم",
  new_pack: "العبوة دي مش موجودة — أضفها كعبوة جديدة لنفس المنتج",
};

// a value really missing (vs. one that is there but doesn't fit its place) — an empty COA result is one (28 Nov)
const DATA_FLAGS = new Set(["missing", "sample_value", "unconfirmed", NO_RESULT]);

// the same, in English (28 Nov prod test: the missing list and outstanding.txt follow the page's language)
const MISSING_EN = {
  no_type: "The company has no such certificate type",
  no_template: "No working template for this type",
  not_ready: "The template has varying places not marked yet",
  unmatched: "Choose the product first",
  not_generated: "Not made yet — press Make certificates",
  failed: "Failed while being made",
  lab_report: "Lab report missing",
  composition: "The product's composition is missing",
  value: "Missing",
  layout: "Text longer than its place in the design",
  new_pack: "This pack doesn't exist — add it as a new pack of the product",
};

// what a cell with nothing missing still needs before it can be delivered
const STEP_NEED = { draft: "محتاجة تتبعت للمراجعة وتتعتمد", in_review: "في المراجعة", awaiting_authorization: "مستنية الاعتماد" };
const STEP_NEED_EN = { draft: "To be sent to review and approved", in_review: "In review", awaiting_authorization: "Waiting for approval" };

/** A certificate's open inputs: its blocking values, a lab result's grouped as the missing lab report */
async function missingOf(cert) {
  if (!cert.currentVersion) return [];
  const [v, fields] = await Promise.all([
    prisma.certificateVersion.findFirst({ where: { certificateId: cert.id, versionNumber: cert.currentVersion }, select: { values: true } }),
    prisma.templateField.findMany({ where: { versionId: cert.templateVersionId }, select: { key: true, label: true, isLabResult: true, dataCategory: true, role: true } }),
  ]);
  // Phase 1: a Certificate of Composition never waits for a lab report — its table is the product's composition
  const isComposition = cert.certificateType?.code === "COC";
  const composition = [];
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const out = [];
  const lab = [];
  const values = new Map(); // label → keys (a design's 30 "Analysis result" blanks are one line, with a count)
  const layout = [];
  for (const [k, x] of Object.entries(v?.values || {})) {
    if (!(x.flags || []).some(isBlocking)) continue;
    const f = byKey.get(k);
    // a value that is there but doesn't fit its place (overflow, a missing glyph) is a layout issue, never
    // "missing data" (27 Nov QA: COCs with their whole composition showed «التركيبة ناقصة في المنتج»)
    if (!(x.flags || []).some((fl) => DATA_FLAGS.has(fl))) {
      layout.push(f?.label || k);
      continue;
    }
    if (f && String(f.role || "").startsWith("composition_")) composition.push(k);
    else if (f && isLabResult(f) && !isComposition) lab.push(f.label || k);
    else values.set(f?.label || k, [...(values.get(f?.label || k) || []), k]);
  }
  const counted = (labels) => [...labels.reduce((m, l) => m.set(l, (m.get(l) || 0) + 1), new Map())].map(([l, n]) => (n > 1 ? `${l} ×${n}` : l));
  for (const [label, keys] of values) out.push({ code: "value", field: keys[0], fields: keys, label, ar: `${MISSING_AR.value}: ${label}${keys.length > 1 ? ` ×${keys.length}` : ""}`, en: `${MISSING_EN.value}: ${label}${keys.length > 1 ? ` ×${keys.length}` : ""}` });
  if (lab.length) out.unshift({ code: "lab_report", fields: lab, ar: `${MISSING_AR.lab_report} (${counted(lab).join("، ")})`, en: `${MISSING_EN.lab_report} (${counted(lab).join(", ")})` });
  if (composition.length) out.unshift({ code: "composition", fields: composition, ar: MISSING_AR.composition, en: MISSING_EN.composition });
  if (layout.length) out.push({ code: "layout", fields: layout, ar: `${MISSING_AR.layout}: ${counted(layout).join("، ")}`, en: `${MISSING_EN.layout}: ${counted(layout).join(", ")}` });
  return out;
}

/**
 * A cell's certificates (one type, one line) → { approved, working }: its latest APPROVED revision, and the
 * draft that is newer than it (a revision in progress) — or, with nothing approved, its latest draft
 * (28 Nov prod test: "Draft · revision 2" hid the approved revision 1).
 */
export function cellCertificates(list) {
  const newest = (a, b) => (b.revisionNumber ?? 1) - (a.revisionNumber ?? 1) || +new Date(b.createdAt) - +new Date(a.createdAt);
  const approved = list.filter((c) => c.status === "final").sort(newest)[0] || null;
  const open = list.filter((c) => c.status !== "final").sort(newest)[0] || null;
  const working = open && (!approved || (open.revisionNumber ?? 1) > (approved.revisionNumber ?? 1)) ? open : null;
  return { approved, working };
}

const statusOf = (c) => (c.status === "final" ? (c.exportedAt ? "exported" : "approved") : c.reviewStatus === "in_review" ? "in_review" : c.reviewStatus === "awaiting_authorization" ? "awaiting_authorization" : "draft");

/** GET /certificate-requests/:id → { request, codes, rows: [{ line…, cells: { COA: { status, certificateId?, missing[], comments[] } } }], outstanding[] } */
export async function getRequest(id, companyId) {
  const inv = await loadRequest(id, companyId);
  const codes = inv.header?.request?.codes || DEFAULT_CODES;
  const types = await prisma.certificateType.findMany({ where: { companyId: inv.companyId, code: { in: codes } }, select: { id: true, code: true, isActive: true } });
  const typeOf = new Map(types.map((t) => [t.code, t]));
  const certs = await prisma.certificate.findMany({ where: { invoiceId: id, status: { notIn: ["pending", "void"] } }, include: { items: { select: { invoiceItemId: true } }, certificateType: { select: { code: true } } }, orderBy: [{ revisionNumber: "desc" }, { createdAt: "desc" }] });
  // which template each line × type would use, and whether it's ready
  const templates = await usableTemplates({ companyId: inv.companyId });
  const plan = selectTemplates({ invoice: { country: inv.country, brandId: inv.brandId, certificateTypeIds: types.map((t) => t.id), templateIds: inv.header?.request?.templateIds || null }, items: inv.items.filter((i) => i.productId).map((i) => ({ ...i, product: i.product })), templates });
  const ready = await readinessMap(plan.entries.map((e) => e.templateVersionId));
  const rows = [];
  const outstanding = [];
  // a certificate shared by several lines (one HC / FSC for the request) is ONE thing still missing, not one per line
  // (retest 1 Dec: 4 lines → "16 still missing"; 4 COA + 4 COC + 1 HC + 1 FSC = 10)
  const counted = new Set();
  for (const line of inv.items) {
    const cells = {};
    for (const code of codes) {
      const t = typeOf.get(code);
      const { approved, working } = cellCertificates(t ? certs.filter((c) => c.certificateTypeId === t.id && c.items.some((x) => x.invoiceItemId === line.id)) : []);
      const cert = approved || working;
      // a revision in progress beside the approved one: «revision 2 in progress»
      const inProgress = approved && working ? { certificateId: working.id, revision: working.revisionNumber, status: working.status === "failed" ? "failed" : statusOf(working) } : null;
      let cell;
      if (cert && cert.status === "failed") cell = { status: "awaiting_inputs", certificateId: cert.id, missing: [{ code: "failed", ar: `${MISSING_AR.failed}: ${cert.error || ""}`.trim(), en: `${MISSING_EN.failed}: ${cert.error || ""}`.trim() }] };
      else if (cert) {
        const missing = cert.status === "final" ? [] : await missingOf(cert);
        cell = { status: missing.length ? "awaiting_inputs" : statusOf(cert), certificateId: cert.id, revision: cert.revisionNumber, ...(inProgress ? { inProgress } : {}), shared: cert.items.length > 1, covers: cert.items.length, missing, comments: (cert.reviewComments || []).filter((c) => !c.resolvedAt && !c.action && String(c.comment || "").trim()), ...(cert.isExperimentSample ? { experiment: true } : {}) };
      } else {
        const entry = t && plan.entries.find((e) => e.certificateTypeId === t.id && e.invoiceItemIds.includes(line.id));
        const why = !line.productId ? (line.data?.extra?.match === "new_pack" ? "new_pack" : "unmatched") : !t ? "no_type" : !entry ? "no_template" : !ready[entry.templateVersionId]?.ready ? "not_ready" : "not_generated";
        // no active template: said plainly, per type (27 Nov QA: the FSC template is off until it passes its check)
        // a type with no template, or one whose template isn't ready yet: the same words as the drop's card,
        // in both languages (acceptance #10 — "not_ready" said only an Arabic generic line)
        const text = why === "no_template" || why === "not_ready" ? { ar: `قالب الـ ${code} لسه مش جاهز — متعملتش ${code}`, en: `${code} template isn't ready yet — no ${code} was made` } : { ar: MISSING_AR[why], en: MISSING_EN[why] };
        cell = { status: "awaiting_inputs", missing: [{ code: why, ...text, ...(why === "not_ready" ? { link: ready[entry.templateVersionId].link } : {}) }] };
      }
      cells[code] = cell;
      const shareEntry = !cert && t ? plan.entries.find((e) => e.certificateTypeId === t.id && e.invoiceItemIds.includes(line.id) && e.scope === "per_invoice") : null;
      const once = cert ? `cert:${cert.id}` : shareEntry ? `entry:${code}:${shareEntry.templateVersionId}` : null;
      if (once && counted.has(once)) continue;
      if (once) counted.add(once);
      if (!["approved", "exported"].includes(cell.status)) outstanding.push({ lineNo: line.lineNo, product: line.product?.name || line.data?.name, code, status: cell.status, needs: cell.missing?.length ? cell.missing.map((m) => m.ar) : [STEP_NEED[cell.status]].filter(Boolean), needsEn: cell.missing?.length ? cell.missing.map((m) => m.en || m.ar) : [STEP_NEED_EN[cell.status]].filter(Boolean) });
    }
    rows.push({
      lineId: line.id,
      lineNo: line.lineNo,
      productId: line.productId,
      product: line.product?.name || line.data?.name || "",
      asked: line.data?.extra?.asked || null,
      packing: line.data?.packing || line.product?.packaging || null,
      lot: line.data?.batchNo || null,
      lotSize: line.data?.extra?.lotSize || null,
      lotUnit: line.data?.extra?.lotUnit || null,
      match: line.matchStatus === "matched" ? "matched" : line.data?.extra?.match || "unmatched",
      candidates: line.matchStatus === "matched" ? [] : line.data?.extra?.candidates || [],
      cells,
    });
  }
  const batch = await prisma.certificateBatch.findFirst({ where: { invoiceId: id }, orderBy: { createdAt: "desc" }, select: { id: true, status: true, zipFileId: true, combinedPdfFileId: true } });
  return { request: { id: inv.id, companyId: inv.companyId, status: inv.status, country: inv.country, createdAt: inv.createdAt, issueDate: inv.header?.request?.issueDate || null, customer: consigneeOf(inv.header), language: inv.header?.request?.language || null, templateIds: inv.header?.request?.templateIds || [] }, codes, rows, outstanding, batch: batch ? { id: batch.id, status: batch.status, zip: !!batch.zipFileId, combinedPdf: !!batch.combinedPdfFileId } : null };
}

/**
 * GET /certificate-requests — the requests list (UI plan, 27 Nov: "/certificates/requests" showed "Invalid
 * UUID"; a request could only be found through a chat link). Newest first. Codes and numbers only — the page
 * words them in the UI language.
 * → { items: [{ id, company, products: [{ name, pack }], codes, types: { COA: { total, final, draft, failed } },
 *               status: new|in_progress|ready, consignee, createdAt, updatedAt }], total, page, pageSize }
 */
export async function listRequests(scopeCompanyId, { companyId = null, page = 1, pageSize = 25 } = {}) {
  const where = { origin: "direct", ...(scopeCompanyId ? { companyId: scopeCompanyId } : companyId ? { companyId } : {}) };
  const take = Math.min(100, Math.max(1, Number(pageSize) || 25));
  const skip = (Math.max(1, Number(page) || 1) - 1) * take;
  const [total, rows] = await Promise.all([
    prisma.invoice.count({ where }),
    prisma.invoice.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      skip,
      take,
      select: {
        id: true,
        header: true,
        createdAt: true,
        updatedAt: true,
        company: { select: { id: true, name: true } },
        items: { orderBy: { lineNo: "asc" }, select: { id: true, data: true, product: { select: { name: true, packaging: true } } } },
        certificates: { where: { status: { notIn: ["pending", "superseded", "void"] } }, select: { id: true, status: true, revisionNumber: true, createdAt: true, certificateType: { select: { code: true } }, items: { select: { invoiceItemId: true } } } },
      },
    }),
  ]);
  const items = rows.map((r) => {
    const codes = r.header?.request?.codes || DEFAULT_CODES;
    // progress: one cell per line × type, whatever revisions it went through (28 Nov prod test: 2 products
    // showed COC 1/3 — an approved revision 1 and its draft revision 2 counted twice)
    const types = Object.fromEntries(codes.map((c) => [c, { total: 0, final: 0, draft: 0, failed: 0 }]));
    for (const code of new Set([...codes, ...r.certificates.map((c) => c.certificateType.code)])) {
      const t = (types[code] ||= { total: 0, final: 0, draft: 0, failed: 0 });
      const seenCert = new Set(); // one HC for 3 lines is "HC 0/1", not 0/3 (retest 1 Dec)
      for (const line of r.items) {
        const { approved, working } = cellCertificates(r.certificates.filter((c) => c.certificateType.code === code && c.items.some((x) => x.invoiceItemId === line.id)));
        const cert = approved || working;
        if (!cert || seenCert.has(cert.id)) continue;
        seenCert.add(cert.id);
        t.total++;
        if (cert.status === "final") t.final++;
        else if (cert.status === "failed") t.failed++;
        else t.draft++;
      }
    }
    const made = Object.values(types).reduce((n, t) => n + t.total, 0);
    const done = Object.values(types).every((t) => t.total > 0 && t.final === t.total);
    const seen = new Set();
    const products = r.items
      .map((i) => ({ name: i.product?.name || i.data?.name || null, pack: i.product?.packaging || i.data?.packing || null }))
      .filter((p) => p.name && !seen.has(`${p.name}|${p.pack}`) && seen.add(`${p.name}|${p.pack}`));
    return {
      id: r.id,
      company: r.company,
      products,
      codes,
      types,
      status: !made ? "new" : done ? "ready" : "in_progress",
      consignee: r.header?.customerName || null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  });
  return { items, total, page: Math.max(1, Number(page) || 1), pageSize: take };
}
