import { z } from "zod";

const priceSchema = z.string().regex(/^(0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/).refine((value) => Number(value) > 0 && Number(value) <= 1000000);

export const createListingSchema = z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(10).max(4000),
  priceUsd: priceSchema
}).strict();

export const updateListingSchema = z.object({
  title: z.string().trim().min(3).max(120).optional(),
  description: z.string().trim().min(10).max(4000).optional(),
  priceUsd: priceSchema.optional(),
  status: z.enum(["ACTIVE", "HIDDEN"]).optional()
}).strict().refine((value) => Object.keys(value).length > 0, "At least one listing field is required.");

export const listingParamsSchema = z.object({ listingId: z.string().regex(/^[0-9a-f]{24}$/) });

export const listingQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(512).optional()
}).strict();

export const listingStatusSchema = z.object({ status: z.enum(["ACTIVE", "HIDDEN"]) }).strict();
