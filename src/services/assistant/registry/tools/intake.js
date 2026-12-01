import { z } from "zod";
import { defineTool } from "../registry.js";
import { ToolError } from "../access.js";
import { prisma } from "../../../../lib/prisma.js";
import { createBatch, startClassify } from "../../../intake/intakeService.js";

// Files dropped in the chat → the same auto-intake as "ارفع ملفاتك": each file is
// recognised (what it is, whose), and one review card shows them all under the
// answer. Starting it creates nothing in the system — only the staging rows; the
// person files everything with "نفّذ الكل" on that card.
defineTool({
  name: "start_intake",
  module: "files",
  core: true,
  risk: "read",
  permissions: ["read_products"],
  label: "Sorting the files",
  description:
    "Sorts files the user attached — any kind and any number (labels, certificates, invoices, catalogues, designs, product lists) — WITHOUT asking which company first: each file is recognised " +
    "(what it is, which company / brand / products), missing companies, brands and products are proposed, and ONE review card under your answer shows every file and what will happen. " +
    "Use it whenever the user sends files and says what they are in general (\"دي شهادات maxvet\", \"ارفع ملفات addvet\", \"خد الملفات دي\") or sends several files. " +
    "attachmentIds: the files (omit = every file attached in this conversation). After calling it, say in one short sentence that the card shows each file and the button files them all. " +
    "express: true when the user wants CERTIFICATES made from these files NOW (\"طلّعلي الشهادات دي\", \"طلّعلي شهادات COA وFSC للمنتجات دي\", urgent order) — after the same one click, the certificate files become templates, " +
    "and certificate DRAFTS are made for every product in the files (no registration first, no invoice); everything made is marked \"Express — needs review\". certificateTypes: the types they asked for (e.g. [\"COA\",\"FSC\"]), omit = every type in the files. " +
    "Never fill batch numbers, dates or lab results: missing ones stay marked blanks on the drafts. " +
    "productNames: products the user NAMED in the message (they join the request with the files' products; an invoice in the files decides the products by itself). " +
    "newRequest: true only when the user says «طلب جديد» / a new request — otherwise the drop adds to the conversation's certificate request. " +
    "newCompanyName: when the user chose or said the files are for a NEW company (\"(شركة جديدة: ADDVET)\") — the drop then creates that company, even if another company has a brand of that name.",
  args: z.object({
    attachmentIds: z.array(z.string().uuid()).min(1).max(100).optional(),
    express: z.boolean().optional(),
    certificateTypes: z.array(z.string().trim().min(2).max(8)).max(10).optional(),
    newCompanyName: z.string().trim().min(2).max(120).optional(),
    productNames: z.array(z.string().trim().min(1).max(120)).max(100).optional(),
    newRequest: z.boolean().optional(),
  }),
  run: async (a, ctx) => {
    if (!ctx.conversationId) throw new ToolError("No conversation", "no_conversation");
    const atts = await prisma.assistantAttachment.findMany({ where: { conversationId: ctx.conversationId, ...(a.attachmentIds ? { id: { in: a.attachmentIds } } : {}) }, orderBy: { createdAt: "asc" } });
    // 28 Nov prod test: a request by product names needs no files — never "attach the files" for it
    if (!atts.length && a.productNames?.length) throw new ToolError("No files: this is a request by product NAMES. Call search_products for each name, then generate_certificates_for_products (no invoice) with their productIds — never ask for files.", "names_without_files");
    if (!atts.length) throw new ToolError("This conversation has no attached files. If the user named products, call search_products and generate_certificates_for_products instead; otherwise ask them to attach the files with the paperclip.", "no_files");
    if (a.attachmentIds && atts.length !== new Set(a.attachmentIds).size) throw new ToolError("Some of those files aren't in this conversation", "not_found");
    const actor = ctx.actor.kind === "company" ? { kind: "company", id: ctx.actor.id, companyId: ctx.actor.companyId } : { kind: "user", id: ctx.actor.id };
    // the chat's «شركة جديدة: X» chip writes the person's choice into their message: read it by code too
    const chosen = a.newCompanyName || [...(ctx.userTexts || [])].reverse().map((t) => String(t || "").match(/\(\s*شركة جديدة\s*:\s*([^)\n]{2,120})\)/)?.[1]?.trim()).find(Boolean) || null;
    // «طلب جديد» starts a new certificate request; otherwise a drop adds to the conversation's request
    const newRequest = a.newRequest === true || (ctx.userTexts || []).slice(-1).some((t) => /طلب\s*جديد|new\s+request/i.test(String(t || "")));
    const batch = await createBatch(actor, { companyId: ctx.companyId || null, conversationId: ctx.conversationId, express: a.express ? { certificateTypes: a.certificateTypes || [], productNames: a.productNames || [], newRequest } : null, newCompanyName: chosen });
    for (const att of atts) {
      const file = await prisma.storedFile.findUnique({ where: { id: att.fileId }, select: { sha256: true } });
      await prisma.intakeItem.create({ data: { batchId: batch.id, name: att.name, sizeBytes: att.sizeBytes, receivedBytes: att.sizeBytes, fileId: att.fileId, sha256: file?.sha256 || null, mimeType: att.mimeType, status: "uploaded" } });
    }
    await startClassify(actor, batch.id);
    if (a.express) return { intakeBatchId: batch.id, files: atts.length, express: true, note: "The files are being sorted. The card under your answer says what will be created (company, brand, products, templates) and asks only what it must; ONE button files everything and then makes the certificate drafts, shown on the same card with their PDFs. Nothing is created until the user presses it. Drafts are marked Express — needs review." };
    return { intakeBatchId: batch.id, files: atts.length, note: "The files are being sorted. The card under your answer lists each one: what it is, its company / brand / products and what will happen. Nothing is created until the user presses نفّذ الكل on it." };
  },
});

// 26 Nov: "استخدم الشهادات اللي بعتها كقوالب (COA و COC و HC) وطلّع منها شهادات للعشر منتجات" → the
// answer claimed twice that it had done it (blocked), then "لم أُجهّز أي عملية…". This is that
// operation: the certificate files already dropped in THIS conversation become their types'
// templates (one per type; the type is created when missing) and certificate drafts are made
// for the drop's products — the same Express run as the card's "طلّع الشهادات". One card.
const latestDrop = (ctx, batchId) =>
  prisma.intakeBatch.findFirst({ where: { conversationId: ctx.conversationId, ...(batchId ? { id: batchId } : {}), ownerType: ctx.actor.kind === "company" ? "company" : "user", ownerId: ctx.actor.id }, orderBy: { createdAt: "desc" }, include: { items: true } });

async function dropPlan(a, ctx) {
  if (!ctx.conversationId) throw new ToolError("No conversation", "no_conversation");
  const batch = await latestDrop(ctx, a.batchId);
  if (!batch) throw new ToolError("No files were dropped in this conversation yet — attach the certificates (and labels) and send them first.", "no_files");
  if (batch.companyId && ctx.companyId && batch.companyId !== ctx.companyId) throw new ToolError("Those files belong to another company", "not_found");
  const { certificateFilesWithoutTemplate } = await import("../../../intake/expressService.js");
  const certs = batch.items.filter((i) => !i.parentId && ["certificate_filled", "certificate_template"].includes(i.classification?.docType) && i.classification?.certCode);
  const toMake = batch.status === "done" ? certificateFilesWithoutTemplate(batch.items) : certs;
  const asked = (a.certificateTypes || []).map((c) => c.toUpperCase());
  const files = toMake.filter((i) => !asked.length || asked.includes(i.classification.certCode));
  const products = new Set(batch.items.flatMap((i) => [...(i.result?.plan?.productIds || []), ...(i.classification?.proposal?.products || []).map((p) => p.id || p.name)]));
  return { batch, files, asked, products: products.size };
}

defineTool({
  name: "use_files_as_templates",
  module: "certificates", // offered whenever a message is about certificates / templates (قوالب، شهادات)
  risk: "write",
  permissions: ["create_certificate_templates", "create_certificates"],
  label: "Making templates from your certificates",
  description:
    "Use when the user says to use the certificates they ALREADY SENT in this conversation as templates (\"استخدم الشهادات اللي بعتها كقوالب\", \"use the files I sent as templates\", \"اعمل منها قوالب وطلّع الشهادات\"). " +
    "One card: each certificate file of the conversation's latest drop becomes its type's template (one per type, the type created when missing), then certificate DRAFTS are made for the drop's products " +
    "(batch numbers, dates and lab results stay marked blanks). certificateTypes: the types they named (e.g. [\"COA\",\"COC\",\"HC\"]), omit = every certificate file. No new upload, no invoice.",
  args: z.object({ batchId: z.string().uuid().optional(), certificateTypes: z.array(z.string().trim().min(2).max(8)).max(10).optional() }),
  preview: async (a, ctx) => {
    const { batch, files, asked, products } = await dropPlan(a, ctx);
    if (!files.length) throw new ToolError(`The files in this conversation have no ${asked.length ? asked.join(", ") + " " : ""}certificate that isn't a template already`, "nothing_to_do");
    return {
      title: `Make ${files.length} template${files.length === 1 ? "" : "s"} from your certificates, then the certificates`,
      summary: `Each certificate you sent becomes its type's template; then draft certificates are made for ${products || "the"} product${products === 1 ? "" : "s"} of the files. Batch numbers, dates and lab results stay marked blanks for you to fill. Everything is marked Express — needs review.`,
      runLabel: "Make templates and certificates",
      details: [...files.map((i) => ({ label: i.name, value: `${i.classification.certCode} template` })), { label: "Products", value: String(products || "—") }, { label: "Files", value: batch.status === "done" ? "already filed" : "filed with this click" }],
      aiCalls: null,
      missing: [],
    };
  },
  run: async (a, ctx) => {
    const { batch, files, asked } = await dropPlan(a, ctx);
    const intake = await import("../../../intake/intakeService.js");
    const { makeTemplatesFromFiles } = await import("../../../intake/expressService.js");
    const actor = ctx.actor.kind === "company" ? { kind: "company", id: ctx.actor.id, companyId: ctx.actor.companyId, can: () => true } : { kind: "user", id: ctx.actor.id, can: () => true };
    const express = { ...(batch.express || {}), requestedTypes: asked.length ? asked : [...new Set(files.map((i) => i.classification.certCode))] };
    await prisma.intakeBatch.update({ where: { id: batch.id }, data: { mode: "express", express, ...(batch.companyId || !ctx.companyId ? {} : { companyId: ctx.companyId }) } });
    if (batch.status === "review") {
      // not filed yet: the one click files it; each certificate file is also its template (certificate_both)
      await intake.startExecute(actor, batch.id, { revisions: Object.fromEntries(batch.items.filter((i) => i.classification?.proposal).map((i) => [i.id, i.revision])) });
      return { intakeBatchId: batch.id, filing: true, link: null };
    }
    const out = await makeTemplatesFromFiles(batch.id, { userId: ctx.actor.kind === "user" ? ctx.actor.id : null });
    return { intakeBatchId: batch.id, templates: out.made, restarted: out.restarted, link: out.made[0] ? `/certificates/templates/${out.made[0].templateId}/versions/${out.made[0].versionId}` : null };
  },
});

// 28 Nov: the model never saw what the files say — only "a COC of ADDVET". This is what every file
// of the conversation's drops prints (the AI read: value, file, page, the printed words; a value the
// verification doubted says so), or — with no AI read — the company's harvested facts. Read-only.
defineTool({
  name: "read_dropped_files",
  module: "files",
  core: true,
  risk: "read",
  permissions: ["read_products"],
  label: "Reading the files",
  description:
    "What the files dropped in THIS conversation say, value by value, each with its file, page and the printed words: company details, product data (composition, packs, validity, storage, " +
    "dosage, specifications…), batch facts (only from manufacturing orders / lab reports / certificates), document numbering, invoice lines. Use it to answer any question about the files' content " +
    "(\"إيه تركيبة AMINOVITA في الشهادة؟\", \"الفاتورة فيها كام منتج؟\") — never answer from memory. product / field narrow it (field: e.g. ingredient, validity, batchNo, specification). " +
    "A value marked needsReview was doubted by the check: say so. reading: true = the files are still being read; say it and how far it got.",
  args: z.object({
    product: z.string().trim().min(1).max(120).optional(),
    field: z.string().trim().min(1).max(60).optional(),
    batchId: z.string().uuid().optional(),
  }),
  run: async (a, ctx) => {
    if (!ctx.conversationId) throw new ToolError("No conversation", "no_conversation");
    const drops = await prisma.intakeBatch.findMany({ where: { conversationId: ctx.conversationId, ...(a.batchId ? { id: a.batchId } : {}), ownerType: ctx.actor.kind === "company" ? "company" : "user", ownerId: ctx.actor.id }, orderBy: { createdAt: "desc" }, take: 5 });
    if (!drops.length) throw new ToolError("No files were dropped in this conversation yet.", "no_files");
    const want = (v) => (!a.product || String(v.product || "").toLowerCase().includes(a.product.toLowerCase())) && (!a.field || [v.field, v.test].some((x) => String(x || "").toLowerCase() === a.field.toLowerCase()));
    const out = [];
    for (const d of drops) {
      const h = d.harvest || {};
      const label = new Map((h.files || []).map((f) => [f.label, f.name]));
      if (h.status === "done" || (h.values || []).length) {
        const values = (h.values || []).filter(want).slice(0, 300).map((v) => ({ entity: v.entity, field: v.field, test: v.test || undefined, product: v.product || undefined, pack: v.pack || undefined, batchNo: v.batchNo || undefined, value: v.value, amount: v.amount || undefined, file: label.get(v.file) || v.file, page: v.page, quote: v.snippet, needsReview: v.reviewStatus !== "confirmed" ? v.verifyNote || true : undefined }));
        out.push({ dropId: d.id, reader: "ai", files: (h.files || []).map((f) => ({ name: f.name, status: f.status, error: f.error || undefined })), values, more: (h.values || []).filter(want).length > values.length || undefined });
        continue;
      }
      if (["queued", "running"].includes(h.status)) out.push({ dropId: d.id, reading: true, done: h.done ?? 0, total: h.total ?? null });
      // no AI read: what the rules reader stored for the drop's files
      const fileIds = (await prisma.intakeItem.findMany({ where: { batchId: d.id, fileId: { not: null } }, select: { fileId: true } })).map((i) => i.fileId);
      const facts = fileIds.length ? await prisma.harvestedFact.findMany({ where: { fileId: { in: fileIds } }, take: 600, orderBy: { createdAt: "asc" } }) : [];
      const values = facts.map((f) => ({ entity: f.entity, field: f.key, product: f.productName || undefined, value: typeof f.value === "string" ? f.value : JSON.stringify(f.value), file: f.fileName, page: f.page, quote: f.snippet, needsReview: f.reviewStatus !== "confirmed" || undefined })).filter((v) => want({ ...v, field: v.field })).slice(0, 300);
      out.push({ dropId: d.id, reader: h.status === "off" ? "rules" : "rules (AI read not finished)", values });
    }
    return { drops: out };
  },
});

// 28 Nov, Part C: the drafts' missing batch facts and lab results, answered in one chat line
// ("ADDHEPA باتش MADADD2610001 إنتاج 01/10/2026 — pH 6.4 assay 99%"). The line must be the person's own,
// word for word (it is checked against their messages), and code parses it — the model never supplies
// a value. The card shows which value goes where before anything is written.
async function conversationDrafts(ctx, requestId = null, certificateId = null) {
  // retest 1 Dec: opened from a certificate (✦ on COA ADD-E120) → that certificate, never "which request / company?"
  // (a certificate id passed as the request id is that certificate too)
  const certId = certificateId || (ctx.page?.entityType === "certificate" ? ctx.page.entityId : null) || (requestId && (await prisma.certificate.findUnique({ where: { id: requestId }, select: { id: true } }))?.id) || null;
  if (certId) {
    const c = await prisma.certificate.findUnique({ where: { id: certId }, select: { id: true, companyId: true, status: true } });
    if (!c || (ctx.companyId && c.companyId !== ctx.companyId)) throw new ToolError("Certificate not found!", "not_found");
    if (c.status === "final") throw new ToolError("This certificate is final: a change needs a new revision (Change after approval on its page).", "final");
    return [{ id: c.id, companyId: c.companyId }];
  }
  const drops = await prisma.intakeBatch.findMany({ where: { conversationId: ctx.conversationId, ownerType: ctx.actor.kind === "company" ? "company" : "user", ownerId: ctx.actor.id }, orderBy: { createdAt: "desc" }, take: 10, select: { express: true } });
  const ids = new Set(drops.flatMap((d) => (d.express?.certificates || []).map((c) => c.id)));
  // the conversation's certificate request(s): a direct invoice whose header names this conversation
  const reqs = await prisma.invoice.findMany({ where: { origin: "direct", ...(requestId ? { id: requestId } : { header: { path: ["request", "conversationId"], equals: ctx.conversationId } }) }, select: { id: true } });
  if (reqs.length) for (const c of await prisma.certificate.findMany({ where: { invoiceId: { in: reqs.map((r) => r.id) } }, select: { id: true } })) ids.add(c.id);
  const certs = await prisma.certificate.findMany({ where: { id: { in: [...ids] }, status: { not: "final" }, ...(ctx.companyId ? { companyId: ctx.companyId } : {}) }, select: { id: true, companyId: true } });
  return certs;
}

// the missing places of the certificates, split as the certificate page shows them: lab results / batch data
const BATCH_ROLES = { batchNo: "Batch number", batchSize: "Batch size", productionDate: "Manufacturing date", expiryDate: "Expiry date" };
function missingSplit(missing) {
  const lab = new Set();
  const batch = new Set();
  const other = new Set();
  for (const m of missing) for (const i of [...m.items, ...(m.empty || [])]) {
    if (i.role === "result") lab.add(i.test || i.name || i.label);
    else if (BATCH_ROLES[i.role]) batch.add(BATCH_ROLES[i.role]);
    else if (i.role !== "consignee") other.add(i.label);
  }
  return { batch: [...batch], lab: [...lab], other: [...other] };
}
const missingList = (missing) => {
  const s = missingSplit(missing);
  return [s.batch.length ? `batch data: ${s.batch.join(", ")}` : "", s.lab.length ? `lab results: ${s.lab.join(", ")}` : "", s.other.length ? `other: ${s.other.join(", ")}` : ""].filter(Boolean).join("; ") || "nothing";
};
const EXAMPLE = { "Batch number": "batch TEST-B2", "Batch size": "size 500 L", "Manufacturing date": "mfg 10/2026", "Expiry date": "exp 10/2028" };
const exampleLine = (missing) => {
  const s = missingSplit(missing);
  return [...s.batch.map((b) => EXAMPLE[b]), ...s.lab.map((t) => `${String(t).split(/\s*[/(]\s*/)[0]} …`)].join(", ") || "batch TEST-B2, size 500 L, mfg 10/2026, exp 10/2028, pH 7.0, assay 101%";
};
// the person's line, compared with their messages ignoring spacing (the model may join or split spaces)
const fold = (s) => String(s || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const saidLine = (text, userTexts) => (userTexts || []).some((t) => fold(t).includes(fold(text)));

defineTool({
  name: "certificate_missing_values",
  module: "files",
  core: true,
  risk: "read",
  permissions: ["read_certificates"],
  label: "Reading what is missing",
  description:
    "What a certificate still needs from the person, split into lab results and batch data (batch number, size, manufacturing / expiry date), with a one-line example of how to send them. " +
    "Use it when the user asks to fill a certificate's missing values without giving the values (\"fill the missing results\", \"كمّل النتايج\"). certificateId: omit on a certificate's page (the page gives it). " +
    "Answer with the list and the example, and ask for the values in one line — never fill them yourself.",
  args: z.object({ certificateId: z.string().uuid().optional(), requestId: z.string().uuid().optional() }),
  run: async (a, ctx) => {
    const { missingFor } = await import("../../../certificates/generation/batchAnswer.js");
    const certs = await conversationDrafts(ctx, a.requestId || null, a.certificateId || null);
    if (!certs.length) throw new ToolError("There are no certificate drafts here to fill.", "no_drafts");
    const missing = await missingFor(certs.map((c) => c.id));
    const split = missingSplit(missing);
    const certificates = missing.map((m) => ({ certificateId: m.certificateId, code: m.code, product: m.product, items: [...m.items, ...(m.empty || [])].filter((i) => i.role !== "consignee").map((i) => (i.role === "result" ? i.test || i.name : BATCH_ROLES[i.role] || i.label)) }));
    return { count: split.batch.length + split.lab.length + split.other.length, batchData: split.batch, labResults: split.lab, other: split.other, certificates, example: exampleLine(missing), note: "Show these items and the example; the user answers in one line and fill_missing_batch_values writes it exactly as typed." };
  },
});

async function planAnswer(a, ctx) {
  if (!ctx.conversationId) throw new ToolError("No conversation", "no_conversation");
  const said = saidLine(a.text, ctx.userTexts);
  if (!said) throw new ToolError("text must be the user's own line, copied exactly from their message — batch facts and lab results are only written as the user typed them.", "protected_value");
  const { missingFor, parseBatchLine, applyAnswer } = await import("../../../certificates/generation/batchAnswer.js");
  const certs = await conversationDrafts(ctx, a.requestId || null, a.certificateId || null);
  if (!certs.length) throw new ToolError("There are no certificate drafts from this conversation to fill yet.", "no_drafts");
  const missing = await missingFor(certs.map((c) => c.id));
  const products = [...new Set(missing.map((m) => m.product).filter((p) => p && p !== "—"))];
  const tests = [...new Set(missing.flatMap((m) => [...m.items, ...(m.empty || [])].filter((i) => i.role === "result").map((i) => i.test)))];
  const answers = parseBatchLine(a.text, { products, tests });
  if (!answers.length) throw new ToolError(`Nothing in that line reads as a batch number, a date, a batch size or a test result. Still missing: ${missingList(missing)}. Ask the user to send them in one line, like: ${exampleLine(missing)}`, "nothing_parsed");
  const byCompany = new Map();
  for (const c of certs) byCompany.set(c.companyId, [...(byCompany.get(c.companyId) || []), c.id]);
  const plan = [];
  for (const [companyId, ids] of byCompany) plan.push(...(await applyAnswer({ companyId, certificateIds: ids.filter((id) => missing.some((m) => m.certificateId === id)), answers, dryRun: true })).map((r) => ({ ...r, companyId })));
  return { certs, answers, plan, byCompany };
}

defineTool({
  name: "fill_missing_batch_values",
  module: "files",
  core: true,
  risk: "write",
  permissions: ["create_certificates"],
  label: "Filling the batch data",
  description:
    "The user answered the drafts' missing batch data / lab results in a line (\"ADDHEPA باتش MADADD2610001 إنتاج 01/10/2026 حجم 1200 KG — pH 6.4 assay 99%\", several products separated by ; or new lines). " +
    "text: that line EXACTLY as the user wrote it (copy it, never rewrite or add values). The line is parsed by code into batch number, production / expiry date (day/month/year), batch size and test results; " +
    "an expiry not given is computed from the production date and the product's validity. Shows a card with what goes where; the drafts of THIS conversation get a new version. requestId: the certificate request, when there is one. " +
    "On a certificate's page (page: certificate <id>) it fills THAT certificate — never ask for the company or a request id there; certificateId may be omitted (the page gives it). " +
    "If the user asks to fill but gave no values, call certificate_missing_values instead and show its list and example.",
  args: z.object({ text: z.string().trim().min(3).max(2000), requestId: z.string().uuid().optional(), certificateId: z.string().uuid().optional() }),
  preview: async (a, ctx) => {
    const { plan } = await planAnswer(a, ctx);
    const doing = plan.filter((p) => p.filled.length);
    if (!doing.length) throw new ToolError(plan.some((p) => p.skipped === "which_product") ? "Several products are missing data and the line doesn't name one — ask which product the values are for (write its name before them)." : "None of those values matches a missing place on the drafts.", "nothing_to_fill");
    return {
      title: `Fill ${doing.length} certificate${doing.length === 1 ? "" : "s"}`,
      summary: "The values you wrote go into the drafts (a new version of each). Nothing else changes.",
      runLabel: "Fill",
      // one row per value: field → value exactly as it will be written (retest 1 Dec: "a card listing field → value")
      details: doing.flatMap((p) => Object.values(p.changes || {}).map((value, i) => ({ label: `${doing.length > 1 && p.product ? `${p.product} · ` : ""}${p.filled[i] || "Value"}`, value: String(value) + (p.computed?.length && /expir/i.test(p.filled[i] || "") ? " (expiry from the validity)" : "") }))),
      // a result outside its specification: shown in red before anything is written (finalize then needs a comment)
      warnings: doing.flatMap((p) => (p.warnings || []).map((w) => `${p.product ? `${p.product}: ` : ""}${w.label} = ${w.value} — برّا المواصفة (${w.spec}). الشهادة مش هتتعتمد غير بتعليق يشرح السبب.`)),
      aiCalls: "No AI call",
      missing: [],
    };
  },
  run: async (a, ctx) => {
    const { answers, byCompany } = await planAnswer(a, ctx);
    const { applyAnswer, missingFor, missingMessageAr } = await import("../../../certificates/generation/batchAnswer.js");
    const userId = ctx.actor.kind === "user" ? ctx.actor.id : null;
    const out = [];
    for (const [companyId, ids] of byCompany) out.push(...(await applyAnswer({ companyId, userId, certificateIds: ids, answers })));
    const still = await missingFor([...byCompany.values()].flat());
    return { filled: out.filter((r) => r.filled.length).map((r) => ({ certificateId: r.certificateId, product: r.product, filled: r.filled })), stillMissing: missingMessageAr(still), stillMissingCount: still.reduce((n, m) => n + m.items.length, 0) };
  },
});

// 28 Nov: the shipment's consignee (an HC's party block), answered once when no invoice of the drop covers
// the shipment. The line is the person's own (checked against their messages) and code parses it — the
// design's sample consignee is never printed.
async function planConsignee(a, ctx) {
  if (!ctx.conversationId) throw new ToolError("No conversation", "no_conversation");
  const said = saidLine(a.text, ctx.userTexts);
  if (!said) throw new ToolError("text must be the user's own line, copied exactly from their message — the consignee is only written as the user typed it.", "protected_value");
  const { parseConsigneeLine, applyConsignee } = await import("../../../certificates/generation/batchAnswer.js");
  const consignee = parseConsigneeLine(a.text);
  if (!consignee) throw new ToolError("That line doesn't start with the consignee. Ask the user to write it like: المستلم: اسم الشركة — العنوان — الدولة — التليفون", "nothing_parsed");
  const certs = await conversationDrafts(ctx, a.requestId || null);
  if (!certs.length) throw new ToolError("There are no certificate drafts from this conversation to fill yet.", "no_drafts");
  const byCompany = new Map();
  for (const c of certs) byCompany.set(c.companyId, [...(byCompany.get(c.companyId) || []), c.id]);
  const plan = [];
  for (const [companyId, ids] of byCompany) plan.push(...(await applyConsignee({ companyId, certificateIds: ids, consignee, dryRun: true })));
  return { consignee, plan, byCompany };
}

defineTool({
  name: "set_shipment_consignee",
  module: "files",
  core: true,
  risk: "write",
  permissions: ["create_certificates"],
  label: "Setting the consignee",
  description:
    "The user answered the shipment's consignee (asked in the drafts' missing message: «المستلم (Consignee) …»), e.g. \"المستلم: MADHOOB TRADING GROUP — Mawaleh South, Muscat — Oman — +968 2689 0441\". " +
    "text: that line EXACTLY as the user wrote it (copy it, never rewrite or add values). Code parses it into name, address, country and phone; the request keeps it and the drafts' consignee places of THIS conversation get a new version. requestId: the certificate request, when there is one.",
  args: z.object({ text: z.string().trim().min(3).max(2000), requestId: z.string().uuid().optional() }),
  preview: async (a, ctx) => {
    const { consignee, plan } = await planConsignee(a, ctx);
    const doing = plan.filter((p) => p.filled.length);
    if (!doing.length) throw new ToolError("None of this conversation's drafts has a consignee place to fill.", "nothing_to_fill");
    return {
      title: `Consignee on ${doing.length} certificate${doing.length === 1 ? "" : "s"}`,
      summary: "The consignee you wrote is kept for this request and printed on its drafts (a new version of each). Nothing else changes.",
      runLabel: "Set",
      details: [
        ...Object.entries({ Name: consignee.customerName, Address: consignee.customerAddress, Country: consignee.customerCountry, Phone: consignee.customerPhone }).filter(([, v]) => v).map(([label, value]) => ({ label, value })),
        ...doing.map((p) => ({ label: `${p.code}${p.product ? ` · ${p.product}` : ""}`, value: p.filled.join(", ") })),
      ],
      aiCalls: "No AI call",
      missing: [],
    };
  },
  run: async (a, ctx) => {
    const { consignee, byCompany } = await planConsignee(a, ctx);
    const { applyConsignee, missingFor, missingMessageAr } = await import("../../../certificates/generation/batchAnswer.js");
    const userId = ctx.actor.kind === "user" ? ctx.actor.id : null;
    const out = [];
    for (const [companyId, ids] of byCompany) out.push(...(await applyConsignee({ companyId, userId, certificateIds: ids, consignee })));
    const still = await missingFor([...byCompany.values()].flat());
    return { consignee, filled: out.filter((r) => r.filled.length).map((r) => ({ certificateId: r.certificateId, code: r.code, filled: r.filled })), stillMissing: missingMessageAr(still), stillMissingCount: still.reduce((n, m) => n + m.items.length, 0) };
  },
});
