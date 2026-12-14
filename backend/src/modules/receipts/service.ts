import { ObjectId } from "mongodb";
import type { Database } from "../../database.js";
import { forbidden, notFound } from "../../errors.js";
import type { ReceiptDocument } from "../../models.js";
import type { AuthenticatedUser } from "../../ports.js";
import { addAuditLog } from "../auth/service.js";

export class ReceiptService {
  private readonly database: Database;

  public constructor(database: Database) {
    this.database = database;
  }

  public async generate(dealId: ObjectId): Promise<ReceiptDocument> {
    const existing = await this.database.collections.receipts.findOne({ dealId });
    if (existing) {
      return existing;
    }
    const deal = await this.database.collections.deals.findOne({ _id: dealId, state: "RELEASED" });
    if (!deal || !deal.releaseTxHash) {
      throw notFound("Completed deal");
    }
    // A direct CKB release completes without a Fiber payment hash.
    const direct = deal.releaseDestination === "SELLER";
    if (!direct && !deal.payoutPaymentHash) {
      throw notFound("Completed deal");
    }
    const [listing, buyer, seller] = await Promise.all([
      this.database.collections.listings.findOne({ _id: deal.listingId }),
      this.database.collections.users.findOne({ _id: deal.buyerId }),
      this.database.collections.users.findOne({ _id: deal.sellerId })
    ]);
    if (!listing || !buyer || !seller) {
      throw new Error("Completed deal is missing receipt details.");
    }
    const receiptId = new ObjectId();
    const receipt: ReceiptDocument = {
      _id: receiptId,
      dealId,
      payload: {
        receiptId: receiptId.toHexString(),
        dealId: dealId.toHexString(),
        listingTitle: listing.title,
        amountUsd: deal.amountUsd.toString(),
        currency: "RUSD",
        buyer: buyer.vouchName ?? buyer.firstName,
        seller: seller.vouchName ?? seller.firstName,
        fundingTxHash: deal.fundingTxHash,
        releaseTxHash: deal.releaseTxHash,
        settlement: direct ? "CKB direct to seller" : "Fiber payout",
        fiberPaymentHash: deal.payoutPaymentHash,
        completedAt: new Date().toISOString()
      },
      htmlPath: "/api/receipts/" + receiptId.toHexString() + "/html",
      createdAt: new Date()
    };
    try {
      await this.database.transaction(async (session) => {
        await this.database.collections.receipts.insertOne(receipt, { session });
        await addAuditLog(this.database.collections, session, "system:payout-worker", "RECEIPT", receiptId, "RECEIPT_CREATED", {
          dealId: dealId.toHexString(), settlement: direct ? "CKB_DIRECT" : "FIBER"
        });
      });
    } catch (error) {
      if (isDuplicateKey(error)) {
        const winner = await this.database.collections.receipts.findOne({ dealId });
        if (winner) return winner;
      }
      throw error;
    }
    return receipt;
  }

  public async get(user: AuthenticatedUser, receiptId: ObjectId): Promise<ReceiptDocument> {
    const receipt = await this.database.collections.receipts.findOne({ _id: receiptId });
    if (!receipt) throw notFound("Receipt");
    const deal = await this.database.collections.deals.findOne({
      _id: receipt.dealId,
      $or: [{ buyerId: user.userId }, { sellerId: user.userId }]
    }, { projection: { _id: 1 } });
    if (!deal) throw forbidden();
    return receipt;
  }

  /** Used only after a signed, receipt-scoped link has been verified. */
  public async getById(receiptId: ObjectId): Promise<ReceiptDocument> {
    const receipt = await this.database.collections.receipts.findOne({ _id: receiptId });
    if (!receipt) throw notFound("Receipt");
    return receipt;
  }

  public async getForDeal(user: AuthenticatedUser, dealId: ObjectId): Promise<ReceiptDocument> {
    const member = await this.database.collections.deals.findOne({
      _id: dealId,
      $or: [{ buyerId: user.userId }, { sellerId: user.userId }]
    }, { projection: { _id: 1 } });
    if (!member) throw forbidden();
    const receipt = await this.database.collections.receipts.findOne({ dealId });
    if (!receipt) throw notFound("Receipt");
    return receipt;
  }
}

const isDuplicateKey = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === 11000;
