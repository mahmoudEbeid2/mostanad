// One-off, idempotent (28 Nov prod test). Since an empty COA result blocks, a draft made before it still
// stores flagCount 0 (OLIGOVET 100mL's COA on request 50f9c603 had 5 empty results and 0 flags). Finalize
// and review recount by themselves; this makes the lists and badges say the same for every open draft.
//   node scripts/recountFlags.mjs                    dry run: lists what would change
//   node scripts/recountFlags.mjs --apply            writes it
//   node scripts/recountFlags.mjs --company <id>     one company only
import { prisma } from "../src/lib/prisma.js";
import { countBlocking } from "../src/services/certificates/generation/batchService.js";

const APPLY = process.argv.includes("--apply");
const at = process.argv.indexOf("--company");
const companyId = at > 0 ? process.argv[at + 1] : null;
const drafts = await prisma.certificate.findMany({ where: { status: "draft", currentVersion: { gt: 0 }, ...(companyId ? { companyId } : {}) }, select: { id: true, flagCount: true, currentVersion: true, certificateType: { select: { code: true } } } });
let changed = 0;
for (const c of drafts) {
  const v = await prisma.certificateVersion.findUnique({ where: { certificateId_versionNumber: { certificateId: c.id, versionNumber: c.currentVersion } }, select: { values: true } });
  const n = countBlocking(v?.values);
  if (n === c.flagCount) continue;
  changed++;
  console.log(`${c.id} ${c.certificateType.code}: flagCount ${c.flagCount} → ${n}`);
  if (APPLY) await prisma.certificate.update({ where: { id: c.id }, data: { flagCount: n } });
}
console.log(`${drafts.length} drafts checked, ${changed} ${APPLY ? "updated" : "would change (dry run — --apply writes)"}`);
await prisma.$disconnect();
