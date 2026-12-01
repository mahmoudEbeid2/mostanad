// One-off, idempotent (QA 1 Dec: MAXVET's templates page said "Create a certificate type first"). Every company
// gets the four default certificate types (COA, COC, HC, FSC) it doesn't have yet; existing ones are untouched.
//   node scripts/ensureCertificateTypes.mjs            dry run: lists what would be added
//   node scripts/ensureCertificateTypes.mjs --apply    adds them
import { prisma } from "../src/lib/prisma.js";
import { DEFAULT_TYPE_CODES, ensureDefaultTypes } from "../src/services/certificates/types/certificateTypeService.js";

const APPLY = process.argv.includes("--apply");
const companies = await prisma.company.findMany({ select: { id: true, name: true, certificateTypes: { select: { code: true } } }, orderBy: { name: "asc" } });
let n = 0;
for (const c of companies) {
  const have = new Set(c.certificateTypes.map((t) => t.code));
  const missing = DEFAULT_TYPE_CODES.filter((code) => !have.has(code));
  if (!missing.length) continue;
  n += missing.length;
  console.log(`${c.name}: + ${missing.join(", ")}`);
  if (APPLY) await ensureDefaultTypes(c.id);
}
console.log(`${companies.length} companies checked, ${n} types ${APPLY ? "added" : "would be added (dry run — --apply adds)"}`);
await prisma.$disconnect();
