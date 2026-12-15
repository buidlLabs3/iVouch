import { Decimal128 } from "mongodb";

export const decimalString = (value: Decimal128): string => value.toString();

export const ckbToShannons = (amount: string): string => usdToRusd(amount, 8);

export const usdToRusd = (amount: string, decimals: number): string => {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(amount);
  if (!match) {
    throw new Error("USD amount is not a positive decimal value.");
  }
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) {
    throw new Error(`USD amount supports at most ${decimals} decimal places.`);
  }
  const whole = BigInt(match[1] ?? "0");
  const fractionalUnits = BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
  return (whole * (10n ** BigInt(decimals)) + fractionalUnits).toString();
};

export const rusdToHex = (amount: string): string => `0x${BigInt(amount).toString(16)}`;

/** The escrow cell stores its RUSD amount as a 16-byte little-endian integer. */
export const u128ToLittleEndianHex = (value: bigint): string => {
  if (value < 0n || value >= 1n << 128n) {
    throw new Error("RUSD amount is outside the supported u128 range.");
  }
  const bytes = Buffer.alloc(16);
  let remaining = value;
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return "0x" + bytes.toString("hex");
};

export const rusdAmountDataHex = (amountUsd: string, decimals: number): string =>
  u128ToLittleEndianHex(BigInt(usdToRusd(amountUsd, decimals)));

export const usdDecimal = (value: string): Decimal128 => Decimal128.fromString(value);

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (character) => {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  };
  return entities[character] ?? character;
});
