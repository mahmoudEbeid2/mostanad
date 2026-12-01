// QA 1 Dec: "ضيف ADDHEPA" in All companies searched companies only and offered ADDHEPA as a NEW company — it is an
// ADDVET product. A name that is a product (any company, any case, with or without punctuation, or an alias) is
// said to be that product, and is never offered as a company. Needs the local database (no API).
import crypto from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { makeAssert, createCompany, cleanupCompany } from "./certificates-v2/helpers.js";
import * as assistant from "../src/services/assistant/assistantService.js";
import { runTool, executeApproved } from "../src/services/assistant/registry/index.js";
import { productsNamed } from "../src/services/assistant/productNameGuard.js";
import { confirmAlias } from "../src/services/certificates/matching/productAliases.js";

const { assert, counts } = makeAssert();
const s = Date.now().toString(36);
const admin = { kind: "user", id: crypto.randomUUID(), name: "qa admin", permissions: null };
const call = (name, args) => ({ functionCall: { name, args } });
// a scripted model (as in assistant.qa.test.js): each call returns the next step
const script = (steps) => {
  const seen = [];
  const generate = async (req) => {
    seen.push(JSON.parse(JSON.stringify(req)));
    const step = steps[Math.min(seen.length - 1, steps.length - 1)];
    return { content: { role: "model", parts: step }, usage: { promptTokenCount: 10, candidatesTokenCount: 2 } };
  };
  return { generate, seen };
};
const NAME = `ADDHEPA${s}`.toUpperCase();

const co = await createCompany(`pnc${s}`);
try {
  await assistant.updateSettings("system", { enabled: true, messagesPerUserPerHour: 1000, modelCallsPerDay: 100000 });
  const p = await prisma.product.create({ data: { companyId: co.id, name: NAME, packaging: "1L" } });
  await confirmAlias({ companyId: co.id, name: `اداهيبا ${s}`, productId: p.id });

  console.log("the name is a product");
  for (const q of [NAME, NAME.toLowerCase(), `${NAME.slice(0, 3)}-${NAME.slice(3)}`, `اداهيبا ${s}`]) {
    const hit = await productsNamed(q);
    assert(`«${q}» → the product, with its company`, hit.length === 1 && hit[0].productId === p.id && hit[0].companyId === co.id, hit);
  }
  assert("a company's own name is no product", (await productsNamed(co.name)).length === 0);

  console.log("list_companies in All companies");
  const ctx = { actor: admin, scope: { companyId: null }, companyExists: async () => true };
  const list = await runTool("list_companies", { q: NAME.toLowerCase() }, ctx);
  assert("no company of that name → it says the name is a product of <company>", list.ok && list.data.productMatches?.[0]?.company === co.name && /not a company: it is a product of/.test(list.data.note) && /never offer to add it as a company/i.test(list.data.note), list.data);

  console.log("create_company is refused for a product's name");
  let refused = null;
  try {
    await executeApproved("create_company", { name: NAME }, { actor: admin, companyId: null, conversationId: null, userTexts: [`ضيف ${NAME}`] });
  } catch (err) {
    refused = err;
  }
  assert("…even when approved: a product's name never becomes a company", refused?.code === "product_not_company" && !(await prisma.company.findFirst({ where: { name: NAME } })), refused?.message);

  console.log("the chat turn");
  const conv = await assistant.createConversation(admin, { companyId: "all" });
  const m = script([[call("list_companies", { q: NAME })], [call("start_draft", { tool: "create_company", values: [{ field: "name", value: NAME }] })], [{ text: `${NAME} منتج عند ${co.name} — تحب أعرضه، أضيف عبوة، ولا أطلّع له شهادات؟` }]]);
  const turn = await assistant.sendMessage(admin, conv.id, { text: `ضيف ${NAME}`, companyId: "all" }, { generate: m.generate });
  const actions = await prisma.assistantAction.findMany({ where: { conversationId: conv.id } });
  assert("no «add company» card is made", !actions.some((a) => a.tool === "create_company"), actions.map((a) => a.tool));
  assert("the model is told it's a product of <company>", JSON.stringify(m.seen[1].contents).includes(`product of ${co.name}`));
  assert("the answer names the product and its company", turn.message.text.includes(NAME) && turn.message.text.includes(co.name), turn.message.text);
} finally {
  await prisma.company.deleteMany({ where: { name: NAME } });
  await cleanupCompany(co.id);
  await prisma.$disconnect();
  console.log(`\n📊 RESULTS: ${counts.passed} passed / ${counts.failed} failed / ${counts.passed + counts.failed} total\n`);
  process.exit(counts.failed > 0 ? 1 : 0);
}
