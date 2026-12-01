import { z } from "zod";
import catchAsync from "../utils/catchAsync.js";
import AppError from "../utils/appError.js";
import { searchProducts } from "../services/products/productSearchService.js";
import { confirmAlias, listAliases, deleteAlias } from "../services/certificates/matching/productAliases.js";

// New request page (30 Nov): the product search and «Remember '<q>' as a name for <product>».
// A company user searches its own company only (a companyId it passes is ignored); a system user
// must name the company — there is no search across companies here.

const companyOf = (req) => {
  if (req.company) return req.company.id;
  const id = req.query?.companyId || req.body?.companyId;
  if (!id) throw new AppError("companyId is required (pass ?companyId= as a system user)", 400);
  return id;
};
const parse = (schema, data) => {
  const r = schema.safeParse(data);
  if (!r.success) throw new AppError(`Invalid request: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, 400);
  return r.data;
};
const bool = z.enum(["true", "false"]).transform((v) => v === "true");

/** GET /products/search?companyId=&q=&form=&hasCertificate=&limit=20 */
export const searchProductsCtrl = catchAsync(async (req, res) => {
  const companyId = companyOf(req);
  const q = parse(z.object({ q: z.string().max(120).optional(), form: z.enum(["oral", "injectable"]).optional(), hasCertificate: bool.optional(), limit: z.coerce.number().int().min(1).max(50).optional() }).passthrough(), req.query);
  const data = await searchProducts({ companyId, q: q.q || "", form: q.form || null, hasCertificate: q.hasCertificate ?? null, limit: q.limit || 20 });
  res.status(200).json({ status: "success", data });
});

/** POST /products/:id/aliases { name } — a person's explicit «remember this name» (never automatic) */
export const rememberAliasCtrl = catchAsync(async (req, res) => {
  const companyId = companyOf(req);
  const { name } = parse(z.object({ name: z.string().trim().min(2).max(200) }).passthrough(), req.body || {});
  const row = await confirmAlias({ companyId, name, productId: req.params.id, userId: req.user?.id || null });
  if (!row) throw new AppError("Product not found!", 404);
  res.status(200).json({ status: "success", data: { alias: row.aliasNorm, productId: row.productId } });
});

/** GET /products/:id/aliases — the names remembered for a product (Arabic names too), to see and remove on its page */
export const listAliasesCtrl = catchAsync(async (req, res) => {
  const companyId = companyOf(req);
  const aliases = await listAliases({ companyId, productId: req.params.id });
  if (!aliases) throw new AppError("Product not found!", 404);
  res.status(200).json({ status: "success", data: { aliases } });
});

/** DELETE /products/:id/aliases/:aliasId — forget one name of the product */
export const deleteAliasCtrl = catchAsync(async (req, res) => {
  const companyId = companyOf(req);
  if (!(await deleteAlias({ companyId, productId: req.params.id, aliasId: req.params.aliasId }))) throw new AppError("Name not found!", 404);
  res.status(200).json({ status: "success", data: { deleted: true } });
});
