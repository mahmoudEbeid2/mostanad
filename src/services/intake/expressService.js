import { prisma } from "../../lib/prisma.js";
import { startPrepare, activateVersion, cloneVersion } from "../certificates/templates/prepareService.js";
import { generateForProducts } from "../certificates/direct/directService.js";
import { startExportZip } from "../certificates/certificates/editService.js";
import { enqueueRaw, QUEUES } from "../certificates/jobs/queues.js";
import { templateFromItem, adoptDuplicates } from "./intakeExecute.js";
import { getReadiness } from "../certificates/templates/readinessService.js";
import { fieldsForAreas, testRowFields } from "../certificates/templates/autoMap.js";
import { applyPageDiff } from "../certificates/templates/pageDiff.js";
import { harvestGate, HARVEST_WAIT_MS } from "../harvest/harvestAi.js";
import { createRequest, addToRequest, conversationRequest, sameFilesRequest, sameProductsRequest } from "../certificates/workflow/requestService.js";
import { startGeneration, isBlocking } from "../certificates/generation/batchService.js";
import { inferProductGaps } from "../harvest/harvestInfer.js";
import { fromDocuments, missingFor, missingMessageAr, setRequestConsignee, fieldLabelAr, filledFrom } from "../certificates/generation/batchAnswer.js";
import { numberingQuestionAr } from "../certificates/generation/docNumbers.js";
import { KNOWN_TYPES, findType } from "../certificates/templates/fromFiles.js";
import { createType } from "../certificates/types/certificateTypeService.js";
import { enableGroups } from "../certificates/templates/templateService.js";
import { listFields, replaceFields } from "../certificates/templates/fieldService.js";
import { productTableFrom, numberedTable } from "../certificates/templates/productTable.js";
import { partyFields, splitPartyBlock } from "../certificates/templates/partyBlocks.js";
import { splitNamePack, samePack } from "../certificates/matching/packNormalizer.js";
import { brandScore } from "../brandMatch.js";
import { emptyResultKeys, rowName, emptyResultsLineAr, emptyResultsBlock } from "../certificates/labResults/emptyResults.js";

/**
 * Readiness (26 Nov): an automatic template's places that look variable and that no field
 * covers (the issued certificate's batch, dates, results…) become BLANK fields — empty and
 * flagged on every draft, never printed as they are. → how many were added
 */
export async function blankOpenAreas(versionId, companyId, { extraAreas = [] } = {}) {
  const r = await getReadiness(versionId, companyId);
  // + the lines the page diff saw change between the file's pages that no rule found (Phase 2)
  const open = [...r.areas.filter((a) => !a.staticConfirmed), ...extraAreas.filter((x) => !r.areas.some((a) => a.lineId === x.lineId))];
  const [version, company, existing, last] = await Promise.all([
    prisma.templateVersion.findUnique({ where: { id: versionId }, select: { lines: true } }),
    prisma.company.findUnique({ where: { id: companyId }, select: { name: true, profile: true } }),
    prisma.templateField.findMany({ where: { versionId }, select: { key: true, lineId: true } }),
    prisma.templateField.aggregate({ where: { versionId }, _max: { sortOrder: true } }),
  ]);
  // the party blocks (EXPORTER / CONSIGNEE): every line of them a field — the company record and the
  // shipment's invoice, never the sample's consignee; they claim their lines before the rules' places
  const marked = new Set(existing.map((f) => f.lineId));
  const parties = partyFields(version.lines || [], { companyNames: [company?.profile?.producerName, company?.name] }).filter((f) => !marked.has(f.lineId));
  const partyLines = new Set(parties.map((f) => f.lineId));
  // 28 Nov: each place filled from what it is (product data, composition row, specification, document
  // number, issue date, batch fact); only what nothing can fill stays a flagged blank
  const type = await prisma.templateVersion.findUnique({ where: { id: versionId }, select: { template: { select: { certificateType: { select: { code: true } } } } } });
  const byRules = fieldsForAreas(open.filter((a) => !partyLines.has(a.lineId)), version.lines || [], { dateFormat: company?.profile?.dateFormat || null, certCode: type?.template?.certificateType?.code || null });
  // a COA row no rule marked ("Sterility Sterile Conforms"): its result was printed from the sample (27 Nov QA)
  const covered = new Set([...marked, ...partyLines, ...open.map((a) => a.lineId), ...byRules.map((f) => f.lineId)]);
  const mapped = [...parties, ...byRules, ...testRowFields(version.lines || [], covered)];
  if (!mapped.length) return 0;
  const taken = new Set(existing.map((f) => f.key));
  const rows = mapped.map((f, i) => {
    let key = f.key;
    for (let n = 2; taken.has(key); n++) key = `${f.key}_${n}`;
    taken.add(key);
    return {
      versionId, key, label: f.label, page: f.page, lineId: f.lineId, charStart: f.charStart, charEnd: f.charEnd, sampleValue: f.sampleValue,
      source: f.source, format: f.format ?? undefined, required: f.required !== false, origin: "detected", confirmed: false, sortOrder: (last._max.sortOrder ?? 0) + i + 1, role: f.role || null, align: f.align || "left",
      // a lab result, a batch fact, a document's own number / date never; a product's descriptive value may be estimated
      isBatchFact: !!f.isBatchFact, isLabResult: !!f.isLabResult, inferencePolicy: f.isBatchFact || f.isLabResult || f.source?.kind !== "product" ? "never" : "product_facts",
    };
  });
  // a lab result knows its specification (result_ph ↔ spec_ph): finalize compares them (27 Nov QA: pH 7.5
  // against "3.0 – 6.0" was never compared — no result was linked to its spec)
  const keys = new Set([...taken]);
  for (const r of rows) if (r.isLabResult && /^result_/.test(r.key) && keys.has(r.key.replace(/^result_/, "spec_"))) r.specFieldKey = r.key.replace(/^result_/, "spec_");
  await prisma.templateField.createMany({ data: rows });
  return rows.length;
}

// "Express" — an urgent order from the chat ("طلّعلي الشهادات دي لمنتجات MAXVET"): the
// drop is filed as usual (company, brand, products, types, templates, references — one
// click on the card), THEN, without anyone registering anything by hand:
//   templates  — each certificate design's suggested fields (the intake's follow-up) are
//                prepared and the template is used as is (activateVersion express: its
//                fields stay "to check", nothing is remembered). A design that lists several
//                products in one table (an FSC) is NOT used — its rows would be printed as
//                they are on every certificate; it is listed for a person to set up.
//   generate   — one run for every product of the drop × every type asked (or every type
//                it has a template for): drafts, batch/lab values only from the files or the
//                person's message — a missing one is a marked blank, never filled in.
//   files      — the ZIP and one combined PDF of the drafts.
// Everything made is recorded in intake_created (reviewedAt null = "Express — needs
// review"); certificates stay drafts until a person approves them.
// The `intakeExpress` job runs this; it throws "not ready" while something is still being
// made (BullMQ retries it), so each run advances the state saved in batch.express.

const NOT_READY = "express: still working";
const notReady = () => Object.assign(new Error(NOT_READY), { retry: true });

async function save(batchId, express) {
  await prisma.intakeBatch.update({ where: { id: batchId }, data: { express } });
  return express;
}

/** A design whose page lists several products in one table (an FSC listing 5 items): its rows can't be filled automatically. */
// A bundle (one certificate per page: ADDVET's 10-page COA / COC) is NOT a table — its template is its first page (Phase 7 found it)
const listable = (item) => !item.pageFrom && !(item.classification?.parts || []).length && !["bundle", "bundle_template"].includes(item.result?.plan?.action);
const normName = (s) => String(s || "").toUpperCase().replace(/[*•]/g, "").replace(/\s+/g, " ").trim();

/**
 * The products a design lists in one table: the ones the classification named, else (28 Nov: ADDVET's HC
 * "ATTACHED LIST" — the classification named none) the company's products printed as the design's own lines
 */
async function listedNames(item, versionId, companyId) {
  const named = item.classification?.productNames || [];
  if (named.length >= 2) return named;
  const v = await prisma.templateVersion.findUnique({ where: { id: versionId }, select: { lines: true } });
  const printed = new Set((v?.lines || []).map((l) => normName(l.text)));
  const products = await prisma.product.findMany({ where: { companyId }, select: { name: true } });
  return products.map((p) => p.name).filter((n) => normName(n).length >= 3 && printed.has(normName(n)));
}

// filed now, or a duplicate that took what its earlier filing became (intakeExecute.adoptDuplicates)
const usable = (i) => i.status === "done" || (i.status === "duplicate" && !!i.result?.reused);

async function record(batchId, entityType, row, companyId, itemId = null) {
  const exists = await prisma.intakeCreated.findFirst({ where: { batchId, entityType, entityId: row.id }, select: { id: true } });
  if (!exists) await prisma.intakeCreated.create({ data: { batchId, itemId, entityType, entityId: row.id, name: row.name, companyId } });
}

/**
 * A design listing several products (§7.8): a vector-background copy of the version (groups need
 * it), then its product column becomes one repeating row (productTableFrom) and the template one
 * certificate per order (per_invoice). → { cur, pending } — cur.tableReady once the copy has its row
 */
async function productTableStep(batch, item, t, cur, names) {
  const needsPerson = (why) => ({ cur: { ...cur, status: "needs_table", why: `lists ${names.length} products in one table: ${why} — set up its product rows on the template screen` }, pending: false });
  const base = await prisma.templateVersion.findUnique({ where: { id: t.versionId }, select: { status: true, backgroundFormat: true, template: { select: { companyId: true } } } });
  if (!base) return needsPerson("the template is gone");
  const companyId = base.template.companyId;
  if (!cur.tableVersionId) {
    if (["uploaded", "converting"].includes(base.status)) return { cur: { ...cur, status: "reading" }, pending: true };
    if (base.status !== "draft") return needsPerson(`its version is ${base.status}`);
    if (base.backgroundFormat === "svg") return { cur: { ...cur, tableVersionId: t.versionId, status: "table" }, pending: true };
    try {
      const copy = await enableGroups(t.versionId, companyId, batch.executedByUserId);
      return { cur: { ...cur, tableVersionId: copy.versionId, status: "table" }, pending: true };
    } catch (err) {
      return needsPerson(err.message);
    }
  }
  const v = await prisma.templateVersion.findUnique({ where: { id: cur.tableVersionId }, select: { id: true, status: true, lines: true } });
  if (!v || v.status === "failed") return needsPerson("its vector copy couldn't be made");
  if (["uploaded", "converting"].includes(v.status)) return { cur, pending: true };
  if (v.status !== "draft") return { cur: { ...cur, tableReady: true }, pending: false };
  const table = productTableFrom(v.lines || [], names);
  if (table.problem) return needsPerson(table.problem);
  // the plain fields suggested on the design stay, unless they sit on the table's row
  const rowLines = new Set(table.fields.map((f) => f.lineId));
  const plain = (await listFields(v.id)).filter((f) => !f.groupKey && !rowLines.has(f.lineId)).map(({ key, label, lineId, charStart, charEnd, sampleValue, source, format, required, align, origin, isLabResult, isBatchFact }) => ({ key, label, lineId, charStart, charEnd, sampleValue, source, format, required, align, origin, isLabResult, isBatchFact }));
  // invoice-line rows need a collective (per invoice) template: the scope first, then the fields
  const before = await prisma.certificateTemplate.findUnique({ where: { id: t.templateId }, select: { scope: true } });
  try {
    await prisma.certificateTemplate.update({ where: { id: t.templateId }, data: { scope: "per_invoice" } });
    try {
      await replaceFields(v.id, companyId, [...plain, ...table.fields], [table.group]);
    } catch (err) {
      // a list without table lines can't grow: its drawn rows are the most it prints (fixed rows; unused ones hidden)
      if (!/fixed rows/i.test(err.message)) throw err;
      await replaceFields(v.id, companyId, [...plain, ...table.fields], [{ ...table.group, mode: "fixed_rows", whenEmpty: "hide" }]);
    }
  } catch (err) {
    await prisma.certificateTemplate.update({ where: { id: t.templateId }, data: { scope: before.scope } }).catch(() => {});
    return needsPerson(err.message);
  }
  return { cur: { ...cur, tableReady: true, tableRows: table.rows }, pending: false };
}

/** Step 1: every certificate design of the drop → used as a template (or why not). → true when all are settled */
async function settleTemplates(batch, items, ex) {
  const templates = { ...(ex.templates || {}) };
  let pending = false;
  for (const item of items.filter((i) => usable(i) && i.result?.template?.versionId)) {
    let t = item.result.template;
    // a duplicate takes its template as it is now: the active version, not the draft its first filing
    // made (28 Nov: ADDVET's HC v1 — page 1 only, failed preparation — was mapped again on every drop)
    if (item.status === "duplicate") {
      const tpl = await prisma.certificateTemplate.findUnique({ where: { id: t.templateId }, select: { activeVersionId: true } });
      if (tpl?.activeVersionId && tpl.activeVersionId !== t.versionId) t = { ...t, versionId: tpl.activeVersionId, fields: "done" };
    }
    const key = t.versionId; // the card's row; the version worked on may be its product-table copy
    const cur0 = templates[key] || { code: t.code, file: item.name, templateId: t.templateId, link: item.result.link };
    if (["active", "needs_table", "failed", "no_fields"].includes(cur0.status)) {
      templates[key] = cur0;
      continue;
    }
    // a design listing several products in one table (an FSC, an HC's attached list): its rows
    // become ONE repeating row filled from each product, so one certificate covers them all
    let cur = cur0;
    const draft = !cur.tableReady && listable(item) && (await prisma.templateVersion.findUnique({ where: { id: t.versionId }, select: { status: true, template: { select: { companyId: true } } } }));
    const names = draft && ["draft", "uploaded", "converting"].includes(draft.status) ? cur.listNames || (await listedNames(item, t.versionId, draft.template.companyId)) : [];
    // or a numbered table under a column header, whatever products it lists (27 Nov QA: the FSC sample's 17
    // rows, one of them the company's — they printed on every FSC)
    const headerTable = names.length < 2 && draft?.status === "draft" && (cur.headerTable ?? !numberedTable((await prisma.templateVersion.findUnique({ where: { id: t.versionId }, select: { lines: true } }))?.lines || []).problem);
    if (names.length >= 2 || headerTable) {
      if (headerTable) cur = { ...cur, headerTable: true };
      cur = { ...cur, listNames: names };
      const step = await productTableStep(batch, item, t, cur, names);
      templates[key] = step.cur;
      if (step.pending) pending = true;
      if (!step.cur.tableReady) continue;
      cur = step.cur;
    }
    let vid = cur.remapVersionId || cur.tableVersionId || t.versionId;
    const setT = (v) => (templates[key] = { ...v, ...(cur.remapVersionId || cur.tableVersionId ? { link: `/certificates/templates/${t.templateId}/versions/${cur.remapVersionId || cur.tableVersionId}` } : {}) });
    let version = await prisma.templateVersion.findUnique({ where: { id: vid }, select: { status: true, error: true, prepareReport: true, template: { select: { companyId: true, name: true } } } });
    // 28 Nov (prod): a reused draft (a duplicate's earlier filing) whose preparation failed before — mapped by
    // older code — is never prepared again as it is: once, a copy without its old suggested / detected fields
    // is mapped with today's code and used instead (the old draft stays as it was)
    if (version?.status === "draft" && version.prepareReport && version.prepareReport.passed === false && !cur.remapVersionId) {
      try {
        const copy = await cloneVersion(vid, version.template.companyId, batch.executedByUserId);
        await prisma.templateField.deleteMany({ where: { versionId: copy.versionId, origin: { in: ["ai_suggested", "detected"] } } });
        cur.remapVersionId = copy.versionId;
        vid = copy.versionId;
        version = await prisma.templateVersion.findUnique({ where: { id: vid }, select: { status: true, error: true, prepareReport: true, template: { select: { companyId: true, name: true } } } });
        console.log(`[express] ${t.code}: v${copy.versionNumber} mapped again from a draft that failed preparation`);
      } catch (err) {
        setT({ ...cur, status: "failed", why: `the design didn't pass the preparation check before, and a new copy couldn't be made: ${err.message}` });
        continue;
      }
    }
    if (!version) {
      setT({ ...cur, status: "failed", why: "the template is gone" });
      continue;
    }
    const companyId = version.template.companyId;
    if (["uploaded", "converting", "preparing"].includes(version.status) || (!cur.tableVersionId && (t.fields === "pending" || t.fields === undefined))) {
      pending = true;
      setT({ ...cur, status: version.status === "preparing" ? "preparing" : "reading" });
      continue;
    }
    if (version.status === "failed") {
      setT({ ...cur, status: "failed", why: version.error || "the design couldn't be converted" });
      continue;
    }
    if (version.status === "draft") {
      if (cur.status === "preparing" && version.error) {
        setT({ ...cur, status: "failed", why: version.error });
        continue;
      }
      // prepared once and the quality check failed (back to draft, no error): never prepared again in a loop
      const failing = cur.status === "preparing" ? (version.prepareReport?.checks || []).filter((c) => !c.passed) : [];
      if (failing.length) {
        const keys = [...new Set(failing.flatMap((c) => c.failing || []))];
        const blanks = await prisma.templateField.findMany({ where: { versionId: vid, key: { in: keys.filter((k) => k.startsWith("blank_")) } }, select: { sampleValue: true } });
        setT({
          ...cur,
          status: "failed",
          why: blanks.length
            ? `these places couldn't be left blank automatically: ${blanks.map((b) => `"${b.sampleValue}"`).join(", ")} — mark them on the template screen (nothing from the file was printed)`
            : `the design didn't pass the preparation check (${failing.map((c) => c.label || c.id).join(", ")}) — open it on the template screen`,
        });
        continue;
      }
      // Phase 2: the file's pages of the same design compared — what's the same everywhere is the design
      // (marked static), what changes is a field
      let extraAreas = [];
      try {
        const diff = await applyPageDiff(vid, { fileId: item.fileId, page: item.result?.templatePage || item.pageFrom || 1 });
        extraAreas = diff.extra;
        if (diff.pagesCompared > 1) cur.pageDiff = { pages: diff.pagesCompared, static: diff.static, extra: diff.extra.length };
      } catch (err) {
        console.error(`[express] page diff of ${item.name}: ${err.message}`);
      }
      await blankOpenAreas(vid, companyId, { extraAreas });
      const count = await prisma.templateField.count({ where: { versionId: vid } });
      if (!count) {
        setT({ ...cur, status: "no_fields", why: t.fields?.why || "no field could be found on it — mark its fields on the template screen" });
        continue;
      }
      await startPrepare(vid, companyId);
      pending = true;
      setT({ ...cur, status: "preparing" });
      continue;
    }
    if (version.status === "ready") {
      try {
        await activateVersion(vid, companyId, batch.executedByUserId, { express: true });
      } catch (err) {
        setT({ ...cur, status: "failed", why: err.message });
        continue;
      }
    }
    // active (just now or before): its fields, for the card — what each draft will still need
    const fields = await prisma.templateField.findMany({ where: { versionId: vid }, select: { key: true, label: true, source: true, confirmed: true } });
    const toFill = fields.filter((f) => ["manual", "item"].includes(f.source?.kind)).map((f) => f.label || f.key);
    // «اتفعّل بالاقتراحات (37 حقل)»: activated with its suggestions as they are — a person confirms them later
    setT({ ...cur, status: "active", fields: fields.length, suggested: fields.filter((f) => !f.confirmed).length, toFill });
    await record(batch.id, "certificate_template", { id: t.templateId, name: version.template.name }, companyId, item.id);
  }
  ex.templates = templates;
  return !pending;
}

// an invoice still being read: the request waits for its lines (as long as the files' read, at most)
const INVOICE_DONE = ["review", "ready", "generated", "partially_failed", "failed"];

// ── the shipment's document (QA 27 Nov, acceptance #1 / #9) ────────────────────────────────────────────
// The MO / invoice of THIS shipment decides the request's lines (every one of its products, with its pack)
// and the HC's consignee. It is a document of the drop whose lines are products of the drop's files; with
// none in the drop, a document the company filed before whose batch numbers are the ones the drop's
// certificates print (MADADD02610001… on the COA pages = the MO's lines). An unrelated invoice (ROSHAN,
// Pakistan) in the same drop is never it. Without any, the files' products — each page with the pack it prints.
const baseName = (s) => splitNamePack(String(s || "")).name.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** The drop's own products (the files' links) → [{ id, name, packaging }] */
async function dropProducts(items, companyId) {
  const ids = [...new Set(items.filter((i) => usable(i) && i.companyId === companyId).flatMap((i) => i.result?.plan?.productIds || []))];
  return ids.length ? prisma.product.findMany({ where: { id: { in: ids }, companyId }, select: { id: true, name: true, packaging: true } }) : [];
}

/** A document line → the company's product it is: matched by the filing, else the drop's product of that name and pack */
async function lineProduct(line, companyId, mine) {
  if (line.productId) return line.productId;
  const name = String(line.data?.name || "").trim();
  if (!name) return null;
  const pack = line.data?.packing || splitNamePack(name).pack || null;
  const close = (p) => baseName(p.name) === baseName(name) || brandScore(splitNamePack(name).name, p.name) >= 0.8 || brandScore(p.name, splitNamePack(name).name) >= 0.8;
  // the drop's products first (the files this shipment came with), then the company's
  for (const pool of [mine, await prisma.product.findMany({ where: { companyId }, select: { id: true, name: true, packaging: true }, take: 2000 })]) {
    const hits = pool.filter(close);
    // the pack decides between the packs of one product; no pack printed and several → a person does
    const byPack = pack ? hits.filter((p) => samePack(p.packaging || splitNamePack(p.name).pack, pack)) : hits;
    if (byPack.length === 1) return byPack[0].id;
    if (hits.length) return null; // several, or the product but not in this pack (a person adds the pack)
  }
  return null;
}

/** The shipment's documents (filed invoices / MOs) → [invoice with items], or "wait" */
async function shipmentDocs(batch, items, companyId, ex) {
  const mine = await dropProducts(items, companyId);
  const inDrop = items.filter((i) => usable(i) && i.result?.invoiceId && !i.result?.attached).map((i) => i.result.invoiceId);
  let docs = inDrop.length ? await prisma.invoice.findMany({ where: { id: { in: [...new Set(inDrop)] }, companyId }, include: { items: { orderBy: { lineNo: "asc" } } } }) : [];
  if (docs.some((v) => !INVOICE_DONE.includes(v.status)) && Date.now() - new Date(ex.startedAt || batch.createdAt).getTime() < HARVEST_WAIT_MS) return "wait";
  // this shipment's: a line that is one of the drop's products (by the filing's match, or by name)
  const mineIds = new Set(mine.map((p) => p.id));
  const mineNames = new Set(mine.map((p) => baseName(p.name)));
  const ours = (v) => v.items.some((i) => (i.productId && mineIds.has(i.productId)) || mineNames.has(baseName(i.data?.name)));
  docs = docs.filter(ours);
  if (docs.length) return docs;
  // none in the drop: the filed document whose batch numbers the drop's certificates print
  const names = items.filter((i) => !i.parentId).map((i) => i.name);
  const printed = await prisma.harvestedFact.findMany({ where: { companyId, fileName: { in: names }, batchNo: { not: null } }, select: { batchNo: true } });
  const batches = [...new Set(printed.map((f) => String(f.batchNo).trim().toUpperCase()).filter((b) => b.length >= 5))];
  if (!batches.length) return [];
  const lines = await prisma.invoiceItem.findMany({ where: { invoice: { companyId, origin: { not: "direct" } } }, select: { invoiceId: true, data: true } });
  const hits = new Map();
  for (const l of lines) if (batches.includes(String(l.data?.batchNo || "").trim().toUpperCase())) hits.set(l.invoiceId, (hits.get(l.invoiceId) || 0) + 1);
  const best = [...hits.entries()].sort((a, b) => b[1] - a[1])[0];
  // at least 2 batch numbers in common (one could be a coincidence of formats)
  if (!best || best[1] < Math.min(2, batches.length)) return [];
  return prisma.invoice.findMany({ where: { id: best[0] }, include: { items: { orderBy: { lineNo: "asc" } } } });
}

/**
 * The request's lines: [{ productId?, name?, packing?, quantity?, lotNo? }] in order, or "wait".
 * The shipment's document defines them — every line, with its pack (a line the filing couldn't match is
 * matched to the drop's product by name and pack, else left for a person); otherwise the products the
 * files are about (each page with the pack it prints), plus those named in the message.
 */
export async function requestScope(batch, items, companyId, ex) {
  const docs = await shipmentDocs(batch, items, companyId, ex);
  if (docs === "wait") return "wait";
  if (docs.length) {
    const mine = await dropProducts(items, companyId);
    const lines = [];
    for (const v of docs)
      for (const i of v.items) {
        const productId = await lineProduct(i, companyId, mine);
        const packing = i.data?.packing || null;
        lines.push(productId ? { productId, packing, quantity: i.data?.quantity || null, lotNo: i.data?.batchNo || null } : { name: i.data?.name || "", packing, quantity: i.data?.quantity || null, lotNo: i.data?.batchNo || null });
      }
    if (lines.length) return lines;
  }
  const fromFiles = await printedPacks(items, companyId);
  const named = [];
  for (const n of ex.productNames || []) {
    const p = await prisma.product.findFirst({ where: { companyId, name: { equals: String(n).trim(), mode: "insensitive" } }, select: { id: true } });
    if (p) named.push(p.id);
  }
  return [...new Set([...fromFiles, ...named])].map((productId) => ({ productId }));
}

/**
 * The files' products, each page's product in the pack that page prints: a COC page of OLIGOVET printing
 * "100 mL" linked to OLIGOVET 1 L is OLIGOVET 100 mL (QA 27 Nov: the 1 L was added to the request).
 */
async function printedPacks(items, companyId) {
  const out = [];
  for (const i of items.filter((x) => usable(x) && x.companyId === companyId)) {
    const ids = i.result?.plan?.productIds || [];
    if (ids.length !== 1 || !i.pageFrom) {
      out.push(...ids);
      continue;
    }
    const file = i.name.split(" — ")[0];
    const fact = await prisma.harvestedFact.findFirst({ where: { companyId, key: "packaging", fileName: file, page: { gte: i.pageFrom, lte: i.pageTo || i.pageFrom } }, select: { value: true } });
    const printed = typeof fact?.value === "string" ? fact.value : fact?.value?.text || null;
    const p = printed ? await prisma.product.findUnique({ where: { id: ids[0] }, select: { id: true, name: true, packaging: true } }) : null;
    if (!p || !printed || samePack(p.packaging || splitNamePack(p.name).pack, printed)) {
      out.push(ids[0]);
      continue;
    }
    const siblings = await prisma.product.findMany({ where: { companyId, name: { startsWith: splitNamePack(p.name).name.split(/\s+/)[0], mode: "insensitive" } }, select: { id: true, name: true, packaging: true } });
    const twin = siblings.filter((s) => baseName(s.name) === baseName(p.name) && samePack(s.packaging || splitNamePack(s.name).pack, printed));
    out.push(twin.length === 1 ? twin[0].id : ids[0]);
  }
  return out;
}

/**
 * The consignee of the shipment: from an invoice of the drop whose lines are this shipment's products —
 * never an unrelated invoice's buyer (28 Nov: a Pakistani buyer's invoice in a drop for an Oman shipment).
 * → { customerName, … } | null
 */
export async function shipmentConsignee(batch, items, companyId, ex) {
  // the shipment's own document (in the drop, or filed before with these batch numbers) — never another buyer's
  const docs = await shipmentDocs(batch, items, companyId, ex);
  const covering = docs === "wait" ? null : docs.find((v) => v.header?.customerName);
  if (!covering) return null;
  const h = covering.header;
  const text = (x) => (typeof x === "string" ? x.trim() : "") || null;
  const out = { customerName: text(h.customerName), customerAddress: text(h.customerAddress), customerCountry: text(h.customerCountry), customerPhone: text(h.customerPhone) };
  // a document printing the whole party in its "Customer Name" cell (MADADD2610001): split by code, so the
  // name, address and phone print in their own places (a block that can't be split stays whole)
  const block = !out.customerAddress ? splitPartyBlock(out.customerName) : null;
  if (block && (block.address || block.phone || block.country)) {
    out.customerName = block.name;
    out.customerAddress = block.address || null;
    out.customerPhone = out.customerPhone || block.phone || null;
    out.customerCountry = out.customerCountry || block.country || null;
  }
  return out;
}

/** Step 2: one run for every product of the drop × the types (asked, or every one with a template now). */
async function generate(batch, items, ex) {
  const active = Object.values(ex.templates || {}).filter((t) => t.status === "active");
  const companyIds = [...new Set(items.filter((i) => usable(i) && i.companyId).map((i) => i.companyId))];
  const companyId = (active.length && (await prisma.certificateTemplate.findUnique({ where: { id: active[0].templateId }, select: { companyId: true } }))?.companyId) || companyIds[0] || null;
  if (!companyId) return { problem: "no company was filed", problemCode: "no_company" };
  const asked = (ex.requestedTypes || []).map((c) => String(c).toUpperCase());
  const codes = [...new Set((asked.length ? asked : active.map((t) => t.code)).filter(Boolean))];
  // the types asked for are the company's from now on (COC = Certificate of Composition, COO = Origin)
  for (const code of codes.filter((c) => KNOWN_TYPES[c])) {
    if (await findType(companyId, code)) continue;
    const t = await createType(companyId, { code, name: KNOWN_TYPES[code].name });
    await record(batch.id, "certificate_type", { id: t.id, name: `${t.code} · ${t.name}` }, companyId);
  }
  const types = await prisma.certificateType.findMany({ where: { companyId, code: { in: codes }, isActive: true }, select: { id: true, code: true } });
  // Part D (28 Nov): the request's lines — the drop's invoice decides them and their order; else the
  // products of the files and those named in the message
  const scope = await requestScope(batch, items, companyId, ex);
  if (scope === "wait") throw notReady();
  const productIds = [...new Set(scope.map((l) => l.productId).filter(Boolean))];
  const consignee = await shipmentConsignee(batch, items, companyId, ex);
  const missingTypes = codes.filter((c) => !types.some((t) => t.code === c));
  if (!productIds.length) return { companyId, problem: "no product was found in the files", problemCode: "no_products", missingTypes };
  if (!types.length) return { companyId, problem: `no certificate type ${codes.join(", ")} for this company`, problemCode: "no_types", missingTypes };
  // Part B (28 Nov): what no file states is estimated first (descriptive fields only, marked «مستنتج»),
  // so the drafts are filled — a model failure only leaves those fields empty
  let inferred = null;
  try {
    inferred = await inferProductGaps({ companyId, productIds });
  } catch (err) {
    console.error(`[express] inference for ${batch.id}: ${err.message}`);
  }
  const inferredSummary = inferred ? { asked: inferred.asked, filled: inferred.filled } : null;
  try {
    // what will be made, per product × type (the card's list) — computed, nothing created
    const dry = await generateForProducts({ companyId, products: productIds.map((productId) => ({ productId })), certificateTypeIds: types.map((t) => t.id), dryRun: true });
    const userId = batch.executedByUserId;
    // ONE certificate request per conversation: a second drop adds to it (only its new cells are made),
    // unless the person asked for a new one («طلب جديد»)
    // …and the same files dropped again soon (another conversation, a second drop) reuse the earlier request
    const inConversation = ex.newRequest ? null : await conversationRequest({ companyId, conversationId: batch.conversationId });
    const sameFiles = ex.newRequest || inConversation ? null : await sameFilesRequest({ companyId, batchId: batch.id });
    // item 11: other files (or names only) for exactly the same products, soon after → the same request
    const sameProducts = ex.newRequest || inConversation || sameFiles ? null : await sameProductsRequest({ companyId, productIds });
    const existing = inConversation || sameFiles || sameProducts;
    const reused = sameFiles ? { sameFiles: true } : sameProducts ? { sameProducts: true } : {};
    let requestId;
    let only = null;
    if (existing) {
      const r = await addToRequest(existing.id, companyId, { lines: scope, certificateCodes: types.map((t) => t.code), intakeBatchId: batch.id });
      requestId = existing.id;
      only = { itemIds: r.newItemIds, codes: r.newCodes };
      if (!r.newItemIds.length && !r.newCodes.length) {
        // nothing new to make: the earlier request's certificates are this drop's (never "0 certificates")
        const reusedCertificates = await prisma.certificate.count({ where: { invoiceId: requestId, status: { not: "failed" } } });
        return { companyId, requestId, invoiceId: requestId, addedToRequest: true, nothingNew: true, reusedCertificates, ...reused, planned: [], missing: [], missingTypes, inferred: inferredSummary };
      }
    } else {
      const req = await createRequest({ companyId, userId, lines: scope, certificateCodes: types.map((t) => t.code), meta: { conversationId: batch.conversationId || null, intakeBatchIds: [batch.id], express: { intakeBatchId: batch.id } }, reviewed: true });
      requestId = req.request.id;
    }
    // the consignee of the drop's invoice that covers this shipment (an HC's party block); none → asked once
    if (consignee) await setRequestConsignee(requestId, consignee);
    const out = await startGeneration(requestId, companyId, userId, only ? { only } : {});
    return { companyId, requestId, invoiceId: requestId, addedToRequest: !!existing, ...reused, certificateBatchId: out.batchId, taskId: out.taskId, planned: dry.planned, missing: dry.missing, missingTypes, inferred: inferredSummary };
  } catch (err) {
    const problemCode = err.code === "NOTHING_TO_GENERATE" ? "no_templates" : err.code === "TEMPLATE_NOT_READY" ? "template_not_ready" : "failed";
    return { companyId, problem: err.message, problemCode, missing: err.extra?.missing || [], missingTypes };
  }
}

// ── what each step really produced (26 Nov: every step showed a green check, 0 certificates) ──
const PROBLEM_AR = {
  no_company: "مفيش شركة اتسجلت من الملفات",
  no_products: "ملقيناش منتجات في الملفات",
  no_types: "الشركة مفيهاش أنواع الشهادات المطلوبة",
  no_templates: "مفيش قالب شغّال للأنواع المطلوبة",
  template_not_ready: "القالب لسه فيه أماكن متغيرة مش متحددة",
  failed: "حصل خطأ وإحنا بنطلّع الشهادات",
};

/** The drop's certificate files that are not a template yet (kept as evidence only, or skipped as duplicates). */
export function certificateFilesWithoutTemplate(items) {
  return items.filter((i) => !i.parentId && ["certificate_filled", "certificate_template"].includes(i.classification?.docType) && i.classification?.certCode && !i.result?.template && ["done", "duplicate"].includes(i.status));
}

/**
 * → [{ key, ok, status: ok|warn|fail, ar, en, fix? }] and the one-line summary. A step that made
 * nothing is never "ok"; it says why and what to do (fix: make_templates | open_templates | add_products).
 */
export function expressSteps(batch, items, ex) {
  const top = items.filter((i) => !i.parentId);
  const filed = top.filter((i) => i.status === "done").length;
  const dupes = top.filter((i) => i.status === "duplicate").length;
  const reused = top.filter((i) => i.status === "duplicate" && i.result?.reused).length;
  const failedItems = top.filter((i) => i.status === "failed").length;
  const tpl = Object.values(ex.templates || {});
  const active = tpl.filter((t) => t.status === "active").length;
  const certs = (ex.certificates || []).filter((c) => c.status !== "failed").length;
  const g = ex.generation || {};
  const canMake = certificateFilesWithoutTemplate(items).length > 0;
  const steps = [];
  steps.push({
    key: "filing",
    // a duplicate that reuses its earlier filing counts as filed (its template / products are used)
    status: !filed && !reused ? "fail" : dupes - reused || failedItems ? "warn" : "ok",
    ar: !filed && !reused ? "مفيش ملف اتسجل" : `اتسجل ${filed} ملف${reused ? ` · ${reused} متكرر اتسجل قبل كده واستخدمنا قالبه وبياناته` : ""}${dupes - reused ? ` · ${dupes - reused} متكرر اترفع قبل كده` : ""}${failedItems ? ` · ${failedItems} فشل` : ""}`,
    en: `${filed} filed${reused ? `, ${reused} filed before (its template and data reused)` : ""}${dupes - reused ? `, ${dupes - reused} already filed before` : ""}${failedItems ? `, ${failedItems} failed` : ""}`,
  });
  if (ex.stage && ex.stage !== "templates") {
    const notUsed = tpl.filter((t) => t.status !== "active");
    steps.push({
      key: "templates",
      status: !active ? "fail" : notUsed.length ? "warn" : "ok",
      ar: !tpl.length ? "مفيش ملف اتعمل منه قالب" : `${active} قالب شغّال${notUsed.length ? ` · ${notUsed.length} محتاج تظبيط (${notUsed.map((t) => t.code).join("، ")})` : ""}`,
      en: !tpl.length ? "no file became a template" : `${active} template(s) used${notUsed.length ? `, ${notUsed.length} need a person` : ""}`,
      ...(!active ? { fix: canMake ? "make_templates" : tpl.length ? "open_templates" : null } : {}),
    });
  }
  // the same files again (or nothing new in this conversation): the earlier request is reused — said so, with
  // its link, never "0 certificates — no active template" (28 Nov: said while the templates were active)
  const reusedRequest = g.nothingNew && g.requestId ? { link: `/certificates/requests/${g.requestId}`, certificates: g.reusedCertificates ?? null } : null;
  const notMade = reusedRequest ? [] : ex.notMade || (certs ? [] : notMadeTypes(ex.requestedTypes));
  if (ex.stage === "done" && reusedRequest) {
    const n = reusedRequest.certificates;
    const earlier = g.sameFiles ? "نفس الملفات اتبعتت قبل كده" : g.sameProducts ? "نفس المنتجات اتطلبت قبل كده" : "مفيش حاجة جديدة في الملفات دي";
    const earlierEn = g.sameFiles ? "The same files were sent before" : g.sameProducts ? "The same products were asked for before" : "Nothing new in these files";
    steps.push({ key: "certificates", status: "ok", link: reusedRequest.link, ar: `${earlier} — استخدمنا الطلب اللي اتعمل قبلها${n ? ` (${n} شهادة)` : ""}، افتحه`, en: `${earlierEn} — the earlier request was reused${n ? ` (${n} certificates)` : ""}; open it` });
  } else if (ex.stage === "done") {
    const why = g.problemCode ? PROBLEM_AR[g.problemCode] : !certs ? PROBLEM_AR.no_templates : null;
    const fix = !certs ? (g.problemCode === "no_products" ? "add_products" : g.problemCode === "template_not_ready" ? "open_templates" : canMake ? "make_templates" : "open_templates") : null;
    for (const n of notMade) steps.push({ key: `not_made_${n.code}`, status: "warn", ar: n.ar, en: n.en });
    steps.push({ key: "certificates", status: certs ? (g.missing?.length ? "warn" : "ok") : "fail", ar: certs ? `اتعمل ${certs} شهادة (مسودة)${g.missing?.length ? ` · ${g.missing.length} ناقصة قالب` : ""}` : `اتعمل 0 شهادات — ${why}`, en: certs ? `${certs} draft certificate(s)` : `0 certificates — ${g.problem || "no template"}`, ...(fix ? { fix } : {}) });
  }
  const FIX_AR = { make_templates: "اعمل قوالب من الملفات دي", open_templates: "افتح القوالب وحدد أماكنها", add_products: "ضيف المنتجات" };
  const last = steps[steps.length - 1];
  // nothing made for an asked type: the card's last line says which and why (27 Nov QA: "FSC template isn't ready yet")
  const summary =
    ex.stage === "done" && !certs && notMade.length
      ? { ok: false, ar: notMade.map((n) => n.ar).join(" · "), en: notMade.map((n) => n.en).join(" · ") }
      : ex.stage === "done" && reusedRequest ? { ok: true, ar: last.ar, en: last.en, link: reusedRequest.link }
      : ex.stage === "done" ? { ok: certs > 0, ar: certs ? last.ar : `${last.ar}${last.fix ? ` — ${FIX_AR[last.fix]}` : ""}`, en: last.en } : null;
  return { steps: steps.map((s) => ({ ...s, ok: s.status === "ok", ...(s.fix ? { fixAr: FIX_AR[s.fix] } : {}) })), summary };
}

/** The asked types no certificate was made for → [{ code, ar, en }] */
export function notMadeTypes(asked = [], made = new Set()) {
  return [...new Set((asked || []).map((c) => String(c).toUpperCase()))]
    .filter((c) => !made.has(c))
    .map((code) => ({ code, ar: `قالب الـ ${code} لسه مش جاهز — متعملتش ${code}`, en: `${code} template isn't ready yet — no ${code} was made` }));
}

/** Step 3: the drafts made → their list (what each still needs) + the ZIP / combined PDF. → true when finished */
async function collect(batch, ex) {
  const g = ex.generation;
  const cb = await prisma.certificateBatch.findUnique({ where: { id: g.certificateBatchId }, select: { status: true, zipFileId: true, combinedPdfFileId: true } });
  if (!cb || ["queued", "running"].includes(cb.status)) return false;
  // Part C (28 Nov): batch facts a real manufacturing order / lab report of the files prints — before the files are made
  if (!g.documentFacts) {
    try {
      const ids = (await prisma.certificate.findMany({ where: { batchId: g.certificateBatchId }, select: { id: true } })).map((c) => c.id);
      const r = await fromDocuments({ companyId: g.companyId, certificateIds: ids });
      g.documentFacts = { certificates: r.filter((x) => x.filled.length).length, values: r.reduce((n, x) => n + x.filled.length, 0), notes: r.notes || [] };
    } catch (err) {
      g.documentFacts = { error: err.message };
    }
  }
  if (!g.exportTaskId) {
    try {
      // the card's files are the drop's drafts, for review: stamped DRAFT (28 Nov prod test — a delivery is approved only)
      g.exportTaskId = (await startExportZip(g.certificateBatchId, g.companyId, { includeDrafts: true })).taskId;
    } catch (err) {
      g.exportProblem = err.message;
    }
    return false;
  }
  if (!cb.zipFileId && !g.exportProblem) {
    const task = await prisma.backgroundTask.findUnique({ where: { id: g.exportTaskId }, select: { status: true, error: true } });
    if (task?.status === "failed") g.exportProblem = task.error || "the files couldn't be made";
    else return false;
  }
  const certs = await prisma.certificate.findMany({ where: { batchId: g.certificateBatchId }, include: { certificateType: { select: { code: true } }, product: { select: { name: true } }, items: { include: { invoiceItem: { include: { product: { select: { name: true } } } } } } }, orderBy: { createdAt: "asc" } });
  const list = [];
  for (const c of certs) {
    const v = c.currentVersion ? await prisma.certificateVersion.findFirst({ where: { certificateId: c.id, versionNumber: c.currentVersion }, select: { values: true } }) : null;
    // what really blocks (a missing / sample value, a layout issue) by its Arabic label — never an optional row
    // the product doesn't use, an estimate or a fallback glyph (27 Nov QA: "comp 2 name … comp 18 unit")
    const labels = new Map((await prisma.templateField.findMany({ where: { versionId: c.templateVersionId }, select: { key: true, label: true } })).map((f) => [f.key, f]));
    const groupLabels = new Map((await prisma.templateGroup.findMany({ where: { versionId: c.templateVersionId }, select: { key: true, label: true } })).map((g) => [g.key, g]));
    const blankKeys = Object.entries(v?.values || {}).filter(([, x]) => (x?.flags || []).some(isBlocking)).map(([k]) => k);
    const blanks = [...new Set(blankKeys.map((k) => fieldLabelAr(labels.get(k) || groupLabels.get(k) || { key: k })))];
    // 28 Nov prod test: exactly what was filled, from where, and what is still empty — the same data as the
    // request's missing list (an empty COA result is one of them); English labels as the design names them
    const labelEn = (k) => (labels.get(k) || groupLabels.get(k))?.label || k.replace(/_/g, " ");
    const filled = filledFrom(v?.values, labelEn);
    const stillEmpty = [...new Set(blankKeys.map(labelEn))];
    const products = c.product ? [c.product.name] : c.items.map((i) => i.invoiceItem?.product?.name).filter(Boolean);
    // 28 Nov (owner): a COA's results nobody gave stay empty cells — the card says which, in one line
    // (the override's informational line only — by default an empty result is listed with the missing items)
    const emptyResults = emptyResultsBlock() ? [] : emptyResultKeys(v?.values).map((k) => rowName(labels.get(k) || { key: k }));
    list.push({ id: c.id, type: c.certificateType.code, products, status: c.status, error: c.error, blanks, stillEmpty, filled, emptyResults, emptyResultsAr: emptyResultsLineAr(emptyResults), ...(c.isExperimentSample ? { experiment: true } : {}) });
    await record(batch.id, "certificate", { id: c.id, name: `${c.certificateType.code} — ${products.join(", ")}` }, c.companyId);
  }
  ex.certificates = list;
  ex.files = { zip: !!cb.zipFileId, combinedPdf: !!cb.combinedPdfFileId };
  // what stays missing (batch facts, lab results — never estimated): ONE message, answerable in one line
  // (the whole request's open drafts — a second drop's request lists everything still missing, once)
  const open = g.requestId ? (await prisma.certificate.findMany({ where: { invoiceId: g.requestId, status: "draft" }, select: { id: true } })).map((c) => c.id) : certs.map((c) => c.id);
  const missing = await missingFor(open);
  // + asked once: a numbering nobody confirmed, a batch number shaped unlike the design's sample (Phase 3)
  const numbering = await numberingQuestionAr(g.companyId, [...new Set(list.map((c) => c.type))]);
  const ar = [missingMessageAr(missing), ...(g.documentFacts?.notes || []), numbering].filter(Boolean).join("\n\n") || null;
  ex.missing = { ar, certificates: missing.filter((m) => m.items.length).length, items: missing.reduce((n, m) => n + m.items.length, 0), list: missing };
  // the chat card's line: "قريت N ملف — شركة X — Y منتج — Z شهادة جاهزة — ناقص: …"
  const company = await prisma.company.findUnique({ where: { id: g.companyId }, select: { name: true } });
  const files = (await prisma.intakeItem.count({ where: { batchId: batch.id, parentId: null } })) || 0;
  const products = new Set(list.flatMap((c) => c.products));
  const ready = list.filter((c) => c.status === "draft" && !missing.some((m) => m.certificateId === c.id && m.items.length)).length;
  // a type asked for that made nothing says so, never a silent 0 (27 Nov QA: the FSC template is switched off
  // until it passes its check — "FSC template isn't ready yet — no FSC was made")
  const made = new Set(list.map((c) => c.type));
  ex.notMade = notMadeTypes(ex.requestedTypes, made);
  // a COA's empty results never block, but the line never says "nothing missing" while they're empty
  const emptyIn = missing.filter((m) => m.empty?.length).length;
  const gaps = [...(missing.some((m) => m.items.length) ? [`ناقص: ${missing.reduce((n, m) => n + m.items.length, 0)} خانة في ${missing.filter((m) => m.items.length).length} شهادة`] : []), ...(emptyIn ? [`نتايج ناقصة في ${emptyIn} شهادة`] : [])];
  ex.replyAr = [`قريت ${files} ملف`, `شركة ${company?.name || "—"}`, `${products.size} منتج`, `${ready} شهادة جاهزة`, ...(gaps.length ? gaps : ["مفيش حاجة ناقصة"]), ...ex.notMade.map((n) => n.ar)].join(" — ");
  // the same line in English (the card follows the UI language — 28 Nov prod test)
  const items = ex.missing.items;
  const certsMissing = ex.missing.certificates;
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  ex.replyEn = [`Read ${plural(files, "file", "files")}`, `company ${company?.name || "—"}`, plural(products.size, "product", "products"), `${plural(ready, "certificate", "certificates")} ready`, items ? `${plural(items, "item", "items")} still missing on ${plural(certsMissing, "certificate", "certificates")}` : emptyIn ? `results missing on ${plural(emptyIn, "certificate", "certificates")}` : "nothing missing", ...ex.notMade.map((n) => n.en).filter(Boolean)].join(" — ");
  return true;
}

/** The `intakeExpress` job (retried while not ready). */
export async function runExpress({ batchId }) {
  const batch = await prisma.intakeBatch.findUnique({ where: { id: batchId } });
  if (!batch || batch.mode !== "express") return { skipped: true };
  const ex = { ...(batch.express || {}) };
  if (ex.stage === "done") return ex;
  // the drafts are made from what the files say: the drop's AI read first (retried while it runs, 20 min at most)
  if (!ex.stage && (await harvestGate(batchId)) === "wait") {
    if (ex.waitingHarvest !== true) await save(batchId, { ...ex, waitingHarvest: true });
    throw notReady();
  }
  // read, failed or timed out: the card stops saying it waits for the read
  ex.waitingHarvest = false;
  // files filed before (duplicates): their earlier template / products — also for a drop filed before this existed
  if (!ex.stage) {
    const rec = (entityType, row, itemId, companyId) => record(batchId, entityType, row, companyId, itemId);
    await adoptDuplicates(batchId, { userId: batch.executedByUserId, record: rec });
  }
  const items = await prisma.intakeItem.findMany({ where: { batchId } });
  ex.startedAt ||= new Date().toISOString();
  if (!ex.stage || ex.stage === "templates") {
    ex.stage = "templates";
    const settled = await settleTemplates(batch, items, ex);
    await save(batchId, ex);
    if (!settled) throw notReady();
    ex.stage = "generate";
  }
  if (ex.stage === "generate") {
    ex.generation = await generate(batch, items, ex);
    ex.stage = ex.generation.certificateBatchId ? "rendering" : "done";
    if (ex.stage === "done") ex.finishedAt = new Date().toISOString();
    await save(batchId, ex);
    if (ex.stage === "rendering") throw notReady();
    return ex;
  }
  if (ex.stage === "rendering") {
    const finished = await collect(batch, ex);
    if (finished) {
      ex.stage = "done";
      ex.finishedAt = new Date().toISOString();
    }
    await save(batchId, ex);
    if (!finished) throw notReady();
  }
  return ex;
}

export const EXPRESS_NOT_READY = NOT_READY;

/**
 * POST /intake/batches/:id/express/new-request — the card's «طلب جديد» on a drop that reused an
 * earlier request (same files, or the same products): the drafts are made again on a new request of their own.
 */
export async function expressAsNewRequest(batchId) {
  const batch = await prisma.intakeBatch.findUnique({ where: { id: batchId } });
  if (!batch || batch.mode !== "express") throw Object.assign(new Error("This drop isn't an urgent order"), { statusCode: 409 });
  const ex = { ...(batch.express || {}) };
  if (!ex.generation?.requestId || ex.generation.sameFiles !== true && ex.generation.sameProducts !== true) throw Object.assign(new Error("This drop already has its own request"), { statusCode: 409 });
  if (ex.stage !== "done") throw Object.assign(new Error("Wait until this drop has finished"), { statusCode: 409 });
  await save(batchId, { ...ex, newRequest: true, stage: "generate", generation: null, certificates: [], files: null, missing: null, finishedAt: null });
  await enqueueRaw(QUEUES.template, "intakeExpress", { batchId }, { attempts: 600, backoff: { type: "fixed", delay: 3000 } });
  return { restarted: true };
}

/**
 * POST /intake/batches/:id/express/templates-from-files — the fix of "0 certificates": the
 * drop's certificate files that were kept only as evidence (or skipped as already filed)
 * each become their type's template (one per type; the type is created when missing),
 * then Express runs again from the templates step. The same as "use the certificates I sent
 * as templates" in the chat. → { made: [{ code, file, templateId, versionId }], restarted }
 */
export async function makeTemplatesFromFiles(batchId, { userId = null, companyId = null } = {}) {
  const batch = await prisma.intakeBatch.findUnique({ where: { id: batchId } });
  if (!batch) throw Object.assign(new Error("Intake batch not found"), { statusCode: 404 });
  if (companyId && batch.companyId && batch.companyId !== companyId) throw Object.assign(new Error("Intake batch not found"), { statusCode: 404 });
  const items = await prisma.intakeItem.findMany({ where: { batchId } });
  const ex = { ...(batch.express || {}) };
  // a type with a template already — used by Express, or made from a file of this drop — gets no second one
  const haveActive = new Set([...Object.values(ex.templates || {}).filter((t) => t.status === "active").map((t) => t.code), ...items.filter((i) => i.result?.template?.code).map((i) => i.result.template.code)]);
  const made = [];
  const record = (entityType, row, itemId, cid) => prisma.intakeCreated.create({ data: { batchId, itemId, entityType, entityId: row.id, name: row.name, companyId: cid } });
  for (const item of certificateFilesWithoutTemplate(items)) {
    const code = item.classification.certCode;
    if (haveActive.has(code) || made.some((m) => m.code === code)) continue;
    const prop = item.classification?.proposal || {};
    const cid = item.result?.plan?.companyId || item.companyId || prop.company?.id || batch.companyId;
    if (!cid) continue;
    const plan = { ...(item.result?.plan || {}), action: "certificate_both", companyId: cid, brandId: item.result?.plan?.brandId ?? prop.brand?.id ?? null, certCode: code, productIds: item.result?.plan?.productIds || [] };
    const out = await templateFromItem(item, plan, userId, record);
    await prisma.intakeItem.update({ where: { id: item.id }, data: { status: "done", companyId: cid, result: { ...(item.result || {}), plan, ...out } } });
    made.push({ code, file: item.name, templateId: out.template.templateId, versionId: out.template.versionId });
  }
  if (!made.length) return { made, restarted: false };
  await save(batchId, { ...ex, stage: "templates", generation: null, certificates: [], files: null, finishedAt: null });
  await enqueueRaw(QUEUES.template, "intakeExpress", { batchId }, { attempts: 600, backoff: { type: "fixed", delay: 3000 } });
  return { made, restarted: true };
}
