import { createHmac, timingSafeEqual } from "node:crypto";

export interface ReceiptLink {
  token: string;
  expiresAt: Date;
}

const signature = (receiptId: string, expiresAtSeconds: number, secret: Uint8Array): Buffer =>
  createHmac("sha256", secret)
    .update("vouch-receipt-link:v1:" + receiptId + ":" + expiresAtSeconds)
    .digest();

/**
 * Receipt HTML is served to a browser tab, which cannot send the Mini App
 * headers. A short-lived HMAC token scoped to one receipt keeps the page
 * unguessable without making receipts public.
 */
export const signReceiptLink = (receiptId: string, secret: Uint8Array, ttlSeconds = 900): ReceiptLink => {
  const expiresAtSeconds = Math.floor(Date.now() / 1000) + ttlSeconds;
  const token = expiresAtSeconds + "." + signature(receiptId, expiresAtSeconds, secret).toString("base64url");
  return { token, expiresAt: new Date(expiresAtSeconds * 1000) };
};

export const verifyReceiptToken = (receiptId: string, token: string, secret: Uint8Array): boolean => {
  const separator = token.indexOf(".");
  if (separator <= 0) return false;
  const expiresText = token.slice(0, separator);
  const provided = token.slice(separator + 1);
  if (!/^\d+$/.test(expiresText) || !/^[A-Za-z0-9_-]+$/.test(provided)) return false;
  const expiresAtSeconds = Number(expiresText);
  if (!Number.isSafeInteger(expiresAtSeconds) || expiresAtSeconds * 1000 <= Date.now()) return false;
  const expected = signature(receiptId, expiresAtSeconds, secret);
  let decoded: Buffer;
  try {
    decoded = Buffer.from(provided, "base64url");
  } catch {
    return false;
  }
  if (decoded.length !== expected.length) return false;
  return timingSafeEqual(decoded, expected);
};
