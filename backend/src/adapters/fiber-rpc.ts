import { z } from "zod";
import type { AppConfig } from "../config.js";
import { unavailable } from "../errors.js";
import type { PayoutPort } from "../ports.js";
import { ccc } from "@ckb-ccc/core";

const rpcEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: z.string() }).optional()
}).passthrough();

const invoiceSchema = z.object({
  currency: z.string(),
  amount: z.string().optional(),
  data: z.object({
    payment_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    attrs: z.array(z.record(z.string(), z.unknown())).default([])
  }).passthrough()
}).passthrough();

const paymentSchema = z.object({
  payment_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  status: z.enum(["Created", "Inflight", "InFlight", "Success", "Failed", "Cancelled"]),
  failed_error: z.string().nullable().optional()
}).passthrough();

const sendPaymentSchema = z.object({
  payment_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  status: z.string()
}).passthrough();

const listPaymentSchema = z.object({
  payment_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  status: z.enum(["Created", "Inflight", "InFlight", "Success", "Failed", "Cancelled"]),
  created_at: z.union([z.string(), z.number()]).optional(),
  last_updated_at: z.union([z.string(), z.number()]).optional(),
  failed_error: z.string().nullable().optional(),
  fee: z.union([z.string(), z.number()]).optional()
}).passthrough();

const listPaymentsResultSchema = z.object({
  payments: z.array(listPaymentSchema).default([]),
  last_cursor: z.string().nullable().optional()
}).passthrough();

export interface FiberPaymentStatus {
  paymentHash: string;
  status: "Created" | "InFlight" | "Success" | "Failed" | "Cancelled";
}

export interface FiberPaymentRecord {
  paymentHash: string;
  status: "Created" | "InFlight" | "Success" | "Failed" | "Cancelled";
  createdAt: number | null;
  lastUpdatedAt: number | null;
  failedError: string | null;
  fee: string | null;
}

export interface FiberNodeInfo {
  pubkey: string;
  defaultFundingLockScript: { codeHash: string; hashType: string; args: string } | null;
  autoAcceptCkbFundingAmount: string | null;
}

export class FiberRpcClient implements PayoutPort {
  private readonly endpoint: string;
  private readonly authToken: string | null;
  private readonly rusdScript: AppConfig["rusdTypeScript"];
  private requestId = 0;

  public constructor(appConfig: AppConfig, endpoint?: string | null, authToken?: string | null) {
    this.endpoint = endpoint || appConfig.fiberRpcUrl;
    this.authToken = authToken === undefined ? appConfig.fiberRpcAuthToken : authToken;
    this.rusdScript = appConfig.rusdTypeScript;
  }

  public async verifySellerInvoice(invoiceAddress: string, expectedPubkey: string, expectedAmount: string): Promise<void> {
    if (!invoiceAddress.startsWith("fibt")) {
      throw unavailable("Only CKB testnet Fiber invoices are accepted.");
    }
    const parsed = await this.call("parse_invoice", [{ invoice: invoiceAddress }]);
    const root = z.record(z.string(), z.unknown()).parse(parsed);
    const invoice = invoiceSchema.parse(root["invoice"] ?? root);
    if (invoice.currency !== "Fibt" || invoice.amount === undefined || BigInt(invoice.amount) !== BigInt(expectedAmount)) {
      throw new Error("Seller invoice currency or amount does not match the deal.");
    }
    const payee = invoice.data.attrs.find((attribute) => typeof attribute["payee_public_key"] === "string")?.["payee_public_key"];
    if (typeof payee !== "string" || payee.replace(/^0x/i, "").toLowerCase() !== expectedPubkey.replace(/^0x/i, "").toLowerCase()) {
      throw new Error("Seller invoice is not signed for the registered Fiber node.");
    }
    const udtAttribute = invoice.data.attrs.find((attribute) => "udt_script" in attribute || "udt_type_script" in attribute);
    if (udtAttribute) {
      throw new Error("Seller invoice must request native CKB, not an RUSD asset.");
    }
  }

  public async payInvoice(invoice: string): Promise<string> {
    const result = sendPaymentSchema.parse(await this.call("send_payment", [{ invoice }]));
    return result.payment_hash;
  }

  public async getNodeInfo(): Promise<FiberNodeInfo> {
    const result = await this.call("node_info", []);
    const root = z.record(z.string(), z.unknown()).parse(result);
    const pubkey = typeof root["pubkey"] === "string" ? root["pubkey"] : "";
    const lock = root["default_funding_lock_script"];
    let script: FiberNodeInfo["defaultFundingLockScript"] = null;
    if (lock && typeof lock === "object") {
      const v = z.object({
        code_hash: z.string().optional(),
        hash_type: z.string().optional(),
        args: z.string().optional()
      }).safeParse(lock);
      if (v.success && v.data.code_hash && v.data.hash_type && v.data.args) {
        script = { codeHash: v.data.code_hash, hashType: v.data.hash_type, args: v.data.args };
      }
    }
    const auto = root["auto_accept_channel_ckb_funding_amount"];
    return {
      pubkey,
      defaultFundingLockScript: script,
      autoAcceptCkbFundingAmount: typeof auto === "string" ? auto : null
    };
  }

  public async connectPeer(pubkey: string, address: string): Promise<void> {
    await this.call("connect_peer", [{ pubkey, address, save: true }]);
  }

  public async openChannel(pubkey: string, fundingAmountHex: string): Promise<string> {
    const result = await this.call("open_channel", [{
      pubkey,
      funding_amount: fundingAmountHex,
      public: true,
      max_tlc_value_in_flight: "0xffffffffffffffffffffffffffffffff",
      max_tlc_number_in_flight: "0x7d"
    }]);
    const root = z.record(z.string(), z.unknown()).parse(result);
    const temp = root["temporary_channel_id"];
    return typeof temp === "string" ? temp : "";
  }

  public async updateChannel(channelId: string, enabled: boolean): Promise<void> {
    try {
      await this.call("update_channel", [{ channel_id: channelId, enabled }]);
    } catch {
      // Best-effort: a missing channel or offline peer must not abort setup.
    }
  }

  public async getNodePubkey(): Promise<string | null> {
    try {
      const result = await this.call("node_info", []);
      const root = z.record(z.string(), z.unknown()).parse(result);
      const pubkey = root["pubkey"];
      return typeof pubkey === "string" ? pubkey : null;
    } catch {
      return null;
    }
  }

  public async createInvoice(amountHex: string, description: string): Promise<string | null> {
    try {
      const result = await this.call("new_invoice", [{
        amount: amountHex,
        currency: "Fibt",
        description,
        expiry: "0x93a80"
      }]);
      const root = z.record(z.string(), z.unknown()).parse(result);
      const address = root["invoice_address"];
      return typeof address === "string" ? address : null;
    } catch {
      return null;
    }
  }

  public async listChannels(): Promise<Array<{ channelId: string; localBalance: string; remoteBalance: string; state: string; pubkey: string; enabled: boolean }>> {
    try {
      const result = await this.call("list_channels", [{}]);
      const root = z.record(z.string(), z.unknown()).parse(result);
      const channels = Array.isArray(root["channels"]) ? root["channels"] : [];
      return channels.map((channel) => {
        const record = z.record(z.string(), z.unknown()).parse(channel);
        const state = record["state"];
        const stateName = (typeof state === "object" && state !== null && "state_name" in state)
          ? String((state as Record<string, unknown>)["state_name"])
          : "";
        const pubkey = typeof record["pubkey"] === "string" ? record["pubkey"] : "";
        const channelId = typeof record["channel_id"] === "string" ? record["channel_id"] : "";
        return {
          channelId,
          localBalance: typeof record["local_balance"] === "string" ? record["local_balance"] : "0x0",
          remoteBalance: typeof record["remote_balance"] === "string" ? record["remote_balance"] : "0x0",
          state: stateName,
          pubkey,
          enabled: record["enabled"] !== false
        };
      });
    } catch {
      return [];
    }
  }

  public async fiberBalanceShannons(): Promise<string> {
    try {
      const channels = await this.listChannels();
      let total = 0n;
      for (const channel of channels) {
        total += BigInt(channel.localBalance);
      }
      return total.toString();
    } catch {
      return "0";
    }
  }

  public async ping(): Promise<void> {
    await this.call("node_info", []);
  }

  public async getPayment(paymentHash: string): Promise<FiberPaymentStatus> {
    const result = paymentSchema.parse(await this.call("get_payment", [{ payment_hash: paymentHash }]));
    return { paymentHash: result.payment_hash, status: result.status === "Inflight" ? "InFlight" : result.status };
  }

  public async listPayments(status?: string, limit = 50): Promise<FiberPaymentRecord[]> {
    try {
      const params: Record<string, unknown> = {};
      if (status) params.status = status;
      const result = listPaymentsResultSchema.parse(await this.call("list_payments", [params]));
      return result.payments.slice(0, limit).map((payment) => ({
        paymentHash: payment.payment_hash,
        status: payment.status === "Inflight" ? "InFlight" : payment.status,
        createdAt: typeof payment.created_at === "number" ? payment.created_at : (payment.created_at ? Number(payment.created_at) : null),
        lastUpdatedAt: typeof payment.last_updated_at === "number" ? payment.last_updated_at : (payment.last_updated_at ? Number(payment.last_updated_at) : null),
        failedError: payment.failed_error ?? null,
        fee: payment.fee !== undefined && payment.fee !== null ? String(payment.fee) : null
      }));
    } catch {
      return [];
    }
  }

  private async call(method: string, params: unknown[]): Promise<unknown> {
    const requestId = ++this.requestId;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.authToken) {
      headers["authorization"] = "Bearer " + this.authToken;
    }
    let response: Response;
    try {
      response = await fetch(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
        signal: AbortSignal.timeout(12000)
      });
    } catch {
      throw unavailable("Fiber testnet node could not be reached.");
    }
    if (!response.ok) {
      throw unavailable("Fiber testnet returned HTTP " + response.status + ".");
    }
    const envelope = rpcEnvelopeSchema.safeParse(await response.json() as unknown);
    if (!envelope.success || envelope.data.id !== requestId) {
      throw unavailable("Fiber testnet returned an invalid JSON-RPC response.");
    }
    if (envelope.data.error) {
      throw unavailable("Fiber RPC " + method + " failed with code " + envelope.data.error.code + ": " + envelope.data.error.message);
    }
    if (envelope.data.result === undefined) {
      throw unavailable("Fiber RPC " + method + " returned no result.");
    }
    return envelope.data.result;
  }
}

const sameScript = (candidate: unknown, expected: AppConfig["rusdTypeScript"]): boolean => {
  const expectedSerialized = ccc.Script.from({
    codeHash: expected.code_hash,
    hashType: expected.hash_type,
    args: expected.args
  }).toHex().toLowerCase();
  if (typeof candidate === "string") {
    return candidate.toLowerCase() === expectedSerialized;
  }
  const value = z.object({
    code_hash: z.string().optional(),
    codeHash: z.string().optional(),
    hash_type: z.string().optional(),
    hashType: z.string().optional(),
    args: z.string().optional()
  }).safeParse(candidate);
  if (!value.success) {
    return false;
  }
  const { code_hash: codeHash, codeHash: camelCodeHash, hash_type: hashType, hashType: camelHashType, args } = value.data;
  return (codeHash ?? camelCodeHash)?.toLowerCase() === expected.code_hash.toLowerCase() &&
    (hashType ?? camelHashType) === expected.hash_type &&
    args?.toLowerCase() === expected.args.toLowerCase();
};
