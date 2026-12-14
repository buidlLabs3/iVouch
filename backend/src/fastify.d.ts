import type { AuthenticatedUser } from "./ports.js";
import "@fastify/cookie";

declare module "fastify" {
  interface FastifyRequest {
    vouchUser: AuthenticatedUser | null;
  }
}
