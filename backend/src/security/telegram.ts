import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { unauthorized } from "../errors.js";

const telegramUserSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().regex(/^[0-9]+$/)]),
  first_name: z.string().min(1).max(128),
  last_name: z.string().max(128).optional(),
  username: z.string().max(64).optional(),
  photo_url: z.string().max(512).optional()
}).passthrough();

export interface TelegramIdentity {
  telegramId: string;
  firstName: string;
  lastName: string | null;
  username: string | null;
  photoUrl: string | null;
  authDate: number;
}

export const validateTelegramInitData = (
  initData: string,
  botToken: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): TelegramIdentity => {
  const params = new URLSearchParams(initData);
  const providedHash = params.get("hash");
  if (!providedHash || !/^[0-9a-f]{64}$/i.test(providedHash)) {
    throw unauthorized("Telegram initData has no valid hash.");
  }

  const fields = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secretKey).update(fields).digest();
  const supplied = Buffer.from(providedHash, "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw unauthorized("Telegram initData signature is invalid.");
  }

  const authDate = Number(params.get("auth_date"));
  if (!Number.isSafeInteger(authDate) || authDate <= 0 || authDate > nowSeconds + 60 || nowSeconds - authDate > 86400) {
    throw unauthorized("Telegram initData is expired or has an invalid auth date.");
  }

  const parsedUser = telegramUserSchema.safeParse(JSON.parse(params.get("user") ?? "null") as unknown);
  if (!parsedUser.success) {
    throw unauthorized("Telegram initData does not contain a valid user.");
  }
  const user = parsedUser.data;
  return {
    telegramId: String(user.id),
    firstName: user.first_name,
    lastName: user.last_name ?? null,
    username: user.username ?? null,
    photoUrl: user.photo_url ?? null,
    authDate
  };
};
