export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  public constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const badRequest = (code: string, message: string): AppError => new AppError(400, code, message);
export const unauthorized = (message = "Authentication required."): AppError => new AppError(401, "unauthorized", message);
export const forbidden = (message = "You are not allowed to access this resource."): AppError => new AppError(403, "forbidden", message);
export const notFound = (resource: string): AppError => new AppError(404, "not_found", `${resource} was not found.`);
export const conflict = (code: string, message: string): AppError => new AppError(409, code, message);
export const unavailable = (message: string): AppError => new AppError(503, "service_unavailable", message);
export const tooManyRequests = (): AppError => new AppError(429, "rate_limited", "Too many requests. Wait a minute and try again.");
