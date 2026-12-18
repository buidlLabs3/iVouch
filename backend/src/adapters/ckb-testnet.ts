import { ccc } from "@ckb-ccc/core";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { conflict, unavailable } from "../errors.js";
import type { EscrowFundingPort, EscrowTransactionPort, ReleaseMode } from "../ports.js";
import type { DealDocument } from "../models.js";
import { rusdAmountDataHex } from "../format.js";

const secpLockCodeHash = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8";
const transactionHashSchema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const ESCROW_ARGS_LENGTH = 84;
const ESCROW_VERSION = 1;
const ESCROW_FEE_SHANNONS = 100_000n;

const rpcEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: z.string() }).optional()
}).passthrough();

const tipHeaderSchema = z.object({ number: z.string().regex(/^0x[0-9a-fA-F]+$/) }).passthrough();

const indexedCellSchema = z.object({
  block_number: z.string().regex(/^0x[0-9a-fA-F]+$/),
  out_point: z.object({ tx_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/), index: z.string() }),
  output: z.object({
    capacity: z.string(),
    lock: z.object({ code_hash: z.string(), hash_type: z.string(), args: z.string() }),
    type: z.object({ code_hash: z.string(), hash_type: z.string(), args: z.string() }).nullable().optional()
  }),
  output_data: z.string()
}).passthrough();

const getCellsSchema = z.object({ objects: z.array(indexedCellSchema), last_cursor: z.string() }).passthrough();
const liveCellSchema = z.object({
  status: z.enum(["live", "dead", "unknown"]),
}).passthrough();

export class CkbTestnetClient implements EscrowFundingPort, EscrowTransactionPort {
  private readonly config: AppConfig;
  private readonly cccClient: InstanceType<typeof ccc.ClientPublicTestnet>;
  private rpcId = 0;

  public constructor(appConfig: AppConfig) {
    this.config = appConfig;
    this.cccClient = new ccc.ClientPublicTestnet({ url: appConfig.ckbRpcUrl });
  }

  public async createWallet(): Promise<{ privateKey: string; address: string }> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const privateKey = "0x" + randomBytes(32).toString("hex");
      try {
        const signer = new ccc.SignerCkbPrivateKey(this.cccClient, privateKey);
        const address = await signer.getInternalAddress();
        if (!address || !address.startsWith("ckt")) {
          continue;
        }
        return { privateKey, address };
      } catch {
        // Retry with a new key when the random value is not a valid secp256k1 scalar.
      }
    }
    throw new Error("Could not generate a CKB wallet.");
  }

  public async lockArgsFromAddress(address: string): Promise<string> {
    let parsed: ccc.Address;
    try {
      parsed = await ccc.Address.fromString(address, this.cccClient);
    } catch {
      throw new Error("CKB address is invalid for testnet.");
    }
    const script = parsed.script;
    if (script.codeHash.toLowerCase() !== secpLockCodeHash || script.hashType !== "type" || !/^0x[0-9a-fA-F]{40}$/.test(script.args)) {
      throw new Error("Vouch escrow currently supports standard CKB secp256k1 testnet addresses only.");
    }
    return script.args.toLowerCase();
  }

  public async deriveFundingAddress(input: {
    dealId: string;
    buyerLockHash: string;
    sellerLockHash: string;
    arbiterLockHash: string;
    timeoutBlock: bigint;
  }): Promise<{ address: string; lockHash: string; lockArgs: string; timeoutBlock: string; minimumCapacityShannons: string }> {
    if (!this.config.escrowScriptCodeHash) {
      throw unavailable("The testnet escrow contract has not been deployed and configured.");
    }
    for (const value of [input.buyerLockHash, input.sellerLockHash, input.arbiterLockHash]) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(value)) {
        throw new Error("Escrow participant lock args must be 20-byte CKB pubkey hashes.");
      }
    }
    const args = Buffer.alloc(ESCROW_ARGS_LENGTH);
    args[0] = ESCROW_VERSION;
    args[1] = 0;
    Buffer.from(input.buyerLockHash.slice(2), "hex").copy(args, 2);
    Buffer.from(input.sellerLockHash.slice(2), "hex").copy(args, 22);
    Buffer.from(input.arbiterLockHash.slice(2), "hex").copy(args, 42);
    args.writeBigUInt64LE(input.timeoutBlock, 62);
    const dealBytes = Buffer.from(input.dealId, "hex");
    if (dealBytes.length !== 12) {
      throw new Error("Deal id is not a MongoDB ObjectId.");
    }
    dealBytes.copy(args, 70);
    args[82] = 0;
    args[83] = 0;
    const lockArgs = "0x" + args.toString("hex");
    const script = ccc.Script.from({
      codeHash: this.config.escrowScriptCodeHash,
      hashType: this.config.escrowScriptHashType,
      args: lockArgs
    });
    const address = ccc.Address.fromScript(script, this.cccClient).toString();
    const minCapacity = BigInt(ccc.CellOutput.from({ lock: script }).occupiedSize) * 100_000_000n + ESCROW_FEE_SHANNONS;
    return {
      address,
      lockHash: script.hash(),
      lockArgs,
      timeoutBlock: input.timeoutBlock.toString(),
      minimumCapacityShannons: minCapacity.toString()
    };
  }

  public async fundingIsTyped(deal: DealDocument): Promise<boolean> {
    const funded = await this.fundingCell(deal);
    return Boolean(funded.type);
  }

  public async submitRelease(
    deal: DealDocument,
    buyerSignature: string,
    coSignerSignature: string | null,
    coSigner: ReleaseMode | null
  ): Promise<string> {
    if (!coSignerSignature || !coSigner) {
      throw conflict("cosignature_required", "The release transaction needs a second escrow signature.");
    }
    if (!isRecoverableSignature(buyerSignature) || !isRecoverableSignature(coSignerSignature)) {
      throw conflict("invalid_signature_format", "Escrow signatures must be 65-byte recoverable secp256k1 signatures.");
    }
    const args = this.escrowArgs(deal);
    const amountData = this.amountData(deal);
    const destination = coSigner === "seller"
      ? "0x" + args.subarray(22, 42).toString("hex")
      : "0x" + args.subarray(42, 62).toString("hex");
    return this.submitSpend(deal, {
      witnessLock: "0x" + buyerSignature.slice(2) + coSignerSignature.slice(2),
      since: 0n,
      destinationArgs: destination,
      outputData: amountData
    });
  }

  public async signPlatformMessage(message: string): Promise<string> {
    if (!this.config.escrowPlatformPrivateKey) {
      throw conflict("platform_key_not_configured", "The platform private key is not configured.");
    }
    const client = this.cccClient;
    const signer = new ccc.SignerCkbPrivateKey(client, this.config.escrowPlatformPrivateKey);
    await signer.connect();
    const signature = await signer.signMessageRaw(message);
    return signature.startsWith("0x") ? signature : "0x" + signature;
  }

  public async submitArbiterRefund(deal: DealDocument, platformSignature: string): Promise<string> {
    if (!isRecoverableSignature(platformSignature)) {
      throw conflict("invalid_signature_format", "Escrow signatures must be 65-byte recoverable secp256k1 signatures.");
    }
    const args = this.escrowArgs(deal);
    const funded = await this.fundingCell(deal);
    const outputData = funded.type ? this.amountData(deal) : "0x";
    return this.submitSpend(deal, {
      witnessLock: "0x" + platformSignature.slice(2),
      since: 0n,
      destinationArgs: "0x" + args.subarray(2, 22).toString("hex"),
      outputData
    });
  }

  public async submitTimeoutRefund(deal: DealDocument): Promise<string> {
    const args = this.escrowArgs(deal);
    const funded = await this.fundingCell(deal);
    const outputData = funded.type ? this.amountData(deal) : "0x";
    return this.submitSpend(deal, {
      witnessLock: "0x",
      since: BigInt(deal.escrowTimeoutBlock),
      destinationArgs: "0x" + args.subarray(2, 22).toString("hex"),
      outputData
    });
  }

  public async transactionStatus(txHash: string): Promise<"pending" | "committed" | "rejected"> {
    try {
      const transaction = await this.cccClient.getTransactionNoCache(transactionHashSchema.parse(txHash));
      if (!transaction || transaction.status === "sent" || transaction.status === "pending" || transaction.status === "proposed" || transaction.status === "unknown") {
        return "pending";
      }
      return transaction.status === "committed" ? "committed" : "rejected";
    } catch {
      return "pending";
    }
  }

  public async consolidatePlatformCkb(): Promise<string | null> {
    if (!this.config.escrowPlatformPrivateKey) {
      return null;
    }
    try {
      const signer = new ccc.SignerCkbPrivateKey(this.cccClient, this.config.escrowPlatformPrivateKey);
      await signer.connect();
      const address = await signer.getInternalAddress();
      const lock = (await ccc.Address.fromString(address, this.cccClient)).script;
      const cells: ccc.Cell[] = [];
      let total = 0n;
      for await (const cell of this.cccClient.findCellsByLock(lock, null, true)) {
        if (cell.cellOutput.type) {
          continue;
        }
        cells.push(cell);
        total += BigInt(cell.cellOutput.capacity);
      }
      if (cells.length <= 1) {
        return null;
      }
      const feeBuffer = 1_000_000n;
      const inputs = cells.map((cell) => ({ previousOutput: cell.outPoint, since: 0n }));
      const tx = ccc.Transaction.from({
        inputs,
        outputs: [{ capacity: total - feeBuffer, lock }],
        outputsData: ["0x"]
      });
      await signer.prepareTransaction(tx as unknown as ccc.TransactionLike);
      return await signer.sendTransaction(tx as unknown as ccc.TransactionLike);
    } catch {
      return null;
    }
  }

  public async sendCkbFromPlatform(toAddress: string, amountShannons: bigint): Promise<string> {
    if (!this.config.escrowPlatformPrivateKey) {
      throw conflict("platform_key_not_configured", "The platform private key is not configured.");
    }
    const signer = new ccc.SignerCkbPrivateKey(this.cccClient, this.config.escrowPlatformPrivateKey);
    await signer.connect();
    const toScript = (await ccc.Address.fromString(toAddress, this.cccClient)).script;
    const tx = ccc.Transaction.from({
      outputs: [{ capacity: amountShannons, lock: toScript }],
      outputsData: ["0x"]
    });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer);
          return await signer.sendTransaction(tx as unknown as ccc.TransactionLike);
  }

  public async getBalance(address: string): Promise<{ ckbShannons: string; rusdAmount: string }> {
    let parsed: ccc.Address;
    try {
      parsed = await ccc.Address.fromString(address, this.cccClient);
    } catch {
      throw new Error("CKB address is invalid for testnet.");
    }
    const lock = parsed.script;
    const ckb = await this.cccClient.getBalanceSingle(lock);
    const rusdType = this.rusdTypeScript();
    let rusd = 0n;
    try {
      for await (const cell of this.cccClient.findCellsByLock(lock, rusdType, true)) {
        try {
          rusd += readLittleEndianUint(cell.outputData);
        } catch {
          // Skip cells whose data is not a valid RUSD amount.
        }
      }
    } catch {
      // Indexer failures leave the RUSD balance at zero rather than failing the whole request.
    }
    return { ckbShannons: ckb.toString(), rusdAmount: rusd.toString() };
  }

  public async bestBlockNumber(): Promise<bigint> {
    const result = tipHeaderSchema.parse(await this.call("get_tip_header", []));
    return BigInt(result.number);
  }

  public async getFundingOutput(txHash: string, outIndex: string): Promise<boolean> {
    const result = liveCellSchema.parse(await this.call("get_live_cell", [
      { tx_hash: txHash, index: outIndex }, true
    ]));
    return result.status === "live";
  }

  public async findFundingOutput(lockArgs: string, cursor?: string): Promise<{
    cursor: string;
    cell: { txHash: string; outIndex: string; blockNumber: bigint; amount: bigint; capacity: bigint } | null;
  }> {
    if (!this.config.escrowScriptCodeHash) {
      throw unavailable("The testnet escrow contract has not been deployed and configured.");
    }
    const searchKey = {
      script: {
        code_hash: this.config.escrowScriptCodeHash,
        hash_type: this.config.escrowScriptHashType,
        args: lockArgs
      },
      script_type: "lock",
      script_search_mode: "exact"
    };
    const params: unknown[] = [searchKey, "desc", "0x64"];
    if (cursor) params.push(cursor);
    const cells = getCellsSchema.parse(await this.call("get_cells", params));
    for (const indexed of cells.objects) {
      // Accept any escrow cell funded with CKB. The contract supports both typed
      // and plain-CKB release, and refund paths handle either funding type.
      return {
        cursor: cells.last_cursor,
        cell: {
          txHash: indexed.out_point.tx_hash,
          outIndex: indexed.out_point.index,
          blockNumber: BigInt(indexed.block_number),
          amount: 0n,
          capacity: BigInt(indexed.output.capacity)
        }
      };
    }
    return { cursor: cells.last_cursor, cell: null };
  }

  private escrowArgs(deal: DealDocument): Buffer {
    const args = Buffer.from(deal.escrowLockArgs.slice(2), "hex");
    if (args.length !== ESCROW_ARGS_LENGTH) {
      throw new Error("Stored escrow lock arguments have an invalid length.");
    }
    return args;
  }

  private amountData(deal: DealDocument): string {
    return rusdAmountDataHex(deal.amountUsd.toString(), this.config.rusdDecimals);
  }

  private rusdTypeScript(): ccc.Script {
    return ccc.Script.from({
      codeHash: this.config.rusdTypeScript.code_hash,
      hashType: this.config.rusdTypeScript.hash_type,
      args: this.config.rusdTypeScript.args
    });
  }

  private async call(method: string, params: unknown[]): Promise<unknown> {
    const requestId = ++this.rpcId;
    let response: Response;
    try {
      response = await fetch(this.config.ckbRpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
        signal: AbortSignal.timeout(12000)
      });
    } catch {
      throw unavailable("CKB testnet RPC could not be reached.");
    }
    if (!response.ok) {
      throw unavailable("CKB testnet RPC returned HTTP " + response.status + ".");
    }
    const envelope = rpcEnvelopeSchema.safeParse(await response.json() as unknown);
    if (!envelope.success || envelope.data.id !== requestId) {
      throw unavailable("CKB testnet returned an invalid JSON-RPC response.");
    }
    if (envelope.data.error) {
      throw unavailable("CKB RPC " + method + " failed with code " + envelope.data.error.code + ".");
    }
    if (envelope.data.result === undefined) {
      throw unavailable("CKB RPC " + method + " returned no result.");
    }
    return envelope.data.result;
  }

  private async fundingCell(deal: DealDocument): Promise<{ type: ccc.Script | null; data: string }> {
    if (!deal.fundingTxHash || !deal.fundingOutputIndex) {
      return { type: null, data: "0x" };
    }
    let result: any;
    try {
      result = await this.call("get_live_cell", [{ tx_hash: deal.fundingTxHash, index: deal.fundingOutputIndex }, true]);
    } catch {
      return { type: null, data: "0x" };
    }
    const output = result?.cell?.output ?? result?.result?.cell?.output ?? null;
    const data = (result?.cell?.data?.content ?? result?.result?.cell?.data?.content ?? "0x") as string;
    let type: ccc.Script | null = null;
    if (output?.type) {
      try {
        type = ccc.Script.from({
          codeHash: output.type.code_hash,
          hashType: output.type.hash_type,
          args: output.type.args
        });
      } catch {
        type = null;
      }
    }
    return { type, data };
  }

  private async submitSpend(
    deal: DealDocument,
    plan: {
      witnessLock: string;
      since: bigint;
      destinationArgs: string;
      outputData: string;
    }
  ): Promise<string> {
    if (!this.config.escrowCellDepTxHash || !this.config.escrowScriptCodeHash ||
        !deal.fundingTxHash || !deal.fundingOutputIndex || !deal.fundingCapacity) {
      throw unavailable("Escrow transaction dependencies or the confirmed funding output are not configured.");
    }
    if (!await this.getFundingOutput(deal.fundingTxHash, deal.fundingOutputIndex)) {
      throw conflict("escrow_cell_spent", "The confirmed escrow cell is no longer live.");
    }
    const funded = await this.fundingCell(deal);
    const typed = Boolean(funded.type);
    const rusdType = typed ? this.rusdTypeScript() : undefined;
    const outputData = typed ? plan.outputData : "0x";
    const capacity = BigInt(deal.fundingCapacity);
    const recipientLock = ccc.Script.from({
      codeHash: secpLockCodeHash,
      hashType: "type",
      args: plan.destinationArgs
    });
    const minimumCapacity = BigInt(ccc.CellOutput.from({ lock: recipientLock, type: rusdType ?? null }).occupiedSize) * 100000000n;
    const outputCapacity = capacity - ESCROW_FEE_SHANNONS;
    if (outputCapacity < minimumCapacity) {
      throw conflict("escrow_capacity_too_low", "The escrow cell needs additional CKB capacity to pay its release transaction fee.");
    }
    const cellDeps: any[] = [
      {
        outPoint: { txHash: this.config.escrowCellDepTxHash, index: this.config.escrowCellDepIndex },
        depType: "code"
      }
    ];
    if (typed) {
      cellDeps.push({
        outPoint: { txHash: this.config.rusdCellDepTxHash, index: this.config.rusdCellDepIndex },
        depType: "code"
      });
    }
    const transactionLike: ccc.TransactionLike = {
      version: 0,
      cellDeps,
      inputs: [{ previousOutput: { txHash: deal.fundingTxHash, index: deal.fundingOutputIndex }, since: plan.since }],
      outputs: [{ capacity: outputCapacity, lock: recipientLock, type: rusdType ?? null }],
      outputsData: [outputData],
      witnesses: [ccc.WitnessArgs.from({ lock: plan.witnessLock }).toHex()]
    };
    // Building the transaction validates the molecule shapes before broadcasting.
    ccc.Transaction.from(transactionLike);
    return await this.cccClient.sendTransactionNoCache(transactionLike, "passthrough");
  }
}

const readLittleEndianUint = (data: string): bigint => {
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(data)) {
    throw new Error("CKB indexer returned malformed RUSD cell data.");
  }
  const bytes = Buffer.from(data.slice(2), "hex");
  if (bytes.length !== 16) {
    throw new Error("RUSD cell data must contain a 128-bit amount.");
  }
  let value = 0n;
  for (let index = 0; index < bytes.length; index += 1) {
    value |= BigInt(bytes[index] ?? 0) << BigInt(index * 8);
  }
  return value;
};

const isRecoverableSignature = (value: string | null): value is string =>
  typeof value === "string" && /^0x[0-9a-fA-F]{130}$/.test(value);
