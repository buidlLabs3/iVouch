import type { Decimal128, ObjectId } from "mongodb";

export type ListingStatus = "ACTIVE" | "HIDDEN" | "SOLD";
export type DealState = "DRAFT" | "AWAITING_FUND" | "FUNDED" | "RELEASED" | "REFUNDED" | "DISPUTED";
export type MessageKind = "TEXT" | "ORDER" | "SYSTEM";

export interface WalletDocument {
  id: string;
  type: "telegram" | "ckb";
  label: string | null;
  address: string;
  isDefault: boolean;
  createdAt: Date;
}

export interface UserDocument {
  _id: ObjectId;
  telegramId: string;
  telegramUsername: string | null;
  photoUrl: string | null;
  firstName: string;
  lastName: string | null;
  vouchName: string | null;
  fiberPubkey: string | null;
  fiberNodeRpcUrl: string | null;
  ckbAddress: string | null;
  wallets?: WalletDocument[];
  passkeyCredentialId?: string | null;
  passkeyPublicKey?: string | null;
  passkeyCounter?: number;
  passkeyTransports?: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface ListingDocument {
  _id: ObjectId;
  sellerId: ObjectId;
  title: string;
  description: string;
  priceUsd: Decimal128;
  currency: "CKB";
  status: ListingStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface DealDocument {
  _id: ObjectId;
  listingId: ObjectId;
  buyerId: ObjectId;
  sellerId: ObjectId;
  state: DealState;
  escrowAddress: string;
  escrowLockHash: string;
  escrowLockArgs: string;
  escrowMinimumCapacityShannons: string;
  escrowTimeoutBlock: string;
  amountUsd: Decimal128;
  timeoutAt: Date;
  fundedAt: Date | null;
  releasedAt: Date | null;
  refundedAt: Date | null;
  fundingTxHash: string | null;
  fundingOutputIndex: string | null;
  fundingCapacity: string | null;
  releaseTxHash: string | null;
  releaseDestination: "SELLER" | "PLATFORM" | null;
  refundTxHash: string | null;
  payoutInvoice: string | null;
  payoutPaymentHash: string | null;
  payoutConfirmedAt: Date | null;
  payoutAttempts?: number;
  payoutFailureReason?: string | null;
  sellerReleaseSignature: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessageDocument {
  _id: ObjectId;
  dealId: ObjectId;
  senderId: ObjectId | null;
  body: string;
  kind: MessageKind;
  createdAt: Date;
}

export interface DisputeDocument {
  _id: ObjectId;
  dealId: ObjectId;
  openedById: ObjectId;
  reason: string;
  resolvedById: ObjectId | null;
  resolution: "RELEASE" | "REFUND" | null;
  resolvedAt: Date | null;
  pendingResolution?: "RELEASE" | "REFUND" | null;
  pendingResolvedById?: ObjectId | null;
  pendingTxHash?: string | null;
  createdAt: Date;
}

export interface ReceiptDocument {
  _id: ObjectId;
  dealId: ObjectId;
  payload: Record<string, string | number | boolean | null>;
  htmlPath: string;
  createdAt: Date;
}

export interface AuditLogDocument {
  _id: ObjectId;
  actor: string;
  entity: "USER" | "LISTING" | "DEAL" | "DISPUTE" | "MESSAGE" | "RECEIPT";
  entityId: ObjectId;
  action: string;
  meta: Record<string, string | number | boolean | null>;
  createdAt: Date;
}

export interface IdempotencyDocument {
  _id: ObjectId;
  actorId: ObjectId;
  operation: string;
  key: string;
  response: Record<string, unknown>;
  createdAt: Date;
}
