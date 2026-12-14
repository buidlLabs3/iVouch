import { ccc } from "@ckb-ccc/core";

export type ReleaseMode = "seller" | "platform";

/** Matches the contract's `NETWORK` constant; escrow signatures are network-scoped. */
export const ESCROW_NETWORK = "ckb-testnet";
export const ESCROW_MESSAGE_VERSION = "v2";

export interface ReleaseMessageInput {
  mode: ReleaseMode;
  dealId: string;
  lockArgs: string;
  amountDataHex: string;
  typeHash: string;
}

export interface RefundMessageInput {
  dealId: string;
  lockArgs: string;
}

const withoutPrefix = (value: string): string =>
  value.startsWith("0x") || value.startsWith("0X") ? value.slice(2) : value;

const hashHex = (data: string): string => withoutPrefix(ccc.hashCkb(data));

const assertDealId = (dealId: string): string => {
  if (!/^[0-9a-f]{24}$/.test(dealId)) {
    throw new Error("Deal id must be a lowercase MongoDB ObjectId.");
  }
  return dealId;
};

/**
 * The lock arguments are committed by digest so a signature can never be
 * replayed onto a different escrow with the same deal id.
 */
export const escrowArgsHash = (lockArgs: string): string => hashHex(lockArgs);

export const releaseMessage = (input: ReleaseMessageInput): string =>
  [
    "VouchEscrow",
    ESCROW_MESSAGE_VERSION,
    "release_" + input.mode,
    assertDealId(input.dealId),
    escrowArgsHash(input.lockArgs),
    hashHex(input.amountDataHex),
    withoutPrefix(input.typeHash).toLowerCase(),
    ESCROW_NETWORK
  ].join(":");

export const refundMessage = (input: RefundMessageInput): string =>
  [
    "VouchEscrow",
    ESCROW_MESSAGE_VERSION,
    "refund",
    assertDealId(input.dealId),
    escrowArgsHash(input.lockArgs),
    ESCROW_NETWORK
  ].join(":");

export const scriptHash = (script: {
  code_hash: string;
  hash_type: "data" | "type" | "data1" | "data2";
  args: string;
}): string => ccc.Script.from({
  codeHash: script.code_hash,
  hashType: script.hash_type,
  args: script.args
}).hash();

export const releaseMessageDigest = (input: ReleaseMessageInput): string =>
  ccc.messageHashCkbSecp256k1(releaseMessage(input));

export const refundMessageDigest = (input: RefundMessageInput): string =>
  ccc.messageHashCkbSecp256k1(refundMessage(input));
