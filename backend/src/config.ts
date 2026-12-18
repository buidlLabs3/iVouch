import "dotenv/config";
import { z } from "zod";

const rusdScriptDefault = JSON.stringify({
  code_hash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
  hash_type: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"
});

const scriptSchema = z.object({
  code_hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  hash_type: z.enum(["data", "type", "data1", "data2"]),
  args: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/)
});

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_APP_URL: z.string().url().default("http://localhost:3000"),
  WEBAPP_URL: z.string().url().default("http://localhost:3000"),
  PASSKEY_RP_ID: z.string().default(""),
  PASSKEY_ORIGINS: z.string().default(""),
  MONGODB_URI: z.string().min(1).default("mongodb://127.0.0.1:27017/vouch?replicaSet=rs0"),
  REDIS_URL: z.string().url().default("redis://127.0.0.1:6379"),
  TELEGRAM_BOT_TOKEN: z.string().min(1).default("123456789:local-vouch-test-bot-token"),
  TELEGRAM_BOT_USERNAME: z.string().regex(/^$|^[A-Za-z0-9_]{5,32}$/).default(""),
  TELEGRAM_WEBHOOK_TOKEN: z.string().min(16).default("local-vouch-webhook-token"),
  TELEGRAM_WEBHOOK_PATH_SECRET: z.string().min(12).default("local-vouch-webhook-path"),
  TELEGRAM_WEBHOOK_ENABLED: z.stringbool().default(false),
  JWT_SECRET: z.string().min(32).default("local-vouch-jwt-secret-change-before-deployment-0123456789"),
  COOKIE_SECURE: z.stringbool().default(false),
  PLATFORM_ARBITER_TELEGRAM_ID: z.string().default(""),
  FIBER_RPC_URL: z.string().url().default("https://vouch-fiber.onrender.com"),
  FIBER_PLATFORM_TCP_ADDRESS: z.string().default("/ip4/66.33.22.225/tcp/11759"),
  FIBER_PLATFORM_PUBKEY: z.string().default("02ab87cee704a0aabc9bd600398a0706a131bb66dd5db0fa003547f48726c8349e"),
  FIBER_RPC_AUTH_TOKEN: z.string().default(""),
  FIBER_LSP_URL: z.string().url().optional().or(z.literal("")).default(""),
  FIBER_LSP_AUTH_TOKEN: z.string().default(""),
  RAILWAY_API_TOKEN: z.string().default(""),
  RAILWAY_PROJECT_ID: z.string().default(""),
  RAILWAY_ENVIRONMENT: z.string().default("production"),
  FIBER_SECRET_KEY_PASSWORD: z.string().default("local-vouch-fiber-password"),
  CKB_RPC_URL: z.string().url().default("https://testnet.ckbapp.dev/"),
  CKB_NETWORK: z.literal("testnet").default("testnet"),
  RUSD_TYPE_SCRIPT: z.string().default(rusdScriptDefault),
  RUSD_DECIMALS: z.coerce.number().int().min(0).max(18).default(8),
  RUSD_CELL_DEP_TX_HASH: z.string().regex(/^0x[0-9a-fA-F]{64}$/).default("0xed7d65b9ad3d99657e37c4285d585fea8a5fcaf58165d54dacf90243f911548b"),
  RUSD_CELL_DEP_INDEX: z.string().regex(/^0x[0-9a-fA-F]+$/).default("0x0"),
  ESCROW_SCRIPT_CODE_HASH: z.string().default(""),
  ESCROW_SCRIPT_HASH_TYPE: z.enum(["data", "type", "data1", "data2"]).default("type"),
  ESCROW_CELL_DEP_TX_HASH: z.string().default(""),
  ESCROW_CELL_DEP_INDEX: z.string().regex(/^0x[0-9a-fA-F]+$/).default("0x0"),
  ESCROW_PLATFORM_LOCK_HASH: z.string().default(""),
  ESCROW_PLATFORM_PRIVATE_KEY: z.string().regex(/^$|^0x[0-9a-fA-F]{64}$/).default(""),
  DEAL_TIMEOUT_HOURS: z.coerce.number().int().min(1).max(8760).default(72),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().min(86400).max(7776000).default(2592000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10000).default(60)
});

const raw = envSchema.parse(process.env);
const rusdTypeScript = scriptSchema.parse(JSON.parse(raw.RUSD_TYPE_SCRIPT) as unknown);
const isDevelopmentSecret = raw.JWT_SECRET === "local-vouch-jwt-secret-change-before-deployment-0123456789";
const isDevelopmentBot = raw.TELEGRAM_BOT_TOKEN === "123456789:local-vouch-test-bot-token";

if (raw.CKB_NETWORK !== "testnet") {
  throw new Error("Vouch only supports CKB testnet.");
}

if (raw.NODE_ENV === "production") {
  if (isDevelopmentSecret || isDevelopmentBot || !raw.COOKIE_SECURE) {
    throw new Error("Production requires real Telegram and JWT secrets and secure cookies.");
  }
  if (!raw.ESCROW_SCRIPT_CODE_HASH || !raw.ESCROW_CELL_DEP_TX_HASH || !raw.ESCROW_PLATFORM_LOCK_HASH) {
    throw new Error("Production requires the deployed testnet escrow script and platform lock configuration.");
  }
}

export const config = {
  nodeEnv: raw.NODE_ENV,
  host: raw.HOST,
  port: raw.PORT,
  publicAppUrl: raw.PUBLIC_APP_URL,
  webappUrl: raw.WEBAPP_URL,
  passkeyRpId: raw.PASSKEY_RP_ID || new URL(raw.WEBAPP_URL).hostname,
  passkeyOrigins: (raw.PASSKEY_ORIGINS ? raw.PASSKEY_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean) : [raw.WEBAPP_URL]),
  mongoUri: raw.MONGODB_URI,
  redisUrl: raw.REDIS_URL,
  telegramBotToken: raw.TELEGRAM_BOT_TOKEN,
  telegramBotUsername: raw.TELEGRAM_BOT_USERNAME || null,
  telegramWebhookToken: raw.TELEGRAM_WEBHOOK_TOKEN,
  telegramWebhookPathSecret: raw.TELEGRAM_WEBHOOK_PATH_SECRET,
  telegramWebhookEnabled: raw.TELEGRAM_WEBHOOK_ENABLED,
  jwtSecret: new TextEncoder().encode(raw.JWT_SECRET),
  cookieSecure: raw.COOKIE_SECURE,
  platformArbiterTelegramId: raw.PLATFORM_ARBITER_TELEGRAM_ID || null,
  fiberRpcUrl: raw.FIBER_RPC_URL,
  fiberRpcAuthToken: raw.FIBER_RPC_AUTH_TOKEN || null,
  fiberPlatformTcpAddress: raw.FIBER_PLATFORM_TCP_ADDRESS,
  fiberPlatformPubkey: raw.FIBER_PLATFORM_PUBKEY || null,
  fiberLspUrl: raw.FIBER_LSP_URL || null,
  fiberLspAuthToken: raw.FIBER_LSP_AUTH_TOKEN || null,
  railwayApiToken: raw.RAILWAY_API_TOKEN || null,
  railwayProjectId: raw.RAILWAY_PROJECT_ID || null,
  railwayEnvironment: raw.RAILWAY_ENVIRONMENT || "production",
  fiberSecretKeyPassword: raw.FIBER_SECRET_KEY_PASSWORD || null,
  ckbRpcUrl: raw.CKB_RPC_URL,
  ckbNetwork: raw.CKB_NETWORK,
  rusdTypeScript,
  rusdDecimals: raw.RUSD_DECIMALS,
  rusdCellDepTxHash: raw.RUSD_CELL_DEP_TX_HASH,
  rusdCellDepIndex: raw.RUSD_CELL_DEP_INDEX,
  escrowScriptCodeHash: raw.ESCROW_SCRIPT_CODE_HASH || null,
  escrowScriptHashType: raw.ESCROW_SCRIPT_HASH_TYPE,
  escrowCellDepTxHash: raw.ESCROW_CELL_DEP_TX_HASH || null,
  escrowCellDepIndex: raw.ESCROW_CELL_DEP_INDEX,
  escrowPlatformLockHash: raw.ESCROW_PLATFORM_LOCK_HASH || null,
  escrowPlatformPrivateKey: raw.ESCROW_PLATFORM_PRIVATE_KEY || null,
  dealTimeoutHours: raw.DEAL_TIMEOUT_HOURS,
  accessTokenTtlSeconds: raw.ACCESS_TOKEN_TTL_SECONDS,
  refreshTokenTtlSeconds: raw.REFRESH_TOKEN_TTL_SECONDS,
  rateLimitMax: raw.RATE_LIMIT_MAX
} as const;

export type AppConfig = typeof config;
