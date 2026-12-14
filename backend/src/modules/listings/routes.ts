import type { FastifyInstance } from "fastify";
import type { ListingService } from "./service.js";
import { createListingSchema, listingParamsSchema, listingQuerySchema, updateListingSchema } from "./schemas.js";
import { requireUser } from "../auth/routes.js";
import { toObjectId } from "../../database.js";
import { badRequest, notFound } from "../../errors.js";

export const registerListingRoutes = (app: FastifyInstance, service: ListingService): void => {
  app.get("/api/listings", async (request) => {
    const query = listingQuerySchema.parse(request.query);
    const result = await service.list(query.limit, query.cursor);
    return {
      items: result.items.map(({ listing, seller }) => ({
        id: listing._id.toHexString(),
        title: listing.title,
        description: listing.description,
        priceUsd: listing.priceUsd.toString(),
        currency: listing.currency,
        seller: { id: seller._id.toHexString(), vouchName: seller.vouchName, firstName: seller.firstName },
        shareUrl: service.shareUrl(listing._id),
        createdAt: listing.createdAt
      })),
      nextCursor: result.nextCursor
    };
  });

  app.get("/api/me/listings", { preHandler: requireUser }, async (request) => {
    const query = listingQuerySchema.parse(request.query);
    const result = await service.listForSeller(request.vouchUser!.userId, query.limit, query.cursor);
    return {
      items: result.items.map((listing) => ({
        id: listing._id.toHexString(),
        title: listing.title,
        description: listing.description,
        priceUsd: listing.priceUsd.toString(),
        currency: listing.currency,
        status: listing.status,
        shareUrl: service.shareUrl(listing._id),
        createdAt: listing.createdAt,
        updatedAt: listing.updatedAt
      })),
      nextCursor: result.nextCursor
    };
  });

  app.post("/api/listings", { preHandler: requireUser }, async (request, reply) => {
    const input = createListingSchema.parse(request.body);
    const listing = await service.create(request.vouchUser!, input);
    return reply.code(201).send({
      id: listing._id.toHexString(),
      title: listing.title,
      description: listing.description,
      priceUsd: listing.priceUsd.toString(),
      currency: listing.currency,
      shareUrl: service.shareUrl(listing._id),
      createdAt: listing.createdAt
    });
  });

  app.get("/api/listings/:listingId", async (request) => {
    const params = listingParamsSchema.parse(request.params);
    const id = toObjectId(params.listingId);
    if (!id) {
      throw notFound("Listing");
    }
    const { listing, seller } = await service.get(id);
    return {
      id: listing._id.toHexString(),
      title: listing.title,
      description: listing.description,
      priceUsd: listing.priceUsd.toString(),
      currency: listing.currency,
      seller: { id: seller._id.toHexString(), vouchName: seller.vouchName, firstName: seller.firstName },
      shareUrl: service.shareUrl(listing._id),
      createdAt: listing.createdAt
    };
  });

  app.get("/l/:listingId", async (request, reply) => {
    const params = listingParamsSchema.parse(request.params);
    const id = toObjectId(params.listingId);
    if (!id) {
      return reply.code(404).send({ error: "not_found", message: "Listing was not found." });
    }
    const { listing, seller } = await service.get(id);
    return {
      type: "vouch_listing",
      id: listing._id.toHexString(),
      title: listing.title,
      description: listing.description,
      priceUsd: listing.priceUsd.toString(),
      currency: listing.currency,
      seller: { id: seller._id.toHexString(), vouchName: seller.vouchName, firstName: seller.firstName },
      shareUrl: service.shareUrl(listing._id)
    };
  });

  app.patch("/api/listings/:listingId", { preHandler: requireUser }, async (request) => {
    const params = listingParamsSchema.parse(request.params);
    const body = updateListingSchema.parse(request.body);
    const id = toObjectId(params.listingId);
    if (!id) {
      throw badRequest("invalid_id", "Listing id is invalid.");
    }
    const listing = await service.update(request.vouchUser!, id, body);
    return {
      id: listing._id.toHexString(),
      title: listing.title,
      description: listing.description,
      priceUsd: listing.priceUsd.toString(),
      currency: listing.currency,
      status: listing.status,
      shareUrl: service.shareUrl(listing._id)
    };
  });
};
