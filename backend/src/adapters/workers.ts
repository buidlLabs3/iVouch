import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { Worker } from "bullmq";
import { z } from "zod";
import type { Database } from "../database.js";
import type { AppConfig } from "../config.js";
import type { DealDocument } from "../models.js";
import type { EscrowFundingPort, EscrowTransactionPort, NotificationPort, PayoutPort } from "../ports.js";
import { ckbToShannons } from "../format.js";
import { isRefundEligible, nextPayoutAttempt } from "../policies.js";
import { addAuditLog } from "../modules/auth/service.js";
import type { DealService } from "../modules/deals/service.js";
import type { ReceiptService } from "../modules/receipts/service.js";
import { ensureSellerChannelReady } from "./fiber-channel-setup.js";
import type { VouchQueues } from "./queues.js";

interface DealJobData {
  dealId: string;
}

const dealJobSchema = (value: unknown): DealJobData => {
  return z.object({ dealId: z.string().regex(/^[0-9a-f]{24}$/) }).parse(value);
};

const fundingCacheSchema = z.object({
  txHash: z.string().regex(/^0x[0-9a-f]{64}$/),
  outIndex: z.string().regex(/^0x[0-9a-f]+$/),
  blockNumber: z.string().regex(/^\d+$/),
  amount: z.string().regex(/^\d+$/),
  capacity: z.string().regex(/^\d+$/)
}).strict();

export class VouchWorkers {
  private readonly workers: Worker[];

  public constructor(input: {
    database: Database;
    queues: VouchQueues;
    funding: EscrowFundingPort;
    escrowTransactions: EscrowTransactionPort;
    payout: PayoutPort;
    notifier: NotificationPort;
    deals: DealService;
    receipts: ReceiptService;
    config: AppConfig;
    logger: { error(data: Record<string, unknown>, message: string): void };
  }) {
    const chainConnection = input.queues.redis.duplicate({ maxRetriesPerRequest: null });
    const timeoutConnection = input.queues.redis.duplicate({ maxRetriesPerRequest: null });
    const payoutConnection = input.queues.redis.duplicate({ maxRetriesPerRequest: null });

    const chainWorker = new Worker("vouch-chain-scan", async () => {
      await scanChain(input.database, input.funding, input.escrowTransactions, input.deals, input.queues, input.config);
    }, { connection: chainConnection, concurrency: 1 });
    const timeoutWorker = new Worker("vouch-auto-release", async (job) => {
      const { dealId } = dealJobSchema(job.data);
      await processTimeout(input.database, input.funding, input.escrowTransactions, input.queues, dealId);
    }, { connection: timeoutConnection, concurrency: 4 });
    const payoutWorker = new Worker("vouch-payout", async (job) => {
      const { dealId } = dealJobSchema(job.data);
      await processPayout(input.database, input.queues, input.payout, input.receipts, dealId, input.notifier, input.config.platformArbiterTelegramId, input.config);
    }, { connection: payoutConnection, concurrency: 4 });

    for (const worker of [chainWorker, timeoutWorker, payoutWorker]) {
      worker.on("failed", (job, error) => input.logger.error({ jobId: job?.id, queue: worker.name, err: error.message }, "Background job failed"));
      worker.on("error", (error) => input.logger.error({ queue: worker.name, err: error.message }, "Background worker error"));
    }
    this.workers = [chainWorker, timeoutWorker, payoutWorker];
  }

  public async close(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.close()));
  }
}

const scanChain = async (
  database: Database,
  funding: EscrowFundingPort,
  escrowTransactions: EscrowTransactionPort,
  deals: DealService,
  queues: VouchQueues,
  config: AppConfig
): Promise<void> => {
  const tip = await funding.bestBlockNumber();
  const waiting = await database.collections.deals.find({ state: "AWAITING_FUND" }).sort({ createdAt: 1 }).limit(250).toArray();
  for (const deal of waiting) {
    await scanFundingDeal(database, funding, deals, queues, config, deal, tip);
  }

  const pending = await database.collections.deals.find({
    $or: [
      { releaseTxHash: { $type: "string" }, state: { $in: ["FUNDED", "DISPUTED"] } },
      { refundTxHash: { $type: "string" }, state: { $in: ["FUNDED", "DISPUTED"] } }
    ]
  }).sort({ updatedAt: 1 }).limit(250).toArray();
  for (const deal of pending) {
    const releaseHash = deal.releaseTxHash;
    const refundHash = deal.refundTxHash;
    if (releaseHash) {
      const status = await escrowTransactions.transactionStatus(releaseHash);
      if (status === "committed") await deals.confirmRelease(deal);
      else if (status === "rejected") await clearRejectedTx(database, deal, "release", releaseHash);
    } else if (refundHash) {
      const status = await escrowTransactions.transactionStatus(refundHash);
      if (status === "committed") await deals.confirmRefund(deal);
      else if (status === "rejected") await clearRejectedTx(database, deal, "refund", refundHash);
    }
  }
};

const scanFundingDeal = async (
  database: Database,
  funding: EscrowFundingPort,
  deals: DealService,
  queues: VouchQueues,
  config: AppConfig,
  deal: DealDocument,
  tip: bigint
): Promise<void> => {
  const cacheKey = "vouch:indexer:funding:" + deal._id.toHexString();
  const pendingRaw = await queues.redis.get(cacheKey);
  if (pendingRaw) {
    let decoded: unknown;
    try { decoded = JSON.parse(pendingRaw) as unknown; } catch { await queues.redis.del(cacheKey); return; }
    const pending = fundingCacheSchema.parse(decoded);
    const confirmations = tip - BigInt(pending.blockNumber) + 1n;
    if (confirmations < 6n) return;
    if (!await funding.getFundingOutput(pending.txHash, pending.outIndex)) {
      await queues.redis.del(cacheKey, cursorKeyFor(cacheKey));
      return;
    }
    if (BigInt(pending.amount) !== 0n) return;
    const expectedCapacity = BigInt(ckbToShannons(deal.amountUsd.toString())) + BigInt(deal.escrowMinimumCapacityShannons);
    if (BigInt(pending.capacity) + 200000n < expectedCapacity) return;
    await deals.confirmFunding(deal, { txHash: pending.txHash, outIndex: pending.outIndex, capacity: BigInt(pending.capacity) });
    await queues.redis.del(cacheKey, cursorKeyFor(cacheKey));
    return;
  }

  const cursorKey = cursorKeyFor(cacheKey);
  const cursor = await queues.redis.get(cursorKey) ?? undefined;
  const page = await funding.findFundingOutput(deal.escrowLockArgs, cursor);
  if (page.cursor !== cursor) await queues.redis.set(cursorKey, page.cursor);
  if (!page.cell) return;
  if (page.cell.amount !== 0n) return;
  const expectedCapacity = BigInt(ckbToShannons(deal.amountUsd.toString())) + BigInt(deal.escrowMinimumCapacityShannons);
  if (page.cell.capacity + 200000n < expectedCapacity) return;
  await queues.redis.set(cacheKey, JSON.stringify({
    txHash: page.cell.txHash,
    outIndex: page.cell.outIndex,
    blockNumber: page.cell.blockNumber.toString(),
    amount: page.cell.amount.toString(),
    capacity: page.cell.capacity.toString()
  }), "EX", 60 * 60 * 24 * 30);
};

const cursorKeyFor = (cacheKey: string): string => cacheKey + ":cursor";

const processTimeout = async (
  database: Database,
  funding: EscrowFundingPort,
  escrowTransactions: EscrowTransactionPort,
  queues: VouchQueues,
  dealIdText: string
): Promise<void> => {
  const dealId = new ObjectId(dealIdText);
  // Disputed deals must still honour the contract timeout. Otherwise a dispute
  // freezes the money forever when the arbiter is unavailable.
  const deal = await database.collections.deals.findOne({ _id: dealId, state: { $in: ["FUNDED", "DISPUTED"] }, refundTxHash: null });
  if (!deal || deal.timeoutAt.getTime() > Date.now()) return;
  // The contract compares the input `since` with the timeout block. Do not
  // submit a refund the chain is going to reject.
  if (!isRefundEligible(await funding.bestBlockNumber(), deal.escrowTimeoutBlock)) return;
  const txHash = await escrowTransactions.submitTimeoutRefund(deal);
  await database.transaction(async (session) => {
    const updated = await database.collections.deals.updateOne(
      { _id: dealId, state: { $in: ["FUNDED", "DISPUTED"] }, refundTxHash: null },
      { $set: { refundTxHash: txHash, updatedAt: new Date() } },
      { session }
    );
    if (updated.modifiedCount === 1) {
      await addAuditLog(database.collections, session, "system:auto-release-worker", "DEAL", dealId, "TIMEOUT_REFUND_SUBMITTED", { txHash });
    }
  });
  await queues.enqueueChainScan();
};

const processPayout = async (
  database: Database,
  queues: VouchQueues,
  payout: PayoutPort,
  receipts: ReceiptService,
  dealIdText: string,
  notifier: NotificationPort,
  arbiterTelegramId: string | null,
  config: AppConfig
): Promise<void> => {
  const dealId = new ObjectId(dealIdText);
  const deal = await database.collections.deals.findOne({ _id: dealId, state: "RELEASED" });
  // Every release now routes through Fiber, so every released deal needs the
  // off-chain Fiber payout to the seller.
  if (!deal || !deal.payoutInvoice) return;

  // Ensure a ChannelReady channel exists between the platform and the seller's
  // node before attempting the payment. This automates node funding, peer
  // connection, and channel opening so a payout retry can recover on its own.
  const seller = await database.collections.users.findOne({ _id: deal.sellerId });
  if (seller) {
    const setup = await ensureSellerChannelReady({ database, config, seller, dealAmountShannons: BigInt(deal.amountUsd.toString()) * 100_000_000n });
    if (!setup.ready) {
      await handlePayoutFailure(database, queues, deal, "Fiber channel not ready: " + (setup.reason ?? "unknown"), notifier, arbiterTelegramId);
      return;
    }
  }
  let paymentHash = deal.payoutPaymentHash;
  if (!paymentHash) {
    const lockKey = "vouch:payout-lock:" + dealIdText;
    const lockToken = randomUUID();
    const acquired = await queues.redis.set(lockKey, lockToken, "EX", 120, "NX");
    if (acquired !== "OK") {
      await queues.enqueuePayout(dealIdText, 3000);
      return;
    }
    try {
      const fresh = await database.collections.deals.findOne({ _id: dealId, state: "RELEASED" });
      if (!fresh || !fresh.payoutInvoice) return;
      try {
        paymentHash = fresh.payoutPaymentHash ?? await payout.payInvoice(fresh.payoutInvoice);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Fiber payment submission failed";
        // Fiber rejects re-paying an invoice that already succeeded. Recover the
        // existing payment hash from the error text and continue to confirmation
        // instead of treating this as a failure.
        const alreadyMatch = message.match(/already exists[^]*?Hash256\((0x[0-9a-fA-F]{64})\)[^]*?Success/i);
        if (alreadyMatch) {
          paymentHash = alreadyMatch[1] as string;
        } else {
          await handlePayoutFailure(database, queues, fresh, message, notifier, arbiterTelegramId);
          return;
        }
      }
      await database.transaction(async (session) => {
        const updated = await database.collections.deals.updateOne(
          { _id: dealId, state: "RELEASED", payoutPaymentHash: null },
          { $set: { payoutPaymentHash: paymentHash, updatedAt: new Date() } },
          { session }
        );
        if (updated.modifiedCount === 1) {
          await addAuditLog(database.collections, session, "system:fiber-payout-worker", "DEAL", dealId, "FIBER_PAYOUT_SUBMITTED", { paymentHash });
        }
      });
    } finally {
      await queues.redis.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
        1, lockKey, lockToken
      );
    }
    const stored = await database.collections.deals.findOne({ _id: dealId }, { projection: { payoutPaymentHash: 1 } });
    paymentHash = stored?.payoutPaymentHash ?? paymentHash;
  }
  if (!paymentHash) return;
  const payment = await payout.getPayment(paymentHash);
  if (payment.status === "Success") {
    if (!deal.payoutConfirmedAt) {
      await database.transaction(async (session) => {
        const marked = await database.collections.deals.updateOne(
          { _id: dealId, state: "RELEASED", payoutPaymentHash: paymentHash, payoutConfirmedAt: null },
          { $set: { payoutConfirmedAt: new Date(), updatedAt: new Date() } },
          { session }
        );
        if (marked.modifiedCount === 1) {
          await addAuditLog(database.collections, session, "system:fiber-payout-worker", "DEAL", dealId, "FIBER_PAYOUT_CONFIRMED", { paymentHash });
        }
      });
    }
    await receipts.generate(dealId);
    const [buyerUser, sellerUser] = await Promise.all([
      database.collections.users.findOne({ _id: deal.buyerId }, { projection: { telegramId: 1 } }),
      database.collections.users.findOne({ _id: deal.sellerId }, { projection: { telegramId: 1 } })
    ]);
    const successText = "Fiber payout completed for your Vouch deal. The receipt is now available.";
    if (buyerUser) await notifier.sendDealMessage(buyerUser.telegramId, successText, dealIdText);
    if (sellerUser) await notifier.sendDealMessage(sellerUser.telegramId, successText, dealIdText);
    return;
  }
  if (payment.status === "Failed" || payment.status === "Cancelled") {
    await handlePayoutFailure(database, queues, deal, "Fiber reported " + payment.status + " for " + paymentHash, notifier, arbiterTelegramId);
    return;
  }
  await queues.enqueuePayout(dealIdText, 8000);
};

const handlePayoutFailure = async (
  database: Database,
  queues: VouchQueues,
  deal: DealDocument,
  reason: string,
  notifier: NotificationPort,
  arbiterTelegramId: string | null
): Promise<void> => {
  const { attempt, exhausted } = nextPayoutAttempt(deal.payoutAttempts);
  const detail = reason.slice(0, 300);
  await database.transaction(async (session) => {
    await database.collections.deals.updateOne(
      { _id: deal._id },
      { $set: { payoutAttempts: attempt, payoutFailureReason: detail, payoutPaymentHash: null, updatedAt: new Date() } },
      { session }
    );
    await addAuditLog(database.collections, session, "system:fiber-payout-worker", "DEAL", deal._id,
      exhausted ? "FIBER_PAYOUT_DEAD_LETTER" : "FIBER_PAYOUT_FAILED", { reason: detail, attempt });
  });
  if (!exhausted) {
    await queues.enqueuePayout(deal._id.toHexString(), Math.min(60_000, 5_000 * attempt));
    return;
  }
  const participants = await database.collections.users.find(
    { _id: { $in: [deal.buyerId, deal.sellerId] } },
    { projection: { telegramId: 1 } }
  ).toArray();
  for (const participant of participants) {
    await notifier.sendDealMessage(participant.telegramId, "The Fiber payout could not be completed automatically and now needs operator review.", deal._id.toHexString());
  }
  if (arbiterTelegramId) {
    await notifier.sendDealMessage(arbiterTelegramId, "Payout dead letter after " + attempt + " attempts on deal " + deal._id.toHexString() + ": " + detail, deal._id.toHexString());
  }
};

const clearRejectedTx = async (database: Database, deal: DealDocument, kind: "release" | "refund", txHash: string): Promise<void> => {
  await database.transaction(async (session) => {
    const result = await database.collections.deals.updateOne(
      { _id: deal._id, [kind === "release" ? "releaseTxHash" : "refundTxHash"]: txHash, state: { $in: ["FUNDED", "DISPUTED"] } },
      { $set: { [kind === "release" ? "releaseTxHash" : "refundTxHash"]: null, updatedAt: new Date() } },
      { session }
    );
    if (result.modifiedCount === 1) {
      // A rejected resolution must not leave the dispute looking "resolved but
      // pending" forever. Clear the pending marker so the arbiter can retry.
      await database.collections.disputes.updateOne(
        { dealId: deal._id, resolution: null },
        { $unset: { pendingResolution: "", pendingResolvedById: "", pendingTxHash: "" } },
        { session }
      );
      await addAuditLog(database.collections, session, "chain:ckb-testnet", "DEAL", deal._id, "ESCROW_TX_REJECTED", { kind, txHash });
    }
  });
};

