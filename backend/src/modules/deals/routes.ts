import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { toObjectId } from "../../database.js";
import { badRequest } from "../../errors.js";
import { requireUser } from "../auth/routes.js";
import {
  createDealParamsSchema,
  dealListQuerySchema,
  dealParamsSchema,
  disputeSchema,
  idempotencySchema,
  invoiceSchema,
  messageListQuerySchema,
  messageSchema,
  releaseChallengeQuerySchema,
  releaseSchema,
  resolveDisputeSchema
} from "./schemas.js";
import type { DealService } from "./service.js";
import { lockArgsFromEscrow } from "../../security/signature.js";
import type { ReceiptService } from "../receipts/service.js";
import type { DealDocument, UserDocument } from "../../models.js";

export const registerDealRoutes = (app: FastifyInstance, service: DealService, receipts: ReceiptService): void => {
  app.post("/api/listings/:listingId/deals", { preHandler: requireUser }, async (request, reply) => {
    const params = createDealParamsSchema.parse(request.params);
    const idempotencyKey = readIdempotencyKey(request.headers["idempotency-key"]);
    const listingId = toObjectId(params.listingId);
    if (!listingId) throw badRequest("invalid_id", "Listing id is invalid.");
    const deal = await service.create(request.vouchUser!, listingId, idempotencyKey);
    return reply.code(201).send(serializeDeal(deal));
  });

  app.get("/api/deals", { preHandler: requireUser }, async (request) => {
    const query = dealListQuerySchema.parse(request.query);
    const result = await service.list(request.vouchUser!, query.limit, query.state, query.cursor);
    return {
      items: result.items.map((view) => ({ ...serializeDeal(view.deal), listing: {
        id: view.listing._id.toHexString(), title: view.listing.title, description: view.listing.description,
        priceUsd: view.listing.priceUsd.toString(), currency: view.listing.currency
      }, buyer: publicUser(view.buyer), seller: publicUser(view.seller) })),
      nextCursor: result.nextCursor
    };
  });

  app.get("/api/deals/:dealId", { preHandler: requireUser }, async (request) => {
    const params = dealParamsSchema.parse(request.params);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    const view = await service.get(request.vouchUser!, dealId);
    return {
      ...serializeDeal(view.deal),
      listing: { id: view.listing._id.toHexString(), title: view.listing.title, description: view.listing.description,
        priceUsd: view.listing.priceUsd.toString(), currency: view.listing.currency },
      buyer: publicUser(view.buyer),
      seller: publicUser(view.seller),
      dispute: view.dispute?.reason ? view.dispute : null
    };
  });

  app.get("/api/deals/:dealId/receipt", { preHandler: requireUser }, async (request) => {
    const params = dealParamsSchema.parse(request.params);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    const receipt = await receipts.getForDeal(request.vouchUser!, dealId);
    return { id: receipt._id.toHexString(), dealId: receipt.dealId.toHexString(), payload: receipt.payload, htmlPath: receipt.htmlPath };
  });

  app.post("/api/deals/:dealId/payments", { preHandler: requireUser }, async (request) => {
    const params = dealParamsSchema.parse(request.params);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    const key = readIdempotencyKey(request.headers["idempotency-key"]);
    return service.startFunding(request.vouchUser!, dealId, key);
  });

  app.post("/api/deals/:dealId/check-funding", { preHandler: requireUser }, async (request, reply) => {
    const params = dealParamsSchema.parse(request.params);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    const result = await service.checkFunding(request.vouchUser!, dealId);
    return reply.code(200).send(result);
  });

  app.get("/api/deals/:dealId/messages", { preHandler: requireUser }, async (request) => {
    const params = dealParamsSchema.parse(request.params);
    const query = messageListQuerySchema.parse(request.query);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    const result = await service.messages(request.vouchUser!, dealId, query.limit, query.cursor);
    return { items: result.items, nextCursor: result.nextCursor };
  });

  app.post("/api/deals/:dealId/messages", { preHandler: requireUser }, async (request, reply) => {
    const params = dealParamsSchema.parse(request.params);
    const body = messageSchema.parse(request.body);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    const message = await service.sendMessage(request.vouchUser!, dealId, body.body);
    return reply.code(201).send({
      id: message._id.toHexString(), dealId: dealId.toHexString(), senderId: message.senderId?.toHexString() ?? null,
      body: message.body, kind: message.kind, createdAt: message.createdAt
    });
  });

  app.post("/api/deals/:dealId/payout-invoice", { preHandler: requireUser }, async (request, reply) => {
    const params = dealParamsSchema.parse(request.params);
    const body = invoiceSchema.parse(request.body);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    await service.submitSellerInvoice(request.vouchUser!, dealId, body.invoice);
    return reply.code(204).send();
  });

  app.post("/api/deals/:dealId/retry-payout", { preHandler: requireUser }, async (request, reply) => {
    const params = dealParamsSchema.parse(request.params);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    await service.retryPayout(request.vouchUser!, dealId);
    return reply.code(202).send({ dealId: dealId.toHexString(), status: "retry_enqueued" });
  });

  app.get("/api/fiber/payments", { preHandler: requireUser }, async () => {
    return { items: await service.listFiberPayments() };
  });

  app.post("/api/deals/:dealId/release", { preHandler: requireUser }, async (request, reply) => {
    const params = dealParamsSchema.parse(request.params);
    const body = releaseSchema.parse(request.body);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    const key = readIdempotencyKey(request.headers["idempotency-key"]);
    const coSigner = body.platformSignature ? "platform" : null;
    const txHash = await service.submitRelease(request.vouchUser!, dealId, key, body.buyerSignature,
      body.platformSignature ?? null, coSigner);
    return reply.code(202).send({
      dealId: dealId.toHexString(), state: "FUNDED", releaseTxHash: txHash,
      releaseDestination: "PLATFORM", confirmationPending: true
    });
  });

  app.post("/api/deals/:dealId/approve-release", { preHandler: requireUser }, async (request, reply) => {
    const params = dealParamsSchema.parse(request.params);
    const body = z.object({ signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/) }).parse(request.body);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    await service.approveRelease(request.vouchUser!, dealId, body.signature);
    return reply.code(204).send();
  });

  app.get("/api/deals/:dealId/release-challenge", { preHandler: requireUser }, async (request) => {
    const params = dealParamsSchema.parse(request.params);
    const query = releaseChallengeQuerySchema.parse(request.query ?? {});
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    return {
      message: await service.releaseChallenge(request.vouchUser!, dealId, query.mode),
      mode: query.mode,
      signingMethod: "CKB personal message (CCC signMessageRaw)",
      requiredSignatures: query.mode === "seller" ? ["buyer", "seller"] : ["buyer", "platform"]
    };
  });

  app.get("/api/deals/:dealId/refund-challenge", { preHandler: requireUser }, async (request) => {
    const params = dealParamsSchema.parse(request.params);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    return {
      message: await service.refundChallenge(request.vouchUser!, dealId),
      signingMethod: "CKB personal message (CCC signMessageRaw)",
      requiredSignatures: ["platform"]
    };
  });

  app.post("/api/deals/:dealId/disputes", { preHandler: requireUser }, async (request, reply) => {
    const params = dealParamsSchema.parse(request.params);
    const body = disputeSchema.parse(request.body);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    const key = readIdempotencyKey(request.headers["idempotency-key"]);
    const dispute = await service.openDispute(request.vouchUser!, dealId, key, body.reason);
    return reply.code(201).send({
      id: dispute._id.toHexString(), dealId: dealId.toHexString(), reason: dispute.reason,
      resolution: dispute.resolution, createdAt: dispute.createdAt
    });
  });

  app.post("/api/deals/:dealId/disputes/resolve", { preHandler: requireUser }, async (request, reply) => {
    const params = dealParamsSchema.parse(request.params);
    const body = resolveDisputeSchema.parse(request.body);
    const dealId = toObjectId(params.dealId);
    if (!dealId) throw badRequest("invalid_id", "Deal id is invalid.");
    const txHash = await service.resolveDispute(request.vouchUser!, dealId, body.resolution, {
      buyerSignature: body.buyerSignature,
      coSignerSignature: body.platformSignature ?? null,
      coSigner: body.platformSignature ? "platform" : undefined,
      platformSignature: body.platformSignature
    });
    return reply.code(202).send({ dealId: dealId.toHexString(), resolution: body.resolution, transactionHash: txHash });
  });
};

const readIdempotencyKey = (value: string | string[] | undefined): string => {
  if (typeof value !== "string") {
    throw badRequest("idempotency_key_required", "Send a unique Idempotency-Key header.");
  }
  return idempotencySchema.parse(value);
};

const serializeDeal = (deal: DealDocument): Record<string, unknown> => ({
  id: deal._id.toHexString(), listingId: deal.listingId.toHexString(), buyerId: deal.buyerId.toHexString(),
  sellerId: deal.sellerId.toHexString(), state: deal.state, escrowAddress: deal.escrowAddress,
  escrowMinimumCapacityShannons: deal.escrowMinimumCapacityShannons, escrowTimeoutBlock: deal.escrowTimeoutBlock,
  amountUsd: deal.amountUsd.toString(), currency: "CKB", timeoutAt: deal.timeoutAt,
  fundedAt: deal.fundedAt, releasedAt: deal.releasedAt, refundedAt: deal.refundedAt,
  fundingTxHash: deal.fundingTxHash, fundingOutputIndex: deal.fundingOutputIndex, releaseTxHash: deal.releaseTxHash,
  releaseDestination: deal.releaseDestination, refundTxHash: deal.refundTxHash, payoutPaymentHash: deal.payoutPaymentHash,
  payoutConfirmedAt: deal.payoutConfirmedAt, payoutAttempts: deal.payoutAttempts ?? 0,
  invoiceSubmitted: deal.payoutInvoice !== null,
  sellerSignatureOnFile: Boolean(deal.sellerReleaseSignature),
  buyerLockHash: lockArgsFromEscrow(deal.escrowLockArgs, 2),
  sellerLockHash: lockArgsFromEscrow(deal.escrowLockArgs, 22),
  createdAt: deal.createdAt, updatedAt: deal.updatedAt
});

const publicUser = (user: Pick<UserDocument, "_id" | "vouchName" | "firstName">): Record<string, unknown> => ({
  id: user._id.toHexString(), vouchName: user.vouchName, firstName: user.firstName
});
