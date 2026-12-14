import { z } from "zod";

const walletSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  type: z.enum(["telegram", "ckb"]),
  label: z.string().max(64).nullable().optional(),
  address: z.string().min(1).max(128),
  isDefault: z.boolean().optional()
}).strict();

export const telegramAuthSchema = z.object({ initData: z.string().min(1).max(16384) }).strict();

export const refreshSchema = z.object({}).strict();

export const profileSchema = z.object({
  vouchName: z.string().regex(/^[a-z0-9_]{3,24}$/).optional(),
  fiberPubkey: z.string().regex(/^0x(?:02|03)[0-9a-fA-F]{64}$/).nullable().optional(),
  ckbAddress: z.string().min(20).max(128).nullable().optional(),
  wallets: z.array(walletSchema).optional()
}).strict().refine((value) => Object.keys(value).length > 0, "At least one profile field is required.");