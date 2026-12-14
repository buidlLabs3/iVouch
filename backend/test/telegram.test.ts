import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateTelegramInitData } from "../src/security/telegram.js";

const signedInitData = (token: string, authDate: number): string => {
  const fields = new URLSearchParams({
    auth_date: String(authDate),
    query_id: "AAH000000000",
    signature: "not-removed-from-hmac-fields",
    user: JSON.stringify({ id: 84001, first_name: "Rae", username: "rae_test" })
  });
  const checkString = [...fields.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  fields.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return fields.toString();
};

describe("Telegram Mini App authentication", () => {
  it("validates the official HMAC data string and maps the Telegram user", () => {
    const token = "123456789:fixture-bot-token";
    const authDate = 1_800_000_000;
    expect(validateTelegramInitData(signedInitData(token, authDate), token, authDate)).toEqual({
      telegramId: "84001",
      firstName: "Rae",
      lastName: null,
      username: "rae_test",
      photoUrl: null,
      authDate
    });
  });

  it("rejects a stale signed payload and altered fields", () => {
    const token = "123456789:fixture-bot-token";
    const now = 1_800_100_000;
    expect(() => validateTelegramInitData(signedInitData(token, now - 86401), token, now)).toThrow();
    const altered = signedInitData(token, now).replace("Rae", "Eve");
    expect(() => validateTelegramInitData(altered, token, now)).toThrow();
  });
});
