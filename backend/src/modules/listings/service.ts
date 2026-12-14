import { Decimal128, ObjectId } from "mongodb";
import type { Database } from "../../database.js";
import { forbidden, notFound } from "../../errors.js";
import type { ListingDocument, UserDocument } from "../../models.js";
import type { AuthenticatedUser } from "../../ports.js";
import type { AppConfig } from "../../config.js";
import { addAuditLog } from "../auth/service.js";

interface ListingCursor {
  createdAt: string;
  id: string;
}

export class ListingService {
  private readonly database: Database;
  private readonly config: AppConfig;

  public constructor(database: Database, appConfig: AppConfig) {
    this.database = database;
    this.config = appConfig;
  }

  public async create(
    user: AuthenticatedUser,
    input: { title: string; description: string; priceUsd: string }
  ): Promise<ListingDocument> {
    const now = new Date();
    const listing: ListingDocument = {
      _id: new ObjectId(),
      sellerId: user.userId,
      title: input.title,
      description: input.description,
      priceUsd: Decimal128.fromString(input.priceUsd),
      currency: "RUSD",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now
    };
    await this.database.transaction(async (session) => {
      await this.database.collections.listings.insertOne(listing, { session });
      await addAuditLog(this.database.collections, session, `user:${user.userId.toHexString()}`, "LISTING", listing._id, "LISTING_CREATED", {
        title: listing.title,
        priceUsd: input.priceUsd,
        currency: listing.currency
      });
    });
    return listing;
  }

  public async get(listingId: ObjectId): Promise<{ listing: ListingDocument; seller: UserDocument }> {
    const [listing] = await this.database.collections.listings.aggregate<{ listing: ListingDocument; seller: UserDocument }>([
      { $match: { _id: listingId, status: "ACTIVE" } },
      { $lookup: { from: "users", localField: "sellerId", foreignField: "_id", as: "seller" } },
      { $unwind: "$seller" },
      { $project: { _id: 0, listing: "$$ROOT", seller: 1 } },
      { $project: { "listing.seller": 0 } }
    ]).toArray();
    if (!listing) {
      throw notFound("Listing");
    }
    return listing;
  }

  public async list(limit: number, encodedCursor?: string): Promise<{ items: Array<{ listing: ListingDocument; seller: UserDocument }>; nextCursor: string | null }> {
    const page = await this.page({ status: "ACTIVE" }, limit, encodedCursor);
    const sellerIds = [...new Map(page.listings.map((item) => [item.sellerId.toHexString(), item.sellerId])).values()];
    const sellers = await this.database.collections.users.find({ _id: { $in: sellerIds } }, {
      projection: { telegramId: 0, ckbAddress: 0 }
    }).toArray();
    const sellerMap = new Map(sellers.map((seller) => [seller._id.toHexString(), seller]));
    const items = page.listings.flatMap((listing) => {
      const seller = sellerMap.get(listing.sellerId.toHexString());
      return seller ? [{ listing, seller }] : [];
    });
    return { items, nextCursor: page.nextCursor };
  }

  /**
   * Owners must be able to see their draft-quality surfaces: hidden listings and
   * the ones that no longer appear in the public feed.
   */
  public async listForSeller(userId: ObjectId, limit: number, encodedCursor?: string): Promise<{ items: ListingDocument[]; nextCursor: string | null }> {
    const page = await this.page({ sellerId: userId }, limit, encodedCursor);
    return { items: page.listings, nextCursor: page.nextCursor };
  }

  public async update(
    user: AuthenticatedUser,
    listingId: ObjectId,
    patch: { title?: string | undefined; description?: string | undefined; priceUsd?: string | undefined; status?: "ACTIVE" | "HIDDEN" | undefined }
  ): Promise<ListingDocument> {
    const changes: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.title !== undefined) changes["title"] = patch.title;
    if (patch.description !== undefined) changes["description"] = patch.description;
    if (patch.priceUsd !== undefined) changes["priceUsd"] = Decimal128.fromString(patch.priceUsd);
    if (patch.status !== undefined) changes["status"] = patch.status;
    return this.database.transaction(async (session) => {
      const listing = await this.database.collections.listings.findOneAndUpdate(
        { _id: listingId, sellerId: user.userId },
        { $set: changes },
        { session, returnDocument: "after" }
      );
      if (!listing) {
        const exists = await this.database.collections.listings.findOne({ _id: listingId }, { session, projection: { sellerId: 1 } });
        if (!exists) {
          throw notFound("Listing");
        }
        throw forbidden("Only the seller can change this listing.");
      }
      await addAuditLog(this.database.collections, session, `user:${user.userId.toHexString()}`, "LISTING", listingId, "LISTING_UPDATED", {
        fields: Object.keys(patch).filter((key) => key !== "status").join(",") || null,
        status: listing.status
      });
      return listing;
    });
  }

  public async setStatus(user: AuthenticatedUser, listingId: ObjectId, status: "ACTIVE" | "HIDDEN"): Promise<ListingDocument> {
    return this.update(user, listingId, { status });
  }

  /**
   * The share target is the Mini App, not the JSON resolver. Opening raw JSON is
   * useless to a buyer who taps a shared listing link.
   */
  public shareUrl(listingId: ObjectId): string {
    const id = listingId.toHexString();
    if (this.config.telegramBotUsername) {
      return "https://t.me/" + this.config.telegramBotUsername + "?startapp=" + encodeURIComponent("listing_" + id);
    }
    return this.config.publicAppUrl.replace(/\/+$/, "") + "/?startapp=" + encodeURIComponent("listing_" + id);
  }

  private async page(
    filter: Record<string, unknown>,
    limit: number,
    encodedCursor?: string
  ): Promise<{ listings: ListingDocument[]; nextCursor: string | null }> {
    const query: Record<string, unknown> = { ...filter };
    if (encodedCursor) {
      const cursorValue = decodeCursor(encodedCursor);
      query.$or = [
        { createdAt: { $lt: new Date(cursorValue.createdAt) } },
        { createdAt: new Date(cursorValue.createdAt), _id: { $lt: new ObjectId(cursorValue.id) } }
      ];
    }
    const listings = await this.database.collections.listings.find(query)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();
    const hasNext = listings.length > limit;
    const items = listings.slice(0, limit);
    const last = items.at(-1);
    return {
      listings: items,
      nextCursor: hasNext && last ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last._id.toHexString() }) : null
    };
  }
}

const encodeCursor = (cursor: ListingCursor): string => Buffer.from(JSON.stringify(cursor)).toString("base64url");

const decodeCursor = (value: string): ListingCursor => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new Error("Listing cursor is invalid.");
  }
  const cursor = parsed as Partial<ListingCursor>;
  if (typeof cursor.createdAt !== "string" || Number.isNaN(Date.parse(cursor.createdAt)) ||
      typeof cursor.id !== "string" || !/^[0-9a-f]{24}$/.test(cursor.id)) {
    throw new Error("Listing cursor is invalid.");
  }
  return { createdAt: cursor.createdAt, id: cursor.id };
};
