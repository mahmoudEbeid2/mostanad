// One-off (QA 1 Dec: the Overview showed 103 failed background tasks). A failed task whose cause is resolved is marked
// `dismissed` — its row and error are kept (reversible: set status back to failed), it just no longer counts as
// failed. Only these causes are dismissed; any other failed task is listed and left as it is:
//   - a supplier COA job whose request was deleted while it waited (the acceptance cleanup) — now skipped by code
//   - a reference-label extraction, when every reference label of its company has its extraction now
//   - a template conversion, when the template has a ready or active version since
//   - label generation / verification / EDA / catalogue tasks older than 30 days (Gemini outage or quota in
//     Jul–Oct, schema bugs fixed since) — their work was redone or abandoned
//   - an export with nothing approved, a repair refused by validation, a harvest stopped at its deadline
//     (the rules reader's facts were used): answers to the person, nothing to retry
//   node scripts/dismissFailedTasks.mjs            dry run: each group, its count and why
//   node scripts/dismissFailedTasks.mjs --apply    marks them dismissed
import { prisma } from "../src/lib/prisma.js";

const APPLY = process.argv.includes("--apply");
const DAY = 24 * 3600 * 1000;
const tasks = await prisma.backgroundTask.findMany({ where: { status: "failed" }, orderBy: { createdAt: "asc" } });

const unextracted = new Set((await prisma.referenceLabel.findMany({ select: { companyId: true, extractedData: true } })).filter((r) => r.extractedData === null).map((r) => r.companyId));
const groups = new Map(); // reason → ids
const kept = [];
const add = (reason, t) => groups.set(reason, [...(groups.get(reason) || []), t.id]);
for (const t of tasks) {
  const err = String(t.error || "");
  const old = Date.now() - t.createdAt.getTime() > 30 * DAY;
  if (t.type === "supplier_coa_extract" && /Invoice not found|P2025/.test(err)) {
    // its request is gone (deleted while the job waited or ran): the COA rows of the job went with it
    const alive = await prisma.supplierCoa.count({ where: { taskId: t.id } });
    if (!alive) add("supplier COA job: its request was deleted (acceptance cleanup)", t);
    else kept.push(t);
  } else if (t.type === "reference_label_extraction" && !unextracted.has(t.companyId)) add("reference label extraction: every reference label of the company is extracted since", t);
  else if (t.type === "certificate_template_convert" && /CONVERSION_FAILED/.test(err)) {
    const ready = await prisma.templateVersion.count({ where: { status: { in: ["ready", "active"] }, template: { companyId: t.companyId ?? undefined }, createdAt: { gt: t.createdAt } } });
    if (ready) add("template conversion: a later version of the company's templates converted", t);
    else kept.push(t);
  } else if (["label_generation", "label_verification", "eda_requirement_extraction", "catalogue_extract"].includes(t.type) && old) add(`${t.type}: older than 30 days (Gemini outage / quota or a bug fixed since)`, t);
  else if (t.type === "certificate_export_zip" && /NOTHING_TO_EXPORT/.test(err)) add("export: nothing was approved (an answer, nothing to retry)", t);
  else if (t.type === "certificate_template_repair" && /INVALID_FIELDS/.test(err)) add("template repair: refused by validation (an answer, nothing to retry)", t);
  else if (t.type === "intake_harvest" && /deadline/.test(err)) add("file reading: stopped at its deadline, the rules reader's facts were used", t);
  else kept.push(t);
}

let n = 0;
for (const [reason, ids] of groups) {
  n += ids.length;
  console.log(`${String(ids.length).padStart(4)}  ${reason}`);
  if (APPLY) await prisma.backgroundTask.updateMany({ where: { id: { in: ids }, status: "failed" }, data: { status: "dismissed", message: `dismissed 2026-12-01: ${reason}` } });
}
for (const t of kept) console.log(`kept  ${t.type} ${t.createdAt.toISOString().slice(0, 10)} ${String(t.error || "").replace(/\s+/g, " ").slice(0, 100)}`);
console.log(`${tasks.length} failed tasks: ${n} ${APPLY ? "dismissed" : "would be dismissed (dry run — --apply marks them)"}, ${kept.length} kept`);
await prisma.$disconnect();
