import { describe, expect, it, vi, afterEach } from "vitest";
import { signReceiptLink, verifyReceiptToken } from "../src/security/receipt-links.js";

const secret = new TextEncoder().encode("test-secret-value-that-is-long-enough-for-hmac");
const receiptId = "507f1f77bcf86cd799439011";

afterEach(() => {
  vi.useRealTimers();
});

describe("receipt links", () => {
  it("verifies a freshly signed token for the same receipt", () => {
    const { token } = signReceiptLink(receiptId, secret, 900);
    expect(verifyReceiptToken(receiptId, token, secret)).toBe(true);
  });

  it("rejects a token used for a different receipt", () => {
    const { token } = signReceiptLink(receiptId, secret, 900);
    expect(verifyReceiptToken("507f1f77bcf86cd799439012", token, secret)).toBe(false);
  });

  it("rejects a token signed with another secret", () => {
    const { token } = signReceiptLink(receiptId, secret, 900);
    expect(verifyReceiptToken(receiptId, token, new TextEncoder().encode("another-secret"))).toBe(false);
  });

  it("rejects tampered expiries and signatures", () => {
    const { token } = signReceiptLink(receiptId, secret, 900);
    const [expiry, signature] = token.split(".");
    expect(verifyReceiptToken(receiptId, Number(expiry) + 60 + "." + signature, secret)).toBe(false);
    expect(verifyReceiptToken(receiptId, expiry + ".x" + signature, secret)).toBe(false);
    expect(verifyReceiptToken(receiptId, "not-a-token", secret)).toBe(false);
  });

  it("expires after the configured lifetime", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { token } = signReceiptLink(receiptId, secret, 60);
    vi.setSystemTime(new Date("2026-01-01T00:01:01Z"));
    expect(verifyReceiptToken(receiptId, token, secret)).toBe(false);
  });
});
