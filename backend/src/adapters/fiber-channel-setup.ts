import { ccc } from "@ckb-ccc/core";
import type { AppConfig } from "../config.js";
import type { Database } from "../database.js";
import type { UserDocument } from "../models.js";
import { CkbTestnetClient } from "./ckb-testnet.js";
import { FiberRpcClient } from "./fiber-rpc.js";

const CKB = 100_000_000n;
const SELLER_TOPUP_THRESHOLD = 300n * CKB;
const SELLER_TOPUP_AMOUNT = 500n * CKB;
const PLATFORM_TOPUP_THRESHOLD = 20000n * CKB;
const PLATFORM_TOPUP_AMOUNT = 100000n * CKB;
const CHANNEL_BUFFER = 200n * CKB;

export interface ChannelSetupResult {
  ready: boolean;
  reason?: string;
}

const waitForBalance = async (
  ckb: CkbTestnetClient,
  address: string,
  minimum: bigint,
  timeoutMs: number
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const balance = await ckb.getBalance(address);
      if (BigInt(balance.ckbShannons) >= minimum) return true;
    } catch {
      // Keep polling; a transient indexer failure should not abort setup.
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  try {
    const balance = await ckb.getBalance(address);
    return BigInt(balance.ckbShannons) >= minimum;
  } catch {
    return false;
  }
};

export const ensureSellerChannelReady = async (input: {
  database: Database;
  config: AppConfig;
  seller: UserDocument;
  dealAmountShannons?: bigint;
}): Promise<ChannelSetupResult> => {
  const { config, seller } = input;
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

  const dealAmount = input.dealAmountShannons ?? 10000n * CKB;
  // A channel is usable when its local balance covers the deal plus a small
  // fee buffer. Fiber's funding transaction consumes ~99 CKB, so the resulting
  // channel balance is slightly below the requested funding amount; require
  // only deal + 50 CKB to avoid rejecting usable channels by a hair.
  const required = dealAmount + 50n * CKB;
  const fundingAmount = dealAmount + CHANNEL_BUFFER;

  // 1. Top up the seller node wallet from platform funds when it is low.
  try {
    const nodeInfo = await sellerFiber.getNodeInfo();
    const lock = nodeInfo.defaultFundingLockScript;
    if (lock) {
      const client = new ccc.ClientPublicTestnet({ url: config.ckbRpcUrl });
      const script = ccc.Script.from({ codeHash: lock.codeHash, hashType: lock.hashType as "data" | "type" | "data1" | "data2", args: lock.args });
      const address = ccc.Address.fromScript(script, client).toString();
      const balance = await ckb.getBalance(address);
      if (BigInt(balance.ckbShannons) < SELLER_TOPUP_THRESHOLD) {
        await ckb.sendCkbFromPlatform(address, SELLER_TOPUP_AMOUNT);
        await waitForBalance(ckb, address, SELLER_TOPUP_THRESHOLD, 60_000);
      }
    }
  } catch {
    // Best effort.
  }

  // 0. Consolidate the platform's CKB cells into one large cell so channel
  //    funding does not fail on UTXO fragmentation.
  try {
    await ckb.consolidatePlatformCkb();
  } catch {
    // Best effort.
  }

  // 2. Top up the platform node wallet from platform funds when it is low, so
  //    future channels can be opened without manual funding.
  try {
    const nodeInfo = await platformFiber.getNodeInfo();
    const lock = nodeInfo.defaultFundingLockScript;
    if (lock) {
      const client = new ccc.ClientPublicTestnet({ url: config.ckbRpcUrl });
      const script = ccc.Script.from({ codeHash: lock.codeHash, hashType: lock.hashType as "data" | "type" | "data1" | "data2", args: lock.args });
      const address = ccc.Address.fromScript(script, client).toString();
      const balance = await ckb.getBalance(address);
      if (BigInt(balance.ckbShannons) < PLATFORM_TOPUP_THRESHOLD) {
        await ckb.sendCkbFromPlatform(address, PLATFORM_TOPUP_AMOUNT);
        await waitForBalance(ckb, address, PLATFORM_TOPUP_THRESHOLD, 60_000);
      }
    }
  } catch {
    // Best effort.
  }

  // 3. Seller node dials the platform.
  try {
    await sellerFiber.connectPeer(platformPubkey, platformTcp);
  } catch {
    // May already be connected; continue.
  }

  // 4. Disable channels that cannot cover this deal so they do not block
  //    route finding (a depleted channel makes max outbound liquidity too low).
  //    Open a new channel when no ready channel has enough local balance.
  const fundingHex = "0x" + fundingAmount.toString(16);
  const hasReadyWithCapacity = async (): Promise<boolean> => {
    const channels = await platformFiber.listChannels();
    const usable = channels.filter(
      (c) =>
        c.pubkey.toLowerCase() === seller.fiberPubkey!.toLowerCase() &&
        c.state === "ChannelReady" &&
        BigInt(c.localBalance) >= required
    );
    // Re-enable channels that now have enough capacity (they may have been
    // disabled earlier for a larger deal) and disable depleted ones so they
    // do not block route finding.
    for (const c of channels) {
      if (c.pubkey.toLowerCase() !== seller.fiberPubkey!.toLowerCase()) continue;
      if (BigInt(c.localBalance) >= required) {
        if (!c.enabled) {
          await platformFiber.updateChannel(c.channelId, true);
        }
      } else {
        await platformFiber.updateChannel(c.channelId, false);
      }
    }
    return usable.length > 0;
  };

  if (await hasReadyWithCapacity()) {
    return { ready: true };
  }

  // 5. Open a new channel from platform to seller with enough capacity.
  //    Retry with consolidation when the node reports capacity fragmentation.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await platformFiber.openChannel(seller.fiberPubkey, fundingHex);
      break;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.toLowerCase().includes("already") || msg.toLowerCase().includes("duplicate")) {
        break;
      }
      if (msg.toLowerCase().includes("capacity") || msg.toLowerCase().includes("fragment")) {
        try {
          await ckb.consolidatePlatformCkb();
        } catch {
          // Best effort.
        }
      }
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }

  // 6. Poll for a ChannelReady channel with enough capacity.
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (await hasReadyWithCapacity()) return { ready: true };
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (await hasReadyWithCapacity()) return { ready: true };
  return { ready: false, reason: "channel_not_ready" };
};