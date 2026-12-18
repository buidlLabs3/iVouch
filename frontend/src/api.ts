const b64urlToBuffer = (value: string): ArrayBuffer => {
  const pad = "=".repeat((4 - (value.length % 4)) % 4);
  const b64 = (value + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out.buffer;
};
const bufferToB64url = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer);
  let str = "";
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export type DealState = "DRAFT" | "AWAITING_FUND" | "FUNDED" | "RELEASED" | "REFUNDED" | "DISPUTED";

export interface Wallet {
  id: string;
  type: "telegram" | "ckb";
  label: string | null;
  address: string;
  isDefault: boolean;
  createdAt: string;
}

export interface User {
  id: string;
  telegramId: string;
  telegramUsername?: string | null;
  vouchName: string | null;
  photoUrl?: string | null;
  firstName: string;
  lastName: string | null;
  ckbAddress: string | null;
  fiberPubkey: string | null;
  hasPasskey?: boolean;
  passkeyCredentialId?: string | null;
  wallets: Wallet[];
  isArbiter?: boolean;
}

export interface PublicUser {
  id: string;
  vouchName: string | null;
  firstName: string;
}

export interface Listing {
  id: string;
  title: string;
  description: string;
  priceUsd: string;
  currency: string;
  seller: PublicUser;
  shareUrl: string;
  status?: "ACTIVE" | "HIDDEN" | "SOLD";
  createdAt: string;
  updatedAt?: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface Deal {
  id: string;
  listingId: string;
  buyerId: string;
  sellerId: string;
  state: DealState;
  escrowAddress: string;
  escrowMinimumCapacityShannons: string;
  escrowTimeoutBlock: string;
  amountUsd: string;
  currency: string;
  timeoutAt: string;
  fundedAt: string | null;
  releasedAt: string | null;
  refundedAt: string | null;
  fundingTxHash: string | null;
  fundingOutputIndex: string | null;
  releaseTxHash: string | null;
  releaseDestination: "SELLER" | "PLATFORM" | null;
  refundTxHash: string | null;
  payoutPaymentHash: string | null;
  payoutConfirmedAt: string | null;
  payoutAttempts: number;
  invoiceSubmitted: boolean;
  sellerSignatureOnFile: boolean;
  buyerLockHash: string;
  sellerLockHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface DealDetail extends Deal {
  listing: { id: string; title: string; description: string; priceUsd: string; currency: string };
  buyer: PublicUser;
  seller: PublicUser & { fiberPubkey: string | null };
  dispute: {
    reason: string;
    openedById: string;
    resolution: "RELEASE" | "REFUND" | null;
    pendingResolution?: "RELEASE" | "REFUND" | null;
  } | null;
}

export interface Message {
  id: string;
  dealId: string;
  senderId: string | null;
  body: string;
  kind: "TEXT" | "ORDER" | "SYSTEM";
  createdAt: string;
}

export interface Receipt {
  id: string;
  dealId: string;
  payload: Record<string, string | number | boolean | null>;
  htmlPath: string;
}

export interface FiberPayment {
  paymentHash: string;
  status: "Created" | "InFlight" | "Success" | "Failed" | "Cancelled";
  createdAt: number | null;
  lastUpdatedAt: number | null;
  failedError: string | null;
  fee: string | null;
}

export interface FundingInstructions {
  dealId: string;
  state: DealState;
  fundingAddress: string;
  amount: string;
  amountHex: string;
  currency: string;
  rusdTypeScript: { code_hash: string; hash_type: string; args: string };
  minimumCkbCapacityShannons: string;
  minimumCkbCapacity: string;
  timeoutAt: string;
}

export interface AppConfig {
  network: string;
  botUsername: string | null;
  escrowConfigured: boolean;
  dealTimeoutHours: number;
  rusdDecimals: number;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  public constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export class NoInitDataError extends Error {
  public constructor() {
    super("Open Vouch from Telegram to sign in.");
    this.name = "NoInitDataError";
  }
}

interface RequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  auth?: boolean;
}

const parseError = async (response: Response): Promise<ApiError> => {
  let code = "request_failed";
  let message = "The request could not be completed.";
  try {
    const payload = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof payload.error === "string") code = payload.error;
    if (typeof payload.message === "string") message = payload.message;
  } catch {
    // Non-JSON error body: keep the generic message.
  }
  return new ApiError(response.status, code, message);
};

export class ApiClient {
  private readonly initData: string;
  private readonly base: string;
  private accessToken: string | null = null;
  private refreshing: Promise<void> | null = null;
  private reauthenticating = false;

  public constructor(initDataValue: string, base = "") {
    this.initData = initDataValue;
    this.base = base;
  }

  public async authenticate(): Promise<User> {
    if (!this.initData) throw new NoInitDataError();
    const result = await this.request<{ accessToken: string }>("POST", "/api/auth/telegram", {
      body: { initData: this.initData },
      auth: false
    });
    this.accessToken = result.accessToken;
    return this.me();
  }

  public async me(): Promise<User> {
    return this.request<User>("GET", "/api/me");
  }

  public async createWallet(): Promise<{ privateKey: string; address: string }> {
    return this.request<{ privateKey: string; address: string }>("POST", "/api/wallets/create");
  }

  public async balance(): Promise<{ address: string | null; ckbShannons: string; rusdAmount: string; fiberShannons?: string }> {
    return this.request<{ address: string | null; ckbShannons: string; rusdAmount: string; fiberShannons?: string }>("GET", "/api/balance");
  }

  public async updateProfile(patch: { vouchName?: string; ckbAddress?: string | null; fiberPubkey?: string | null; wallets?: Array<{ id?: string; type: "telegram" | "ckb"; label?: string | null; address: string; isDefault?: boolean }> }): Promise<User> {
    return this.request<User>("PATCH", "/api/me", { body: patch });
  }

  public async passkeyRegisterOptions(): Promise<any> {
    return this.request<any>("POST", "/api/passkeys/register/options");
  }

  public async passkeyRegisterVerify(response: unknown): Promise<{ verified: boolean }> {
    return this.request<{ verified: boolean }>("POST", "/api/passkeys/register/verify", { body: { response } });
  }

  public async passkeyAuthOptions(): Promise<{ options: any; challengeToken: string }> {
    return this.request<{ options: any; challengeToken: string }>("POST", "/api/passkeys/auth/options", { auth: false });
  }

  public async passkeyAuthVerify(challengeToken: string, response: unknown): Promise<{ accessToken: string; user: User }> {
    const result = await this.request<{ accessToken: string; user: User }>("POST", "/api/passkeys/auth/verify", { body: { challengeToken, response }, auth: false });
    this.accessToken = result.accessToken;
    return result;
  }

  public setAccessToken(token: string): void {
    this.accessToken = token;
  }

  public getAccessToken(): string | null {
    return this.accessToken;
  }

  public async passkeyHandoffComplete(handoffId: string, challengeToken: string, response: unknown): Promise<{ verified: boolean }> {
    return this.request<{ verified: boolean }>("POST", "/api/passkeys/handoff/complete", { body: { handoffId, challengeToken, response }, auth: false });
  }

  public async passkeyHandoffStatus(handoffId: string): Promise<{ status: "pending" | "done"; accessToken?: string }> {
    return this.request<{ status: "pending" | "done"; accessToken?: string }>("GET", "/api/passkeys/handoff/status?handoffId=" + encodeURIComponent(handoffId), { auth: false });
  }

  public async verifyPasskey(): Promise<User> {
    if (!window.PublicKeyCredential) {
      throw new Error("Passkeys are not supported by this browser.");
    }
    if (!window.isSecureContext) {
      throw new Error("Passkeys need a secure (HTTPS) connection.");
    }
    if (!navigator.credentials?.get) {
      throw new Error("Passkeys are not available in this browser. Open Vouch in Chrome/Safari.");
    }
    const { options, challengeToken } = await this.passkeyAuthOptions();
    // Prefer the credential already linked to this account so the authenticator
    // does not pick a stale credential left over from a previous database.
    let preferredCredentialId: string | null = null;
    try {
      const u = await this.me();
      preferredCredentialId = u?.passkeyCredentialId ?? null;
    } catch { /* ignore */ }
    const publicKey: any = { ...options };
    publicKey.challenge = b64urlToBuffer(options.challenge);
    if (preferredCredentialId) {
      publicKey.allowCredentials = [{ type: "public-key", id: b64urlToBuffer(preferredCredentialId), transports: ["internal"] }];
    } else if (Array.isArray(options.allowCredentials)) {
      publicKey.allowCredentials = options.allowCredentials.map((c: any) => ({ ...c, id: b64urlToBuffer(c.id) }));
    }
    const cred = (await navigator.credentials.get({ publicKey })) as any;
    if (!cred) throw new Error("Passkey authentication was cancelled.");
    const response = cred.response as any;
    const json = {
      id: cred.id,
      rawId: bufferToB64url(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: bufferToB64url(response.clientDataJSON),
        authenticatorData: response.authenticatorData ? bufferToB64url(response.authenticatorData) : null,
        signature: response.signature ? bufferToB64url(response.signature) : null,
        userHandle: response.userHandle ? bufferToB64url(response.userHandle) : null
      },
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {}
    };
    const result = await this.passkeyAuthVerify(challengeToken, json);
    return result.user;
  }

  public async config(): Promise<AppConfig> {
    return this.request<AppConfig>("GET", "/api/config", { auth: false });
  }

  public async listings(cursor?: string): Promise<Page<Listing>> {
    const query = new URLSearchParams({ limit: "20" });
    if (cursor) query.set("cursor", cursor);
    return this.request<Page<Listing>>("GET", "/api/listings?" + query.toString(), { auth: false });
  }

  public async myListings(cursor?: string): Promise<Page<Listing>> {
    const query = new URLSearchParams({ limit: "20" });
    if (cursor) query.set("cursor", cursor);
    return this.request<Page<Listing>>("GET", "/api/me/listings?" + query.toString());
  }

  public async listing(id: string): Promise<Listing> {
    return this.request<Listing>("GET", "/api/listings/" + encodeURIComponent(id), { auth: false });
  }

  public async createListing(input: { title: string; description: string; priceUsd: string }): Promise<Listing> {
    return this.request<Listing>("POST", "/api/listings", { body: input });
  }

  public async updateListing(id: string, patch: { title?: string; description?: string; priceUsd?: string; status?: "ACTIVE" | "HIDDEN" }): Promise<Listing> {
    return this.request<Listing>("PATCH", "/api/listings/" + encodeURIComponent(id), { body: patch });
  }

  public async createDeal(listingId: string, idempotencyKey: string): Promise<Deal> {
    return this.request<Deal>("POST", "/api/listings/" + encodeURIComponent(listingId) + "/deals", { idempotencyKey });
  }

  public async deals(state?: DealState): Promise<Page<DealDetail>> {
    const query = new URLSearchParams({ limit: "20" });
    if (state) query.set("state", state);
    return this.request("GET", "/api/deals?" + query.toString());
  }

  public async deal(id: string): Promise<DealDetail> {
    return this.request<DealDetail>("GET", "/api/deals/" + encodeURIComponent(id));
  }

  public async requestPayment(id: string, idempotencyKey: string): Promise<FundingInstructions> {
    return this.request<FundingInstructions>("POST", "/api/deals/" + encodeURIComponent(id) + "/payments", { idempotencyKey, body: {} });
  }

  public async checkFunding(id: string): Promise<{ funded: boolean; confirmations?: number; txHash?: string }> {
    return this.request<{ funded: boolean; confirmations?: number; txHash?: string }>("POST", "/api/deals/" + encodeURIComponent(id) + "/check-funding");
  }

  public async messages(id: string): Promise<Page<Message>> {
    return this.request<Page<Message>>("GET", "/api/deals/" + encodeURIComponent(id) + "/messages?limit=100");
  }

  public async sendMessage(id: string, body: string): Promise<Message> {
    return this.request<Message>("POST", "/api/deals/" + encodeURIComponent(id) + "/messages", { body: { body } });
  }

  public async submitInvoice(id: string, invoice: string): Promise<void> {
    await this.request<void>("POST", "/api/deals/" + encodeURIComponent(id) + "/payout-invoice", { body: { invoice } });
  }

  public async approveRelease(id: string, signature: string): Promise<void> {
    await this.request<void>("POST", "/api/deals/" + encodeURIComponent(id) + "/approve-release", { body: { signature } });
  }

  public async releaseChallenge(id: string, mode: "seller" | "platform" = "seller"): Promise<{
    message: string;
    mode: "seller" | "platform";
    signingMethod: string;
    requiredSignatures: string[];
  }> {
    return this.request("GET", "/api/deals/" + encodeURIComponent(id) + "/release-challenge?mode=" + mode);
  }

  public async refundChallenge(id: string): Promise<{ message: string; signingMethod: string; requiredSignatures: string[] }> {
    return this.request("GET", "/api/deals/" + encodeURIComponent(id) + "/refund-challenge");
  }

  public async release(
    id: string,
    idempotencyKey: string,
    signatures: { buyerSignature: string; sellerSignature?: string; platformSignature?: string }
  ): Promise<{ dealId: string; releaseTxHash: string; confirmationPending: boolean }> {
    return this.request("POST", "/api/deals/" + encodeURIComponent(id) + "/release", { idempotencyKey, body: signatures });
  }

  public async openDispute(id: string, idempotencyKey: string, reason: string): Promise<{ id: string }> {
    return this.request("POST", "/api/deals/" + encodeURIComponent(id) + "/disputes", { idempotencyKey, body: { reason } });
  }

  public async resolveDispute(
    id: string,
    resolution: "RELEASE" | "REFUND",
    signatures?: { buyerSignature?: string; sellerSignature?: string; platformSignature?: string }
  ): Promise<{ dealId: string; resolution: string; transactionHash: string }> {
    return this.request("POST", "/api/deals/" + encodeURIComponent(id) + "/disputes/resolve", {
      body: { resolution, ...signatures }
    });
  }

  public async receiptForDeal(id: string): Promise<Receipt> {
    return this.request<Receipt>("GET", "/api/deals/" + encodeURIComponent(id) + "/receipt");
  }

  public async retryPayout(id: string): Promise<void> {
    await this.request<void>("POST", "/api/deals/" + encodeURIComponent(id) + "/retry-payout");
  }

  public async fiberPayments(): Promise<FiberPayment[]> {
    const result = await this.request<{ items: FiberPayment[] }>("GET", "/api/fiber/payments");
    return result.items ?? [];
  }

  public async shareReceipt(receiptId: string): Promise<{ url: string; expiresAt: string }> {
    return this.request("POST", "/api/receipts/" + encodeURIComponent(receiptId) + "/share", { body: {} });
  }

  private async refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const response = await fetch(this.base + "/api/auth/refresh", {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-init-data": this.initData },
          body: "{}",
          credentials: "same-origin"
        });
        if (!response.ok) throw await parseError(response);
        const payload = (await response.json()) as { accessToken: string };
        this.accessToken = payload.accessToken;
      })().finally(() => {
        this.refreshing = null;
      });
    }
    await this.refreshing;
  }

  private async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const send = async (): Promise<Response> => {
      const headers: Record<string, string> = { "x-telegram-init-data": this.initData };
      if (options.body !== undefined) headers["content-type"] = "application/json";
      if (this.accessToken && options.auth !== false) headers["authorization"] = "Bearer " + this.accessToken;
      if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;
      return fetch(this.base + path, {
        method,
        headers,
        credentials: "same-origin",
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
      });
    };
    let response = await send();
    if (response.status === 401 && options.auth !== false && this.initData && !this.reauthenticating) {
      this.reauthenticating = true;
      let reauthed = false;
      try {
        try {
          await this.refresh();
          reauthed = true;
        } catch {
          try {
            await this.authenticate();
            reauthed = true;
          } catch {
            // Fall back to passkey-based recovery on the same device.
            try {
              if (window.PublicKeyCredential && navigator.credentials?.get) {
                const { options, challengeToken } = await this.passkeyAuthOptions();
                const publicKey: any = { ...options };
                publicKey.challenge = b64urlToBuffer(options.challenge);
                if (Array.isArray(options.allowCredentials)) {
                  publicKey.allowCredentials = options.allowCredentials.map((c: any) => ({ ...c, id: b64urlToBuffer(c.id) }));
                }
                const cred = (await navigator.credentials.get({ publicKey })) as any;
                if (cred) {
                  const response = cred.response as any;
                  const json = {
                    id: cred.id,
                    rawId: bufferToB64url(cred.rawId),
                    type: cred.type,
                    response: {
                      clientDataJSON: bufferToB64url(response.clientDataJSON),
                      authenticatorData: response.authenticatorData ? bufferToB64url(response.authenticatorData) : null,
                      signature: response.signature ? bufferToB64url(response.signature) : null,
                      userHandle: response.userHandle ? bufferToB64url(response.userHandle) : null
                    },
                    clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {}
                  };
                  await this.passkeyAuthVerify(challengeToken, json);
                  reauthed = true;
                }
              }
            } catch {
              reauthed = false;
            }
            if (!reauthed) reauthed = false;
          }
        }
      } finally {
        this.reauthenticating = false;
      }
      if (reauthed) {
        response = await send();
      }
    }
    if (!response.ok) throw await parseError(response);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
}

export const newIdempotencyKey = (prefix: string): string => {
  const random = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36);
  return prefix + "_" + random;
};
