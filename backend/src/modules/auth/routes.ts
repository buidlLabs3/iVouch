import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuthService } from "./service.js";
import { profileSchema, refreshSchema, telegramAuthSchema } from "./schemas.js";
import { tooManyRequests, unauthorized } from "../../errors.js";
import { validateTelegramInitData } from "../../security/telegram.js";
import type { AppConfig } from "../../config.js";
import type { TelegramIdentity } from "../../security/telegram.js";
import type { RateLimitPort } from "../../ports-rate-limit.js";

export const registerAuthRoutes = (app: FastifyInstance, service: AuthService, appConfig: AppConfig, limiter: RateLimitPort): void => {
  app.post("/api/auth/telegram", async (request, reply) => {
    const body = telegramAuthSchema.parse(request.body);
    const identity = validateTelegramInitData(body.initData, appConfig.telegramBotToken);
    if (!await limiter.consume(request.ip, identity.telegramId)) throw tooManyRequests();
    const result = await service.loginWithTelegram(body.initData);
    setRefreshCookie(reply, result.refreshToken, result.refreshExpiresAt, appConfig.cookieSecure);
    return {
      accessToken: result.accessToken,
      user: {
        id: result.user._id.toHexString(),
        telegramId: result.user.telegramId,
        vouchName: result.user.vouchName,
        firstName: result.user.firstName,
        lastName: result.user.lastName,
        photoUrl: result.user.photoUrl ?? null,
        ckbAddress: result.user.ckbAddress,
        fiberPubkey: result.user.fiberPubkey,
        wallets: result.user.wallets ?? [],
        hasPasskey: Boolean(result.user.passkeyCredentialId)
      }
    };
  });

  app.post("/api/auth/refresh", async (request, reply) => {
    refreshSchema.parse(request.body ?? {});
    const telegramId = validateRequestInitData(request, appConfig.telegramBotToken).telegramId;
    const refreshToken = request.cookies.vouch_refresh;
    if (!refreshToken) {
      throw unauthorized("Refresh cookie is missing.");
    }
    const pair = await service.refresh(refreshToken, telegramId);
    setRefreshCookie(reply, pair.refreshToken, pair.refreshExpiresAt, appConfig.cookieSecure);
    return { accessToken: pair.accessToken };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    validateRequestInitData(request, appConfig.telegramBotToken);
    await service.logout(request.cookies.vouch_refresh ?? null);
    reply.clearCookie("vouch_refresh", { path: "/api/auth" });
    return reply.code(204).send();
  });

  app.get("/api/me", { preHandler: requireUser }, async (request) => {
    const user = await service.getUser(request.vouchUser!.userId);
    return {
      id: user._id.toHexString(),
      telegramId: user.telegramId,
      telegramUsername: user.telegramUsername,
      vouchName: user.vouchName,
      photoUrl: user.photoUrl ?? null,
      firstName: user.firstName,
      lastName: user.lastName,
      ckbAddress: user.ckbAddress,
      fiberPubkey: user.fiberPubkey,
      wallets: user.wallets ?? [],
      hasPasskey: Boolean(user.passkeyCredentialId),
      passkeyCredentialId: user.passkeyCredentialId ?? null,
      isArbiter: appConfig.platformArbiterTelegramId !== null && user.telegramId === appConfig.platformArbiterTelegramId,
      createdAt: user.createdAt
    };
  });

  app.patch("/api/me", { preHandler: requireUser }, async (request) => {
    const patch = profileSchema.parse(request.body);
    const user = await service.updateProfile(request.vouchUser!.userId, patch);
    return {
      id: user._id.toHexString(),
      vouchName: user.vouchName,
      ckbAddress: user.ckbAddress,
      fiberPubkey: user.fiberPubkey,
      wallets: user.wallets ?? []
    };
  });
};

export const validateRequestInitData = (request: FastifyRequest, botToken: string): TelegramIdentity => {
  const value = request.headers["x-telegram-init-data"];
  if (typeof value !== "string") throw unauthorized("Send fresh Telegram Mini App initData with every authenticated request.");
  return validateTelegramInitData(value, botToken);
};

export const requireUser = async (request: FastifyRequest): Promise<void> => {
  if (!request.vouchUser) {
    throw unauthorized();
  }
};

const setRefreshCookie = (reply: FastifyReply, token: string, expiresAt: Date, secure: boolean): void => {
  reply.setCookie("vouch_refresh", token, {
    httpOnly: true,
    secure,
    sameSite: "strict",
    path: "/api/auth",
    expires: expiresAt
  });
};
