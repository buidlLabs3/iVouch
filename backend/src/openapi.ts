/**
 * A compact, hand-maintained OpenAPI description of the public API. It is
 * intentionally limited to route contracts that a Mini App client needs; the
 * zod schemas under `modules/` remain the source of truth for validation.
 */
export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Vouch API",
    version: "1.0.0",
    description: "Marketplace for strangers to buy and sell. Testnet-only buyer/seller chat with RUSD escrow on CKB and Fiber seller payouts."
  },
  servers: [{ url: "/", description: "This deployment" }],
  components: {
    securitySchemes: {
      accessToken: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      telegramInitData: { type: "apiKey", in: "header", name: "X-Telegram-Init-Data" }
    },
    parameters: {
      IdempotencyKey: {
        name: "Idempotency-Key",
        in: "header",
        required: true,
        schema: { type: "string", minLength: 8, maxLength: 128, pattern: "^[A-Za-z0-9._:-]+$" }
      },
      Cursor: { name: "cursor", in: "query", required: false, schema: { type: "string", maxLength: 512 } },
      Limit: { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50, default: 20 } }
    },
    schemas: {
      Error: {
        type: "object",
        required: ["error", "message"],
        properties: { error: { type: "string" }, message: { type: "string" } }
      },
      User: {
        type: "object",
        properties: {
          id: { type: "string" },
          telegramId: { type: "string" },
          vouchName: { type: ["string", "null"] },
          firstName: { type: "string" },
          lastName: { type: ["string", "null"] },
          ckbAddress: { type: ["string", "null"] },
          fiberPubkey: { type: ["string", "null"] },
          wallets: { type: "array" }
        }
      },
      Listing: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          priceUsd: { type: "string" },
          currency: { type: "string", enum: ["RUSD"] },
          status: { type: "string", enum: ["ACTIVE", "HIDDEN", "SOLD"] },
          shareUrl: { type: "string", format: "uri" },
          createdAt: { type: "string", format: "date-time" }
        }
      },
      Deal: {
        type: "object",
        properties: {
          id: { type: "string" },
          state: { type: "string", enum: ["DRAFT", "AWAITING_FUND", "FUNDED", "RELEASED", "REFUNDED", "DISPUTED"] },
          escrowAddress: { type: "string" },
          amountUsd: { type: "string" },
          currency: { type: "string", enum: ["RUSD"] },
          timeoutAt: { type: "string", format: "date-time" },
          fundingTxHash: { type: ["string", "null"] },
          releaseTxHash: { type: ["string", "null"] },
          releaseDestination: { type: ["string", "null"], enum: ["SELLER", "PLATFORM", null] },
          refundTxHash: { type: ["string", "null"] },
          payoutPaymentHash: { type: ["string", "null"] }
        }
      }
    }
  },
  paths: {
    "/health": { get: { summary: "Liveness", responses: { "200": { description: "API is up" } } } },
    "/ready": {
      get: {
        summary: "Readiness including MongoDB, Redis, CKB RPC, and Fiber RPC",
        responses: {
          "200": { description: "All dependencies reachable" },
          "503": { description: "One or more dependencies unavailable" }
        }
      }
    },
    "/api/auth/telegram": {
      post: {
        summary: "Exchange Telegram Mini App initData for an access token and refresh cookie",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["initData"], properties: { initData: { type: "string" } } } } }
        },
        responses: {
          "200": { description: "Access token and current user" },
          "400": { description: "Invalid initData", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }
        }
      }
    },
    "/api/auth/refresh": {
      post: {
        summary: "Rotate the refresh cookie; requires fresh initData",
        security: [{ telegramInitData: [] }],
        responses: { "200": { description: "New access token" }, "401": { description: "Session expired" } }
      }
    },
    "/api/auth/logout": { post: { summary: "Revoke the refresh session", security: [{ telegramInitData: [] }], responses: { "204": { description: "Logged out" } } } },
    "/api/me": {
      get: { summary: "Current profile and payout readiness", security: [{ accessToken: [], telegramInitData: [] }], responses: { "200": { description: "User" }, "401": { description: "Unauthorized" } } },
      patch: {
        summary: "Update vouchName, ckbAddress, or fiberPubkey",
        security: [{ accessToken: [], telegramInitData: [] }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  vouchName: { type: "string", pattern: "^[a-z0-9_]{3,24}$" },
                  ckbAddress: { type: ["string", "null"], minLength: 20, maxLength: 128 },
                  fiberPubkey: { type: ["string", "null"], pattern: "^0x(?:02|03)[0-9a-fA-F]{64}$" }
                }
              }
            }
          }
        },
        responses: { "200": { description: "Updated user" }, "409": { description: "vouch_name_taken" } }
      }
    },
    "/api/listings": {
      get: {
        summary: "Public active listings",
        parameters: [{ $ref: "#/components/parameters/Limit" }, { $ref: "#/components/parameters/Cursor" }],
        responses: { "200": { description: "Paginated listings" } }
      },
      post: {
        summary: "Create a listing",
        security: [{ accessToken: [], telegramInitData: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["title", "description", "priceUsd"],
                properties: {
                  title: { type: "string", minLength: 3, maxLength: 120 },
                  description: { type: "string", minLength: 10, maxLength: 4000 },
                  priceUsd: { type: "string", pattern: "^(0|[1-9][0-9]*)(?:\\.[0-9]{1,2})?$" }
                }
              }
            }
          }
        },
        responses: { "201": { description: "Created listing" } }
      }
    },
    "/api/me/listings": {
      get: {
        summary: "Listings owned by the caller, including hidden ones",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ $ref: "#/components/parameters/Limit" }, { $ref: "#/components/parameters/Cursor" }],
        responses: { "200": { description: "Paginated owned listings" } }
      }
    },
    "/api/listings/{listingId}": {
      get: { summary: "Public listing detail", parameters: [{ name: "listingId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Listing" }, "404": { description: "Not found" } } },
      patch: {
        summary: "Edit a listing or change its visibility",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "listingId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  title: { type: "string", minLength: 3, maxLength: 120 },
                  description: { type: "string", minLength: 10, maxLength: 4000 },
                  priceUsd: { type: "string" },
                  status: { type: "string", enum: ["ACTIVE", "HIDDEN"] }
                }
              }
            }
          }
        },
        responses: { "200": { description: "Updated listing" }, "403": { description: "Not the seller" } }
      }
    },
    "/l/{listingId}": { get: { summary: "Public JSON share payload", parameters: [{ name: "listingId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Listing share payload" } } } },
    "/api/listings/{listingId}/deals": {
      post: {
        summary: "Create an escrow deal from a listing",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "listingId", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/IdempotencyKey" }],
        responses: { "201": { description: "Created deal" }, "409": { description: "ckb_address_required, platform_lock_not_configured, self_purchase" } }
      }
    },
    "/api/deals": {
      get: {
        summary: "Deals visible to the caller",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [
          { $ref: "#/components/parameters/Limit" },
          { $ref: "#/components/parameters/Cursor" },
          { name: "state", in: "query", schema: { type: "string", enum: ["DRAFT", "AWAITING_FUND", "FUNDED", "RELEASED", "REFUNDED", "DISPUTED"] } }
        ],
        responses: { "200": { description: "Paginated deals" } }
      }
    },
    "/api/deals/{dealId}": {
      get: { summary: "Deal detail", security: [{ accessToken: [], telegramInitData: [] }], parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Deal with participants" } } }
    },
    "/api/deals/{dealId}/payments": {
      post: {
        summary: "Request funding instructions and move a draft deal to AWAITING_FUND",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/IdempotencyKey" }],
        responses: { "200": { description: "Funding address, exact amount, capacity, type script" } }
      }
    },
    "/api/deals/{dealId}/payout-invoice": {
      post: {
        summary: "Submit the seller's verified Fiber invoice",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["invoice"], properties: { invoice: { type: "string" } } } } } },
        responses: { "204": { description: "Invoice accepted" }, "409": { description: "fiber_pubkey_required or verification failure" } }
      }
    },
    "/api/deals/{dealId}/release-challenge": {
      get: {
        summary: "CKB personal-message challenge to sign",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [
          { name: "dealId", in: "path", required: true, schema: { type: "string" } },
          { name: "mode", in: "query", schema: { type: "string", enum: ["seller", "platform"], default: "seller" },
            description: "seller pays the seller's CKB lock directly; platform settles over Fiber" }
        ],
        responses: { "200": { description: "Challenge text, mode, and required signatures" }, "403": { description: "Platform mode is restricted to the arbiter" } }
      }
    },
    "/api/deals/{dealId}/refund-challenge": {
      get: {
        summary: "Arbiter refund challenge to sign",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "Challenge text" }, "403": { description: "Not the arbiter" }, "404": { description: "No open dispute" } }
      }
    },
    "/api/deals/{dealId}/release": {
      post: {
        summary: "Submit the co-signed escrow release",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["buyerSignature"],
                properties: {
                  buyerSignature: { type: "string", pattern: "^0x[0-9a-fA-F]{130}$" },
                  sellerSignature: { type: "string", pattern: "^0x[0-9a-fA-F]{130}$" },
                  platformSignature: { type: "string", pattern: "^0x[0-9a-fA-F]{130}$" }
                }
              }
            }
          }
        },
        responses: { "202": { description: "Release submitted with releaseDestination; confirmationPending is true" }, "409": { description: "cosignature_required, seller_invoice_required, escrow_cell_spent" } }
      }
    },
    "/api/deals/{dealId}/messages": {
      get: {
        summary: "Deal chat history",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } }, { $ref: "#/components/parameters/Cursor" }],
        responses: { "200": { description: "Messages" } }
      },
      post: {
        summary: "Send a chat message and notify the counterparty",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["body"], properties: { body: { type: "string", minLength: 1, maxLength: 4000 } } } } } },
        responses: { "201": { description: "Message" } }
      }
    },
    "/api/deals/{dealId}/disputes": {
      post: {
        summary: "Open a dispute",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }, { $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["reason"], properties: { reason: { type: "string", minLength: 10, maxLength: 2000 } } } } } },
        responses: { "201": { description: "Dispute" } }
      }
    },
    "/api/deals/{dealId}/disputes/resolve": {
      post: {
        summary: "Arbiter resolution (RELEASE needs buyer + co-signature; REFUND needs the platform signature)",
        security: [{ accessToken: [], telegramInitData: [] }],
        parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "202": { description: "Resolution submitted" }, "403": { description: "Not the arbiter" }, "409": { description: "missing signatures or seller_invoice_required" } }
      }
    },
    "/api/deals/{dealId}/receipt": {
      get: { summary: "Receipt for a completed deal", security: [{ accessToken: [], telegramInitData: [] }], parameters: [{ name: "dealId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Receipt" }, "404": { description: "Not yet generated" } } }
    },
    "/api/receipts/{receiptId}": {
      get: { summary: "Receipt by id (participants only)", security: [{ accessToken: [], telegramInitData: [] }], parameters: [{ name: "receiptId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Receipt" }, "403": { description: "Not a participant" } } }
    },
    "/api/receipts/{receiptId}/share": {
      post: { summary: "Create a 15-minute browser link to the receipt HTML", security: [{ accessToken: [], telegramInitData: [] }], parameters: [{ name: "receiptId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Signed URL and expiry" } } }
    },
    "/api/receipts/{receiptId}/html": {
      get: {
        summary: "Printable receipt HTML; accepts a signed token instead of Mini App headers",
        parameters: [{ name: "receiptId", in: "path", required: true, schema: { type: "string" } }, { name: "token", in: "query", schema: { type: "string" } }],
        responses: { "200": { description: "HTML receipt" }, "401": { description: "No session and no valid token" } }
      }
    }
  }
} as const;
