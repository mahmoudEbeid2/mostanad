import express from "express";
import * as direct from "../controllers/directCertificatesController.js";
import * as workflow from "../controllers/certificatesV2/workflowController.js";
import multer from "multer";
import { protect, restrictToPermission } from "../middleware/authMiddleware.js";
import { validateRequest as validate } from "../middleware/certificatesValidate.js";
import { CertError } from "../services/certificates/errors.js";
import { MAX_TEMPLATE_BYTES } from "../services/certificates/templates/templateService.js";
import { MAX_FONT_BYTES } from "../services/certificates/fonts/companyFontService.js";
import { typeSchemas, templateSchemas, versionSchemas, productSearchSchema, invoiceSchemas, newProductSchemas, certificateSchemas, aiSchemas, mappingSchemas, dataNeedSchemas, insightSchemas, aiCostSchemas, labResultSchemas } from "../validators/certificatesV2Validator.js";
import * as types from "../controllers/certificatesV2/certificateTypeController.js";
import * as templates from "../controllers/certificatesV2/certificateTemplateController.js";
import * as invoices from "../controllers/certificatesV2/invoiceController.js";
import * as certificates from "../controllers/certificatesV2/certificateController.js";
import * as certificateAi from "../controllers/certificatesV2/certificateAiController.js";
import * as aiCosts from "../controllers/certificatesV2/aiCostController.js";
import * as labResults from "../controllers/certificatesV2/labResultController.js";
import { MAX_INVOICE_BYTES } from "../services/certificates/invoices/invoiceService.js";
import { MAX_COA_FILES } from "../services/certificates/labResults/coaService.js";

// Certificates V2 API (CERTIFICATES_V2_PLAN.md §12). Every route: protect +
// restrictToPermission + tenant scoping in the service (cross-tenant → 404).
const router = express.Router();
const guard = (permission) => [protect, restrictToPermission(permission)];
const guardBoth = (first, second) => [protect, restrictToPermission(first), restrictToPermission(second)];

// Template designs: extension + magic bytes are checked in the service (an .ai
// arrives with arbitrary mime types), so no mime filter here.
const uploadTemplate = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_TEMPLATE_BYTES, files: 1 } });

// ── certificate types ────────────────────────────────────────────────────────
router.get("/certificate-types", guard("read_certificate_types"), validate(typeSchemas.list), types.listTypes);
router.post("/certificate-types", guard("create_certificate_types"), validate(typeSchemas.create), types.createType);
router.patch("/certificate-types/:id", guard("update_certificate_types"), validate(typeSchemas.update), types.updateType);
router.delete("/certificate-types/:id", guard("delete_certificate_types"), validate(typeSchemas.byId), types.deleteType);

// ── templates ────────────────────────────────────────────────────────────────
router.post(
  "/certificate-templates",
  guard("create_certificate_templates"),
  uploadTemplate.single("file"),
  validate(templateSchemas.create),
  templates.createTemplate
);
router.get("/certificate-templates", guard("read_certificate_templates"), validate(templateSchemas.list), templates.listTemplates);
router.get("/certificate-templates/:id", guard("read_certificate_templates"), validate(templateSchemas.byId), templates.getTemplate);
router.patch("/certificate-templates/:id", guard("update_certificate_templates"), validate(templateSchemas.update), templates.updateTemplate);
router.post(
  "/certificate-templates/:id/versions",
  guard("update_certificate_templates"),
  uploadTemplate.single("file"),
  validate(templateSchemas.byId),
  templates.uploadVersion
);
const uploadFont = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FONT_BYTES, files: 1 } });
router.get("/certificate-fonts", guard("read_certificate_templates"), validate(aiSchemas.company), templates.listCompanyFonts);
router.post("/certificate-fonts", guard("update_certificate_templates"), uploadFont.single("file"), validate(aiSchemas.company), templates.uploadCompanyFont);
router.post("/certificate-templates/:id/archive", guard("update_certificate_templates"), validate(templateSchemas.byId), templates.archiveTemplate);

// ── template versions ───────────────────────────────────────────────────────
router.get("/template-versions/:id", guard("read_certificate_templates"), validate(versionSchemas.byId), templates.getVersion);
router.get("/template-versions/:id/html", guard("read_certificate_templates"), validate(versionSchemas.html), templates.getVersionHtml);
router.get("/template-versions/:id/thumbnail", guard("read_certificate_templates"), validate(versionSchemas.byId), templates.getThumbnail);
router.put("/template-versions/:id/fields", guard("update_certificate_templates"), validate(versionSchemas.fields), templates.putFields);
// readiness (26 Nov): variable-looking places not marked; "static on purpose" confirmations
router.get("/template-versions/:id/readiness", guard("read_certificate_templates"), validate(versionSchemas.byId), templates.getReadiness);
router.post("/template-versions/:id/static-areas", guard("update_certificate_templates"), validate(versionSchemas.staticAreas), templates.setStaticAreas);
router.post("/template-versions/:id/fields/confirm", guard("update_certificate_templates"), validate(versionSchemas.confirm), templates.confirmFields);
router.post("/template-versions/:id/fields/confirm-all", guard("update_certificate_templates"), templates.confirmAllFields);
router.post("/template-versions/:id/page-diff", guard("update_certificate_templates"), templates.pageDiff);
// AI plan §5 (A1): label proposals (code), field mapping (memory → dictionary → one AI call), the "Why?" of a suggestion
router.post("/template-versions/:id/label-proposals", guard("update_certificate_templates"), validate(mappingSchemas.labelProposals), certificateAi.labelProposals);
router.post("/template-versions/:id/map-fields", guard("update_certificate_templates"), validate(mappingSchemas.mapFields), certificateAi.mapFields);
router.get("/ai-suggestions/:id", guard("read_certificate_templates"), validate(mappingSchemas.suggestion), certificateAi.getSuggestion);
router.post("/template-versions/:id/suggest", guard("update_certificate_templates"), validate(versionSchemas.byId), templates.suggestFields);
router.patch("/template-versions/:id/font-fallbacks", guard("update_certificate_templates"), validate(versionSchemas.fontFallback), templates.setFontFallback);
router.post("/template-versions/:id/prepare", guard("update_certificate_templates"), validate(versionSchemas.byId), templates.prepareVersion);
router.get("/template-versions/:id/prepare-diff", guard("read_certificate_templates"), validate(versionSchemas.diff), templates.getPrepareDiff);
router.post("/template-versions/:id/preview", guard("read_certificate_templates"), validate(versionSchemas.preview), templates.previewVersion);
router.post("/template-versions/:id/activate", guard("update_certificate_templates"), validate(versionSchemas.byId), templates.activateVersion);
router.post("/template-versions/:id/new-version", guard("update_certificate_templates"), validate(versionSchemas.byId), templates.newVersion);
router.get("/template-versions/:id/repair", guard("read_certificate_templates"), validate(versionSchemas.byId), templates.getRepairPlan);
router.post("/template-versions/:id/repair", guard("update_certificate_templates"), validate(versionSchemas.repair), templates.startRepair);
router.post("/template-versions/:id/enable-groups", guard("update_certificate_templates"), validate(versionSchemas.byId), templates.enableGroups);
router.get("/certificate-field-sources", guard("read_certificate_templates"), validate(aiSchemas.company), templates.getFieldSources);

// ── certificate AI layers — foundations (plan.md §3, Phase A0) ──────────────
router.get("/certificate-data-dictionary", guard("read_certificate_templates"), validate(aiSchemas.company), certificateAi.getDataDictionary);
router.post("/certificate-data-dictionary/rebuild", guard("update_certificate_templates"), validate(aiSchemas.company), certificateAi.rebuildDataDictionary);
router.post("/certificate-data-dictionary/synonyms", guard("update_certificate_templates"), validate(dataNeedSchemas.synonym), certificateAi.addDictionarySynonym);
// A4 (plan.md §9): dictionary health + AI label synonyms, completeness, structured product data, evaluation
router.get("/certificate-data-dictionary/health", guard("read_certificate_templates"), validate(aiSchemas.company), certificateAi.getDictionaryHealth);
router.post("/certificate-data-dictionary/synonym-suggestions", guard("update_certificate_templates"), validate(aiSchemas.company), certificateAi.suggestSynonyms);
router.post("/certificate-data-dictionary/synonym-suggestions/:id", guard("update_certificate_templates"), validate(insightSchemas.decideSynonym), certificateAi.decideSynonym);
router.get("/certificate-product-completeness", guard("read_products"), validate(aiSchemas.company), certificateAi.getCompleteness);
router.get("/certificate-products/:id/data", guard("read_products"), validate(insightSchemas.productById), certificateAi.getProductData);
router.patch("/certificate-products/:id/data", guard("update_products"), validate(insightSchemas.saveProductData), certificateAi.saveProductData);
router.get("/certificate-products/:id/profile", guard("read_products"), validate(insightSchemas.productById), certificateAi.getProductProfile); // item 3
router.delete("/certificate-product-values/:id", guard("update_products"), validate(insightSchemas.productById), certificateAi.forgetProductValue);
router.get("/ai-status", guard("read_products"), certificateAi.aiStatus); // plan.md P8 — banner + AI buttons
router.get("/certificate-ai-stats",guard("read_certificate_templates"), validate(insightSchemas.stats), certificateAi.getAiStats);
// AI cost ledger (every Gemini attempt, all features) — reports. read_ai_costs
// is open to companies (their own rows only); reconciliation against the Google
// Cloud bill is the whole project's, so system users only (manage_ai_billing).
router.get("/ai-costs/summary", guard("read_ai_costs"), validate(aiCostSchemas.summary), aiCosts.summary);
router.get("/ai-costs/top", guard("read_ai_costs"), validate(aiCostSchemas.top), aiCosts.top);
router.get("/ai-costs/entity", guard("read_ai_costs"), validate(aiCostSchemas.entity), aiCosts.entity);
router.get("/ai-costs/export.csv", guard("read_ai_costs"), validate(aiCostSchemas.summary), aiCosts.exportCsv);
router.get("/ai-costs/reconciliation", guard("manage_ai_billing"), validate(aiCostSchemas.reconciliation), aiCosts.reconciliation);
router.put("/ai-costs/reconciliation/:month", guard("manage_ai_billing"), validate(aiCostSchemas.setBilled), aiCosts.setBilled);
router.get("/certificate-ai-settings", guard("read_certificate_templates"), validate(aiSchemas.company), certificateAi.getSettings);
router.patch("/certificate-ai-settings", guard("update_certificate_templates"), validate(aiSchemas.updateSettings), certificateAi.updateSettings);
router.get("/certificate-products", guard("read_products"), validate(productSearchSchema), templates.productSearch);

// ── invoices (§9) ────────────────────────────────────────────────────────────
// Type is decided by magic bytes in the service; multer only bounds the size.
const uploadInvoice = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_INVOICE_BYTES, files: 1 } });
router.post("/invoices", guard("create_invoices"), uploadInvoice.single("invoice"), validate(invoiceSchemas.upload), invoices.uploadInvoice);
router.get("/invoices", guard("read_invoices"), validate(invoiceSchemas.list), invoices.listInvoices);
router.get("/invoices/:id", guard("read_invoices"), validate(invoiceSchemas.byId), invoices.getInvoice);
router.get("/invoices/:id/source", guard("read_invoices"), validate(invoiceSchemas.byId), invoices.getSource);
router.patch("/invoices/:id", guard("update_invoices"), validate(invoiceSchemas.update), invoices.updateInvoice);
router.post("/invoices/:id/items", guard("update_invoices"), validate(invoiceSchemas.addItem), invoices.addItem);
router.patch("/invoices/:id/items/:itemId", guard("update_invoices"), validate(invoiceSchemas.updateItem), invoices.updateItem);
// a product created from a line (mockup D2): needs both the invoice's and the product's permission
router.get("/invoices/:id/items/:itemId/new-product-draft", guardBoth("read_invoices", "create_products"), validate(invoiceSchemas.itemById), invoices.newProductDraft);
router.post("/invoices/:id/items/:itemId/new-product-suggest", guardBoth("update_invoices", "create_products"), validate(newProductSchemas.suggest), invoices.suggestNewProduct);
router.post("/invoices/:id/items/:itemId/create-product", guardBoth("update_invoices", "create_products"), validate(newProductSchemas.create), invoices.createProductFromLine);
router.delete("/invoices/:id/items/:itemId", guard("update_invoices"), validate(invoiceSchemas.itemById), invoices.deleteItem);
router.post("/invoices/:id/rematch", guard("update_invoices"), validate(invoiceSchemas.byId), invoices.rematch);
router.post("/invoices/:id/confirm", guard("update_invoices"), validate(invoiceSchemas.byId), invoices.confirmInvoice);
router.post("/invoices/:id/retry", guard("update_invoices"), validate(invoiceSchemas.byId), invoices.retryExtraction); // plan §20 I17
router.post("/invoices/:id/manual", guard("update_invoices"), validate(invoiceSchemas.byId), invoices.startManualEntry); // plan.md P8 — enter a failed invoice by hand

// ── generation + generated certificates (§10–§12) ───────────────────────────
router.get("/invoices/:id/generation-plan", guard("read_invoices"), validate(invoiceSchemas.byId), certificates.generationPlan); // plan §20 I19
router.post("/invoices/:id/generate", guard("create_certificates"), validate(invoiceSchemas.generate), certificates.generate);
// certificates for several products, no invoice (one direct request; a per-invoice template covers them all)
router.post("/certificates/for-products", guard("create_certificates"), direct.postForProducts);
// certificate data check (plan.md §6, A2)
router.get("/invoices/:id/data-needs", guard("read_invoices"), validate(invoiceSchemas.byId), certificateAi.getDataNeeds);
router.post("/invoices/:id/data-needs", guard("update_invoices"), validate(dataNeedSchemas.compute), certificateAi.computeDataNeeds);
router.patch("/invoices/:id/data-needs", guard("update_invoices"), validate(dataNeedSchemas.decide), certificateAi.decideDataNeeds);
router.get("/invoices/:id/data-needs/diagnosis", guard("read_invoices"), validate(invoiceSchemas.byId), certificateAi.diagnoseDataNeeds);
router.post("/invoices/:id/data-needs/web-lookup", guard("update_invoices"), validate(invoiceSchemas.byId), certificateAi.webLookup); // A5 §14.3
// item 4: the results grid (one per invoice) and supplier COA / lab report uploads
const uploadCoa = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_INVOICE_BYTES, files: MAX_COA_FILES } });
router.get("/invoices/:id/lab-results", guard("read_invoices"), validate(labResultSchemas.grid), labResults.getGrid);
router.put("/invoices/:id/lab-results", guard("update_invoices"), validate(labResultSchemas.save), labResults.saveGrid);
router.post("/invoices/:id/supplier-coas", guard("update_invoices"), uploadCoa.array("files", MAX_COA_FILES), validate(labResultSchemas.upload), labResults.uploadCoas);
router.delete("/invoices/:id/supplier-coas/:coaId", guard("update_invoices"), validate(labResultSchemas.coaById), labResults.deleteCoa);
// item 5: "Prepare certificates" (one background job, named stages)
router.post("/invoices/:id/prepare", guard("update_invoices"), validate(invoiceSchemas.byId), labResults.prepare);
router.get("/certificate-batches/:id", guard("read_certificates"), validate(certificateSchemas.byId), certificates.getBatch);
router.get("/certificates", guard("read_certificates"), validate(certificateSchemas.list), certificates.listCertificates);
router.get("/certificates/:id", guard("read_certificates"), validate(certificateSchemas.byId), certificates.getCertificate);
router.get("/certificates/:id/html", guard("read_certificates"), validate(certificateSchemas.html), certificates.getCertificateHtml);
router.get("/certificates/:id/thumbnail", guard("read_certificates"), validate(certificateSchemas.byId), certificates.getCertificateThumbnail);
router.patch("/certificates/:id/values", guard("update_certificates"), validate(certificateSchemas.values), certificates.editValues);
router.post("/certificates/:id/fields/:key/reset", guard("update_certificates"), validate(certificateSchemas.field), certificates.resetField);
router.get("/certificates/:id/versions", guard("read_certificates"), validate(certificateSchemas.byId), certificates.listVersions);
router.post("/certificates/:id/versions/:n/restore", guard("update_certificates"), validate(certificateSchemas.restore), certificates.restoreVersion);
router.post("/certificates/:id/export-pdf", guard("export_certificates"), validate(certificateSchemas.byId), certificates.exportPdf);
router.get("/certificates/:id/pdf", guard("export_certificates"), validate(certificateSchemas.html), certificates.getPdf);
router.post("/certificates/:id/finalize", guard("update_certificates"), validate(certificateSchemas.action), certificates.finalize);
router.post("/certificates/:id/duplicate", guard("update_certificates"), validate(certificateSchemas.byId), certificates.duplicate);
router.post("/certificate-batches/:id/export", guard("export_certificates"), validate(certificateSchemas.byId), certificates.exportZip);
router.get("/certificate-batches/:id/zip", guard("export_certificates"), validate(certificateSchemas.byId), certificates.getZip); // plan §20 I21
router.get("/certificate-batches/:id/combined.pdf", guard("export_certificates"), validate(certificateSchemas.byId), certificates.getCombinedPdf); // made with the ZIP
router.get("/certificate-metrics", guard("read_certificates"), validate(certificateSchemas.metrics), certificates.metrics); // plan §15, §20 I23

// Coded errors (plan §20 I3): { status, code, message, ...extra }. Everything
// else falls through to the global handler unchanged.
// ── the client's workflow (Dossira_Certificate_Workflow_EN): request → matrix → review → delivery ──
router.post("/certificate-requests", guard("create_certificates"), workflow.createRequest);
router.post("/certificate-requests/preview", guard("create_certificates"), workflow.previewRequest);
router.get("/certificate-requests", guard("read_certificates"), workflow.listRequests);
router.get("/certificate-requests/:id", guard("read_certificates"), workflow.getRequest);
router.patch("/certificate-requests/:id/lines/:lineId", guard("create_certificates"), workflow.resolveLine);
router.post("/certificate-requests/:id/lines/:lineId/new-pack", guard("create_products"), workflow.addPackVariant);
router.post("/certificate-requests/:id/generate", guard("create_certificates"), workflow.generateRequest);
router.patch("/certificate-requests/:id", guard("create_certificates"), workflow.setRequestOptions);
router.get("/companies/:id/numbering", guard("read_certificates"), workflow.getNumbering);
router.get("/entity-company/:type/:id", guard("read_certificates"), workflow.entityCompany);
router.put("/companies/:id/numbering/:code", guard("update_certificate_templates"), workflow.setNumbering);
router.get("/companies/:id/certificate-settings", guard("read_certificates"), workflow.getCertificateSettings);
router.put("/companies/:id/certificate-settings", guard("update_certificate_templates"), workflow.setCertificateSettings);
router.get("/companies/:id/numbering/log", guard("read_certificates"), workflow.numberLog);
router.post("/companies/:id/numbering/void", guard("update_certificate_templates"), workflow.voidNumber);
router.post("/certificates/:id/review", guard("update_certificates"), workflow.reviewAction);
router.get("/certificates/:id/review-checks", guard("read_certificates"), workflow.reviewChecks);
router.post("/certificates/:id/revise", guard("update_certificates"), workflow.revise);
router.get("/certificates/:id/changes", guard("read_certificates"), workflow.changes);
router.get("/products/:id/designer", guard("read_products"), workflow.designerData);
router.put("/products/:id/design-estimates", guard("update_products"), workflow.saveDesignEstimates);
router.get("/products/:id/composition-review", guard("read_products"), workflow.compositionReview);
router.post("/products/:id/composition-review/:index/decide", guard("update_products"), workflow.decideComposition);
router.get("/evidence-files/:id", guard("read_products"), workflow.evidenceFile);
router.post("/companies/:id/harvest", guard("update_products"), workflow.reharvest);
router.get("/products/:id/harvest", guard("read_products"), workflow.productHarvest);
router.post("/products/estimates/accept", guard("update_products"), workflow.acceptEstimates);
router.post("/products/:id/harvest/conflicts/:key", guard("update_products"), workflow.decideConflict);

router.use((err, req, res, next) => {
  if (err instanceof CertError) {
    return res.status(err.statusCode).json({ status: err.status, code: err.code, message: err.message, ...err.extra });
  }
  if (err instanceof multer.MulterError) {
    const tooLarge = err.code === "LIMIT_FILE_SIZE";
    return res.status(tooLarge ? 413 : 400).json({
      status: "fail",
      code: tooLarge ? "FILE_TOO_LARGE" : err.code,
      message: tooLarge ? "The uploaded file is too large" : err.message,
    });
  }
  next(err);
});

export default router;
