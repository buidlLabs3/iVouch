import Fastify, { LogController, type FastifyInstance, type RawServerDefault } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { ZodError } from "zod";
import { AppError, tooManyRequests } from "./errors.js";
import { config } from "./config.js";
import { Database } from "./database.js";
import { VouchQueues } from "./adapters/queues.js";
import { VouchWorkers } from "./adapters/workers.js";
import { CkbTestnetClient } from "./adapters/ckb-testnet.js";
import { FiberRpcClient } from "./adapters/fiber-rpc.js";
import { TelegramBotAdapter } from "./adapters/telegram-bot.js";
import type { NotificationPort } from "./ports.js";
import { RedisRateLimiter } from "./security/rate-limit.js";
import { TokenService } from "./security/tokens.js";
import { AuthService } from "./modules/auth/service.js";
import { registerAuthRoutes, requireUser } from "./modules/auth/routes.js";
import { PasskeyService } from "./modules/passkeys/service.js";
import { registerPasskeyRoutes } from "./modules/passkeys/routes.js";
import { validateTelegramInitData } from "./security/telegram.js";
import { ListingService } from "./modules/listings/service.js";
import { registerListingRoutes } from "./modules/listings/routes.js";
import { DealService } from "./modules/deals/service.js";
import { registerDealRoutes } from "./modules/deals/routes.js";
import { ReceiptService } from "./modules/receipts/service.js";
import { registerReceiptRoutes } from "./modules/receipts/routes.js";
import { ObjectId } from "mongodb";
import type { TelegramIdentity } from "./security/telegram.js";
import type { UserDocument } from "./models.js";
import { openApiDocument } from "./openapi.js";

/**
 * Resolves to `<repo>/frontend/dist` from both `backend/src` (tsx) and
 * `dist/src` (compiled), so a built Mini App is served by the same process.
 */
const _importMetaUrl =
  typeof import.meta !== "undefined" && import.meta.url
    ? import.meta.url
    : typeof __filename !== "undefined"
      ? `file://${__filename}`
      : "";
const frontendRoot = new URL("../../frontend/dist", _importMetaUrl || "file:///app/server.js");

export const buildServer = async (): Promise<{
  app: FastifyInstance;
  close(): Promise<void>;
}> => {
  const loggerOptions: { level: "info" | "silent"; redact: { paths: string[]; censor: string } } = {
    level: config.nodeEnv === "test" ? "silent" : "info",
    redact: {
      paths: [
        "req.url",
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers.x-telegram-init-data",
        "req.body.initData",
        "req.body.invoice",
        "req.body.buyerSignature",
        "req.body.sellerSignature",
        "req.body.platformSignature",
        "req.query.token"
      ],
      censor: "[REDACTED]"
    }
  };
  const app = Fastify<RawServerDefault>({
    http2: false,
    logger: loggerOptions,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 32 * 1024,
    trustProxy: false
  });
  const database = await Database.connect(config.mongoUri);
  const queues = new VouchQueues(config.redisUrl);
  const tokens = new TokenService(queues.redis, config);
  const auth = new AuthService(database, tokens, config);
  const passkey = new PasskeyService({ database, redis: queues.redis, tokens, config });
  const listings = new ListingService(database, config);
  const ckb = new CkbTestnetClient(config);
  const fiber = new FiberRpcClient(config);
  const limiter = new RedisRateLimiter(queues.redis, config.rateLimitMax);
  const receipts = new ReceiptService(database);

  let telegram: TelegramBotAdapter | null = null;
  const notifier: NotificationPort = {
    async sendDealMessage(telegramId, text, dealId) {
      if (telegram) await telegram.sendDealMessage(telegramId, text, dealId);
    },
    async sendListingCard(chatId, title, priceUsd, listingId) {
      if (telegram) await telegram.sendListingCard(chatId, title, priceUsd, listingId);
    }
  };
  const deals = new DealService({
    database,
    escrowFunding: ckb,
    escrowTransactions: ckb,
    payout: fiber,
    jobs: queues,
    notifier,
    receipts,
    config
  });

  telegram = new TelegramBotAdapter(config, {
    async createListing(identity: TelegramIdentity, input) {
      const user = await auth.getOrCreateTelegramUser(identity);
      const listing = await listings.create(toAuthUser(user), input);
      return { id: listing._id.toHexString(), shareUrl: listings.shareUrl(listing._id) };
    },
    async createDeal(identity: TelegramIdentity, listingId: string, updateId: number) {
      const user = await auth.getOrCreateTelegramUser(identity);
      const id = ObjectId.createFromHexString(listingId);
      const deal = await deals.create(toAuthUser(user), id, "telegram-buy-" + updateId);
      return { id: deal._id.toHexString(), amountUsd: deal.amountUsd.toString() };
    }
  }, limiter);

  const workers = new VouchWorkers({
    database,
    queues,
    funding: ckb,
    escrowTransactions: ckb,
    payout: fiber,
    notifier,
    deals,
    receipts,
    config,
    logger: { error: (data, message) => app.log.error(data, message) }
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: [config.publicAppUrl, "https://web.telegram.org", "https://t.me"],
    credentials: true,
    methods: ["GET", "POST", "PATCH", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key", "X-Telegram-Init-Data"]
  });
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "https://telegram.org"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'self'", "https://web.telegram.org", "https://t.me"]
      }
    },
    // Telegram Web may embed the Mini App; CSP frame-ancestors is the precise
    // control, and the legacy X-Frame-Options header would override it.
    xFrameOptions: false,
    crossOriginEmbedderPolicy: false
  });

  app.decorateRequest("vouchUser", null);
  app.addHook("onRequest", async (request) => {
    request.vouchUser = null;
    const initDataHeader = request.headers["x-telegram-init-data"];
    let telegramId: string | null = null;
    if (typeof initDataHeader === "string") {
      try {
        telegramId = validateTelegramInitData(initDataHeader, config.telegramBotToken).telegramId;
      } catch {
        telegramId = null;
      }
    }
    const authorization = request.headers.authorization;
    if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
      try {
        const tokenUser = await tokens.verifyAccess(authorization.slice(7));
        // In a Telegram Mini App the token is bound to the initData. In a plain
        // browser (e.g. the passkey handoff ceremony) there is no initData, so
        // accept a valid access token on its own to keep passkey registration
        // and authentication working for every device.
        if (telegramId === null || telegramId === tokenUser.telegramId) {
          request.vouchUser = tokenUser;
        }
      } catch {
        request.vouchUser = null;
      }
    }
    if (["POST", "PATCH", "PUT", "DELETE"].includes(request.method) && request.url !== "/api/auth/telegram") {
      const allowed = await limiter.consume(request.ip, request.vouchUser?.telegramId ?? telegramId);
      if (!allowed) throw tooManyRequests();
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: "invalid_request", message: "Request validation failed." });
    }
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({ error: error.code, message: error.message });
    }
    if (isDuplicateKey(error)) {
      return reply.code(409).send({ error: "duplicate_resource", message: "A resource with those details already exists." });
    }
    request.log.error({ err: error }, "Request failed");
    return reply.code(500).send({ error: "internal_error", message: "The request could not be completed." });
  });

  app.get("/health", async () => ({ status: "ok", network: "ckb-testnet" }));
  app.get("/openapi.json", async () => openApiDocument);
  app.get("/api/config", async () => ({
    network: "ckb-testnet",
    botUsername: config.telegramBotUsername,
    escrowConfigured: Boolean(config.escrowScriptCodeHash && config.escrowCellDepTxHash && config.escrowPlatformLockHash),
    dealTimeoutHours: config.dealTimeoutHours,
    rusdDecimals: config.rusdDecimals
  }));
  app.get("/ready", async (_request, reply) => {
    const checks = { mongo: false, redis: false, ckb: false, fiber: false };
    const probe = async (name: keyof typeof checks, run: () => Promise<unknown>): Promise<void> => {
      try {
        await run();
        checks[name] = true;
      } catch {
        checks[name] = false;
      }
    };
    await Promise.all([
      probe("mongo", () => database.db.command({ ping: 1 })),
      probe("redis", () => queues.redis.ping()),
      probe("ckb", () => ckb.bestBlockNumber()),
      probe("fiber", () => fiber.ping())
    ]);
    const ready = Object.values(checks).every(Boolean);
    return reply.code(ready ? 200 : 503).send({ status: ready ? "ready" : "not_ready", checks });
  });

  registerAuthRoutes(app, auth, config, limiter);
  registerPasskeyRoutes(app, passkey, config);
  app.post("/api/wallets/create", { preHandler: requireUser }, async () => {
    const wallet = await ckb.createWallet();
    return wallet;
  });
  app.get("/api/balance", { preHandler: requireUser }, async (request) => {
    const user = await auth.getUser(request.vouchUser!.userId);
    const primary = (user.wallets ?? []).find((wallet) => wallet.type === "ckb" && wallet.isDefault)
      ?? (user.wallets ?? []).find((wallet) => wallet.type === "ckb");
    const address = primary?.address ?? user.ckbAddress ?? null;
    if (!address) {
      return { address: null, ckbShannons: "0", rusdAmount: "0" };
    }
    const balance = await ckb.getBalance(address);
    let fiberShannons = "0";
    try {
      if (user.fiberNodeRpcUrl) {
        const userFiber = new FiberRpcClient(config, user.fiberNodeRpcUrl);
        fiberShannons = await userFiber.fiberBalanceShannons();
      }
    } catch {
      fiberShannons = "0";
    }
    return { address, ckbShannons: balance.ckbShannons, rusdAmount: balance.rusdAmount, fiberShannons };
  });
  registerListingRoutes(app, listings);
  registerDealRoutes(app, deals, receipts);
  registerReceiptRoutes(app, receipts, config);
  if (telegram) await telegram.init();
  telegram.registerWebhook(app);

  const miniAppBuilt = existsSync(frontendRoot);
  if (miniAppBuilt) {
    await app.register(fastifyStatic, {
      root: frontendRoot,
      prefix: "/",
      index: false,
      wildcard: false,
      maxAge: 0
    });
    app.get("/", async (_request, reply) => reply.sendFile("index.html"));
  }

  app.setNotFoundHandler((request, reply) => {
    const isApi = request.url.startsWith("/api/") || request.url.startsWith("/telegram/");
    if (miniAppBuilt && request.method === "GET" && !isApi) {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send({ error: "not_found", message: "Route was not found." });
  });

  await queues.enqueueChainScan();

  return {
    app,
    async close() {
      await app.close();
      await Promise.all([workers.close(), queues.close(), database.close()]);
    }
  };
};

const toAuthUser = (user: UserDocument) => ({
  userId: user._id,
  telegramId: user.telegramId,
  vouchName: user.vouchName
});

const isDuplicateKey = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === 11000;

const start = async (): Promise<void> => {
  const server = await buildServer();
  await server.app.listen({ host: config.host, port: config.port });
  server.app.log.info({ port: config.port, network: "ckb-testnet" }, "Vouch backend listening");
  const shutdown = async (): Promise<void> => {
    await server.close();
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
};

if (process.argv[1] && _importMetaUrl === new URL(`file://${process.argv[1]}`).href) {
  start().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Startup failed.";
    process.stderr.write(message + "\n");
    process.exitCode = 1;
  });
}
