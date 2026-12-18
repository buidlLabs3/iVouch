import { createHmac, timingSafeEqual } from "node:crypto";
import { Bot, InlineKeyboard, type Context } from "grammy";
import type { Update } from "@grammyjs/types";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { NotificationPort } from "../ports.js";
import type { RateLimitPort } from "../ports-rate-limit.js";
import type { TelegramIdentity } from "../security/telegram.js";

const commandListingSchema = z.object({
  priceUsd: z.string().regex(/^(0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/),
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(10).max(4000)
});

const webhookUpdateSchema = z.object({
  update_id: z.number().int().nonnegative(),
  message: z.object({
    message_id: z.number().int(),
    date: z.number().int().nonnegative(),
    from: z.object({
      id: z.number().int().positive(), first_name: z.string().min(1),
      last_name: z.string().optional(), username: z.string().optional()
    }).passthrough().optional(),
    chat: z.object({ id: z.number().int(), type: z.string() }).passthrough(),
    text: z.string().optional()
  }).passthrough().optional(),
  callback_query: z.object({
    id: z.string(),
    from: z.object({
      id: z.number().int().positive(), first_name: z.string().min(1),
      last_name: z.string().optional(), username: z.string().optional()
    }).passthrough(),
    data: z.string().optional()
  }).passthrough().optional()
}).passthrough();

export interface TelegramHandlers {
  createListing(identity: TelegramIdentity, input: { title: string; description: string; priceUsd: string }): Promise<{ id: string; shareUrl: string }>;
  createDeal(identity: TelegramIdentity, listingId: string, updateId: number): Promise<{ id: string; amountUsd: string }>;
}

export class TelegramBotAdapter implements NotificationPort {
  public readonly bot: Bot;
  private readonly config: AppConfig;
  private readonly handlers: TelegramHandlers;
  private readonly rateLimiter: RateLimitPort;
  private readonly allowedWebhookPath: Buffer;
  private readonly expectedWebhookToken: Buffer;

  public constructor(appConfig: AppConfig, handlers: TelegramHandlers, rateLimiter: RateLimitPort) {
    this.config = appConfig;
    this.handlers = handlers;
    this.rateLimiter = rateLimiter;
    this.bot = new Bot(appConfig.telegramBotToken, {
      botInfo: {
        id: Number(appConfig.telegramBotToken.split(":")[0]),
        is_bot: true,
        first_name: "Vouch",
        username: appConfig.telegramBotUsername ?? "Ivouch_bot",
        active_usernames: appConfig.telegramBotUsername ? [appConfig.telegramBotUsername] : ["Ivouch_bot"],
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_guest_queries: false,
        supports_inline_queries: false,
        needs_inline_query_location: false,
        can_connect_to_business: false,
        has_main_web_app: false,
        has_topics_enabled: false,
        has_topic_sidebar: false,
        allows_users_to_create_topics: false,
        can_manage_bots: false,
        supports_join_request_queries: false
      }
    });
    this.allowedWebhookPath = Buffer.from(appConfig.telegramWebhookPathSecret);
    this.expectedWebhookToken = Buffer.from(appConfig.telegramWebhookToken);
    this.bot.command("sell", async (context) => this.handleSell(context));
    this.bot.command("buy", async (context) => this.handleBuy(context));
    this.bot.command("start", async (context) => {
      await context.reply("Welcome to Vouch — a marketplace for strangers to buy and sell.\n\nTestnet-only Telegram Mini App for buyer-seller chat and RUSD escrow on CKB, with seller payout over Fiber.\n\nUse /sell to create a listing or /buy with a listing link to start an escrow deal.");
    });
    this.bot.catch(() => undefined);
  }

  public async init(): Promise<void> {
    await this.bot.init();
    try {
      await this.bot.api.setMyDescription("Market place for strangers to buy and sell.");
      await this.bot.api.setMyShortDescription("Market place for strangers to buy and sell.");
    } catch {
      return;
    }
  }

  public registerWebhook(app: FastifyInstance): void {
    app.post("/telegram/webhook/:secret", async (request, reply) => {
      if (!this.config.telegramWebhookEnabled) {
        return reply.code(404).send({ error: "not_found" });
      }
      const pathSecret = (request.params as { secret?: unknown }).secret;
      const headerSecret = request.headers["x-telegram-bot-api-secret-token"];
      if (typeof pathSecret !== "string" || !constantEqual(Buffer.from(pathSecret), this.allowedWebhookPath) ||
          typeof headerSecret !== "string" || !constantEqual(Buffer.from(headerSecret), this.expectedWebhookToken)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      const parsed = webhookUpdateSchema.parse(request.body);
      if (!this.bot.isInited()) await this.bot.init();
      await this.bot.handleUpdate(parsed as unknown as Update);
      return reply.code(200).send({ ok: true });
    });
  }

  public async sendDealMessage(telegramId: string, text: string, dealId: string): Promise<void> {
    const deepLink = this.miniAppLink("deal_" + dealId);
    try {
      await this.bot.api.sendMessage(Number(telegramId), text, {
        reply_markup: new InlineKeyboard().url("Open in Vouch", deepLink)
      });
    } catch {
      return;
    }
  }

  public async sendListingCard(chatId: string, title: string, priceUsd: string, listingId: string): Promise<void> {
    await this.bot.api.sendMessage(chatId, title + " — $" + priceUsd + " CKB", {
      reply_markup: new InlineKeyboard().url("Open in Vouch", this.miniAppLink("listing_" + listingId))
    });
  }

  private async handleSell(context: Context): Promise<void> {
    const identity = identityFromContext(context);
    if (!await this.rateLimiter.consume("telegram-command:" + identity.telegramId, identity.telegramId)) {
      await context.reply("Too many requests. Please wait a minute and try again.");
      return;
    }
    const text = context.message?.text ?? "";
    const commandText = text.replace(/^\/sell(?:@[A-Za-z0-9_]+)?\s*/i, "");
    const [priceUsd, title, ...descriptionParts] = commandText.split("|").map((part) => part.trim());
    const parsed = commandListingSchema.safeParse({ priceUsd, title, description: descriptionParts.join(" | ") });
    if (!parsed.success) {
      await context.reply("Use /sell <price> | <title> | <description>.");
      return;
    }
    const listing = await this.handlers.createListing(identity, parsed.data);
    const keyboard = new InlineKeyboard().url("Open in Vouch", this.miniAppLink("listing_" + listing.id));
    await context.reply("Listing created: " + parsed.data.title + " — $" + parsed.data.priceUsd + " CKB", { reply_markup: keyboard });
  }

  private async handleBuy(context: Context): Promise<void> {
    const identity = identityFromContext(context);
    if (!await this.rateLimiter.consume("telegram-command:" + identity.telegramId, identity.telegramId)) {
      await context.reply("Too many requests. Please wait a minute and try again.");
      return;
    }
    const text = context.message?.text ?? "";
    const link = text.replace(/^\/buy(?:@[A-Za-z0-9_]+)?\s*/i, "").trim();
    const match = /(?:\/l\/|listing[_=/])([0-9a-f]{24})(?:\b|$)/i.exec(link);
    if (!match?.[1]) {
      await context.reply("Use /buy with a Vouch listing link.");
      return;
    }
    const deal = await this.handlers.createDeal(identity, match[1].toLowerCase(), context.update.update_id);
    await context.reply("Deal created for $" + deal.amountUsd + " RUSD. Fund it in the Vouch Mini App.", {
      reply_markup: new InlineKeyboard().url("Open deal", this.miniAppLink("deal_" + deal.id))
    });
  }

  private miniAppLink(startParameter: string): string {
    if (this.config.telegramBotUsername) {
      return "https://t.me/" + this.config.telegramBotUsername + "?startapp=" + encodeURIComponent(startParameter);
    }
    return this.config.publicAppUrl + "/?startapp=" + encodeURIComponent(startParameter);
  }
}

const identityFromContext = (context: Context): TelegramIdentity => {
  const user = context.from;
  if (!user) {
    throw new Error("Telegram command has no user identity.");
  }
  return {
    telegramId: String(user.id),
    firstName: user.first_name,
    lastName: user.last_name ?? null,
    username: user.username ?? null,
    photoUrl: null,
    authDate: Math.floor(Date.now() / 1000)
  };
};

const constantEqual = (left: Buffer, right: Buffer): boolean => {
  if (left.length !== right.length) return false;
  return timingSafeEqual(createHmac("sha256", "vouch-webhook-compare").update(left).digest(),
    createHmac("sha256", "vouch-webhook-compare").update(right).digest());
};
