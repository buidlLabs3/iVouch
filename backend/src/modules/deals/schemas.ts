import { z } from "zod";

export const dealParamsSchema = z.object({ dealId: z.string().regex(/^[0-9a-f]{24}$/) });
export const createDealParamsSchema = z.object({ listingId: z.string().regex(/^[0-9a-f]{24}$/) });
export const idempotencySchema = z.string().min(8).max(128).regex(/^[A-Za-z0-9._:-]+$/);
export const emptyBodySchema = z.object({}).strict();
export const messageSchema = z.object({ body: z.string().trim().min(1).max(4000) }).strict();
export const disputeSchema = z.object({ reason: z.string().trim().min(10).max(2000) }).strict();
export const invoiceSchema = z.object({ invoice: z.string().min(20).max(8192) }).strict();
export const releaseSchema = z.object({
  buyerSignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
  sellerSignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/).optional(),
  platformSignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/).optional()
}).strict().refine((value) => Boolean(value.sellerSignature) !== Boolean(value.platformSignature), "Provide exactly one seller or platform co-signature.");
export const resolveDisputeSchema = z.object({
  resolution: z.enum(["RELEASE", "REFUND"]),
  buyerSignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/).optional(),
  sellerSignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/).optional(),
  platformSignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/).optional()
}).strict()
  .refine((value) => value.resolution !== "RELEASE" ||
    (Boolean(value.buyerSignature) && Boolean(value.sellerSignature) !== Boolean(value.platformSignature)),
  "Release resolution requires a buyer signature and exactly one co-signature.")
  .refine((value) => value.resolution !== "REFUND" || Boolean(value.platformSignature),
    "Refund resolution requires the platform arbiter signature.");
export const releaseChallengeQuerySchema = z.object({
  mode: z.enum(["seller", "platform"]).default("seller")
}).strict();
export const dealListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(512).optional(),
  state: z.enum(["DRAFT", "AWAITING_FUND", "FUNDED", "RELEASED", "REFUNDED", "DISPUTED"]).optional()
}).strict();
export const messageListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(512).optional()
}).strict();
