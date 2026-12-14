import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { JobPort } from "../ports.js";

export class VouchQueues implements JobPort {
  public readonly redis: Redis;
  public readonly autoRelease: Queue<{ dealId: string }>;
  public readonly payout: Queue<{ dealId: string }>;
  public readonly chainScan: Queue<Record<string, never>>;

  public constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: true });
    const connection = this.redis;
    this.autoRelease = new Queue("vouch-auto-release", { connection, defaultJobOptions: { attempts: 8, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: 1000, removeOnFail: 5000 } });
    this.payout = new Queue("vouch-payout", { connection, defaultJobOptions: { attempts: 8, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: 1000, removeOnFail: 5000 } });
    this.chainScan = new Queue("vouch-chain-scan", { connection, defaultJobOptions: { attempts: 8, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: 100, removeOnFail: 1000 } });
  }

  public async enqueueAutoRelease(dealId: string, timeoutAt: Date): Promise<void> {
    const delay = Math.max(0, timeoutAt.getTime() - Date.now());
    await this.autoRelease.add("timeout-refund", { dealId }, { jobId: "timeout-" + dealId, delay });
  }

  public async enqueuePayout(dealId: string, delayMs = 0): Promise<void> {
    const suffix = delayMs > 0 ? "-" + Date.now() : "";
    await this.payout.add("seller-payout", { dealId }, {
      jobId: "payout-" + dealId + suffix,
      ...(delayMs > 0 ? { delay: delayMs } : {})
    });
  }

  public async enqueueChainScan(): Promise<void> {
    await this.chainScan.upsertJobScheduler("chain-scan", { every: 12000 }, { name: "scan", data: {} });
  }

  public async close(): Promise<void> {
    await Promise.all([this.autoRelease.close(), this.payout.close(), this.chainScan.close(), this.redis.quit()]);
  }
}
