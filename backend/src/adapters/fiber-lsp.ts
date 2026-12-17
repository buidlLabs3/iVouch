import type { AppConfig } from "../config.js";

export interface FiberLspIdentity {
  pubkey: string;
}

export class FiberLspClient {
  private readonly endpoint: string | null;
  private readonly authToken: string | null;

  public constructor(appConfig: AppConfig) {
    this.endpoint = appConfig.fiberLspUrl;
    this.authToken = appConfig.fiberLspAuthToken;
  }

  public isConfigured(): boolean {
    return Boolean(this.endpoint);
  }

  public async provisionUser(telegramId: string): Promise<FiberLspIdentity | null> {
    if (!this.endpoint) return null;
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.authToken) headers["authorization"] = "Bearer " + this.authToken;
      const response = await fetch(this.endpoint.replace(/\/$/, "") + "/tenants", {
        method: "POST",
        headers,
        body: JSON.stringify({ external_id: telegramId }),
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) return null;
      const payload = (await response.json()) as { public_key?: string; pubkey?: string };
      const pubkey = payload.public_key ?? payload.pubkey ?? null;
      if (typeof pubkey !== "string" || !/^0x(?:02|03)[0-9a-fA-F]{64}$/.test(pubkey)) return null;
      return { pubkey };
    } catch {
      return null;
    }
  }
}
