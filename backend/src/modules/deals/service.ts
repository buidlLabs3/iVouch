import { Decimal128, ObjectId, type ClientSession } from "mongodb";
import type { AppConfig } from "../../config.js";
import type { Database } from "../../database.js";
import { conflict, forbidden, notFound } from "../../errors.js";
import { decimalString, ckbToShannons, rusdAmountDataHex, usdToRusd } from "../../format.js";
import type { DealDocument, DisputeDocument, IdempotencyDocument, ListingDocument, MessageDocument, UserDocument } from "../../models.js";
import type { AuthenticatedUser, EscrowFundingPort, EscrowTransactionPort, JobPort, NotificationPort, PayoutPort, ReleaseMode } from "../../ports.js";
import { addAuditLog } from "../auth/service.js";
import { refundMessage, releaseMessage, scriptHash } from "../../security/escrow-message.js";
import { lockArgsFromEscrow, signatureMatchesLockArgs } from "../../security/signature.js";
import type { ReceiptService } from "../receipts/service.js";

interface Cursor {
  createdAt: string;
  id: string;
}

export interface DealView {
  deal: DealDocument;
  listing: Pick<ListingDocument, "_id" | "title" | "description" | "priceUsd" | "currency">;
  buyer: Pick<UserDocument, "_id" | "vouchName" | "firstName">;
  seller: Pick<UserDocument, "_id" | "vouchName" | "firstName" | "fiberPubkey">;
  dispute?: {
    reason: string;
    openedById: ObjectId;
    resolution: "RELEASE" | "REFUND" | null;
    pendingResolution?: "RELEASE" | "REFUND" | null;
  } | null;
}

export class DealService {
  private readonly database: Database;
  private readonly escrowFunding: EscrowFundingPort;
  private readonly escrowTransactions: EscrowTransactionPort;
  private readonly payout: PayoutPort;
  private readonly jobs: JobPort;
  private readonly notifier: NotificationPort;
  private readonly receipts: ReceiptService;
  private readonly config: AppConfig;

  public constructor(input: {
    database: Database;
    escrowFunding: EscrowFundingPort;
    escrowTransactions: EscrowTransactionPort;
    payout: PayoutPort;
    jobs: JobPort;
    notifier: NotificationPort;
    receipts: ReceiptService;
    config: AppConfig;
  }) {
    this.database = input.database;
    this.escrowFunding = input.escrowFunding;
    this.escrowTransactions = input.escrowTransactions;
    this.payout = input.payout;
    this.jobs = input.jobs;
    this.notifier = input.notifier;
    this.receipts = input.receipts;
    this.config = input.config;
  }

  public async create(user: AuthenticatedUser, listingId: ObjectId, key: string): Promise<DealDocument> {
    const prior = await this.findIdempotentDeal(user.userId, "deal:create", key);
    if (prior) {
      return prior;
    }
    const [buyer, listing] = await Promise.all([
      this.database.collections.users.findOne({ _id: user.userId }),
      this.database.collections.listings.findOne({ _id: listingId, status: "ACTIVE" })
    ]);
    if (!buyer) {
      throw notFound("User");
    }
    if (!listing) {
      throw notFound("Active listing");
    }
    if (listing.sellerId.equals(user.userId)) {
      throw conflict("self_purchase", "You cannot buy your own listing.");
    }
    const seller = await this.database.collections.users.findOne({ _id: listing.sellerId });
    if (!seller) {
      throw notFound("Seller");
    }
    if (!buyer.ckbAddress || !seller.ckbAddress) {
      throw conflict("ckb_address_required", "Buyer and seller must add testnet CKB addresses before starting an escrow deal.");
    }
    if (!this.config.escrowPlatformLockHash) {
      throw conflict("platform_lock_not_configured", "The platform testnet lock hash must be configured before creating escrow deals.");
    }

    const now = new Date();
    const timeoutAt = new Date(now.getTime() + this.config.dealTimeoutHours * 60 * 60 * 1000);
    const timeoutBlocks = BigInt(Math.ceil(this.config.dealTimeoutHours * 3600 / 8));
    const timeoutBlock = await this.escrowFunding.bestBlockNumber() + timeoutBlocks;
    const [buyerLockHash, sellerLockHash] = await Promise.all([
      this.escrowFunding.lockArgsFromAddress(buyer.ckbAddress),
      this.escrowFunding.lockArgsFromAddress(seller.ckbAddress)
    ]);
    if (new Set([buyerLockHash, sellerLockHash, this.config.escrowPlatformLockHash]).size !== 3) {
      throw conflict("escrow_signers_must_be_unique", "Buyer, seller, and platform must use three distinct CKB signing keys.");
    }
    const dealId = new ObjectId();
    const funding = await this.escrowFunding.deriveFundingAddress({
      dealId: dealId.toHexString(),
      buyerLockHash,
      sellerLockHash,
      arbiterLockHash: this.config.escrowPlatformLockHash,
      timeoutBlock
    });

    const amountUsd = Decimal128.fromString(decimalString(listing.priceUsd));
    const deal: DealDocument = {
      _id: dealId,
      listingId: listing._id,
      buyerId: user.userId,
      sellerId: listing.sellerId,
      state: "DRAFT",
      escrowAddress: funding.address,
      escrowLockHash: funding.lockHash,
      escrowLockArgs: funding.lockArgs,
      escrowMinimumCapacityShannons: funding.minimumCapacityShannons,
      escrowTimeoutBlock: funding.timeoutBlock,
      amountUsd,
      timeoutAt,
      fundedAt: null,
      releasedAt: null,
      refundedAt: null,
      fundingTxHash: null,
      fundingOutputIndex: null,
      fundingCapacity: null,
      releaseTxHash: null,
      releaseDestination: null,
      refundTxHash: null,
      payoutInvoice: null,
      payoutPaymentHash: null,
      payoutConfirmedAt: null,
      payoutAttempts: 0,
      payoutFailureReason: null,
      sellerReleaseSignature: null,
      createdAt: now,
      updatedAt: now
    };
    const message: MessageDocument = {
      _id: new ObjectId(),
      dealId,
      senderId: null,
              body: "Order created for " + listing.title + ". Awaiting buyer payment of " + decimalString(amountUsd) + " CKB.",
      kind: "ORDER",
      createdAt: now
    };

    try {
      await this.database.transaction(async (session) => {
        await this.database.collections.deals.insertOne(deal, { session });
        await this.database.collections.messages.insertOne(message, { session });
        await addAuditLog(this.database.collections, session, "user:" + user.userId.toHexString(), "DEAL", dealId, "DEAL_CREATED", {
          listingId: listing._id.toHexString(), amountUsd: decimalString(amountUsd), currency: "CKB"
        });
        await this.database.collections.idempotency.insertOne({
          _id: new ObjectId(), actorId: user.userId, operation: "deal:create", key,
          response: { dealId: dealId.toHexString() }, createdAt: now
        }, { session });
      });
    } catch (error) {
      if (isDuplicateKey(error)) {
        const duplicate = await this.findIdempotentDeal(user.userId, "deal:create", key);
        if (duplicate) {
          return duplicate;
        }
      }
      throw error;
    }
    await this.notifier.sendDealMessage(buyer.telegramId, message.body, dealId.toHexString());
    await this.notifier.sendDealMessage(seller.telegramId, message.body, dealId.toHexString());
    return deal;
  }

  public async startFunding(user: AuthenticatedUser, dealId: ObjectId, key: string): Promise<Record<string, unknown>> {
    const existing = await this.database.collections.idempotency.findOne({ actorId: user.userId, operation: "deal:payment", key });
    if (existing) {
      return existing.response;
    }
    const deal = await this.database.transaction(async (session) => {
      const updated = await this.database.collections.deals.findOneAndUpdate(
        { _id: dealId, buyerId: user.userId, state: "DRAFT" },
        { $set: { state: "AWAITING_FUND", updatedAt: new Date() } },
        { session, returnDocument: "after" }
      );
      if (!updated) {
        return await this.throwDealStateError(dealId, user.userId, "DRAFT", session);
      }
      const amount = "0";
      const priceShannons = ckbToShannons(updated.amountUsd.toString());
      const response: Record<string, unknown> = {
        dealId: updated._id.toHexString(),
        state: updated.state,
        fundingAddress: updated.escrowAddress,
        amount: amount,
        amountHex: "0x" + "0".repeat(32),
        currency: "CKB",
        rusdTypeScript: this.config.rusdTypeScript,
        minimumCkbCapacityShannons: (BigInt(priceShannons) + BigInt(updated.escrowMinimumCapacityShannons)).toString(),
        minimumCkbCapacity: ((Number(priceShannons) + Number(updated.escrowMinimumCapacityShannons)) / 100_000_000).toFixed(8),
        timeoutAt: updated.timeoutAt
      };
      await this.database.collections.messages.insertOne({
        _id: new ObjectId(), dealId, senderId: null,
        body: "Payment requested. Send the exact CKB amount to the deal escrow address.", kind: "SYSTEM", createdAt: new Date()
      }, { session });
      await addAuditLog(this.database.collections, session, "user:" + user.userId.toHexString(), "DEAL", dealId, "FUNDING_REQUESTED", { amount: priceShannons, currency: "CKB" });
      await this.database.collections.idempotency.insertOne({
        _id: new ObjectId(), actorId: user.userId, operation: "deal:payment", key, response, createdAt: new Date()
      }, { session });
      return updated;
    }).catch(async (error: unknown): Promise<DealDocument | null> => {
      if (isDuplicateKey(error)) {
        const replay = await this.database.collections.idempotency.findOne({ actorId: user.userId, operation: "deal:payment", key });
        if (replay) return null;
      }
      throw error;
    });
    if (!deal) {
      const replay = await this.database.collections.idempotency.findOne({ actorId: user.userId, operation: "deal:payment", key });
      if (replay) return replay.response;
      throw new Error("Payment request idempotency record was not found after a concurrent request.");
    }
    const response = await this.database.collections.idempotency.findOne({ actorId: user.userId, operation: "deal:payment", key });
    if (!response) {
      throw new Error("Payment request idempotency record was not created.");
    }
    await this.jobs.enqueueAutoRelease(deal._id.toHexString(), deal.timeoutAt);
    return response.response;
  }

  public async submitSellerInvoice(user: AuthenticatedUser, dealId: ObjectId, invoice: string): Promise<void> {
    const deal = await this.database.collections.deals.findOne({ _id: dealId, sellerId: user.userId, state: { $in: ["FUNDED", "DISPUTED"] } });
    if (!deal) {
      throw notFound("Funded deal");
    }
    const seller = await this.database.collections.users.findOne({ _id: user.userId });
    if (!seller?.fiberPubkey) {
      throw conflict("fiber_pubkey_required", "Add a Fiber public key before submitting a payout invoice.");
    }
    const amount = ckbToShannons(deal.amountUsd.toString());
    await this.payout.verifySellerInvoice(invoice, seller.fiberPubkey, amount);
    await this.database.transaction(async (session) => {
      const updated = await this.database.collections.deals.updateOne(
        { _id: dealId, sellerId: user.userId, state: { $in: ["FUNDED", "DISPUTED"] } },
        { $set: { payoutInvoice: invoice, updatedAt: new Date() } },
        { session }
      );
      if (updated.matchedCount !== 1) {
        throw conflict("deal_state_changed", "The deal changed while the payout invoice was being checked.");
      }
      await addAuditLog(this.database.collections, session, "user:" + user.userId.toHexString(), "DEAL", dealId, "SELLER_INVOICE_ADDED", { verified: true });
    });
  }

  public async approveRelease(user: AuthenticatedUser, dealId: ObjectId, signature: string): Promise<void> {
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature.trim())) {
      throw conflict("invalid_signature_format", "The seller signature must be 0x + 130 hex characters.");
    }
    const deal = await this.database.collections.deals.findOne({ _id: dealId, sellerId: user.userId, state: { $in: ["FUNDED", "DISPUTED"] } });
    if (!deal) {
      throw notFound("Funded deal");
    }
    const seller = await this.database.collections.users.findOne({ _id: user.userId });
    if (seller?.fiberPubkey) {
      throw conflict("external_fiber_node", "Sellers with an external Fiber node do not pre-approve; the buyer releases over Fiber.");
    }
    const challenge = await this.releaseChallengeMessage(deal, "seller");
    const expectedSellerLock = lockArgsFromEscrow(deal.escrowLockArgs, 22);
    if (!signatureMatchesLockArgs(challenge, signature.trim(), expectedSellerLock)) {
      throw conflict("signature_key_mismatch", "This signature does not match your CKB address. Use the private key for the CKB address on your Vouch profile.");
    }
    await this.database.transaction(async (session) => {
      const updated = await this.database.collections.deals.updateOne(
        { _id: dealId, sellerId: user.userId, state: { $in: ["FUNDED", "DISPUTED"] } },
        { $set: { sellerReleaseSignature: signature.trim(), updatedAt: new Date() } },
        { session }
      );
      if (updated.matchedCount !== 1) {
        throw conflict("deal_state_changed", "The deal changed while the approval was being saved.");
      }
      await addAuditLog(this.database.collections, session, "user:" + user.userId.toHexString(), "DEAL", dealId, "SELLER_RELEASE_APPROVED", { signature: signature.trim().slice(0, 12) + "…" });
    });
  }

  public async submitRelease(user: AuthenticatedUser, dealId: ObjectId, key: string, buyerSignature: string, coSignerSignature: string | null, coSigner: ReleaseMode | null): Promise<string> {
    // Claim the idempotency key before broadcasting. Two concurrent taps must not
    // create two on-chain release transactions.
    const claim = await this.claimIdempotency(user.userId, "deal:release", key);
    if (claim.existing) {
      const priorHash = claim.existing.response["txHash"];
      if (typeof priorHash === "string") {
        return priorHash;
      }
      throw conflict("release_in_progress", "A release with this Idempotency-Key is already being submitted.");
    }
    const buyerUser = await this.database.collections.users.findOne({ _id: user.userId });
    if (!buyerUser?.passkeyCredentialId) {
      await this.dropClaim(claim.id);
      throw forbidden("A passkey is required to release funds.");
    }
    const deal = await this.database.collections.deals.findOne({ _id: dealId, buyerId: user.userId, state: { $in: ["FUNDED", "DISPUTED"] } });
    if (!deal) {
      await this.dropClaim(claim.id);
      throw notFound("Funded deal");
    }
    const seller = await this.database.collections.users.findOne({ _id: deal.sellerId });
    const sellerUsesFiber = Boolean(seller?.fiberPubkey);
    const buyerMode: ReleaseMode = sellerUsesFiber ? "platform" : "seller";
    const buyerChallenge = await this.releaseChallengeMessage(deal, buyerMode);
    const expectedBuyerLock = lockArgsFromEscrow(deal.escrowLockArgs, 2);
    if (!signatureMatchesLockArgs(buyerChallenge, buyerSignature.trim(), expectedBuyerLock)) {
      await this.dropClaim(claim.id);
      throw conflict("buyer_signature_key_mismatch", "Your signature does not match your CKB address. Use the private key for the CKB address on your Vouch profile.");
    }
    // When the buyer does not supply a co-signature, infer the mode and let the
    // backend fill it in: the platform key signs for external sellers, and a
    // pre-approved seller signature is used for Vouch-managed sellers.
    let resolvedCoSigner: ReleaseMode;
    let resolvedSignature: string;
    if (coSignerSignature && coSigner) {
      resolvedCoSigner = coSigner;
      resolvedSignature = coSignerSignature;
    } else if (sellerUsesFiber) {
      resolvedCoSigner = "platform";
      if (!deal.payoutInvoice) {
        await this.dropClaim(claim.id);
        throw conflict("seller_invoice_required", "A platform release settles over Fiber, so the seller must submit a verified CKB Fiber invoice first.");
      }
      if (!this.config.escrowPlatformPrivateKey) {
        await this.dropClaim(claim.id);
        throw conflict("platform_key_not_configured", "Automatic platform signing is not configured. Provide a platformSignature manually.");
      }
      const challenge = await this.releaseChallengeMessage(deal, "platform");
      try {
        resolvedSignature = await this.escrowTransactions.signPlatformMessage(challenge);
      } catch (error) {
        await this.dropClaim(claim.id);
        throw error;
      }
    } else {
      resolvedCoSigner = "seller";
      if (!deal.sellerReleaseSignature) {
        await this.dropClaim(claim.id);
        throw conflict("seller_signature_required", "The seller has not approved the release yet. Ask the seller to approve it in Vouch.");
      }
      const sellerChallenge = await this.releaseChallengeMessage(deal, "seller");
      const expectedSellerLock = lockArgsFromEscrow(deal.escrowLockArgs, 22);
      if (!signatureMatchesLockArgs(sellerChallenge, deal.sellerReleaseSignature, expectedSellerLock)) {
        await this.database.collections.deals.updateOne({ _id: dealId }, { $set: { sellerReleaseSignature: null, updatedAt: new Date() } });
        await this.dropClaim(claim.id);
        throw conflict("seller_approval_invalid", "The seller's release approval is no longer valid. Ask the seller to approve again.");
      }
      resolvedSignature = deal.sellerReleaseSignature;
    }
    if (resolvedCoSigner === "platform") {
      if (!sellerUsesFiber) {
        await this.dropClaim(claim.id);
        throw conflict("external_fiber_required", "A platform release needs an external Fiber node. Sellers without a node use a direct release instead.");
      }
    } else if (resolvedCoSigner === "seller") {
      if (sellerUsesFiber) {
        await this.dropClaim(claim.id);
        throw conflict("direct_release_not_allowed", "Sellers with an external Fiber node must release over Fiber. Clear the Fiber key to use a direct release.");
      }
    }
    // reassign for downstream use
    coSigner = resolvedCoSigner;
    coSignerSignature = resolvedSignature;
    let txHash: string;
    try {
      txHash = await this.escrowTransactions.submitRelease(deal, buyerSignature, coSignerSignature, coSigner);
    } catch (error) {
      await this.dropClaim(claim.id);
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("code 9") || message.includes("ERROR_SIGNATURE")) {
        await this.database.collections.deals.updateOne({ _id: dealId }, { $set: { sellerReleaseSignature: null, updatedAt: new Date() } });
        throw conflict("seller_approval_invalid", "The seller's release approval is no longer valid. Ask the seller to approve again.");
      }
      throw error;
    }
    await this.database.collections.idempotency.updateOne({ _id: claim.id }, { $set: { response: { txHash } } });
    await this.database.transaction(async (session) => {
      const updated = await this.database.collections.deals.updateOne(
        { _id: dealId, buyerId: user.userId, state: { $in: ["FUNDED", "DISPUTED"] }, releaseTxHash: null },
        {
          $set: {
            releaseTxHash: txHash,
            releaseDestination: coSigner === "seller" ? "SELLER" : "PLATFORM",
            updatedAt: new Date()
          }
        },
        { session }
      );
      if (updated.matchedCount !== 1) {
        throw conflict("release_already_submitted", "A release transaction has already been submitted for this deal.");
      }
      await addAuditLog(this.database.collections, session, "user:" + user.userId.toHexString(), "DEAL", dealId, "RELEASE_SUBMITTED", { txHash, destination: coSigner });
    });
    await this.notifyParticipants(deal._id, "A release was submitted for your Vouch deal and is waiting for CKB confirmation.");
    return txHash;
  }

  public async releaseChallenge(user: AuthenticatedUser, dealId: ObjectId, mode: ReleaseMode): Promise<string> {
    const deal = await this.database.collections.deals.findOne({
      _id: dealId,
      $or: [{ buyerId: user.userId }, { sellerId: user.userId }],
      state: { $in: ["FUNDED", "DISPUTED"] }
    }, { projection: { _id: 1, escrowLockArgs: 1, amountUsd: 1, fundingTxHash: 1, fundingOutputIndex: 1, fundingCapacity: 1 } });
    if (!deal) throw notFound("Funded deal");
    return this.releaseChallengeMessage(deal, mode);
  }

  private async releaseChallengeMessage(deal: Pick<DealDocument, "_id" | "escrowLockArgs" | "amountUsd" | "fundingTxHash" | "fundingOutputIndex" | "fundingCapacity">, mode: ReleaseMode): Promise<string> {
    const typed = await this.escrowTransactions.fundingIsTyped(deal as DealDocument);
    const amountDataHex = typed ? rusdAmountDataHex(deal.amountUsd.toString(), this.config.rusdDecimals) : "0x";
    const typeHash = typed ? scriptHash(this.config.rusdTypeScript) : "0x" + "00".repeat(32);
    return releaseMessage({
      mode,
      dealId: deal._id.toHexString(),
      lockArgs: deal.escrowLockArgs,
      amountDataHex,
      typeHash
    });
  }

  public async refundChallenge(user: AuthenticatedUser, dealId: ObjectId): Promise<string> {
    if (!this.config.platformArbiterTelegramId || user.telegramId !== this.config.platformArbiterTelegramId) {
      throw forbidden("Only the configured platform arbiter can sign a refund.");
    }
    const deal = await this.database.collections.deals.findOne({
      _id: dealId,
      state: "DISPUTED"
    }, { projection: { _id: 1, escrowLockArgs: 1 } });
    if (!deal) throw notFound("Open disputed deal");
    return refundMessage({ dealId: deal._id.toHexString(), lockArgs: deal.escrowLockArgs });
  }

  public async openDispute(user: AuthenticatedUser, dealId: ObjectId, key: string, reason: string): Promise<DisputeDocument> {
    const prior = await this.database.collections.idempotency.findOne({ actorId: user.userId, operation: "deal:dispute", key });
    if (prior && typeof prior.response.disputeId === "string") {
      const existing = await this.database.collections.disputes.findOne({ _id: new ObjectId(prior.response["disputeId"]) });
      if (existing) {
        return existing;
      }
    }
    const now = new Date();
    const dispute = await this.database.transaction(async (session) => {
      const deal = await this.database.collections.deals.findOneAndUpdate(
        { _id: dealId, $or: [{ buyerId: user.userId }, { sellerId: user.userId }], state: "FUNDED" },
        { $set: { state: "DISPUTED", updatedAt: now } },
        { session, returnDocument: "after" }
      );
      if (!deal) {
        return await this.throwDealStateError(dealId, user.userId, "FUNDED", session);
      }
      const created: DisputeDocument = {
        _id: new ObjectId(), dealId, openedById: user.userId, reason,
        resolvedById: null, resolution: null, resolvedAt: null, createdAt: now
      };
      await this.database.collections.disputes.insertOne(created, { session });
      await this.database.collections.messages.insertOne({
        _id: new ObjectId(), dealId, senderId: user.userId, body: "A dispute was opened: " + reason, kind: "SYSTEM", createdAt: now
      }, { session });
      await addAuditLog(this.database.collections, session, "user:" + user.userId.toHexString(), "DISPUTE", created._id, "DISPUTE_OPENED", { dealId: dealId.toHexString() });
      await this.database.collections.idempotency.insertOne({
        _id: new ObjectId(), actorId: user.userId, operation: "deal:dispute", key,
        response: { disputeId: created._id.toHexString() }, createdAt: now
      }, { session });
      return created;
    });
    const members = await this.database.collections.deals.findOne({ _id: dealId }, { projection: { buyerId: 1, sellerId: 1 } });
    if (members) {
      const [buyer, seller] = await Promise.all([
        this.database.collections.users.findOne({ _id: members.buyerId }, { projection: { telegramId: 1 } }),
        this.database.collections.users.findOne({ _id: members.sellerId }, { projection: { telegramId: 1 } })
      ]);
      const counterparty = user.userId.equals(members.buyerId) ? seller : buyer;
      if (counterparty) {
        await this.notifier.sendDealMessage(counterparty.telegramId, "A dispute was opened on your Vouch deal: " + reason.slice(0, 200), dealId.toHexString());
      }
    }
    if (this.config.platformArbiterTelegramId) {
      await this.notifier.sendDealMessage(this.config.platformArbiterTelegramId, "A Vouch dispute needs review.", dealId.toHexString());
    }
    return dispute;
  }

  public async resolveDispute(
    user: AuthenticatedUser,
    dealId: ObjectId,
    resolution: "RELEASE" | "REFUND",
    signatures?: {
      buyerSignature?: string | undefined;
      coSignerSignature?: string | null | undefined;
      coSigner?: ReleaseMode | undefined;
      platformSignature?: string | undefined;
    }
  ): Promise<string> {
    if (!this.config.platformArbiterTelegramId || user.telegramId !== this.config.platformArbiterTelegramId) {
      throw forbidden("Only the configured platform arbiter can resolve a dispute.");
    }
    const deal = await this.database.collections.deals.findOne({
      _id: dealId, state: "DISPUTED", releaseTxHash: null, refundTxHash: null
    });
    if (!deal) {
      throw notFound("Open disputed deal");
    }
    let txHash: string;
    if (resolution === "RELEASE") {
      if (!signatures?.buyerSignature || !signatures.coSignerSignature || !signatures.coSigner) {
        throw conflict("cosignatures_required", "A dispute release requires the buyer signature and one co-signature.");
      }
      if (signatures.coSigner === "platform" && !deal.payoutInvoice) {
        throw conflict("seller_invoice_required", "A platform release settles over Fiber, so the seller must submit a verified payout invoice first.");
      }
      txHash = await this.escrowTransactions.submitRelease(deal, signatures.buyerSignature, signatures.coSignerSignature, signatures.coSigner);
    } else {
      // The arbiter can return the money immediately: the contract accepts a
      // platform-signed refund without waiting for the timeout block.
      if (!signatures?.platformSignature) {
        throw conflict("cosignature_required", "A refund requires the platform arbiter signature.");
      }
      txHash = await this.escrowTransactions.submitArbiterRefund(deal, signatures.platformSignature);
    }
    await this.database.transaction(async (session) => {
      // Record the submission as pending. The dispute is only marked resolved when
      // the chain confirms the release or refund, so a rejected transaction cannot
      // fabricate a resolution.
      await this.database.collections.disputes.updateOne(
        { dealId, resolution: null },
        { $set: { pendingResolution: resolution, pendingResolvedById: user.userId, pendingTxHash: txHash } },
        { session }
      );
      await this.database.collections.deals.updateOne(
        { _id: dealId, state: "DISPUTED" },
        {
          $set: resolution === "RELEASE"
            ? {
                releaseTxHash: txHash,
                releaseDestination: signatures?.coSigner === "seller" ? "SELLER" : "PLATFORM",
                updatedAt: new Date()
              }
            : { refundTxHash: txHash, updatedAt: new Date() }
        },
        { session }
      );
      await addAuditLog(this.database.collections, session, "user:" + user.userId.toHexString(), "DISPUTE", dealId, "DISPUTE_RESOLUTION_SUBMITTED", { resolution, txHash });
    });
    await this.notifyParticipants(dealId, resolution === "RELEASE"
      ? "The arbiter submitted a release. It will complete after CKB confirmation."
      : "The arbiter submitted a refund. It will complete after CKB confirmation.");
    return txHash;
  }

  public async sendMessage(user: AuthenticatedUser, dealId: ObjectId, body: string): Promise<MessageDocument> {
    const now = new Date();
    return this.database.transaction(async (session) => {
      const deal = await this.database.collections.deals.findOne({ _id: dealId, $or: [{ buyerId: user.userId }, { sellerId: user.userId }] }, { session });
      if (!deal) {
        throw notFound("Deal");
      }
      const message: MessageDocument = { _id: new ObjectId(), dealId, senderId: user.userId, body, kind: "TEXT", createdAt: now };
      await this.database.collections.messages.insertOne(message, { session });
      await addAuditLog(this.database.collections, session, "user:" + user.userId.toHexString(), "MESSAGE", message._id, "MESSAGE_SENT", { dealId: dealId.toHexString() });
      return message;
    }).then(async (message) => {
      const deal = await this.database.collections.deals.findOne({ _id: dealId }, { projection: { buyerId: 1, sellerId: 1 } });
      if (deal) {
        const recipientId = deal.buyerId.equals(user.userId) ? deal.sellerId : deal.buyerId;
        const recipient = await this.database.collections.users.findOne({ _id: recipientId }, { projection: { telegramId: 1 } });
        if (recipient) {
          await this.notifier.sendDealMessage(recipient.telegramId, "Vouch deal " + dealId.toHexString().slice(0, 8) + "…: " + body.slice(0, 1000), dealId.toHexString());
        }
      }
      return message;
    });
  }

  public async get(user: AuthenticatedUser, dealId: ObjectId): Promise<DealView> {
    const result = await this.database.collections.deals.aggregate<DealView>([
      { $match: { _id: dealId, $or: [{ buyerId: user.userId }, { sellerId: user.userId }] } },
      { $lookup: { from: "listings", localField: "listingId", foreignField: "_id", as: "listing" } },
      { $lookup: { from: "users", localField: "buyerId", foreignField: "_id", as: "buyer" } },
      { $lookup: { from: "users", localField: "sellerId", foreignField: "_id", as: "seller" } },
      { $lookup: { from: "disputes", localField: "_id", foreignField: "dealId", as: "dispute" } },
      { $unwind: "$listing" }, { $unwind: "$buyer" }, { $unwind: "$seller" },
      { $unwind: { path: "$dispute", preserveNullAndEmptyArrays: true } },
      { $project: {
        deal: "$$ROOT",
        listing: { _id: "$listing._id", title: "$listing.title", description: "$listing.description", priceUsd: "$listing.priceUsd", currency: "$listing.currency" },
        buyer: { _id: "$buyer._id", vouchName: "$buyer.vouchName", firstName: "$buyer.firstName" },
        seller: { _id: "$seller._id", vouchName: "$seller.vouchName", firstName: "$seller.firstName", fiberPubkey: "$seller.fiberPubkey" },
        dispute: { reason: "$dispute.reason", openedById: "$dispute.openedById", resolution: "$dispute.resolution", pendingResolution: "$dispute.pendingResolution" }
      } }
    ]).next();
    if (!result) {
      throw notFound("Deal");
    }
    return result;
  }

  public async list(user: AuthenticatedUser, limit: number, state?: string, cursor?: string): Promise<{ items: DealView[]; nextCursor: string | null }> {
    const filter: Record<string, unknown> = { $or: [{ buyerId: user.userId }, { sellerId: user.userId }] };
    if (state) {
      filter.state = state;
    }
    if (cursor) {
      const value = decodeCursor(cursor);
      filter.$and = [{ $or: [{ createdAt: { $lt: new Date(value.createdAt) } }, { createdAt: new Date(value.createdAt), _id: { $lt: new ObjectId(value.id) } }] }];
    }
    const deals = await this.database.collections.deals.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).toArray();
    const hasNext = deals.length > limit;
    const page = deals.slice(0, limit);
    const listingIds = [...new Map(page.map((deal) => [deal.listingId.toHexString(), deal.listingId])).values()];
    const userIds = [...new Map(page.flatMap((deal) => [deal.buyerId, deal.sellerId]).map((id) => [id.toHexString(), id])).values()];
    const [listings, users] = await Promise.all([
      this.database.collections.listings.find({ _id: { $in: listingIds } }, { projection: { title: 1, description: 1, priceUsd: 1, currency: 1 } }).toArray(),
      this.database.collections.users.find({ _id: { $in: userIds } }, { projection: { vouchName: 1, firstName: 1, fiberPubkey: 1 } }).toArray()
    ]);
    const listingMap = new Map(listings.map((listing) => [listing._id.toHexString(), listing]));
    const userMap = new Map(users.map((entry) => [entry._id.toHexString(), entry]));
    const items: DealView[] = page.flatMap((deal) => {
      const listing = listingMap.get(deal.listingId.toHexString());
      const buyer = userMap.get(deal.buyerId.toHexString());
      const seller = userMap.get(deal.sellerId.toHexString());
      return listing && buyer && seller ? [{ deal, listing, buyer, seller }] : [];
    });
    const last = page.at(-1);
    return {
      items,
      nextCursor: hasNext && last ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last._id.toHexString() }) : null
    };
  }

  public async messages(user: AuthenticatedUser, dealId: ObjectId, limit: number, cursor?: string): Promise<{ items: MessageDocument[]; nextCursor: string | null }> {
    const member = await this.database.collections.deals.findOne({ _id: dealId, $or: [{ buyerId: user.userId }, { sellerId: user.userId }] }, { projection: { _id: 1 } });
    if (!member) {
      throw notFound("Deal");
    }
    const filter: Record<string, unknown> = { dealId };
    if (cursor) {
      const value = decodeCursor(cursor);
      filter.$or = [{ createdAt: { $lt: new Date(value.createdAt) } }, { createdAt: new Date(value.createdAt), _id: { $lt: new ObjectId(value.id) } }];
    }
    const docs = await this.database.collections.messages.find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).toArray();
    const hasNext = docs.length > limit;
    const items = docs.slice(0, limit).reverse();
    const last = docs[Math.min(limit, docs.length) - 1];
    return {
      items,
      nextCursor: hasNext && last ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last._id.toHexString() }) : null
    };
  }

  public async checkFunding(user: AuthenticatedUser, dealId: ObjectId): Promise<{ funded: boolean; confirmations?: number; txHash?: string }> {
    const deal = await this.database.collections.deals.findOne({ _id: dealId, buyerId: user.userId, state: "AWAITING_FUND" });
    if (!deal) return { funded: false };
    let tip: bigint;
    try { tip = await this.escrowFunding.bestBlockNumber(); }
    catch { return { funded: false }; }
    const expectedCapacity = BigInt(ckbToShannons(deal.amountUsd.toString())) + BigInt(deal.escrowMinimumCapacityShannons);
    // Scan multiple cells so a later (duplicate) payment can still be detected,
    // and keep scanning until we find one with enough capacity.
    let cursor: string | undefined;
    let chosen: { txHash: string; outIndex: string; blockNumber: bigint; capacity: bigint } | null = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let page: Awaited<ReturnType<EscrowFundingPort["findFundingOutput"]>>;
      try { page = await this.escrowFunding.findFundingOutput(deal.escrowLockArgs, cursor); }
      catch { return { funded: false }; }
      if (!page.cell) {
        if (!page.cursor) break;
        cursor = page.cursor;
        continue;
      }
      if (page.cell.capacity >= expectedCapacity) {
        chosen = { txHash: page.cell.txHash, outIndex: page.cell.outIndex, blockNumber: page.cell.blockNumber, capacity: page.cell.capacity };
        break;
      }
      cursor = page.cursor;
      if (!cursor) break;
    }
    if (!chosen) return { funded: false };
    const confirmations = tip - chosen.blockNumber + 1n;
    const txHash = chosen.txHash;
    if (confirmations < 6n) return { funded: false, confirmations: Number(confirmations), txHash };
    // The live-cell check is best-effort: indexer lag must not block funding
    // detection once the transaction has the required confirmations.
    const funded = await this.confirmFunding(deal, { txHash: chosen.txHash, outIndex: chosen.outIndex, capacity: chosen.capacity });
    return { funded, confirmations: Number(confirmations), txHash };
  }

  public async confirmFunding(deal: DealDocument, cell: { txHash: string; outIndex: string; capacity: bigint }): Promise<boolean> {
    const updated = await this.database.transaction(async (session) => {
      const result = await this.database.collections.deals.updateOne(
        { _id: deal._id, state: "AWAITING_FUND" },
        { $set: {
          state: "FUNDED", fundingTxHash: cell.txHash, fundingOutputIndex: cell.outIndex,
          fundingCapacity: cell.capacity.toString(), fundedAt: new Date(), updatedAt: new Date()
        } },
        { session }
      );
      if (result.modifiedCount !== 1) {
        return false;
      }
      const now = new Date();
      await this.database.collections.messages.insertOne({
        _id: new ObjectId(), dealId: deal._id, senderId: null,
        body: "CKB funding confirmed on CKB testnet. Escrow locked for " + deal.amountUsd.toString() + " CKB. The seller can now deliver; the buyer can release when ready.", kind: "SYSTEM", createdAt: now
      }, { session });
      await addAuditLog(this.database.collections, session, "chain:ckb-testnet", "DEAL", deal._id, "FUNDING_CONFIRMED", {
        txHash: cell.txHash, outputIndex: cell.outIndex, amount: ckbToShannons(deal.amountUsd.toString())
      });
      return true;
    });
    if (updated) {
      await this.jobs.enqueueAutoRelease(deal._id.toHexString(), deal.timeoutAt);
      const [buyer, seller] = await Promise.all([
        this.database.collections.users.findOne({ _id: deal.buyerId }),
        this.database.collections.users.findOne({ _id: deal.sellerId })
      ]);
      if (buyer) await this.notifier.sendDealMessage(buyer.telegramId, "Escrow funding is confirmed.", deal._id.toHexString());
      if (seller) await this.notifier.sendDealMessage(seller.telegramId, "Escrow funding is confirmed. You can now deliver.", deal._id.toHexString());
    }
    return updated;
  }

  public async confirmRelease(deal: DealDocument): Promise<boolean> {
    const now = new Date();
    const committed = await this.database.transaction(async (session) => {
      const result = await this.database.collections.deals.updateOne(
        { _id: deal._id, releaseTxHash: deal.releaseTxHash, state: { $in: ["FUNDED", "DISPUTED"] } },
        { $set: { state: "RELEASED", releasedAt: now, updatedAt: now } },
        { session }
      );
      if (result.modifiedCount !== 1) return false;
      await addAuditLog(this.database.collections, session, "chain:ckb-testnet", "DEAL", deal._id, "RELEASE_CONFIRMED", {
        txHash: deal.releaseTxHash
      });
      await this.closeDispute(deal._id, "RELEASE", session);
      return true;
    });
    if (!committed) return false;
    if (deal.releaseDestination === "SELLER") {
      // Direct release: the CKB already lands at the seller's address, so mark
      // the payout as confirmed and issue the receipt without a Fiber payment.
      await this.database.transaction(async (session) => {
        const marked = await this.database.collections.deals.updateOne(
          { _id: deal._id, state: "RELEASED", payoutConfirmedAt: null },
          { $set: { payoutConfirmedAt: new Date(), updatedAt: new Date() } },
          { session }
        );
        if (marked.modifiedCount === 1) {
          await addAuditLog(this.database.collections, session, "chain:ckb-testnet", "DEAL", deal._id, "DIRECT_RELEASE_PAID", {});
        }
      });
      try { await this.receipts.generate(deal._id); } catch { /* ignore */ }
    } else {
      // Platform release: the escrow moves to the platform lock, and the platform
      // pays the seller's Fiber invoice.
      await this.jobs.enqueuePayout(deal._id.toHexString());
    }
    const [buyer, seller] = await Promise.all([
      this.database.collections.users.findOne({ _id: deal.buyerId }),
      this.database.collections.users.findOne({ _id: deal.sellerId })
    ]);
    const message = "The escrow release is confirmed. Fiber payout is processing.";
    if (buyer) await this.notifier.sendDealMessage(buyer.telegramId, message, deal._id.toHexString());
    if (seller) await this.notifier.sendDealMessage(seller.telegramId, message, deal._id.toHexString());
    return true;
  }

  public async confirmRefund(deal: DealDocument): Promise<boolean> {
    const now = new Date();
    const refunded = await this.database.transaction(async (session) => {
      const result = await this.database.collections.deals.updateOne(
        { _id: deal._id, refundTxHash: deal.refundTxHash, state: { $in: ["FUNDED", "DISPUTED"] } },
        { $set: { state: "REFUNDED", refundedAt: now, updatedAt: now } },
        { session }
      );
      if (result.modifiedCount !== 1) return false;
      await addAuditLog(this.database.collections, session, "chain:ckb-testnet", "DEAL", deal._id, "REFUND_CONFIRMED", {
        txHash: deal.refundTxHash
      });
      await this.closeDispute(deal._id, "REFUND", session);
      return true;
    });
    if (refunded) {
      await this.notifyParticipants(deal._id, "The escrow refund is confirmed. The CKB is back with the buyer.");
    }
    return refunded;
  }

  private async notifyParticipants(dealId: ObjectId, text: string): Promise<void> {
    const deal = await this.database.collections.deals.findOne({ _id: dealId }, { projection: { buyerId: 1, sellerId: 1 } });
    if (!deal) return;
    const users = await this.database.collections.users.find(
      { _id: { $in: [deal.buyerId, deal.sellerId] } },
      { projection: { telegramId: 1 } }
    ).toArray();
    for (const participant of users) {
      await this.notifier.sendDealMessage(participant.telegramId, text, dealId.toHexString());
    }
  }

  private async closeDispute(dealId: ObjectId, fallback: "RELEASE" | "REFUND", session: ClientSession): Promise<void> {
    const dispute = await this.database.collections.disputes.findOne({ dealId, resolution: null }, { session });
    if (!dispute) return;
    await this.database.collections.disputes.updateOne(
      { _id: dispute._id },
      {
        $set: {
          resolution: dispute.pendingResolution ?? fallback,
          resolvedById: dispute.pendingResolvedById ?? null,
          resolvedAt: new Date(),
          pendingResolution: null,
          pendingResolvedById: null,
          pendingTxHash: null
        }
      },
      { session }
    );
  }

  private async claimIdempotency(
    actorId: ObjectId,
    operation: string,
    key: string
  ): Promise<{ id: ObjectId; existing: IdempotencyDocument | null }> {
    const id = new ObjectId();
    try {
      await this.database.collections.idempotency.insertOne({
        _id: id, actorId, operation, key, response: {}, createdAt: new Date()
      });
      return { id, existing: null };
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const existing = await this.database.collections.idempotency.findOne({ actorId, operation, key });
      if (!existing) throw error;
      return { id: existing._id, existing };
    }
  }

  private async dropClaim(id: ObjectId): Promise<void> {
    await this.database.collections.idempotency.deleteOne({ _id: id, response: {} });
  }

  private async findIdempotentDeal(actorId: ObjectId, operation: string, key: string): Promise<DealDocument | null> {
    const record = await this.database.collections.idempotency.findOne({ actorId, operation, key });
    const dealId = record?.response["dealId"];
    if (typeof dealId !== "string" || !/^[0-9a-f]{24}$/.test(dealId)) {
      return null;
    }
    return this.database.collections.deals.findOne({ _id: new ObjectId(dealId) });
  }

  private async throwDealStateError(dealId: ObjectId, userId: ObjectId, expectedState: string, session?: ClientSession): Promise<never> {
    const options = session ? { session, projection: { state: 1 } } : { projection: { state: 1 } };
    const deal = await this.database.collections.deals.findOne({
      _id: dealId,
      $or: [{ buyerId: userId }, { sellerId: userId }]
    }, options);
    if (!deal) {
      throw notFound("Deal");
    }
    throw conflict("invalid_deal_state", "Deal state must be " + expectedState + "; current state is " + deal.state + ".");
  }
}

const isDuplicateKey = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === 11000;
const encodeCursor = (cursor: Cursor): string => Buffer.from(JSON.stringify(cursor)).toString("base64url");

const decodeCursor = (value: string): Cursor => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new Error("Pagination cursor is invalid.");
  }
  if (typeof parsed !== "object" || parsed === null || !("createdAt" in parsed) || !("id" in parsed)) {
    throw new Error("Pagination cursor is invalid.");
  }
  const createdAt = parsed.createdAt;
  const id = parsed.id;
  if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt)) || typeof id !== "string" || !/^[0-9a-f]{24}$/.test(id)) {
    throw new Error("Pagination cursor is invalid.");
  }
  return { createdAt, id };
};
