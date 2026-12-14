import { describe, expect, it } from "vitest";
import { PAYOUT_MAX_ATTEMPTS, isRefundEligible, nextPayoutAttempt } from "../src/policies.js";

describe("isRefundEligible", () => {
  it("rejects a refund before the timeout block", () => {
    expect(isRefundEligible(999n, "1000")).toBe(false);
  });

  it("accepts a refund exactly at and after the timeout block", () => {
    expect(isRefundEligible(1000n, 1000n)).toBe(true);
    expect(isRefundEligible(1001n, "1000")).toBe(true);
  });
});

describe("nextPayoutAttempt", () => {
  it("increments from an unset counter", () => {
    expect(nextPayoutAttempt(undefined)).toEqual({ attempt: 1, exhausted: false });
  });

  it("exhausts exactly at the cap", () => {
    expect(nextPayoutAttempt(PAYOUT_MAX_ATTEMPTS - 2).exhausted).toBe(false);
    expect(nextPayoutAttempt(PAYOUT_MAX_ATTEMPTS - 1)).toEqual({ attempt: PAYOUT_MAX_ATTEMPTS, exhausted: true });
  });

  it("stays exhausted once the cap is passed, so a worker cannot loop forever", () => {
    expect(nextPayoutAttempt(PAYOUT_MAX_ATTEMPTS + 3).exhausted).toBe(true);
  });
});
