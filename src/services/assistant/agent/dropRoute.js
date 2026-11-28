import { fold } from "./grounding.js";
import { codesIn } from "./answerGuard.js";

// QA 27 Nov (re-test): files + "شهادات ADDVET" went to "Make certificate templates from files"
// and asked what type the MO and the invoice are, while "طلّعلي كل الشهادات من الملفات دي" went
// to Express. The route of a drop no longer depends on the model's reading of the wording: files
// with a short message (or none) go to Express by code, unless the person asks for templates or
// names another job for the files (a label to check or resize, a catalogue, a regulation, "file
// them only"). A long message with no such words still reaches the model, which is then not
// offered the template tools (see templateToolsAllowed).

const TEMPLATE_WORDS = /قالب|قوالب|template/i;
const OTHER_JOB = [
  "ليبل", "ملصق", "label", "مقاس", "resize", "size", "حجم", "ابعاد",
  "كتالوج", "كاتالوج", "catalog", "brochure",
  "لائحه", "لوائح", "regulat", "eda", "sfda", "متطلبات",
  "سجل الملفات بس", "سجل بس", "ارفع بس", "file them only", "just file", "only file",
  "صحح", "check this", "افحص", "راجع الليبل",
  // an invoice to upload (its own card, "upload_invoice"), not an urgent order
  "upload this invoice", "upload the invoice", "upload invoice", "upload these invoices", "ارفع الفاتوره", "ارفع فاتوره", "ارفع الفواتير",
].map(fold);
const MAX_WORDS = 10;

/** The person asked for templates by name ("اعمل قالب", "use them as templates"). */
export const asksForTemplates = (text) => TEMPLATE_WORDS.test(String(text || ""));

/** A message's words, without the chat's own "📎 الملفات دي" stand-in for an empty message. */
const wordsOf = (text) => String(text || "").replace(/📎\s*الملفات دي/, "").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));

// the words around the product names of a short drop message ("FSC لـ ADDHEPA و OLIGOVET"): never a name
const GLUE = new Set(
  ["ل", "لـ", "لل", "for", "of", "the", "to", "and", "و", "شهادات", "شهاده", "الشهادات", "الشهاده", "certificate", "certificates", "كل", "all", "من", "في", "الملفات", "الملف", "دي", "ده", "دول", "please", "عايز", "طلع", "طلعلي", "اعمل", "اعملي", "make"].map(fold)
);

/**
 * The product names a short drop message names ("FSC لـ ADDHEPA و OLIGOVET و H-RESPI" → ADDHEPA, OLIGOVET,
 * H-RESPI), split on «و» / commas / "and" / lines; codes and glue words dropped. 28 Nov (acceptance #21):
 * the code route kept the types and lost the names, so a dropped FSC sample made no request. A name that
 * is no product of the company is ignored downstream (expressService matches each one exactly).
 */
export function namesIn(text) {
  const codes = new Set(codesIn(text));
  const s = String(text || "")
    .replace(/📎\s*الملفات دي/, "")
    .replace(/(^|\s)(?:و|لـ?|لل)(?=[A-Za-z0-9])/g, "$1 , ");
  const out = [];
  for (const chunk of s.split(/[,،؛;\n+&]|\s+و\s+|\s+and\s+/i)) {
    const words = chunk.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w) && !codes.has(w.toUpperCase()) && !GLUE.has(fold(w)));
    const name = words.join(" ").trim();
    if (name && !out.some((n) => n.toUpperCase() === name.toUpperCase())) out.push(name);
  }
  return out;
}

/**
 * → null, or { certificateTypes, productNames } when this message's files go to Express by code.
 * ctx: the agent context (attachments of THIS message, isEvent).
 */
export function expressDrop(text, ctx) {
  if (ctx.isEvent || !(ctx.attachments || []).length) return null;
  if (asksForTemplates(text)) return null;
  const t = ` ${fold(text)} `;
  if (OTHER_JOB.some((w) => t.includes(w))) return null;
  if (wordsOf(text).length > MAX_WORDS) return null;
  return { certificateTypes: codesIn(text), productNames: namesIn(text) };
}

/** Files in the message and no word about templates: the model is not offered the template tools. */
export const templateToolsAllowed = (text, ctx) => !(ctx.attachments || []).length || asksForTemplates(text);
export const TEMPLATE_TOOLS = new Set(["create_certificate_templates", "use_files_as_templates"]);

export const expressDropAnswer = (text) =>
  /[؀-ۿ]/.test(String(text || "")) || !wordsOf(text).length
    ? "بفرز الملفات دلوقتي. الكارت تحت بيوري كل ملف وهيطلع منه إيه — راجعه ودوس «طلّع الشهادات»."
    : "I'm sorting the files now. The card below shows each file and what it will make. Check it and press the button to make the certificates.";
