import { ccc } from "@ckb-ccc/core";
import type { AppConfig } from "../config.js";
import type { Database } from "../database.js";
import type { UserDocument } from "../models.js";
import { CkbTestnetClient } from "./ckb-testnet.js";
import { FiberRpcClient } from "./fiber-rpc.js";

const CHANNEL_FUNDING_SHANNONS = 10_100_000_000_000n; // 10100 CKB (deal amount + reserve buffer)
const NODE_TOPUP_THRESHOLD_SHANNONS = 150_000_000_000n; // 1500 CKB? actually 150 CKB in shannons = 15_000_000_000; use 150 CKB threshold
const NODE_TOPUP_AMOUNT_SHANNONS = 200_000_000_000n; // 2000 CKB? should be 200 CKB = 20_000_000_000
// Correct units: 1 CKB = 100_000_000 shannons.
const CKB = 100_000_000n;
const THRESHOLD = 150n * CKB;
const TOPUP = 200n * CKB;

export interface ChannelSetupResult {
  ready: boolean;
  reason?: string;
}

export const ensureSellerChannelReady = async (input: {
  database: Database;
  config: AppConfig;
  seller: UserDocument;
  dealAmountShannons?: bigint;
}): Promise<ChannelSetupResult> => {
  const { database, config, seller } = input;
  if (!seller.fiberPubkey || !seller.fiberNodeRpcUrl) {
    return { ready: false, reason: "seller_missing_fiber_node" };
  }
  const platformRpcUrl = config.fiberRpcUrl;
  const platformPubkey = config.fiberPlatformPubkey;
  const platformTcp = config.fiberPlatformTcpAddress;
  if (!platformPubkey || !platformTcp) {
    return { ready: false, reason: "platform_fiber_not_configured" };
  }

  const sellerFiber = new FiberRpcClient(config, seller.fiberNodeRpcUrl);
  const platformFiber = new FiberRpcClient(config, platformRpcUrl);
  const ckb = new CkbTestnetClient(config);

  // 1. Top up seller node wallet if needed.
  try {
    const nodeInfo = await sellerFiber.getNodeInfo();
    const lock = nodeInfo.defaultFundingLockScript;
    if (lock) {
      const client = new ccc.ClientPublicTestnet({ url: config.ckbRpcUrl });
      const script = ccc.Script.from({ codeHash: lock.codeHash, hashType: lock.hashType as any, args: lock.args });
      const address = ccc.Address.fromScript(script, client).toString();
      const balance = await ckb.getBalance(address);
      const ckbBalance = BigInt(balance.ckbShannons);
      if (ckbBalance < THRESHOLD) {
        await ckb.sendCkbFromPlatform(address, TOPUP);
        // Wait briefly for confirmation? Channel open can proceed; balance may lag but funding tx submitted.
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  } catch (error) {
    // Non-fatal: continue; channel open may still fail and be retried.
    console.error("seller node top-up failed:", error instanceof Error ? error.message : error);
  }

  // 2. Seller node dials platform.
  try {
    await sellerFiber.connectPeer(platformPubkey, platformTcp);
  } catch (error) {
    // May already be connected; continue.
  }

  // 3. Check for an existing ready channel platform -> seller.
  const baseAmount = input.dealAmountShannons ?? CHANNEL_FUNDING_SHANNONS;
  const fundingAmount = baseAmount + 100n * CKB;
  const fundingHex = "0x" + fundingAmount.toString(16);

  const hasReady = async (): Promise<boolean> => {
    const channels = await platformFiber.listChannels();
    return channels.some((c) => c.pubkey.toLowerCase() === seller.fiberPubkey!.toLowerCase() && c.state === "ChannelReady");
  };
  if (await hasReady()) {
    return { ready: true };
  }

  // 4. Open channel from platform to seller.
  try {
    await platformFiber.openChannel(seller.fiberPubkey, fundingHex);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // If channel already opening, ignore.
    if (!msg.toLowerCase().includes("already") && !msg.toLowerCase().includes("duplicate")) {
      // still try polling
    }
  }

  // 5. Poll for ChannelReady (up to 90s).
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await hasReady()) return { ready: true };
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (await hasReady()) return { ready: true };
  return { ready: false, reason: "channel_not_ready" };
};