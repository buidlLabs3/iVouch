import { config } from "../src/config.js";

const mode = process.argv[2] ?? "set";
if (!["set", "delete", "info"].includes(mode)) {
  throw new Error("Usage: npm run telegram:webhook [set|delete|info]");
}
if (mode === "set" && (config.telegramBotToken === "123456789:local-vouch-test-bot-token" || config.telegramWebhookPathSecret === "local-vouch-webhook-path")) {
  throw new Error("Set a real TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_PATH_SECRET before registering the webhook.");
}

const endpoint = "https://api.telegram.org/bot" + config.telegramBotToken + "/";
const method = mode === "set" ? "setWebhook" : mode === "delete" ? "deleteWebhook" : "getWebhookInfo";
const body = mode === "set"
  ? {
      url: config.publicAppUrl.replace(/\/+$/, "") + "/telegram/webhook/" + config.telegramWebhookPathSecret,
      secret_token: config.telegramWebhookToken,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false
    }
  : mode === "delete"
    ? { drop_pending_updates: false }
    : undefined;

const response = await fetch(endpoint + method, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body ?? {}),
  signal: AbortSignal.timeout(15000)
});
const payload = await response.json() as { ok?: boolean; description?: string; result?: unknown };
if (!response.ok || payload.ok !== true) {
  throw new Error("Telegram " + method + " failed: " + (payload.description ?? "HTTP " + response.status));
}
process.stdout.write(JSON.stringify({ method, result: payload.result ?? null }, null, 2) + "\n");

if (mode === "set") {
  process.stdout.write("Webhook registered at " + config.publicAppUrl.replace(/\/+$/, "") + "/telegram/webhook/<secret>\n");
  process.stdout.write("Set TELEGRAM_WEBHOOK_ENABLED=true and restart the API so it accepts updates.\n");
}
