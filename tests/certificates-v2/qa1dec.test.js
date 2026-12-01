// 1 Dec production QA (certificates): files alone go to Express; every company has COA / COC / HC / FSC; one card
// makes a company with its products; Arabic replies in simple Egyptian Arabic; a COA job of a deleted request is
// skipped, not failed. Needs the local database (no API).
import { makeAssert, finish, createCompany, cleanupCompany, prisma } from "./helpers.js";
import { expressDrop } from "../../src/services/assistant/agent/dropRoute.js";
import { egyptianArabic } from "../../src/services/assistant/agent/arabicTone.js";
import { ensureDefaultTypes } from "../../src/services/certificates/types/certificateTypeService.js";
import { runCoaJob } from "../../src/services/certificates/labResults/coaService.js";
import { getTool } from "../../src/services/assistant/registry/index.js";
import { specFor } from "../../src/services/assistant/drafts/specs.js";
import { assistantSchemas, friendlyMessageError } from "../../src/validators/assistantValidator.js";

const { assert, counts } = makeAssert();

console.log("1 · files with no text");
const drop = expressDrop("📎 الملفات دي", { attachments: [{ id: "a" }] });
const body = (x) => assistantSchemas.message.body.safeParse(x);
const FILE = "0b0b0b0b-0000-4000-8000-000000000000";
assert("files with an empty text (or none) pass the message check", body({ text: "", attachmentIds: [FILE] }).success && body({ attachmentIds: [FILE] }).success);
assert("an empty message with no file is refused", !body({ text: "  " }).success);
const why = friendlyMessageError("body", body({ text: "" }).error.issues);
assert("…in plain words, never the validator's text", !/validation|too small|expected/i.test(why) && /attach a file/.test(why), why);
assert("files alone → Express by code", !!drop && drop.certificateTypes.length === 0 && drop.productNames.length === 0, drop);

console.log("5 · Arabic replies");
const said = egyptianArabic("تم تجهيز كارت لإنشاء الشهادات. يرجى مراجعة البطاقة — هل تريد إرسالها الآن؟");
assert("«تم تجهيز / يرجى / البطاقة / هل تريد / الآن» → Egyptian", said === "جهّزت كارت لإنشاء الشهادات. من فضلك مراجعة الكارت — تحب إرسالها دلوقتي؟", said);
assert("stored data is never touched (links, «quotes»)", egyptianArabic("لقد قمت بإنشاء [هذا المنتج](entity:product/1) «هذه»") === "عملت [هذا المنتج](entity:product/1) «هذه»");
assert("English is unchanged", egyptianArabic("The card is ready.") === "The card is ready.");

console.log("3 · company with its products");
assert("create_company takes the products named with it", !!getTool("create_company").args.shape.products);
assert("…and its draft lists them as the person's words", (specFor("create_company")?.fields || []).some((f) => f.name === "products"));

const co = await createCompany("qa1dec");
try {
  console.log("2 · certificate types");
  const added = await ensureDefaultTypes(co.id);
  const types = await prisma.certificateType.findMany({ where: { companyId: co.id }, select: { code: true } });
  assert("a company gets COA, COC, HC, FSC", added.join() === "COA,COC,HC,FSC" && types.length === 4, types);
  await prisma.certificateType.update({ where: { companyId_code: { companyId: co.id, code: "HC" } }, data: { isActive: false } });
  assert("again: nothing added, a switched-off type stays off", (await ensureDefaultTypes(co.id)).length === 0 && !(await prisma.certificateType.findFirst({ where: { companyId: co.id, code: "HC" } })).isActive);

  console.log("6 · a COA job of a deleted request");
  const r = await runCoaJob({ invoiceId: "00000000-0000-0000-0000-000000000000" });
  assert("skipped, not failed", r.skipped === "invoice_deleted", r);
} finally {
  await finish(counts, () => cleanupCompany(co.id));
}
