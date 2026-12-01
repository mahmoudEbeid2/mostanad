// QA 1 Dec: some Arabic replies came out formal («تم تجهيز كارت…», «يرجى…», «لقد قمت بإنشاء…») although the prompt
// asks for the app's simple Egyptian Arabic. The common formal phrasings are reworded here, by code, on the
// FINAL answer only — after the grounding checks. Stored data is never touched: links, «quoted» text, `code`
// and anything Latin stay as written. Pure.

// longest phrases first; each [formal, simple]
const PHRASES = [
  ["لم يتم العثور على", "ملقتش"],
  ["لم أتمكن من", "مقدرتش"],
  ["لم أجد", "ملقتش"],
  ["تم العثور على", "لقيت"],
  ["لقد قمت بإنشاء", "عملت"],
  ["لقد قمت بتجهيز", "جهّزت"],
  ["لقد قمت برفع", "رفعت"],
  ["لقد قمت بتحديث", "حدّثت"],
  ["قمت بإنشاء", "عملت"],
  ["قمت بتجهيز", "جهّزت"],
  ["قمت برفع", "رفعت"],
  ["قمت بتحديث", "حدّثت"],
  ["تم تجهيز", "جهّزت"],
  ["تم إعداد", "جهّزت"],
  ["تم إنشاء", "اتعمل"],
  ["تمت إضافة", "اتضافت"],
  ["تم إضافة", "اتضاف"],
  ["تم رفع", "اترفع"],
  ["تم تحديث", "اتحدّث"],
  ["تم حفظ", "اتحفظ"],
  ["سيتم إنشاء", "هيتعمل"],
  ["سيتم", "هيتم"],
  ["هل تريد", "تحب"],
  ["هل تود", "تحب"],
  ["يرجى", "من فضلك"],
  ["الرجاء", "من فضلك"],
  ["يمكنك", "تقدر"],
  ["لا يوجد", "مفيش"],
  ["لا توجد", "مفيش"],
  ["بطاقة التأكيد", "كارت التأكيد"],
  ["البطاقة", "الكارت"],
  ["بطاقة", "كارت"],
  ["لقد ", ""],
  ["الآن", "دلوقتي"],
  ["لماذا", "ليه"],
  ["ماذا", "إيه"],
  ["هذه", "دي"],
  ["هذا", "ده"],
];
const AR = /[؀-ۿ]/;
const LETTER = "\\u0621-\\u065F\\u0671-\\u06D3"; // letters and harakat — not ؟ ، ؛
const RULES = PHRASES.map(([from, to]) => [new RegExp(`(^|[^${LETTER}])${from.trim().replace(/\s+/g, "\\s+")}(?=$|[^${LETTER}])${from.endsWith(" ") ? "\\s*" : ""}`, "g"), to]);
// kept as written: markdown links, «quotes», "quotes", `code`
const KEEP = /\[[^\]]*\]\([^)]*\)|«[^»]*»|"[^"\n]*"|`[^`\n]*`/g;

/** An Arabic answer in the app's simple Egyptian Arabic; any other text unchanged */
export function egyptianArabic(text) {
  const s = String(text ?? "");
  if (!AR.test(s)) return text;
  const kept = [];
  let t = s.replace(KEEP, (m) => `\u0000${kept.push(m) - 1}\u0000`);
  for (const [re, to] of RULES) t = t.replace(re, (m, lead) => `${lead}${to}`);
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]).replace(/ {2,}/g, " ");
}
