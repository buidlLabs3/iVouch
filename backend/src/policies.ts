export const PAYOUT_MAX_ATTEMPTS = 5;

/**
 * The escrow contract enforces the refund with the input `since` field, so the
 * backend must not submit a refund before the timeout block is reached.
 */
export const isRefundEligible = (currentBlock: bigint, timeoutBlock: string | bigint): boolean => {
  const timeout = typeof timeoutBlock === "bigint" ? timeoutBlock : BigInt(timeoutBlock);
  return currentBlock >= timeout;
};

/**
 * Counts a failed Fiber payout and reports whether the automatic retry budget
 * is exhausted. A payout that exhausts its budget becomes a dead letter for an
 * operator; the worker must stop retrying so it cannot loop forever.
 */
export const nextPayoutAttempt = (attempts: number | undefined): { attempt: number; exhausted: boolean } => {
  const attempt = Math.max(0, attempts ?? 0) + 1;
  return { attempt, exhausted: attempt >= PAYOUT_MAX_ATTEMPTS };
};
