import { PDFDocument, StandardFonts, rgb, degrees } from "pdf-lib";
import crypto from "crypto";
import JSZip from "jszip";
import { prisma } from "../../../lib/prisma.js";
import { CertError, notFound } from "../errors.js";
import * as fileStore from "../storage/fileStore.js";
import * as renderer from "../engine/rendererClient.js";
import { enqueueTask, QUEUES } from "../jobs/queues.js";
import { resolveGroup } from "../generation/valueResolver.js";
import { loadDesign, certificateContext, countBlocking, emptyFlags, isBlocking, loadBatch, renderDesign, plainFields, groupValue, resolveWithNeed, NUMBER_ON_FINALIZE, engineFlags, typeCodeOf } from "../generation/batchService.js";
import { allocateDocNumber, schemeFor, codeOf, formatNumber, nextSeq } from "../generation/docNumbers.js";
import { PRINTABLE } from "../dataNeeds/dataNeedsService.js";
import { getDictionary, pathSynonymMap } from "../dictionary/dataDictionary.js";
import { MAX_GROUP_ROWS } from "../templates/fieldService.js";
import { loadCertificate } from "./certificateService.js";
import { assertReady } from "../templates/readinessService.js";
import { watermarkHtml, assertNotSample } from "../experiment/experimentMode.js";
import { markEmptyResults } from "../labResults/emptyResults.js";

// Edit, versions, export, finalize (CERTIFICATES_V2_PLAN.md §11). Every
// change is a NEW CertificateVersion (edits never overwrite, D8); concurrency
// is optimistic on Certificate.currentVersion; a final certificate is frozen.
// Every HTML/PDF comes from a server render (D11).

const THUMB_SCALE = 0.25;
const MAX_VALUE = 2000;
const COMPANY_SELECT = { id: true, name: true, address: true, phone: true, email: true };

function assertEditable(cert) {
  if (cert.status === "final") throw new CertError("CERTIFICATE_FINAL", "This certificate is final. Duplicate it as a draft to change it.", 409);
  if (cert.status !== "draft") throw new CertError("CERTIFICATE_NOT_READY", `This certificate is ${cert.status} and cannot be edited`, 409);
}

// review #8: required on every change (edit, reset, restore, finalize) — a
// change made on a version the user never saw is refused, not applied
function assertVersion(cert, expectedVersion) {
  if (expectedVersion === undefined || expectedVersion === null) {
    throw new CertError("VERSION_REQUIRED", `expectedVersion is required (the current version is ${cert.currentVersion})`, 400, { currentVersion: cert.currentVersion });
  }
  if (Number(expectedVersion) !== cert.currentVersion) {
    throw new CertError("VERSION_CONFLICT", `The certificate changed meanwhile (now version ${cert.currentVersion})`, 409, { currentVersion: cert.currentVersion });
  }
}

async function currentVersionRow(cert) {
  const v = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: cert.id, versionNumber: cert.currentVersion } } });
  if (!v) throw notFound("Certificate version");
  return v;
}

const short = (s) => {
  const t = String(s ?? "");
  return t.length > 40 ? `${t.slice(0, 37)}…` : t || "∅";
};

/** values → re-rendered static HTML + thumbnail, flags merged (resolver flags kept only for auto values). */
async function renderValues(cert, values) {
  const design = await loadDesign(new Map(), cert.templateVersionId);
  const out = await renderDesign(design, values, { label: "certificate", thumbnailScale: THUMB_SCALE });
  if (cert.isExperimentSample) out.html = watermarkHtml(out.html); // a sample stays a sample, edited or not
  const merged = {};
  for (const f of plainFields(design)) {
    const v = values[f.key] || { value: "", source: f.source, resolved: "", origin: "auto", editedByUserId: null, editedAt: null };
    const kept = v.origin === "manual" ? [] : (v.flags || []).filter((x) => x === "format" || x === "unconfirmed" || x === "estimated" || x === NUMBER_ON_FINALIZE); // an estimate stays marked until accepted or typed over
    merged[f.key] = { ...v, flags: [...new Set([...kept, ...engineFlags(v, out.flags[f.key]), ...emptyFlags(f, v.value)])] };
  }
  for (const g of design.groups) {
    const v = values[g.key] || groupValue(g, { rows: [], flags: [] }, { flags: {} });
    const kept = v.origin === "manual" ? [] : (v.flags || []).filter((x) => x === "format");
    merged[g.key] = { ...v, flags: [...new Set([...kept, ...(out.flags[g.key] || [])])], rowsFit: out.geometry?.[g.key]?.rowsFit ?? null };
  }
  markEmptyResults(plainFields(design), merged, typeCodeOf(design)); // a COA's empty result: shown, and missing (28 Nov prod test)
  return { values: merged, html: out.html, thumbnail: out.thumbnail };
}

/** A group's new row list from the client: an array of { cellKey: text } objects (§7.8). */
function normaliseRows(key, raw, cellKeys) {
  if (!Array.isArray(raw)) throw new CertError("INVALID_ROWS", `"${key}" is a repeating group: send its full list of rows (an array)`, 422, { field: key });
  if (raw.length > MAX_GROUP_ROWS) throw new CertError("TOO_MANY_ROWS", `"${key}" has more than ${MAX_GROUP_ROWS} rows`, 422, { field: key });
  return raw.map((row, i) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new CertError("INVALID_ROWS", `"${key}" row ${i + 1} must be an object of cells`, 422, { field: key });
    const unknown = Object.keys(row).filter((k) => !cellKeys.includes(k));
    if (unknown.length) throw new CertError("UNKNOWN_FIELD", `"${key}" row ${i + 1}: unknown cell ${unknown.join(", ")}`, 422, { field: key });
    return Object.fromEntries(
      cellKeys.map((c) => {
        const v = row[c] === null || row[c] === undefined ? "" : String(row[c]);
        if (v.length > MAX_VALUE) throw new CertError("VALUE_TOO_LONG", `"${key}" row ${i + 1} ${c} is longer than ${MAX_VALUE} characters`, 422, { field: key });
        return [c, v];
      })
    );
  });
}

const sameRows = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

function rowsSummary(key, before, after) {
  const a = before || [];
  const b = after || [];
  if (a.length !== b.length) return `${key}: ${a.length} row${a.length === 1 ? "" : "s"} → ${b.length} row${b.length === 1 ? "" : "s"}`;
  const sa = a.map((r) => JSON.stringify(r)).sort().join("|");
  const sb = b.map((r) => JSON.stringify(r)).sort().join("|");
  if (sa === sb) return `${key}: rows reordered`;
  const changed = b.filter((r, i) => JSON.stringify(r) !== JSON.stringify(a[i])).length;
  return `${key}: ${changed} row${changed === 1 ? "" : "s"} edited`;
}

/**
 * Stores version N+1 — only if the certificate is still a draft at version N
 * (optimistic concurrency). files: { htmlFileId, thumbnailFileId } to reuse,
 * or { html, thumbnail } to store.
 */
async function commitVersion(cert, values, { changeSource, userId, summary, files }) {
  const htmlFileId = files.htmlFileId ?? (await fileStore.putFile({ companyId: cert.companyId, kind: "certificate_html", buffer: Buffer.from(files.html, "utf8"), mimeType: "text/html" })).id;
  const thumbnailFileId =
    files.thumbnailFileId !== undefined ? files.thumbnailFileId : files.thumbnail ? (await fileStore.putFile({ companyId: cert.companyId, kind: "certificate_thumb", buffer: files.thumbnail, mimeType: "image/png" })).id : null;
  const next = cert.currentVersion + 1;
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.certificate.updateMany({
      where: { id: cert.id, status: "draft", currentVersion: cert.currentVersion },
      data: { currentVersion: next, flagCount: countBlocking(values) },
    });
    if (!claimed.count) {
      const now = await tx.certificate.findUnique({ where: { id: cert.id }, select: { currentVersion: true, status: true } });
      if (now?.status === "final") throw new CertError("CERTIFICATE_FINAL", "This certificate was finalized meanwhile", 409);
      throw new CertError("VERSION_CONFLICT", `The certificate changed meanwhile (now version ${now?.currentVersion})`, 409, { currentVersion: now?.currentVersion });
    }
    const version = await tx.certificateVersion.create({
      data: { certificateId: cert.id, versionNumber: next, values, htmlFileId, thumbnailFileId, changeSource, changedByUserId: userId || null, changeSummary: summary ? summary.slice(0, 500) : null },
    });
    return { version: next, values, flags: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.flags])), flagCount: countBlocking(values), changeSummary: version.changeSummary };
  });
}

/** PATCH /certificates/:id/values — { expectedVersion, changes: { key: value } } */
export async function editValues(id, companyId, userId, { expectedVersion, changes = {} }) {
  const cert = await loadCertificate(id, companyId);
  assertEditable(cert);
  assertVersion(cert, expectedVersion);
  const current = await currentVersionRow(cert);
  const values = structuredClone(current.values || {});
  const now = new Date().toISOString();
  const summary = [];
  const design = Object.values(values).some((v) => v?.kind === "group") ? await loadDesign(new Map(), cert.templateVersionId) : null;
  for (const [key, raw] of Object.entries(changes)) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) throw new CertError("UNKNOWN_FIELD", `"${key}" is not a field of this certificate`, 422, { field: key });
    if (values[key]?.kind === "group") {
      // add / remove / reorder / edit rows: the client sends the full list (§7.8, §11)
      const cellKeys = design.fields.filter((f) => f.groupKey === key).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)).map((f) => f.key);
      const rows = normaliseRows(key, raw, cellKeys);
      if (sameRows(rows, values[key].rows)) continue;
      summary.push(rowsSummary(key, values[key].rows, rows));
      values[key] = { ...values[key], rows, origin: "manual", editedByUserId: userId || null, editedAt: now };
      continue;
    }
    if (Array.isArray(raw)) throw new CertError("INVALID_VALUE", `"${key}" is a single value, not a list of rows`, 422, { field: key });
    const value = raw === null || raw === undefined ? "" : String(raw);
    if (value.length > MAX_VALUE) throw new CertError("VALUE_TOO_LONG", `"${key}" is longer than ${MAX_VALUE} characters`, 422, { field: key });
    if (value === values[key].value) continue;
    summary.push(`${key}: ${short(values[key].value)} → ${short(value)}`);
    values[key] = { ...values[key], value, origin: "manual", editedByUserId: userId || null, editedAt: now };
  }
  if (!summary.length) return { version: cert.currentVersion, values: current.values, flags: Object.fromEntries(Object.entries(current.values || {}).map(([k, v]) => [k, v.flags])), flagCount: cert.flagCount, unchanged: true };
  const r = await renderValues(cert, values);
  return commitVersion(cert, r.values, { changeSource: "user_edit", userId, summary: summary.join("; "), files: { html: r.html, thumbnail: r.thumbnail } });
}

async function resolverContext(cert) {
  const full = await prisma.certificate.findUnique({ where: { id: cert.id }, include: { items: { orderBy: { position: "asc" }, include: { invoiceItem: true } }, invoice: true } });
  const [company, invoiceBrand] = await Promise.all([
    prisma.company.findUnique({ where: { id: cert.companyId }, select: COMPANY_SELECT }),
    full.invoice.brandId ? prisma.brand.findUnique({ where: { id: full.invoice.brandId }, select: { id: true, name: true } }) : null,
  ]);
  const design = await loadDesign(new Map(), cert.templateVersionId);
  const dict = await getDictionary(cert.companyId);
  const ctx = await certificateContext(full, { invoice: full.invoice, company, invoiceBrand, today: new Date(), pathSynonyms: pathSynonymMap(dict.entries) }, { products: new Map() }, design);
  return { design, ctx };
}

/** POST /certificates/:id/fields/:key/reset — re-resolve one field from its declared source. */
export async function resetField(id, companyId, userId, key, { expectedVersion } = {}) {
  const cert = await loadCertificate(id, companyId);
  assertEditable(cert);
  assertVersion(cert, expectedVersion);
  const current = await currentVersionRow(cert);
  const { design, ctx } = await resolverContext(cert);
  const group = design.groups.find((g) => g.key === key);
  const field = group ? null : plainFields(design).find((f) => f.key === key);
  if ((!field && !group) || !Object.prototype.hasOwnProperty.call(current.values || {}, key)) throw notFound("Field");
  const values = structuredClone(current.values);
  let summary;
  if (group) {
    // a group goes back to the rows of its declared list
    const cells = design.fields.filter((f) => f.groupKey === key).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    const r = resolveGroup(group, cells, ctx);
    values[key] = groupValue(group, r, { flags: {} });
    summary = `${key} reset to its source (${(current.values[key].rows || []).length} → ${r.rows.length} rows)`;
  } else {
    // the certificate data check's settled value first, as at generation (plan.md §4)
    const need = await prisma.certificateDataNeed.findFirst({ where: { invoiceId: cert.invoiceId, planKey: cert.planKey, fieldKey: key, status: { in: PRINTABLE }, value: { not: null } } });
    const r = resolveWithNeed(field, ctx, need);
    values[key] = { value: r.value, source: field.source, resolved: r.resolved, origin: r.origin, ...(r.provenance ? { provenance: r.provenance } : {}), flags: r.flags, editedByUserId: null, editedAt: null };
    summary = `${key} reset to source value (${short(current.values[key].value)} → ${short(r.value)})`;
  }
  const rendered = await renderValues(cert, values);
  return commitVersion(cert, rendered.values, {
    changeSource: "regenerate_field",
    userId,
    summary,
    files: { html: rendered.html, thumbnail: rendered.thumbnail },
  });
}

/**
 * scripts/rerenderGlyphDrafts.js: renders a draft again with its stored values, so a stored
 * glyph: flag becomes what the fonts can do now. Only the flags may change, so nothing is
 * written unless they did. → { changed, before, after, version? }
 */
export async function rerenderGlyphDraft(id, { apply = false } = {}) {
  const cert = await loadCertificate(id);
  assertEditable(cert);
  const current = await currentVersionRow(cert);
  const rendered = await renderValues(cert, structuredClone(current.values));
  const glyphFlags = (values) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, (v.flags || []).filter((f) => String(f).startsWith("glyph")).sort()]).filter(([, f]) => f.length));
  const before = glyphFlags(current.values);
  const after = glyphFlags(rendered.values);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (!changed || !apply) return { changed, before, after };
  const { version } = await commitVersion(cert, rendered.values, { changeSource: "font_fallback", summary: "rendered again with the fallback fonts", files: { html: rendered.html, thumbnail: rendered.thumbnail } });
  return { changed, before, after, version };
}

/** GET /certificates/:id/versions */
export async function listVersions(id, companyId) {
  await loadCertificate(id, companyId);
  const rows = await prisma.certificateVersion.findMany({ where: { certificateId: id }, orderBy: { versionNumber: "desc" } });
  const userIds = [...new Set(rows.map((r) => r.changedByUserId).filter(Boolean))];
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, username: true } }) : [];
  const nameOf = new Map(users.map((u) => [u.id, u.username]));
  return rows.map((r) => ({
    versionNumber: r.versionNumber,
    changeSource: r.changeSource,
    changeSummary: r.changeSummary,
    changedByUserId: r.changedByUserId,
    changedBy: r.changedByUserId ? nameOf.get(r.changedByUserId) || null : null,
    createdAt: r.createdAt,
    hasPdf: !!r.pdfFileId,
    flagCount: countBlocking(r.values),
    values: r.values, // the editor shows a viewed old version's own values (read-only), not the current ones
  }));
}

/** POST /certificates/:id/versions/:n/restore — forward-only: version n's values become N+1. */
export async function restoreVersion(id, companyId, userId, n, { expectedVersion } = {}) {
  const cert = await loadCertificate(id, companyId);
  assertEditable(cert);
  assertVersion(cert, expectedVersion);
  if (Number(n) === cert.currentVersion) throw new CertError("ALREADY_CURRENT", `Version ${n} is already the current version`, 409);
  const old = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: id, versionNumber: Number(n) } } });
  if (!old) throw notFound("Certificate version");
  const current = await currentVersionRow(cert);
  const values = structuredClone(old.values);
  for (const [k, v] of Object.entries(values)) if (current.values?.[k]?.value !== v.value) values[k] = { ...v, origin: "restored" };
  // the same template version + the same values = the same document: reuse v{n}'s render
  return commitVersion(cert, values, { changeSource: "restore", userId, summary: `restored version ${n}`, files: { htmlFileId: old.htmlFileId, thumbnailFileId: old.thumbnailFileId } });
}

// ── PDF ──────────────────────────────────────────────────────────────────────
// New request page (30 Nov): the request's customer and destination name its files — "certificates-INV-12-ACME-OM.zip"
const batchFileStem = (inv, batchId) =>
  [safe(inv?.header?.invoiceNumber) || batchId.slice(0, 8), safe(inv?.header?.customerName), safe(inv?.country)].filter(Boolean).join("-").slice(0, 120);
const safe = (s) =>
  String(s || "")
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 60);

async function pdfName(certId) {
  const c = await prisma.certificate.findUnique({
    where: { id: certId },
    include: { certificateType: { select: { code: true } }, product: { select: { name: true } }, invoice: { select: { header: true } }, items: { orderBy: { position: "asc" }, take: 1, include: { invoiceItem: { select: { data: true } } } } },
  });
  const what = c.scope === "per_invoice" ? "invoice" : c.product?.name;
  const ref = c.scope === "per_invoice" ? c.invoice?.header?.invoiceNumber : c.items[0]?.invoiceItem?.data?.batchNo;
  return `${[safe(c.certificateType?.code), safe(what), safe(ref)].filter(Boolean).join("-") || "certificate"}.pdf`;
}

/** Makes sure version `n` of a certificate has a PDF → pdfFileId (idempotent). */
export async function ensureVersionPdf(cert, versionNumber = cert.currentVersion) {
  const v = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: cert.id, versionNumber } } });
  if (!v) throw notFound("Certificate version");
  if (v.pdfFileId) return v.pdfFileId;
  if (!v.htmlFileId) throw new CertError("NO_HTML", "This version has no rendered document", 409);
  const html = await fileStore.readText(v.htmlFileId);
  const { pdf } = await renderer.printPdf(html);
  const row = await fileStore.putFile({ companyId: cert.companyId, kind: "certificate_pdf", buffer: pdf, mimeType: "application/pdf" });
  await prisma.certificateVersion.update({ where: { id: v.id }, data: { pdfFileId: row.id } });
  return row.id;
}

/** POST /certificates/:id/export-pdf → 202 { taskId } (the job renders the current version's PDF). */
export async function startExportPdf(id, companyId) {
  const cert = await loadCertificate(id, companyId);
  if (!["draft", "final"].includes(cert.status)) throw new CertError("CERTIFICATE_NOT_READY", `This certificate is ${cert.status}`, 409);
  const task = await enqueueTask({
    queueName: QUEUES.render,
    jobName: "exportPdf",
    type: "certificate_export_pdf",
    companyId: cert.companyId,
    data: { entity: "certificate", entityId: id, certificateId: id, versionNumber: cert.currentVersion },
  });
  return { certificateId: id, versionNumber: cert.currentVersion, taskId: task.id };
}

/** The `exportPdf` job. */
export async function runExportPdf({ certificateId, versionNumber }) {
  const cert = await prisma.certificate.findUnique({ where: { id: certificateId } });
  if (!cert) throw notFound("Certificate");
  const pdfFileId = cert.status === "final" && cert.finalPdfFileId ? cert.finalPdfFileId : await ensureVersionPdf(cert, versionNumber || cert.currentVersion);
  return { certificateId, versionNumber: versionNumber || cert.currentVersion, pdfFileId };
}

/** GET /certificates/:id/pdf[?version=n] — the frozen PDF of a final certificate, else the exported one. */
export async function getPdf(id, companyId, version = null) {
  const cert = await loadCertificate(id, companyId);
  let fileId = null;
  if (!version && cert.status === "final") fileId = cert.finalPdfFileId;
  else {
    const v = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: id, versionNumber: Number(version || cert.currentVersion) } } });
    if (!v) throw notFound("Certificate version");
    fileId = v.pdfFileId;
  }
  if (!fileId) throw new CertError("PDF_NOT_EXPORTED", "Export the PDF first", 404);
  const { row, buffer } = await fileStore.readFile(fileId, { companyId: cert.companyId });
  return { row, buffer, fileName: await pdfName(id) };
}

// ── finalize / duplicate ─────────────────────────────────────────────────────
/**
 * The certificate's number, given on finalize (QA 27 Nov re-test: numbers given to drafts were burnt
 * by every replaced or deleted draft). Each empty number place of the current version gets the
 * company's next number — or the one already claimed for this certificate (a finalize that failed
 * after claiming it) — as a new version. → the certificate after it, or null when nothing was empty
 */
async function numberOnFinalize(cert, userId) {
  const design = await loadDesign(new Map(), cert.templateVersionId);
  const places = plainFields(design).filter((f) => f.source?.kind === "docnumber");
  if (!places.length) return null;
  const current = await currentVersionRow(cert);
  // a voided number (a test, 28 Nov) is never issued again — a revision that still carries it gets a new one
  const printed = (f) => String(current.values?.[f.key]?.value ?? "").trim();
  const voided = new Set((await prisma.documentNumber.findMany({ where: { companyId: cert.companyId, voidedAt: { not: null }, number: { in: places.map(printed).filter(Boolean) } }, select: { number: true } })).map((r) => r.number));
  const empty = places.filter((f) => !printed(f) || voided.has(printed(f)));
  if (!empty.length) return null;
  const claimed = await prisma.documentNumber.findFirst({ where: { certificateId: cert.id, voidedAt: null }, orderBy: { createdAt: "asc" }, select: { number: true } });
  const type = await prisma.certificateType.findUnique({ where: { id: cert.certificateTypeId }, select: { code: true } });
  const number = claimed?.number || (await allocateDocNumber(cert.companyId, type?.code, new Date(), cert.id));
  const values = structuredClone(current.values || {});
  for (const f of empty) {
    const v = values[f.key] || { source: f.source, origin: "auto", editedByUserId: null, editedAt: null };
    values[f.key] = { ...v, value: number, resolved: number, origin: "auto", flags: (v.flags || []).filter((x) => x !== NUMBER_ON_FINALIZE && x !== "missing" && x !== "empty_optional"), provenance: { kind: "docnumber", givenOn: "finalize" } };
  }
  const rendered = await renderValues(cert, values);
  const out = await commitVersion(cert, rendered.values, { changeSource: "finalize_number", userId, summary: `certificate number ${number} given on finalize`, files: { html: rendered.html, thumbnail: rendered.thumbnail } });
  if (out.flagCount > 0) throw new CertError("CERTIFICATE_FLAGGED", `The number ${number} was written, but the certificate now has ${out.flagCount} issue(s) — check it and finalize again`, 409);
  return prisma.certificate.findUnique({ where: { id: cert.id } });
}

/**
 * The certificate's blocking places counted from its CURRENT values with today's rule, saved when the
 * stored count differs (a draft made while an empty COA result didn't block still says 0 — 28 Nov prod test).
 */
export async function liveFlagCount(cert) {
  if (!cert.currentVersion) return cert.flagCount;
  const v = await currentVersionRow(cert);
  const n = countBlocking(v?.values);
  if (n !== cert.flagCount) await prisma.certificate.update({ where: { id: cert.id }, data: { flagCount: n } });
  return n;
}

/**
 * The number approving this certificate issues, nothing claimed (the approval's confirmation, 28 Nov):
 * → { number, certCode, given: true when it already carries / claimed it } | null (its design prints no number)
 */
export async function numberPreview(cert) {
  const design = await loadDesign(new Map(), cert.templateVersionId);
  const places = plainFields(design).filter((f) => f.source?.kind === "docnumber");
  if (!places.length) return null;
  const type = await prisma.certificateType.findUnique({ where: { id: cert.certificateTypeId }, select: { code: true } });
  const current = cert.currentVersion ? await currentVersionRow(cert) : null;
  const printed = places.map((f) => String(current?.values?.[f.key]?.value ?? "").trim()).find(Boolean);
  if (printed && !(await prisma.documentNumber.findFirst({ where: { companyId: cert.companyId, number: printed, voidedAt: { not: null } }, select: { id: true } }))) return { number: printed, certCode: type?.code || null, given: true };
  const claimed = await prisma.documentNumber.findFirst({ where: { certificateId: cert.id, voidedAt: null }, orderBy: { createdAt: "asc" }, select: { number: true } });
  if (claimed) return { number: claimed.number, certCode: type?.code || null, given: true };
  const s = await schemeFor(cert.companyId, codeOf(type?.code));
  return { number: formatNumber(s.pattern, nextSeq(s)), certCode: type?.code || null, given: false };
}

/**
 * Finalize (freeze the PDF, give the number) — only as the approval of a reviewed certificate (28 Nov
 * prod test: "Finalize" skipped the review). reviewService's authorize calls it with { approved: true };
 * POST /certificates/:id/finalize is that approval too (the controller routes it there).
 */
export async function finalize(id, companyId, userId, { expectedVersion, approved = false } = {}) {
  if (!approved) throw new CertError("REVIEW_REQUIRED", "A certificate is made final only by approving it after its review", 409);
  const cert = await loadCertificate(id, companyId);
  assertNotSample(cert); // PART 3: an experiment sample is never approved — the mode turned off later doesn't change it
  assertEditable(cert);
  assertVersion(cert, expectedVersion);
  cert.flagCount = await liveFlagCount(cert);
  if (cert.flagCount > 0) {
    const v = await currentVersionRow(cert);
    const flags = Object.fromEntries(Object.entries(v.values || {}).map(([k, x]) => [k, (x.flags || []).filter(isBlocking)]).filter(([, f]) => f.length));
    throw new CertError("CERTIFICATE_FLAGGED", `Fix ${cert.flagCount} issue${cert.flagCount === 1 ? "" : "s"} before finalizing: ${Object.keys(flags).join(", ")}`, 409, { flags });
  }
  // a draft made from a design with unmarked batch / date / result text prints that text as it
  // is (another product's values) — it can't be approved until the design is fixed (26 Nov)
  await assertReady(cert.templateVersionId);
  // Phase 3: a result outside its specification (pH 7.8 for 5.0–7.0) blocks — unless a person wrote why
  // it is approved anyway, for THIS version (an edit afterwards needs a new override)
  const { reviewChecks } = await import("../workflow/reviewService.js");
  const { outOfSpec } = await reviewChecks(id, companyId);
  if (outOfSpec.length) {
    const full = await prisma.certificate.findUnique({ where: { id }, select: { reviewComments: true } });
    const overridden = (full?.reviewComments || []).some((c) => c.action === "spec_override" && c.version === cert.currentVersion);
    if (!overridden) throw new CertError("OUT_OF_SPEC", `نتيجة برّا المواصفة: ${outOfSpec.map((o) => `${o.label} = ${o.value} (المواصفة ${o.spec})`).join("، ")} — مينفعش تتعتمد غير بتعليق يشرح السبب`, 409, { outOfSpec });
  }
  const numbered = (await numberOnFinalize(cert, userId)) || cert;
  const pdfFileId = await ensureVersionPdf(numbered);
  const done = await prisma.certificate.updateMany({
    where: { id, status: "draft", currentVersion: numbered.currentVersion, flagCount: 0 },
    data: { status: "final", finalizedAt: new Date(), finalizedByUserId: userId || null, finalPdfFileId: pdfFileId },
  });
  if (!done.count) throw new CertError("VERSION_CONFLICT", "The certificate changed meanwhile — reload and try again", 409);
  return prisma.certificate.findUnique({ where: { id } });
}

/** POST /certificates/:id/duplicate — a new draft with the current values (the way to change a final certificate). */
export async function duplicate(id, companyId, userId) {
  const cert = await loadCertificate(id, companyId);
  if (!["draft", "final"].includes(cert.status)) throw new CertError("CERTIFICATE_NOT_READY", `This certificate is ${cert.status}`, 409);
  const v = await currentVersionRow(cert);
  const items = await prisma.certificateItem.findMany({ where: { certificateId: id } });
  // the history names what it came from — type, product, number — never a raw id (retest 1 Dec)
  const named = await prisma.certificate.findUnique({ where: { id }, select: { certificateType: { select: { code: true } }, product: { select: { name: true, packaging: true } } } });
  const number = Object.values(v.values || {}).find((x) => x?.source?.kind === "docnumber" && String(x.value || "").trim())?.value;
  const from = [named?.certificateType?.code, named?.product ? [named.product.name, named.product.packaging].filter(Boolean).join(" ") : null, number ? `No. ${number}` : cert.status === "final" ? null : "draft"].filter(Boolean).join(" · ") || "the certificate";
  return prisma.$transaction(async (tx) => {
    const copy = await tx.certificate.create({
      data: {
        companyId: cert.companyId,
        batchId: cert.batchId,
        invoiceId: cert.invoiceId,
        templateVersionId: cert.templateVersionId,
        certificateTypeId: cert.certificateTypeId,
        scope: cert.scope,
        productId: cert.productId,
        planKey: `${cert.planKey}#copy-${crypto.randomUUID().slice(0, 8)}`,
        status: "draft",
        currentVersion: 1,
        flagCount: cert.flagCount,
        search: cert.search,
        isExperimentSample: cert.isExperimentSample === true, // a copy of a sample is a sample (never a way to a valid one)
      },
    });
    await tx.certificateItem.createMany({ data: items.map((i) => ({ certificateId: copy.id, invoiceItemId: i.invoiceItemId, position: i.position })) });
    await tx.certificateVersion.create({
      data: {
        certificateId: copy.id,
        versionNumber: 1,
        values: v.values,
        htmlFileId: v.htmlFileId,
        thumbnailFileId: v.thumbnailFileId,
        changeSource: "duplicate",
        changedByUserId: userId || null,
        changeSummary: `duplicated from version ${v.versionNumber} of ${from}`,
      },
    });
    return { certificateId: copy.id, duplicatedFrom: id };
  });
}

// ── batch ZIP ────────────────────────────────────────────────────────────────
/**
 * POST /certificate-batches/:id/export { includeDrafts?, language? } → 202 { taskId }
 * 28 Nov prod test: the files are the latest APPROVED revision of each certificate; drafts only when asked
 * (includeDrafts), stamped DRAFT on every page and marked in the manifest. language: en | ar (the
 * outstanding list's words; default the request's output language, else English).
 */
export async function startExportZip(batchId, companyId, { includeDrafts = false, language = null } = {}) {
  const batch = await loadBatch(batchId, companyId);
  if (["queued", "running"].includes(batch.status)) throw new CertError("BATCH_RUNNING", "Wait for the batch to finish", 409);
  const task = await enqueueTask({ queueName: QUEUES.render, jobName: "exportZip", type: "certificate_export_zip", companyId: batch.companyId, data: { entity: "certificate_batch", entityId: batchId, batchId, includeDrafts: includeDrafts === true, language: ["en", "ar"].includes(language) ? language : null } });
  return { batchId, taskId: task.id, includeDrafts: includeDrafts === true };
}

/** A draft's PDF for a delivery the person asked drafts in: DRAFT across every page (the stored file is untouched) */
export async function stampDraft(buffer) {
  const doc = await PDFDocument.load(buffer);
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    const size = Math.min(width, height) / 5;
    page.drawText("DRAFT", { x: width * 0.18, y: height * 0.35, size, font, color: rgb(0.85, 0.1, 0.1), opacity: 0.25, rotate: degrees(35) });
    page.drawText("DRAFT - NOT APPROVED", { x: 24, y: height - 24, size: 10, font, color: rgb(0.85, 0.1, 0.1) });
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

/** A certificate's printed number: its number places, else the number claimed for it → "COCAF26011001" | null */
async function printedNumber(c, values) {
  const design = await loadDesign(new Map(), c.templateVersionId);
  const n = plainFields(design).filter((f) => f.source?.kind === "docnumber").map((f) => String(values?.[f.key]?.value ?? "").trim()).find(Boolean);
  if (n) return n;
  return (await prisma.documentNumber.findFirst({ where: { certificateId: c.id, voidedAt: null }, select: { number: true } }))?.number || null;
}

/** Who approved (a person's name, or the company's own login) */
async function approverName(id) {
  if (!id) return null;
  const u = await prisma.user.findUnique({ where: { id }, select: { name: true } });
  if (u) return u.name;
  return (await prisma.company.findUnique({ where: { id }, select: { name: true } }))?.name || null;
}

/**
 * The `exportZip` job (client workflow §5, delivery): one PDF per rendered certificate (final → its
 * frozen PDF) in a folder per certificate type, the combined PDF in the CUSTOMER'S order (the
 * request's line order, then COA, COC, HC, FSC…), and a manifest: which document covers which
 * product and lot, and what is still outstanding (partial delivery). Exporting the same revisions
 * again gives the same files (fixed dates, nothing time-stamped). Approved certificates are marked exported.
 */
const TYPE_ORDER = ["COA", "COC", "HC", "FSC", "COO"];
const STATUS_WORDS = {
  en: { awaiting_inputs: "waiting for data", draft: "draft - to be reviewed and approved", in_review: "in review", awaiting_authorization: "waiting for approval", approved: "approved", exported: "delivered", failed: "failed" },
  ar: { awaiting_inputs: "مستنية بيانات", draft: "مسودة — محتاجة مراجعة واعتماد", in_review: "في المراجعة", awaiting_authorization: "مستنية الاعتماد", approved: "معتمدة", exported: "اتسلّمت", failed: "فشلت" },
};
/** outstanding.txt in ONE language and human words (28 Nov prod test: Arabic and raw codes inside English pages) */
export function outstandingText(outstanding, lang = "en") {
  const L = lang === "ar" ? "ar" : "en";
  return outstanding
    .map((o) => {
      const needs = (L === "en" ? o.needsEn : o.needs) || [];
      return `${o.lineNo ?? "-"}. ${o.product} - ${o.code}: ${STATUS_WORDS[L][o.status] || o.status}${needs.length ? ` (${needs.join("; ")})` : ""}`;
    })
    .join("\n");
}
const csvCell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
export async function runExportZip({ batchId, includeDrafts = false, language = null }, ctx = {}) {
  const batch = await prisma.certificateBatch.findUnique({ where: { id: batchId } });
  if (!batch) throw notFound("Certificate batch");
  // a certificate request (28 Nov: a second drop adds cells in a new run): the files cover the WHOLE request —
  // its current certificate of every cell, whichever run made it
  const req = await prisma.invoice.findUnique({ where: { id: batch.invoiceId }, select: { origin: true, header: true } });
  const wholeRequest = req?.origin === "direct" && !!req.header?.request;
  let raw = await prisma.certificate.findMany({
    where: { ...(wholeRequest ? { invoiceId: batch.invoiceId } : { batchId }), status: { in: includeDrafts ? ["draft", "final"] : ["final"] } },
    include: { certificateType: { select: { code: true } }, product: { select: { name: true } }, items: { include: { invoiceItem: { select: { id: true, lineNo: true, data: true, product: { select: { name: true } } } } } } },
    orderBy: [{ createdAt: "asc" }, { planKey: "asc" }],
  });
  // one certificate per cell (type x the lines it covers): its latest APPROVED revision (28 Nov prod test: the
  // ZIP carried draft revision 2 while revision 1 was the approved one); a draft only when drafts are asked
  // for and nothing of that cell is approved
  const cell = (c) => `${c.certificateTypeId}|${c.items.map((i) => i.invoiceItem?.id).sort().join(",")}`;
  const rank = (c) => [c.status === "final" ? 1 : 0, c.revisionNumber ?? 0, +c.createdAt];
  const better = (a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  };
  const current = new Map();
  for (const c of raw) if (!current.has(cell(c)) || better(c, current.get(cell(c))) > 0) current.set(cell(c), c);
  raw = raw.filter((c) => current.get(cell(c)) === c);
  if (!raw.length) throw new CertError("NOTHING_TO_EXPORT", includeDrafts ? "This batch has no rendered certificates" : "Nothing is approved yet - approve the certificates, or export with drafts included", 409);
  const firstLine = (c) => Math.min(1e6, ...c.items.map((i) => i.invoiceItem?.lineNo ?? 1e6));
  const typeRank = (c) => TYPE_ORDER.indexOf(c.certificateType.code) + 1 || 99;
  const certs = [...raw].sort((a, b) => firstLine(a) - firstLine(b) || typeRank(a) - typeRank(b));
  const fixed = new Date(batch.createdAt); // the same revisions → the same ZIP and combined PDF
  const zip = new JSZip();
  const used = new Set();
  const combined = await PDFDocument.create(); // the same certificates as one PDF (to print or send at once)
  combined.setCreationDate(fixed);
  combined.setModificationDate(fixed);
  combined.setProducer("Dossira");
  combined.setCreator("Dossira");
  const manifest = [];
  for (const [i, c] of certs.entries()) {
    const fileId = c.status === "final" && c.finalPdfFileId ? c.finalPdfFileId : await ensureVersionPdf(c);
    const stored = (await fileStore.readFile(fileId)).buffer;
    const buffer = c.status === "final" ? stored : await stampDraft(stored);
    const one = await PDFDocument.load(buffer);
    for (const page of await combined.copyPages(one, one.getPageIndices())) combined.addPage(page);
    const folder = c.certificateType.code || "OTHER";
    let name = `${folder}/${await pdfName(c.id)}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = name.replace(/(-\d+)?\.pdf$/, `-${n}.pdf`);
    used.add(name.toLowerCase());
    zip.file(name, buffer, { date: fixed, createFolders: false }); // no folder entries: they would carry the time of the export
    const lines = c.items.map((x) => x.invoiceItem).filter(Boolean).sort((a, b) => a.lineNo - b.lineNo);
    const covers = (lines.length ? lines : [{ lineNo: null, data: {}, product: c.product }]).map((l) => ({ line: l.lineNo, product: l.product?.name || l.data?.name || c.product?.name || null, packing: l.data?.packing || null, lot: l.data?.batchNo || null }));
    const values = c.currentVersion ? (await currentVersionRow(c))?.values : null;
    const later = await prisma.certificate.findFirst({ where: { revisionOfId: c.id, status: "draft" }, select: { revisionNumber: true } });
    manifest.push({
      file: name,
      type: folder,
      status: c.status === "final" ? "approved" : "DRAFT",
      revision: c.revisionNumber,
      revisionStatus: c.status === "final" ? (later ? `approved; revision ${later.revisionNumber} in progress` : "approved") : "draft - not approved",
      documentNumber: await printedNumber(c, values),
      approvedBy: c.status === "final" ? await approverName(c.finalizedByUserId) : null,
      approvedAt: c.status === "final" && c.finalizedAt ? c.finalizedAt.toISOString().slice(0, 10) : null,
      certificateId: c.id,
      covers,
    });
    ctx.progress?.(Math.round((90 * (i + 1)) / certs.length), `${i + 1} of ${certs.length}`);
  }
  // what is still outstanding: the request's matrix, when the batch is one (a no-invoice request) - an
  // unapproved certificate is listed there (and in the ZIP only when drafts were asked for)
  let outstanding = [];
  const inv = await prisma.invoice.findUnique({ where: { id: batch.invoiceId }, select: { origin: true, header: true } });
  const lang = language || inv?.header?.request?.outputLanguage || "en";
  if (inv?.origin === "direct" && inv.header?.request) {
    const { getRequest } = await import("../workflow/requestService.js");
    outstanding = (await getRequest(batch.invoiceId, batch.companyId)).outstanding;
  } else {
    // an invoice's batch: its certificates nobody approved yet
    const open = await prisma.certificate.findMany({ where: { batchId, status: { in: ["draft", "failed"] }, revisionOfId: null }, include: { certificateType: { select: { code: true } }, product: { select: { name: true } } } });
    outstanding = open.map((c) => ({ lineNo: null, product: c.product?.name || "-", code: c.certificateType.code, status: c.status === "failed" ? "failed" : "draft", needs: [], needsEn: [] }));
  }
  const rows = [["file", "type", "status", "revision", "revision status", "document number", "approved by", "approved on", "line", "product", "packing", "lot"], ...manifest.flatMap((m) => m.covers.map((x) => [m.file, m.type, m.status, m.revision, m.revisionStatus, m.documentNumber, m.approvedBy, m.approvedAt, x.line, x.product, x.packing, x.lot]))];
  zip.file("manifest.csv", rows.map((r) => r.map(csvCell).join(",")).join("\n"), { date: fixed });
  zip.file("manifest.json", JSON.stringify({ includeDrafts: includeDrafts === true, documents: manifest, outstanding }, null, 1), { date: fixed });
  if (outstanding.length) zip.file("outstanding.txt", outstandingText(outstanding, lang), { date: fixed });
  const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const row = await fileStore.putFile({ companyId: batch.companyId, kind: "batch_zip", buffer, mimeType: "application/zip" });
  const merged = await fileStore.putFile({ companyId: batch.companyId, kind: "batch_pdf", buffer: Buffer.from(await combined.save()), mimeType: "application/pdf" });
  await prisma.certificateBatch.update({ where: { id: batchId }, data: { zipFileId: row.id, combinedPdfFileId: merged.id } });
  await prisma.certificate.updateMany({ where: { id: { in: certs.filter((c) => c.status === "final").map((c) => c.id) }, exportedAt: null }, data: { exportedAt: new Date() } });
  return { batchId, zipFileId: row.id, combinedPdfFileId: merged.id, files: certs.length, outstanding: outstanding.length };
}

/** GET /certificate-batches/:id/combined.pdf — every certificate of the batch in one PDF (made by the export) */
export async function getCombinedPdf(batchId, companyId) {
  const batch = await loadBatch(batchId, companyId);
  if (!batch.combinedPdfFileId) throw new CertError("PDF_NOT_EXPORTED", "Export the batch first", 404);
  const { row, buffer } = await fileStore.readFile(batch.combinedPdfFileId, { companyId: batch.companyId });
  const inv = await prisma.invoice.findUnique({ where: { id: batch.invoiceId }, select: { header: true, country: true } });
  return { row, buffer, fileName: `certificates-${batchFileStem(inv, batchId)}.pdf` };
}

/** GET /certificate-batches/:id/zip */
export async function getZip(batchId, companyId) {
  const batch = await loadBatch(batchId, companyId);
  if (!batch.zipFileId) throw new CertError("ZIP_NOT_EXPORTED", "Export the batch first", 404);
  const { row, buffer } = await fileStore.readFile(batch.zipFileId, { companyId: batch.companyId });
  const inv = await prisma.invoice.findUnique({ where: { id: batch.invoiceId }, select: { header: true, country: true } });
  return { row, buffer, fileName: `certificates-${batchFileStem(inv, batchId)}.zip` };
}
