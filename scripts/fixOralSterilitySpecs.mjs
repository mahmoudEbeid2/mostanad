// One-off, idempotent (retest 1 Dec). An oral product's COA draft printed an injectable's specification beside its
// "N/A" result (ADD-E120 / H-RESPI: Sterility "Sterile", Pyrogen "Non-pyrogenic"). Generation now writes N/A in both;
// this gives the open drafts made before it a new version with the specification N/A too (shown as the rule, with why).
//   node scripts/fixOralSterilitySpecs.mjs                    dry run: lists what would change
//   node scripts/fixOralSterilitySpecs.mjs --apply            writes it
//   node scripts/fixOralSterilitySpecs.mjs --company <id>     one company only
import { prisma } from "../src/lib/prisma.js";
import { listFields } from "../src/services/certificates/templates/fieldService.js";
import { notApplicable, isSpecField } from "../src/services/certificates/labResults/applicability.js";
import { editValues } from "../src/services/certificates/certificates/editService.js";
import { NOT_APPLICABLE } from "../src/services/certificates/generation/batchService.js";

const APPLY = process.argv.includes("--apply");
const at = process.argv.indexOf("--company");
const companyId = at > 0 ? process.argv[at + 1] : null;
const drafts = await prisma.certificate.findMany({
  where: { status: "draft", currentVersion: { gt: 0 }, productId: { not: null }, certificateType: { code: "COA" }, ...(companyId ? { companyId } : {}) },
  select: { id: true, companyId: true, currentVersion: true, templateVersionId: true, product: { include: { category: { select: { name: true } } } } },
});
let changed = 0;
for (const c of drafts) {
  const fields = (await listFields(c.templateVersionId)).filter(isSpecField);
  const v = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: c.id, versionNumber: c.currentVersion } }, select: { values: true } });
  const changes = {};
  const basis = {};
  for (const f of fields) {
    const na = notApplicable(f, c.product);
    const cur = v?.values?.[f.key];
    if (!na || !cur || cur.origin === "manual" || cur.value === na.value) continue;
    changes[f.key] = na.value;
    basis[f.key] = na.basis;
  }
  if (!Object.keys(changes).length) continue;
  changed++;
  console.log(`${c.id} COA ${c.product.name}: ${Object.keys(changes).map((k) => `${k} "${v.values[k].value}" → N/A`).join(", ")}`);
  if (!APPLY) continue;
  const out = await editValues(c.id, c.companyId, null, { expectedVersion: c.currentVersion, changes });
  const row = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: c.id, versionNumber: out.version } }, select: { id: true, values: true } });
  const values = { ...row.values };
  for (const k of Object.keys(changes)) values[k] = { ...values[k], origin: "auto", editedByUserId: null, provenance: { kind: "rule", rule: NOT_APPLICABLE, basis: basis[k] } };
  await prisma.certificateVersion.update({ where: { id: row.id }, data: { values, changeSummary: "an oral product: the injectable-only specifications are N/A" } });
}
console.log(`${drafts.length} COA drafts checked, ${changed} ${APPLY ? "updated" : "would change (dry run — --apply writes)"}`);
await prisma.$disconnect();
