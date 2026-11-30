-- New request page (30 Nov): one product search for the page and the assistant (productSearchService.js).
-- Trigram indexes on the folded name, the confirmed aliases and the ingredients — the same expressions the
-- search uses (Arabic letter forms and digits folded). Additive only; pg_trgm exists since 20261023170000.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "products_name_fold_trgm_idx"
  ON "products" USING gin ((translate(lower("name"), 'أإآٱةى٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹ـ', 'ااااهي01234567890123456789')) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "product_aliases_alias_fold_trgm_idx"
  ON "product_aliases" USING gin ((translate("alias_norm", 'أإآٱةى٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹ـ', 'ااااهي01234567890123456789')) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "products_ingredients_trgm_idx"
  ON "products" USING gin ((translate(lower("active_ingredients"::text), 'أإآٱةى٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹ـ', 'ااااهي01234567890123456789')) gin_trgm_ops);
