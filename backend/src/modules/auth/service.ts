import { ObjectId, type ClientSession } from "mongodb";
import type { Collections, Database } from "../../database.js";
import { conflict, notFound } from "../../errors.js";
import type { UserDocument, WalletDocument } from "../../models.js";
import type { AuthenticatedUser } from "../../ports.js";
import { validateTelegramInitData, type TelegramIdentity } from "../../security/telegram.js";
import type { TokenService } from "../../security/tokens.js";
import type { AppConfig } from "../../config.js";
import { FiberRpcClient } from "../../adapters/fiber-rpc.js";
import { RailwayProvisioner } from "../../adapters/railway-provisioner.js";

export class AuthService {
  private readonly database: Database;
  private readonly collections: Collections;
  private readonly tokens: TokenService;
  private readonly config: AppConfig;
  private readonly provisioner: RailwayProvisioner;

  public constructor(database: Database, tokens: TokenService, appConfig: AppConfig) {
    this.database = database;
    this.collections = database.collections;
    this.tokens = tokens;
    this.config = appConfig;
    this.provisioner = new RailwayProvisioner(appConfig);
  }

  public async loginWithTelegram(initData: string): Promise<{ user: UserDocument; accessToken: string; refreshToken: string; refreshExpiresAt: Date }> {
    const identity = validateTelegramInitData(initData, this.config.telegramBotToken);
    const user = await this.upsertTelegramIdentity(identity);
    await this.ensureFiberIdentity(user);
    const pair = await this.tokens.issue(this.toAuthUser(user));
    return { user, ...pair };
  }

  public async refresh(refreshToken: string, telegramId: string): Promise<{ accessToken: string; refreshToken: string; refreshExpiresAt: Date }> {
    return this.tokens.rotate(refreshToken, telegramId);
  }

  public async logout(refreshToken: string | null): Promise<void> {
    if (refreshToken) {
      await this.tokens.revoke(refreshToken);
    }
  }

  public async getUser(userId: ObjectId): Promise<UserDocument> {
    const user = await this.collections.users.findOne({ _id: userId });
    if (!user) {
      throw notFound("User");
    }
    return user;
  }

  public async updateProfile(
    userId: ObjectId,
    patch: { vouchName?: string | undefined; fiberPubkey?: string | null | undefined; ckbAddress?: string | null | undefined; wallets?: Array<{ id?: string | undefined; type: "telegram" | "ckb"; label?: string | null | undefined; address: string; isDefault?: boolean | undefined }> | undefined }
  ): Promise<UserDocument> {
    try {
      const existing = await this.collections.users.findOne({ _id: userId });
      if (!existing) {
        throw notFound("User");
      }
      const now = new Date();
      const baseWallets = patch.wallets !== undefined
        ? normalizeWallets(existing, patch.wallets, now)
        : existing.wallets ?? [];
      const nextWallets = ensureTelegramWallet(existing, baseWallets, now);
      // Keep the legacy single-address field in sync with the default CKB wallet.
      const defaultCkb = nextWallets.find((wallet) => wallet.type === "ckb" && wallet.isDefault) ?? nextWallets.find((wallet) => wallet.type === "ckb") ?? null;
      const ckbAddress = patch.ckbAddress !== undefined ? patch.ckbAddress : (defaultCkb ? defaultCkb.address : existing.ckbAddress);
      const userPatch = {
        ...(patch.vouchName !== undefined ? { vouchName: patch.vouchName } : {}),
        ...(patch.fiberPubkey !== undefined ? { fiberPubkey: patch.fiberPubkey } : {}),
        ckbAddress,
        wallets: nextWallets,
        updatedAt: new Date()
      };
      await this.database.transaction(async (session) => {
        const user = await this.collections.users.findOneAndUpdate(
          { _id: userId },
          { $set: userPatch },
          { session, returnDocument: "after" }
        );
        const updated = user;
        if (!updated) {
          throw notFound("User");
        }
        await this.collections.auditLogs.insertOne({
          _id: new ObjectId(),
          actor: `user:${userId.toHexString()}`,
          entity: "USER",
          entityId: userId,
          action: "PROFILE_UPDATED",
          meta: Object.fromEntries(Object.keys(patch).map((key) => [key, true])),
          createdAt: new Date()
        }, { session });
      });
    } catch (error) {
      if (isDuplicateKey(error)) {
        throw conflict("vouch_name_taken", "That Vouch name is already in use.");
      }
      throw error;
    }
    return this.getUser(userId);
  }

  public async getOrCreateTelegramUser(identity: TelegramIdentity): Promise<UserDocument> {
    const user = await this.upsertTelegramIdentity(identity);
    await this.ensureFiberIdentity(user);
    return user;
  }

  private async upsertTelegramIdentity(identity: TelegramIdentity): Promise<UserDocument> {
    const now = new Date();
    return this.database.transaction(async (session) => {
      await this.collections.users.updateOne(
        { telegramId: identity.telegramId },
        {
          $set: {
            telegramUsername: identity.username,
            firstName: identity.firstName,
            lastName: identity.lastName,
            ...(identity.photoUrl ? { photoUrl: identity.photoUrl } : {}),
            updatedAt: now
          },
          $setOnInsert: {
            _id: new ObjectId(),
            vouchName: null,
            fiberPubkey: null,
            fiberNodeRpcUrl: null,
            ckbAddress: null,
            wallets: [],
            createdAt: now
          }
        },
        { upsert: true, session }
      );
      const user = await this.collections.users.findOne({ telegramId: identity.telegramId }, { session });
      if (!user) {
        throw new Error("Telegram user upsert completed without a user record.");
      }
      // Default the public Vouch name to the Telegram username when none is set.
      if (!user.vouchName) {
        const candidate = sanitizeVouchName(identity.username);
        if (candidate) {
          // Pre-check availability so a duplicate key never aborts the transaction.
          let chosen: string | null = candidate;
          const taken = await this.collections.users.findOne({ vouchName: candidate, _id: { $ne: user._id } }, { session });
          if (taken) {
            const suffix = "_" + identity.telegramId.slice(-4);
            const fallback = (candidate.slice(0, Math.max(3, 24 - suffix.length)) + suffix).toLowerCase();
            if (/^[a-z0-9_]{3,24}$/.test(fallback)) {
              const takenFallback = await this.collections.users.findOne({ vouchName: fallback, _id: { $ne: user._id } }, { session });
              if (!takenFallback) chosen = fallback;
              else chosen = null;
            } else {
              chosen = null;
            }
          }
          if (chosen) {
            await this.collections.users.updateOne(
              { _id: user._id },
              { $set: { vouchName: chosen, updatedAt: now } },
              { session }
            );
            user.vouchName = chosen;
          }
        }
      }
      const hasTelegramWallet = (user.wallets ?? []).some((wallet) => wallet.type === "telegram" && wallet.address === identity.telegramId);
      if (!hasTelegramWallet) {
        const telegramWallet: WalletDocument = {
          id: "telegram:" + identity.telegramId,
          type: "telegram",
          label: identity.username ?? "Telegram",
          address: identity.telegramId,
          isDefault: true,
          createdAt: now
        };
        const wallets = [telegramWallet, ...(user.wallets ?? []).map((wallet) => ({ ...wallet, isDefault: wallet.type === "telegram" ? false : wallet.isDefault }))];
        await this.collections.users.updateOne(
          { _id: user._id },
          { $set: { wallets, updatedAt: now } },
          { session }
        );
        user.wallets = wallets;
      }
      await this.collections.auditLogs.insertOne({
        _id: new ObjectId(),
        actor: `telegram:${identity.telegramId}`,
        entity: "USER",
        entityId: user._id,
        action: "TELEGRAM_AUTHENTICATED",
        meta: { authDate: identity.authDate },
        createdAt: now
      }, { session });
      return user;
    });
  }

  private async ensureFiberIdentity(user: UserDocument): Promise<void> {
    // No platform-node fallback: every user must have a dedicated node and its
    // own Fiber invoice address. Provision one on demand if it is missing.
    if (user.fiberPubkey && user.fiberNodeRpcUrl) return;

    if (user.fiberNodeRpcUrl) {
      const fiber = new FiberRpcClient(this.config, user.fiberNodeRpcUrl);
      const pubkey = await fiber.getNodePubkey();
      if (pubkey) {
        await this.collections.users.updateOne(
          { _id: user._id },
          { $set: { fiberPubkey: pubkey, updatedAt: new Date() } }
        );
        user.fiberPubkey = pubkey;
        return;
      }
    }

    const provisioned = await this.provisioner.provision(user._id.toHexString());
    await this.collections.users.updateOne(
      { _id: user._id },
      { $set: { fiberNodeRpcUrl: provisioned.rpcUrl, fiberPubkey: provisioned.pubkey, updatedAt: new Date() } }
    );
    user.fiberNodeRpcUrl = provisioned.rpcUrl;
    user.fiberPubkey = provisioned.pubkey;
  }

  private toAuthUser(user: UserDocument): AuthenticatedUser {
    return { userId: user._id, telegramId: user.telegramId, vouchName: user.vouchName };
  }
}

const sanitizeVouchName = (username: string | null | undefined): string | null => {
  if (!username) return null;
  const candidate = username.trim().toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 24);
  if (!/^[a-z0-9_]{3,24}$/.test(candidate)) return null;
  return candidate;
};

const isDuplicateKey = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === 11000;

const ensureTelegramWallet = (existing: UserDocument, wallets: WalletDocument[], now: Date): WalletDocument[] => {
  if (wallets.some((wallet) => wallet.type === "telegram" && wallet.address === existing.telegramId)) {
    return wallets;
  }
  const telegramWallet: WalletDocument = {
    id: "telegram:" + existing.telegramId,
    type: "telegram",
    label: existing.telegramUsername ?? "Telegram",
    address: existing.telegramId,
    isDefault: true,
    createdAt: now
  };
  return [telegramWallet, ...wallets.map((wallet) => ({ ...wallet, isDefault: wallet.type === "telegram" ? false : wallet.isDefault }))];
};

const normalizeWallets = (
  existing: UserDocument,
  incoming: Array<{ id?: string | undefined; type: "telegram" | "ckb"; label?: string | null | undefined; address: string; isDefault?: boolean | undefined }>,
  now: Date
): WalletDocument[] => {
  const telegramWallet: WalletDocument = {
    id: "telegram:" + existing.telegramId,
    type: "telegram",
    label: existing.telegramUsername ?? "Telegram",
    address: existing.telegramId,
    isDefault: true,
    createdAt: existing.wallets?.find((wallet) => wallet.type === "telegram")?.createdAt ?? now
  };
  const ckbWallets: WalletDocument[] = incoming
    .filter((wallet) => wallet.type === "ckb")
    .map((wallet) => ({
      id: wallet.id ?? "ckb:" + wallet.address,
      type: "ckb" as const,
      label: wallet.label ?? null,
      address: wallet.address,
      isDefault: Boolean(wallet.isDefault),
      createdAt: existing.wallets?.find((item) => item.address === wallet.address)?.createdAt ?? now
    }));
  // Ensure exactly one default CKB wallet when any exist.
  if (ckbWallets.length > 0 && !ckbWallets.some((wallet) => wallet.isDefault)) {
    ckbWallets[0]!.isDefault = true;
  }
  for (let i = 1; i < ckbWallets.length; i += 1) {
    if (ckbWallets[i]?.isDefault && ckbWallets.some((wallet, index) => index < i && wallet.isDefault)) {
      if (ckbWallets[i]) ckbWallets[i]!.isDefault = false;
    }
  }
  return [telegramWallet, ...ckbWallets];
};

export const addAuditLog = async (
  collections: Collections,
  session: ClientSession,
  actor: string,
  entity: "USER" | "LISTING" | "DEAL" | "DISPUTE" | "MESSAGE" | "RECEIPT",
  entityId: ObjectId,
  action: string,
  meta: Record<string, string | number | boolean | null>
): Promise<void> => {
  await collections.auditLogs.insertOne({
    _id: new ObjectId(), actor, entity, entityId, action, meta, createdAt: new Date()
  }, { session });
};
