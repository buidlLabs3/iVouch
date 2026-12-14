import { createHmac, randomInt } from "node:crypto";
import { ccc } from "@ckb-ccc/core";
import { z } from "zod";
import { config } from "../src/config.js";

const requiredEnv = z.object({
  VOUCH_DEMO_API_URL: z.string().url().default("http://127.0.0.1:3000"),
  VOUCH_DEMO_BUYER_CKB_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  VOUCH_DEMO_SELLER_CKB_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  VOUCH_DEMO_PRICE_USD: z.string().regex(/^(0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/).default("0.01"),
  VOUCH_DEMO_WAIT_MINUTES: z.coerce.number().int().min(1).max(240).default(60)
}).parse(process.env);

const loginSchema = z.object({
  accessToken: z.string().min(1),
  user: z.object({ id: z.string().regex(/^[0-9a-f]{24}$/) })
});
const profileSchema = z.object({
  ckbAddress: z.string().min(20),
  fiberPubkey: z.string().nullable().optional()
}).passthrough();
const listingSchema = z.object({ id: z.string().regex(/^[0-9a-f]{24}$/), shareUrl: z.string().url() });
const dealSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{24}$/),
  state: z.enum(["DRAFT", "AWAITING_FUND", "FUNDED", "RELEASED", "REFUNDED", "DISPUTED"]),
  releaseTxHash: z.string().nullable().optional(),
  fundingTxHash: z.string().nullable().optional(),
  payoutPaymentHash: z.string().nullable().optional()
}).passthrough();
const fundingSchema = z.object({
  fundingAddress: z.string().min(20),
  amount: z.string().regex(/^\d+$/),
  amountHex: z.string().regex(/^0x[0-9a-fA-F]+$/),
  rusdTypeScript: z.object({ code_hash: z.string(), hash_type: z.string(), args: z.string() }),
  minimumCkbCapacityShannons: z.string().regex(/^\d+$/)
}).passthrough();
const challengeSchema = z.object({ message: z.string().min(1) });
const releaseSchema = z.object({ releaseTxHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) });
const receiptSchema = z.object({
  payload: z.object({
    fundingTxHash: z.string(), releaseTxHash: z.string(),
    settlement: z.string().optional(), fiberPaymentHash: z.string().nullable().optional()
  }).passthrough()
});

const client = new ccc.ClientPublicTestnet({ url: config.ckbRpcUrl });
const buyerSigner = new ccc.SignerCkbPrivateKey(client, requiredEnv.VOUCH_DEMO_BUYER_CKB_PRIVATE_KEY);
const sellerSigner = new ccc.SignerCkbPrivateKey(client, requiredEnv.VOUCH_DEMO_SELLER_CKB_PRIVATE_KEY);
await Promise.all([buyerSigner.connect(), sellerSigner.connect()]);
const [buyerAddress, sellerAddress] = await Promise.all([
  buyerSigner.getRecommendedAddress(), sellerSigner.getRecommendedAddress()
]);
const runTag = Date.now().toString(36) + randomInt(1000, 9999).toString(36);
const buyerIdentity = { id: String(Date.now() * 1000 + randomInt(100, 999)), first_name: "Vouch Demo Buyer" };
const sellerIdentity = { id: String(Date.now() * 1000 + randomInt(1000, 1999)), first_name: "Vouch Demo Seller" };

const buyer = await login(buyerIdentity);
const seller = await login(sellerIdentity);
await api("PATCH", "/api/me", profileSchema, {
  token: buyer.accessToken,
  initData: buyer.initData,
  body: { vouchName: "demo_buyer_" + runTag, ckbAddress: buyerAddress }
});
await api("PATCH", "/api/me", profileSchema, {
  token: seller.accessToken,
  initData: seller.initData,
  body: { vouchName: "demo_seller_" + runTag, ckbAddress: sellerAddress }
});

const listing = await api("POST", "/api/listings", listingSchema, {
  token: seller.accessToken,
  initData: seller.initData,
  body: {
    title: "Vouch testnet transaction " + runTag,
    description: "A small real testnet purchase used to demonstrate escrow and Fiber settlement.",
    priceUsd: requiredEnv.VOUCH_DEMO_PRICE_USD
  }
});
const deal = await api("POST", "/api/listings/" + listing.id + "/deals", dealSchema, {
  token: buyer.accessToken,
  initData: buyer.initData,
  headers: { "idempotency-key": "demo-deal-" + runTag }
});
const funding = await api("POST", "/api/deals/" + deal.id + "/payments", fundingSchema, {
  token: buyer.accessToken,
  initData: buyer.initData,
  headers: { "idempotency-key": "demo-payment-" + runTag },
  body: {}
});

const rusdScript = ccc.Script.from({
  codeHash: funding.rusdTypeScript.code_hash,
  hashType: funding.rusdTypeScript.hash_type,
  args: funding.rusdTypeScript.args
});
const escrowAddress = await ccc.Address.fromString(funding.fundingAddress, client);
const fundingTx = ccc.Transaction.from({ outputs: [] });
fundingTx.addOutput({
  capacity: BigInt(funding.minimumCkbCapacityShannons),
  lock: escrowAddress.script,
  type: rusdScript
}, "0x" + BigInt(funding.amount).toString(16).padStart(32, "0").match(/../g)!.reverse().join(""));
await fundingTx.completeInputsByUdt(buyerSigner, rusdScript);
await fundingTx.completeFeeBy(buyerSigner);
// CCC's Transaction class retains optional undefined fields that its TransactionLike type excludes under exact optional property checks.
const fundingTxHash = await buyerSigner.sendTransaction(fundingTx as unknown as ccc.TransactionLike);
process.stdout.write("Funding transaction submitted. Waiting for six testnet confirmations...\n");

await waitFor(async () => {
  const current = await api("GET", "/api/deals/" + deal.id, dealSchema, { token: buyer.accessToken, initData: buyer.initData });
  return current.state === "FUNDED";
}, requiredEnv.VOUCH_DEMO_WAIT_MINUTES, "The escrow funding transaction was not confirmed.");

const challenge = await api("GET", "/api/deals/" + deal.id + "/release-challenge?mode=seller", challengeSchema, { token: buyer.accessToken, initData: buyer.initData });
const [buyerSignature, sellerSignature] = await Promise.all([
  buyerSigner.signMessageRaw(challenge.message),
  sellerSigner.signMessageRaw(challenge.message)
]);
const release = await api("POST", "/api/deals/" + deal.id + "/release", releaseSchema, {
  token: buyer.accessToken,
  initData: buyer.initData,
  headers: { "idempotency-key": "demo-release-" + runTag },
  body: { buyerSignature, sellerSignature }
});
process.stdout.write("Release transaction submitted. Waiting for CKB confirmation...\n");

await waitFor(async () => {
  const current = await api("GET", "/api/deals/" + deal.id, dealSchema, { token: buyer.accessToken, initData: buyer.initData });
  return current.state === "RELEASED";
}, requiredEnv.VOUCH_DEMO_WAIT_MINUTES, "The release did not confirm on CKB.");
const receipt = await waitForValue(async () => {
  try {
    return await api("GET", "/api/deals/" + deal.id + "/receipt", receiptSchema, { token: buyer.accessToken, initData: buyer.initData });
  } catch {
    return null;
  }
}, requiredEnv.VOUCH_DEMO_WAIT_MINUTES, "The receipt was not generated after the release confirmed.");
if (receipt.payload.fundingTxHash !== fundingTxHash || receipt.payload.releaseTxHash !== release.releaseTxHash) {
  throw new Error("The receipt transaction hashes do not match the submitted demo transactions.");
}
process.stdout.write(JSON.stringify({
  dealId: deal.id,
  fundingTxHash,
  releaseTxHash: release.releaseTxHash,
  settlement: receipt.payload.settlement ?? "CKB direct to seller",
  fiberPaymentHash: receipt.payload.fiberPaymentHash ?? null,
  receiptUrl: requiredEnv.VOUCH_DEMO_API_URL + "/api/deals/" + deal.id + "/receipt"
}, null, 2) + "\n");

async function login(identity: { id: string; first_name: string }): Promise<z.infer<typeof loginSchema> & { initData: string }> {
  const initData = makeInitData(identity);
  return { ...(await api("POST", "/api/auth/telegram", loginSchema, { body: { initData } })), initData };
}

function makeInitData(identity: { id: string; first_name: string }): string {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify(identity)
  });
  const dataCheckString = [...params.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => key + "=" + value)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(config.telegramBotToken).digest();
  const hash = createHmac("sha256", secret).update(dataCheckString).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

async function api<T extends z.ZodType>(
  method: string,
  path: string,
  schema: T,
  options: { token?: string; initData?: string; body?: unknown; headers?: Record<string, string>; expectedStatus?: number } = {}
): Promise<z.infer<T>> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = "Bearer " + options.token;
  if (options.initData) headers["x-telegram-init-data"] = options.initData;
  const response = await fetch(new URL(path, requiredEnv.VOUCH_DEMO_API_URL), {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(20000)
  });
  const expectedStatus = options.expectedStatus ?? 200;
  if (response.status !== expectedStatus) {
    const error = await response.text();
    throw new Error("Vouch API " + method + " " + path + " returned HTTP " + response.status + ": " + error.slice(0, 300));
  }
  if (expectedStatus === 204) return {} as z.infer<T>;
  return schema.parse(await response.json() as unknown);
}

async function waitForValue<T>(load: () => Promise<T | null>, minutes: number, message: string): Promise<T> {
  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline) {
    const value = await load();
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error(message);
}

async function waitFor(check: () => Promise<boolean>, minutes: number, message: string): Promise<void> {
  const deadline = Date.now() + minutes * 60_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error(message);
}
