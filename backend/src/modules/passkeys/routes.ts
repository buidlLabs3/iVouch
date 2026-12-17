import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { PasskeyService } from "./service.js";
import { requireUser } from "../../modules/auth/routes.js";
import { unauthorized } from "../../errors.js";
import type { AppConfig } from "../../config.js";

const registerVerifySchema = z.object({ response: z.unknown() }).strict();
const authVerifySchema = z.object({ challengeToken: z.string().min(1), response: z.unknown() }).strict();
const handoffCompleteSchema = z.object({ handoffId: z.string().min(8), challengeToken: z.string().min(1), response: z.unknown() }).strict();
const handoffStatusSchema = z.object({ handoffId: z.string().min(8) }).strict();

export const registerPasskeyRoutes = (
  app: FastifyInstance,
  service: PasskeyService,
  appConfig: AppConfig
): void => {
  app.post("/api/passkeys/register/options", { preHandler: requireUser }, async (request) => {
    const opts = await service.registrationOptions(request.vouchUser!.userId);
    return opts;
  });

  app.post("/api/passkeys/register/verify", { preHandler: requireUser }, async (request) => {
    const body = registerVerifySchema.parse(request.body);
    return service.registrationVerify(request.vouchUser!.userId, body.response);
  });

  app.post("/api/passkeys/auth/options", async () => {
    return service.authenticationOptions();
  });

  app.post("/api/passkeys/auth/verify", async (request, reply) => {
    const body = authVerifySchema.parse(request.body);
    let telegramId: string | null = null;
          try {
        const header = request.headers["x-telegram-init-data"];
        if (typeof header === "string" && header) {
          const { validateTelegramInitData } = await import("../../security/telegram.js");
          telegramId = validateTelegramInitData(header, appConfig.telegramBotToken).telegramId;
        }
      } catch {
        telegramId = null;
      }
    const result = await service.authenticationVerify(body.challengeToken, body.response, telegramId);
    reply.setCookie("vouch_refresh", result.refreshToken, {
      httpOnly: true,
      secure: appConfig.cookieSecure,
      sameSite: "strict",
      path: "/api/auth",
      expires: result.refreshExpiresAt
    });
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
        hasPasskey: Boolean(result.user.passkeyCredentialId),
        passkeyCredentialId: result.user.passkeyCredentialId ?? null
      }
    };
  });

  app.post("/api/passkeys/handoff/complete", async (request) => {
    const body = handoffCompleteSchema.parse(request.body);
    return service.handoffComplete(body.handoffId, body.challengeToken, body.response);
  });

  app.get("/api/passkeys/handoff/status", async (request) => {
    const query = handoffStatusSchema.parse(request.query);
    return service.handoffStatus(query.handoffId);
  });
};