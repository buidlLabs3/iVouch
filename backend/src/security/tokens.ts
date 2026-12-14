import { createHash, randomBytes } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import type { Redis } from "ioredis";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { AuthenticatedUser } from "../ports.js";
import { unauthorized } from "../errors.js";

const refreshRecordSchema = z.object({
  userId: z.string().regex(/^[0-9a-f]{24}$/),
  telegramId: z.string().regex(/^[0-9]+$/),
  vouchName: z.string().nullable()
});

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
}

export class TokenService {
  private readonly redis: Redis;
  private readonly config: AppConfig;

  public constructor(redis: Redis, appConfig: AppConfig) {
    this.redis = redis;
    this.config = appConfig;
  }

  public async issue(user: AuthenticatedUser): Promise<TokenPair> {
    const accessToken = await new SignJWT({
      telegramId: user.telegramId,
      vouchName: user.vouchName
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(user.userId.toHexString())
      .setIssuedAt()
      .setExpirationTime(`${this.config.accessTokenTtlSeconds}s`)
      .sign(this.config.jwtSecret);

    const refreshToken = randomBytes(48).toString("base64url");
    const refreshExpiresAt = new Date(Date.now() + this.config.refreshTokenTtlSeconds * 1000);
    await this.redis.set(
      this.refreshKey(refreshToken),
      JSON.stringify({
        userId: user.userId.toHexString(),
        telegramId: user.telegramId,
        vouchName: user.vouchName
      }),
      "EX",
      this.config.refreshTokenTtlSeconds
    );
    return { accessToken, refreshToken, refreshExpiresAt };
  }

  public async verifyAccess(token: string): Promise<AuthenticatedUser> {
    try {
      const { payload } = await jwtVerify(token, this.config.jwtSecret, { algorithms: ["HS256"] });
      const subject = payload.sub;
      const telegramId = payload["telegramId"];
      const vouchName = payload["vouchName"];
      if (typeof subject !== "string" || !/^[0-9a-f]{24}$/.test(subject) ||
          typeof telegramId !== "string" || !/^[0-9]+$/.test(telegramId) ||
          !(typeof vouchName === "string" || vouchName === null)) {
        throw unauthorized("Access token has invalid claims.");
      }
      const { ObjectId } = await import("mongodb");
      return { userId: new ObjectId(subject), telegramId, vouchName };
    } catch {
      throw unauthorized("Access token is invalid or expired.");
    }
  }

  public async rotate(refreshToken: string, expectedTelegramId: string): Promise<TokenPair> {
    const key = this.refreshKey(refreshToken);
    const record = await this.redis.getdel(key);
    if (!record) {
      throw unauthorized("Refresh token is expired, revoked, or already used.");
    }
    const parsed = refreshRecordSchema.safeParse(JSON.parse(record) as unknown);
    if (!parsed.success) {
      throw unauthorized("Refresh token record is invalid.");
    }
    const { ObjectId } = await import("mongodb");
    if (parsed.data.telegramId !== expectedTelegramId) {
      throw unauthorized("Telegram identity does not match the refresh session.");
    }
    return this.issue({
      userId: new ObjectId(parsed.data.userId),
      telegramId: parsed.data.telegramId,
      vouchName: parsed.data.vouchName
    });
  }

  public async revoke(refreshToken: string): Promise<void> {
    await this.redis.del(this.refreshKey(refreshToken));
  }

  private refreshKey(token: string): string {
    const digest = createHash("sha256").update(token).digest("hex");
    return `vouch:refresh:${digest}`;
  }
}
