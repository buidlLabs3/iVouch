import type { ObjectId } from "mongodb";
import type { DealDocument } from "./models.js";

export interface AuthenticatedUser {
  userId: ObjectId;
  telegramId: string;
  vouchName: string | null;
}

export interface NotificationPort {
  sendDealMessage(telegramId: string, text: string, dealId: string): Promise<void>;
  sendListingCard(chatId: string, title: string, priceUsd: string, listingId: string): Promise<void>;
}

export interface JobPort {
  enqueueAutoRelease(dealId: string, timeoutAt: Date): Promise<void>;
  enqueuePayout(dealId: string, delayMs?: number): Promise<void>;
  enqueueChainScan(): Promise<void>;
}

export interface EscrowFundingPort {
  lockArgsFromAddress(address: string): Promise<string>;
  deriveFundingAddress(input: {
    dealId: string;
    buyerLockHash: string;
    sellerLockHash: string;
    arbiterLockHash: string;
    timeoutBlock: bigint;
  }): Promise<{ address: string; lockHash: string; lockArgs: string; timeoutBlock: string; minimumCapacityShannons: string }>;
  bestBlockNumber(): Promise<bigint>;
  getFundingOutput(txHash: string, outIndex: string): Promise<boolean>;
  findFundingOutput(lockArgs: string, cursor?: string): Promise<{
    cursor: string;
    cell: { txHash: string; outIndex: string; blockNumber: bigint; amount: bigint; capacity: bigint } | null;
  }>;
}

export interface PayoutPort {
  verifySellerInvoice(invoice: string, expectedPubkey: string, expectedAmount: string): Promise<void>;
  payInvoice(invoice: string): Promise<string>;
  getPayment(paymentHash: string): Promise<{ paymentHash: string; status: "Created" | "InFlight" | "Success" | "Failed" | "Cancelled" }>;
  ping(): Promise<void>;
}

export type ReleaseMode = "seller" | "platform";

export interface EscrowTransactionPort {
  fundingIsTyped(deal: DealDocument): Promise<boolean>;
  submitRelease(deal: DealDocument, buyerSignature: string, coSignerSignature: string | null, coSigner: ReleaseMode): Promise<string>;
  signPlatformMessage(message: string): Promise<string>;
  submitArbiterRefund(deal: DealDocument, platformSignature: string): Promise<string>;
  submitTimeoutRefund(deal: DealDocument): Promise<string>;
  transactionStatus(txHash: string): Promise<"pending" | "committed" | "rejected">;
}
