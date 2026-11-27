// Re-runs the preparation check (the gate: offsets, calibration, round trip, pixel diff ≤ 0.05 %, …) on
// every ACTIVE template version with the engine as it is now — after an engine change, so no active
// template regresses. Read-only: nothing is saved, the prepared files in use stay as they are.
//
//   node scripts/recheckTemplates.mjs [--company <name>] [--version <id>]
//
// Prints one line per version (stored pixel diff → now, PASS / FAIL, the places laid out glyph by glyph)
// and exits 1 when any version that passed fails now.
import { prisma } from "../src/lib/prisma.js";
import * as fileStore from "../src/services/certificates/storage/fileStore.js";
import { listFields, listGroups } from "../src/services/certificates/templates/fieldService.js";
import { runPrepare } from "../src/services/certificates/templates/prepareEngine.js";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};
const company = arg("--company");
const only = arg("--version");

const versions = await prisma.templateVersion.findMany({
  where: { ...(only ? { id: only } : { status: "active" }), ...(company ? { template: { company: { name: company } } } : {}) },
  include: { template: { select: { name: true, company: { select: { name: true } }, certificateType: { select: { code: true } } } } },
  orderBy: { createdAt: "asc" },
});
let regressed = 0;
for (const v of versions) {
  const name = `${v.template.company?.name || "?"} · ${v.template.certificateType?.code || "?"} · ${v.template.name} v${v.versionNumber}`;
  try {
    const [fields, groups] = await Promise.all([listFields(v.id), listGroups(v.id)]);
    const sanitized = await fileStore.readText(v.sanitizedFileId);
    const { report } = await runPrepare(sanitized, fields, { fontCoverage: v.fontCoverage, fontFallbacks: v.fontFallbacks, groups });
    const before = v.prepareReport?.pixelDiffPct ?? null;
    const failing = report.checks.filter((c) => !c.passed).map((c) => `${c.id}${c.failing.length ? ` (${c.failing.slice(0, 3).join(", ")})` : ""}`);
    const wasPassing = v.prepareReport?.passed !== false;
    if (!report.passed && wasPassing) regressed++;
    console.log(`${report.passed ? "PASS" : wasPassing ? "FAIL (regressed)" : "FAIL (failed before too)"}  ${name}  pixel diff ${before ?? "?"} % → ${report.pixelDiffPct} %${report.perGlyph?.length ? `  · per-glyph: ${report.perGlyph.join(", ")}` : ""}${failing.length ? `  · ${failing.join("; ")}` : ""}`);
  } catch (err) {
    regressed++;
    console.log(`ERROR  ${name}: ${err.message}`);
  }
}
console.log(`\n${versions.length} version(s) checked · ${regressed} regressed`);
await prisma.$disconnect();
process.exit(regressed ? 1 : 0);
