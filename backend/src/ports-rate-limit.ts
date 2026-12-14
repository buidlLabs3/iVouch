export interface RateLimitPort {
  consume(ip: string, telegramId?: string | null): Promise<boolean>;
}
