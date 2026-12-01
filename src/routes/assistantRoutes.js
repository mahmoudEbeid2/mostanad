import express from "express";
import multer from "multer";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS } from "../services/assistant/attachments.js";
import { protect, restrictToPermission } from "../middleware/authMiddleware.js";
import { validate } from "../middleware/validateMiddleware.js";
import { assistantSchemas as s, friendlyMessageError } from "../validators/assistantValidator.js";
import * as c from "../controllers/assistantController.js";

// In-app assistant (C0/C1). Conversation routes are open to every signed-in
// caller whose assistant switch is on (checked in the service), with no
// permission of their own on purpose: the assistant has no access of its own —
// every tool it runs checks the caller's own permissions, as the screens do.
// The switch and limits are system-admin only (manage_assistant_settings; its
// module is not in COMPANY_ALLOWED_MODULES, so no company token passes).
const router = express.Router();
// the type is checked from the bytes in the service (PDF, PNG, JPEG, WebP), not the browser's mime type
const uploadFiles = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_ATTACHMENT_BYTES, files: MAX_ATTACHMENTS } });
router.use(protect);

router.get("/status", c.status);
router.post("/conversations", validate(s.create), c.createConversation);
router.get("/conversations", c.listConversations);
router.get("/conversations/:id", validate(s.byId), c.getConversation);
router.delete("/conversations/:id", validate(s.byId), c.deleteConversation);
router.post("/conversations/:id/messages", validate(s.message, { friendly: friendlyMessageError }), c.postMessage);
router.post("/conversations/:id/messages/:messageId/blocks/:blockId/more", validate(s.more), c.loadMore);
router.post("/conversations/:id/attachments", validate(s.byId), uploadFiles.array("files", MAX_ATTACHMENTS), c.uploadAttachments);
router.post("/conversations/:id/attachments/bind", validate(s.byId), c.bindAttachments);
// confirmation cards: Run / Cancel / progress of its job / the model continues once it finished
router.post("/actions/:actionId/approve", validate(s.action), c.approveAction);
router.post("/actions/:actionId/cancel", validate(s.action), c.cancelAction);
router.get("/actions/:actionId", validate(s.action), c.actionProgress);
router.post("/conversations/:id/actions/:actionId/continue", validate(s.continue), c.continueAfterAction);
// operation drafts: the form card (values the person typed or chose), cancel, and a conversation's drafts
router.get("/conversations/:id/drafts", validate(s.byId), c.listDrafts);
router.post("/drafts/:draftId/fields", validate(s.draftFields), c.submitDraftFields);
router.post("/drafts/:draftId/cancel", validate(s.draft), c.cancelDraft);
// "Do this step" (the prerequisite's fix operation as its own draft) and Refresh for an expired card
router.post("/drafts/:draftId/fix", validate(s.draft), c.startFixDraft);
router.post("/drafts/:draftId/refresh", validate(s.draft), c.refreshDraft);

router.get("/settings", restrictToPermission("manage_assistant_settings"), c.listSettings);
router.patch("/settings/:scopeKey", restrictToPermission("manage_assistant_settings"), validate(s.settings), c.updateSettings);

export default router;
