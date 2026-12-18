# Vouch

Vouch is a testnet-only Telegram Mini App for buyer-seller chat and RUSD escrow on CKB. It uses MongoDB transactions, Redis/BullMQ workers, Telegram Mini App authentication, Fastify, the official `@ckb-ccc/core` SDK, and a dependency-free TypeScript Mini App served by the same process.

## Demo

<video src="demo/vouch.mp4" controls width="100%"></video>

The demo video is also available at `demo/vouch.mp4`.

YouTube demo: https://youtu.be/Q6Sn0HcBVjs

Transaction proofs and contract deployment details are in [`demo/TRANSACTION_PROOFS.md`](demo/TRANSACTION_PROOFS.md) and [`demo/CONTRACT_DEPLOYMENT.md`](demo/CONTRACT_DEPLOYMENT.md).

The contract has four spend modes. A normal release is signed by the buyer and seller and pays the seller's CKB address directly. A platform-signed release pays the platform lock and then a worker settles the seller's verified Fiber invoice, which is the fallback for disputes where the seller does not co-sign. The arbiter can also refund the buyer immediately with a single platform signature, and anyone can trigger the timeout refund after the escrow block.

## Local services

Requirements: Node.js 22, npm, Docker Compose, Rust, and the `riscv64imac-unknown-none-elf` Rust target.

```sh
cp .env.example .env
npm ci
npm run build:all
docker compose up --build
```

The compose file starts MongoDB as a single-node replica set (needed for transactions), Redis, Fiber v0.9.1 on testnet, and the API with the built Mini App. API health is at `http://localhost:3000/health`; readiness is at `/ready` and reports each dependency (MongoDB, Redis, CKB RPC, Fiber RPC). The same process serves the Mini App at `/`.

Build and review checks:

```sh
npm run typecheck
npm run typecheck:webapp
npm run lint
npm test
npm run build:all
npm run contract:build
```

## Telegram setup

1. Create a bot with BotFather and set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME`.
2. Set a real `PUBLIC_APP_URL` (HTTPS), `TELEGRAM_WEBHOOK_TOKEN`, and `TELEGRAM_WEBHOOK_PATH_SECRET`.
3. Register the webhook, then restart with `TELEGRAM_WEBHOOK_ENABLED=true`:

```sh
npm run telegram:webhook set   # also: delete, info
```

Without this step the Mini App still works, but `/start`, `/sell`, and `/buy` never receive updates. Bot messages deep-link into the Mini App with `?startapp=deal_<id>` or `?startapp=listing_<id>`.

## Mini App

The Mini App lives in `frontend/` and compiles to `frontend/dist` with `npm run build:webapp`. It has no runtime dependency and no bundler: TypeScript emits ES modules, and Fastify serves the built files plus a single-page fallback. It uses Telegram theme parameters, haptics, the native Back Button, and the Start Parameter for deep links.

Screens: Discover and owner listings, create/edit listing, listing detail with share link, deals list with "Needs you", the deal room (funding, invoice, release handshake, dispute, payout tracker, receipt), profile and payout readiness, and the arbiter panel.

The client always sends a fresh `X-Telegram-Init-Data` header plus the short-lived bearer token, rotates the refresh cookie silently, and reuses one `Idempotency-Key` per user intent across retries.

## Testnet setup

Escrow deal creation intentionally fails closed until the Rust lock is deployed and configured. See [contracts/deploy.md](contracts/deploy.md) and [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md). `ESCROW_SCRIPT_CODE_HASH`, `ESCROW_CELL_DEP_TX_HASH`, `ESCROW_CELL_DEP_INDEX`, `ESCROW_PLATFORM_LOCK_HASH`, and `ESCROW_SCRIPT_HASH_TYPE` must be populated after deployment. The platform key used to produce its co-signature must stay outside this repository and the app container.

Every buyer and seller needs a CKB testnet address; direct releases need nothing else. A Fiber node public key and an exact-amount RUSD invoice are optional and only required when a dispute is resolved with a platform-signed release, which the platform Fiber node settles. That topology is described in [docs/EVALUATION.md](docs/EVALUATION.md).

## API outline

Full route contracts are served at `/openapi.json`. Highlights:

- `POST /api/auth/telegram` validates Mini App `initData`, creates the user, and returns a short-lived access token plus an HTTP-only refresh cookie. `POST /api/auth/refresh` rotates it; every authenticated request needs both the bearer token and fresh `X-Telegram-Init-Data`.
- `GET/POST /api/listings`, `PATCH /api/listings/:id`, and `GET /api/me/listings` (all statuses, owner only). `GET /l/:listingId` remains a public JSON resolver; share URLs now point at the Mini App.
- `POST /api/listings/:listingId/deals` creates the order chat and escrow deal.
- `POST /api/deals/:dealId/payments` returns the RUSD amount, escrow address, exact base units, type script, and CKB capacity required to fund it.
- `POST /api/deals/:dealId/payout-invoice` accepts an optional seller RUSD Fiber invoice for a platform-signed release.
- `GET /api/deals/:dealId/release-challenge?mode=seller|platform` returns the deal-specific CKB personal-message text to sign. `GET /api/deals/:dealId/refund-challenge` returns the arbiter refund message.
- `POST /api/deals/:dealId/release` submits the co-signed escrow spend. A seller-signed release pays the seller's CKB lock directly and generates the receipt on confirmation; a platform-signed release continues into the Fiber payout worker.
- `POST /api/deals/:dealId/disputes` opens a dispute; only the configured platform arbiter can resolve it. A refund needs the arbiter signature and settles immediately; the timeout refund remains the backstop.
- `GET /api/receipts/:receiptId/html` accepts Mini App headers or a short-lived signed `token` from `POST /api/receipts/:receiptId/share`, so a receipt can open in a browser.

All POST requests that create deals, payments, releases, or disputes require an `Idempotency-Key` header. See route schemas under `backend/src/modules` for request shapes.

## Reproduction notes

See [docs/EVALUATION.md](docs/EVALUATION.md) for local startup, the webhook step, testnet prerequisites, and the full e2e demo procedure. The demo script needs two funded testnet CKB accounts with RUSD and a deployed escrow; no Fiber node is required for the direct settlement path. It prints transaction hashes only after the full flow succeeds; it does not print auth data or private keys.

The escrow state machine and transaction checks are summarized in [contracts/deploy.md](contracts/deploy.md). Current external prerequisites and known limits are listed in [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md).
