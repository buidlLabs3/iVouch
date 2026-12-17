import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse
} from "@simplewebauthn/server";
import type { AuthenticatorTransportFuture } from "@simplewebauthn/types";
import type { Database } from "../../database.js";
import type { AppConfig } from "../../config.js";
import type { TokenService } from "../../security/tokens.js";
import type { UserDocument } from "../../models.js";
import { unauthorized, notFound, unavailable } from "../../errors.js";
import type { AuthenticatedUser } from "../../ports.js";

export interface PasskeyServiceDeps {
  database: Database;
  redis: any;
  tokens: TokenService;
  config: AppConfig;
}

export class PasskeyService {
  private readonly db: Database;
  private readonly redis: PasskeyServiceDeps["redis"];
  private readonly tokens: TokenService;
  private readonly config: AppConfig;

  public constructor(deps: PasskeyServiceDeps) {
    this.db = deps.database;
    this.redis = deps.redis;
    this.tokens = deps.tokens;
    this.config = deps.config;
  }

  public async registrationOptions(userId: ObjectId): Promise<unknown> {
    const user = await this.db.collections.users.findOne({ _id: userId });
    if (!user) throw notFound("User");
    const opts = await generateRegistrationOptions({
      rpName: "iVOUCH",
      rpID: this.config.passkeyRpId,
      userName: user.telegramId,
      userID: new TextEncoder().encode(userId.toHexString()),
      userDisplayName: user.vouchName ?? user.firstName,
      attestationType: "none",
      authenticatorSelection: {
        authenticatorAttachment: "platform",
        residentKey: "required",
        userVerification: "required"
      },
      excludeCredentials: user.passkeyCredentialId
        ? [{ id: user.passkeyCredentialId, transports: ["internal"] as AuthenticatorTransportFuture[] }]
        : []
    });
    await this.redis.set(`vouch:pkreg:${userId.toHexString()}`, opts.challenge, "EX", 300);
    return opts;
  }

  public async registrationVerify(userId: ObjectId, response: unknown): Promise<{ verified: boolean }> {
    const challenge = await this.redis.get(`vouch:pkreg:${userId.toHexString()}`);
    if (!challenge) throw unauthorized("Passkey registration challenge expired.");
    const user = await this.db.collections.users.findOne({ _id: userId });
    if (!user) throw notFound("User");
    const verification = await verifyRegistrationResponse({
      response: response as any,
      expectedChallenge: challenge,
      expectedOrigin: this.config.passkeyOrigins,
      expectedRPID: this.config.passkeyRpId
    });
    if (!verification.verified || !verification.registrationInfo) {
      throw unauthorized("Passkey registration could not be verified.");
    }
    const info = verification.registrationInfo;
    await this.db.collections.users.updateOne(
      { _id: userId },
      {
        $set: {
          passkeyCredentialId: info.credential.id,
          passkeyPublicKey: Buffer.from(info.credential.publicKey).toString("base64url"),
          passkeyCounter: info.credential.counter,
          passkeyTransports: info.credential.transports ?? ["internal"],
          updatedAt: new Date()
        }
      }
    );
    await this.redis.del(`vouch:pkreg:${userId.toHexString()}`);
    return { verified: true };
  }

  public async authenticationOptions(): Promise<{ options: unknown; challengeToken: string }> {
    const opts = await generateAuthenticationOptions({
      rpID: this.config.passkeyRpId,
      userVerification: "required",
      allowCredentials: []
    });
    const challengeToken = randomBytes(16).toString("base64url");
    await this.redis.set(`vouch:pkauth:${challengeToken}`, opts.challenge, "EX", 300);
    return { options: opts, challengeToken };
  }

  public async authenticationVerify(challengeToken: string, response: unknown, telegramId?: string | null): Promise<{ user: UserDocument; accessToken: string; refreshToken: string; refreshExpiresAt: Date }> {
    const challenge = await this.redis.get(`vouch:pkauth:${challengeToken}`);
    if (!challenge) throw unauthorized("Passkey authentication challenge expired.");
    const resp = response as { id?: string };
    if (!resp?.id) throw unauthorized("Passkey response is missing a credential id.");
    const user = await this.db.collections.users.findOne({ passkeyCredentialId: resp.id });
    if (!user) throw unauthorized("No account is linked to this passkey.");
    if (telegramId && user.telegramId !== telegramId) {
      throw unauthorized("This passkey belongs to a different Telegram account.");
    }
    const verification = await verifyAuthenticationResponse({
      response: response as any,
      expectedChallenge: challenge,
      expectedOrigin: this.config.passkeyOrigins,
      expectedRPID: this.config.passkeyRpId,
      credential: {
        id: user.passkeyCredentialId as string,
        publicKey: Buffer.from(user.passkeyPublicKey as string, "base64url"),
        counter: (user.passkeyCounter as number) ?? 0,
        transports: (user.passkeyTransports as AuthenticatorTransportFuture[]) ?? ["internal"]
      }
    });
    if (!verification.verified) throw unauthorized("Passkey authentication failed.");
    await this.db.collections.users.updateOne(
      { _id: user._id },
      { $set: { passkeyCounter: verification.authenticationInfo.newCounter, updatedAt: new Date() } }
    );
    await this.redis.del(`vouch:pkauth:${challengeToken}`);
    const pair = await this.tokens.issue({ userId: user._id, telegramId: user.telegramId, vouchName: user.vouchName });
    return { user, accessToken: pair.accessToken, refreshToken: pair.refreshToken, refreshExpiresAt: pair.refreshExpiresAt };
  }

  public async handoffComplete(handoffId: string, challengeToken: string, response: unknown): Promise<{ verified: boolean }> {
    const result = await this.authenticationVerify(challengeToken, response);
    const payload = JSON.stringify({ accessToken: result.accessToken });
    await this.redis.set(`vouch:pkhandoff:${handoffId}`, payload, "EX", 300);
    return { verified: true };
  }

  public async handoffStatus(handoffId: string): Promise<{ status: "pending" | "done"; accessToken?: string }> {
    const raw = await this.redis.get(`vouch:pkhandoff:${handoffId}`);
    if (!raw) return { status: "pending" };
    let parsed: { accessToken?: string } = {};
    try { parsed = JSON.parse(raw) as { accessToken?: string }; } catch { parsed = {}; }
    await this.redis.del(`vouch:pkhandoff:${handoffId}`);
    if (parsed.accessToken) return { status: "done", accessToken: parsed.accessToken };
    return { status: "done" };
  }
}
