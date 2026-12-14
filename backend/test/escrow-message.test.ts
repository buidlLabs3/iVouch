import { describe, expect, it } from "vitest";
import {
  refundMessage,
  refundMessageDigest,
  releaseMessage,
  releaseMessageDigest
} from "../src/security/escrow-message.js";

const DEAL_ID = "000102030405060708090a0b";
const LOCK_ARGS =
  "0x0100" +
  "11".repeat(20) +
  "22".repeat(20) +
  "33".repeat(20) +
  "e803000000000000" +
  DEAL_ID +
  "0000";
const AMOUNT_DATA = "0x00e40b54020000000000000000000000";
const TYPE_HASH = "0x" + "aa".repeat(32);
const ARGS_HASH = "822943239144b4bb0413e0d56d59283c416e5622d880c2f137fb18003c950d95";
const DATA_HASH = "59e2d6164388da2baf9cd6137361aa3eff1942133aa11b9d44cd6ea597ea4112";

// These vectors are also asserted by contracts/tests/contract.rs. If either side
// changes the message layout, both suites fail.
const GOLDEN_SELLER_DIGEST = "ae3d18e75816850444f3e9d9824e0202d1df9c064c56c6c7afce625aeaf92939";
const GOLDEN_PLATFORM_DIGEST = "b83748b0874443077566c77976d9ad47c3628733c0d3f8b85802dae428928097";
const GOLDEN_REFUND_DIGEST = "6d68b0ff1b75b7d285133da6901a0f4854d11bc5c6a9f7d578514711b0391a2b";

describe("escrow release message", () => {
  it("builds the exact seller-mode message", () => {
    expect(releaseMessage({
      mode: "seller",
      dealId: DEAL_ID,
      lockArgs: LOCK_ARGS,
      amountDataHex: AMOUNT_DATA,
      typeHash: TYPE_HASH
    })).toBe(
      "VouchEscrow:v2:release_seller:" + DEAL_ID + ":" + ARGS_HASH + ":" + DATA_HASH + ":" +
      "aa".repeat(32) + ":ckb-testnet"
    );
  });

  it("matches the contract digest vectors", () => {
    expect(releaseMessageDigest({
      mode: "seller",
      dealId: DEAL_ID,
      lockArgs: LOCK_ARGS,
      amountDataHex: AMOUNT_DATA,
      typeHash: TYPE_HASH
    })).toBe("0x" + GOLDEN_SELLER_DIGEST);
    expect(releaseMessageDigest({
      mode: "platform",
      dealId: DEAL_ID,
      lockArgs: LOCK_ARGS,
      amountDataHex: AMOUNT_DATA,
      typeHash: TYPE_HASH
    })).toBe("0x" + GOLDEN_PLATFORM_DIGEST);
  });

  it("separates the release modes so one cannot authorize the other", () => {
    expect(GOLDEN_SELLER_DIGEST).not.toBe(GOLDEN_PLATFORM_DIGEST);
  });

  it("rejects a deal id that is not a lowercase ObjectId", () => {
    expect(() => releaseMessage({
      mode: "seller",
      dealId: "not-an-id",
      lockArgs: LOCK_ARGS,
      amountDataHex: AMOUNT_DATA,
      typeHash: TYPE_HASH
    })).toThrow();
  });
});

describe("escrow refund message", () => {
  it("builds the exact refund message", () => {
    expect(refundMessage({ dealId: DEAL_ID, lockArgs: LOCK_ARGS })).toBe(
      "VouchEscrow:v2:refund:" + DEAL_ID + ":" + ARGS_HASH + ":ckb-testnet"
    );
  });

  it("matches the contract digest vector", () => {
    expect(refundMessageDigest({ dealId: DEAL_ID, lockArgs: LOCK_ARGS })).toBe("0x" + GOLDEN_REFUND_DIGEST);
  });

  it("is distinct from every release digest", () => {
    expect(GOLDEN_REFUND_DIGEST).not.toBe(GOLDEN_SELLER_DIGEST);
    expect(GOLDEN_REFUND_DIGEST).not.toBe(GOLDEN_PLATFORM_DIGEST);
  });
});
