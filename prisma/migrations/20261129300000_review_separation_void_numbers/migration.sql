-- 28 Nov prod test (ADDVET). Additive.
-- A company's certificate settings: { separateReviewer: boolean } — the approver must not be the reviewer
-- (null = the default: on when more than one person can sign for the company).
ALTER TABLE "companies" ADD COLUMN "certificate_settings" JSONB;
-- A number given by mistake (a test) is voided: it stays in the log and is never given again.
ALTER TABLE "document_numbers" ADD COLUMN "voided_at" TIMESTAMP(3);
ALTER TABLE "document_numbers" ADD COLUMN "voided_by_user_id" TEXT;
ALTER TABLE "document_numbers" ADD COLUMN "void_reason" TEXT;
