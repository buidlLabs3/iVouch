import { ccc } from "@ckb-ccc/core";

export const lockArgsFromEscrow = (escrowLockArgs: string, offsetBytes: number): string => {
  const hex = escrowLockArgs.startsWith("0x") || escrowLockArgs.startsWith("0X")
    ? escrowLockArgs.slice(2)
    : escrowLockArgs;
  const start = offsetBytes * 2;
  return "0x" + hex.slice(start, start + 40).toLowerCase();
};

export const deriveLockArgsFromSignature = (message: string, signature: string): string => {
  const digest = ccc.messageHashCkbSecp256k1(message);
  const pubkey = ccc.recoverMessageSecp256k1(digest, signature);
  return ccc.hashCkb(pubkey).slice(0, 42).toLowerCase();
};

export const signatureMatchesLockArgs = (message: string, signature: string, expectedLockArgs: string): boolean => {
  try {
    const derived = deriveLockArgsFromSignature(message, signature);
    return derived === expectedLockArgs.toLowerCase();
  } catch {
    return false;
  }
};