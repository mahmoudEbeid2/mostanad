import { z } from "zod";

const id = z.object({ id: z.string().uuid() });
const scope = z.union([z.string().uuid(), z.literal("all"), z.null()]);

export const assistantSchemas = {
  create: { body: z.object({ companyId: scope.optional() }).strict() },
  byId: { params: id },
  action: { params: z.object({ actionId: z.string().uuid() }) },
  continue: { params: z.object({ id: z.string().uuid(), actionId: z.string().uuid() }) },
  draft: { params: z.object({ draftId: z.string().uuid() }) },
  // each value is checked by the draft against its field's own schema
  draftFields: { params: z.object({ draftId: z.string().uuid() }), body: z.object({ values: z.record(z.string().min(1).max(60), z.unknown()) }).strict() },
  more: { params: z.object({ id: z.string().uuid(), messageId: z.string().uuid(), blockId: z.string().uuid() }) },
  message: {
    params: id,
    body: z
      .object({
        // files alone are a message too (QA 1 Dec: "files with no text" was refused here) — they go to Express
        text: z.string().trim().max(4000).optional(),
        companyId: scope.optional(), // system users: switch the conversation's company (or "all"); ignored for a company session
        attachmentIds: z.array(z.string().uuid()).max(10).optional(),
        editOf: z.string().uuid().optional(), // edit / resend: this user message and everything after it are replaced by this one
        page: z.object({ route: z.string().max(200).optional(), entityType: z.string().max(30).optional(), entityId: z.string().max(64).optional() }).optional(),
      })
      .strict()
      .refine((b) => (b.text || "").length > 0 || (b.attachmentIds || []).length > 0, { message: "Type a message or attach a file", path: ["text"] }),
  },
  settings: {
    params: z.object({ scopeKey: z.union([z.literal("system"), z.string().uuid()]) }),
    body: z
      .object({
        enabled: z.boolean().optional(),
        messagesPerUserPerHour: z.number().int().min(1).max(1000).nullable().optional(),
        modelCallsPerDay: z.number().int().min(1).max(100000).nullable().optional(),
      })
      .strict(),
  },
};

// what the chat shows when a message can't be sent: plain words in both languages, never the validator's text
export function friendlyMessageError(target, issues = []) {
  const at = (k) => issues.some((i) => String(i.path?.[0]) === k);
  if (target !== "body") return "الرسالة دي مش لاقيين محادثتها — افتح المحادثة تاني وابعت. / This conversation wasn't found — open it again and resend.";
  if (issues.some((i) => i.code === "too_big") && at("text")) return "الرسالة طويلة أوي (4000 حرف بالكتير) — قسّمها وابعتها. / The message is too long (4,000 characters at most) — split it and send again.";
  if (at("text")) return "اكتب رسالة أو ارفق ملف. / Type a message or attach a file.";
  if (at("attachmentIds")) return "ممكن تبعت 10 ملفات بالكتير في الرسالة الواحدة. / You can send at most 10 files in one message.";
  return "مقدرناش نبعت الرسالة دي — جرّب تاني. / This message couldn't be sent — try again.";
}
