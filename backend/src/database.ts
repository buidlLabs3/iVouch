import { MongoClient, ObjectId, type ClientSession, type Collection, type Db } from "mongodb";
import type {
  AuditLogDocument,
  DealDocument,
  DisputeDocument,
  IdempotencyDocument,
  ListingDocument,
  MessageDocument,
  ReceiptDocument,
  UserDocument
} from "./models.js";

export interface Collections {
  users: Collection<UserDocument>;
  listings: Collection<ListingDocument>;
  deals: Collection<DealDocument>;
  messages: Collection<MessageDocument>;
  disputes: Collection<DisputeDocument>;
  receipts: Collection<ReceiptDocument>;
  auditLogs: Collection<AuditLogDocument>;
  idempotency: Collection<IdempotencyDocument>;
}

export class Database {
  readonly client: MongoClient;
  readonly db: Db;
  readonly collections: Collections;

  private constructor(client: MongoClient, db: Db) {
    this.client = client;
    this.db = db;
    this.collections = {
      users: db.collection<UserDocument>("users"),
      listings: db.collection<ListingDocument>("listings"),
      deals: db.collection<DealDocument>("deals"),
      messages: db.collection<MessageDocument>("messages"),
      disputes: db.collection<DisputeDocument>("disputes"),
      receipts: db.collection<ReceiptDocument>("receipts"),
      auditLogs: db.collection<AuditLogDocument>("audit_log"),
      idempotency: db.collection<IdempotencyDocument>("idempotency")
    };
  }

  public static async connect(uri: string): Promise<Database> {
    const client = new MongoClient(uri, {
      appName: "Vouch",
      maxPoolSize: 30,
      minPoolSize: 2,
      retryWrites: true,
      serverSelectionTimeoutMS: 10000
    });
    await client.connect();
    const dbName = new URL(uri).pathname.slice(1).split("?")[0] || "vouch";
    const database = new Database(client, client.db(decodeURIComponent(dbName)));
    await database.createIndexes();
    return database;
  }

  public async createIndexes(): Promise<void> {
    const c = this.collections;
    await Promise.all([
      c.users.createIndex({ telegramId: 1 }, { unique: true, name: "users_telegram_id_unique" }),
      c.users.createIndex({ vouchName: 1 }, {
        unique: true,
        name: "users_vouch_name_unique",
        partialFilterExpression: { vouchName: { $type: "string" } }
      }),
      c.users.createIndex({ fiberPubkey: 1 }, { sparse: true, name: "users_fiber_pubkey" }),
      c.listings.createIndex({ sellerId: 1, createdAt: -1 }, { name: "listings_seller_created" }),
      c.listings.createIndex({ status: 1, createdAt: -1, _id: -1 }, { name: "listings_status_created" }),
      c.deals.createIndex({ escrowAddress: 1 }, { unique: true, name: "deals_escrow_address_unique" }),
      c.deals.createIndex({ listingId: 1, createdAt: -1 }, { name: "deals_listing_created" }),
      c.deals.createIndex({ buyerId: 1, createdAt: -1, _id: -1 }, { name: "deals_buyer_created" }),
      c.deals.createIndex({ sellerId: 1, createdAt: -1, _id: -1 }, { name: "deals_seller_created" }),
      c.deals.createIndex({ state: 1, timeoutAt: 1 }, { name: "deals_state_timeout" }),
      c.deals.createIndex({ state: 1, updatedAt: 1 }, { name: "deals_state_updated" }),
      c.messages.createIndex({ dealId: 1, createdAt: -1, _id: -1 }, { name: "messages_deal_created" }),
      c.messages.createIndex({ senderId: 1, createdAt: -1 }, { name: "messages_sender_created" }),
      c.disputes.createIndex({ dealId: 1 }, { unique: true, name: "disputes_deal_unique" }),
      c.disputes.createIndex({ openedById: 1, createdAt: -1 }, { name: "disputes_opened_by_created" }),
      c.disputes.createIndex({ resolvedById: 1, resolvedAt: -1 }, { name: "disputes_resolved_by_date" }),
      c.receipts.createIndex({ dealId: 1 }, { unique: true, name: "receipts_deal_unique" }),
      c.auditLogs.createIndex({ entity: 1, entityId: 1, createdAt: -1 }, { name: "audit_entity_created" }),
      c.auditLogs.createIndex({ actor: 1, createdAt: -1 }, { name: "audit_actor_created" }),
      c.idempotency.createIndex({ actorId: 1, operation: 1, key: 1 }, { unique: true, name: "idempotency_actor_operation_key" }),
      c.idempotency.createIndex({ createdAt: 1 }, { expireAfterSeconds: 2592000, name: "idempotency_ttl" })
    ]);
  }

  public async transaction<T>(operation: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = this.client.startSession();
    try {
      let result!: T;
      let completed = false;
      await session.withTransaction(async () => {
        result = await operation(session);
        completed = true;
      });
      if (!completed) {
        throw new Error("MongoDB transaction completed without a result.");
      }
      return result;
    } finally {
      await session.endSession();
    }
  }

  public async close(): Promise<void> {
    await this.client.close();
  }
}

export const toObjectId = (id: string): ObjectId | null => ObjectId.isValid(id) ? new ObjectId(id) : null;
