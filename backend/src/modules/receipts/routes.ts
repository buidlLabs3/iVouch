import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { toObjectId } from "../../database.js";
import { badRequest, unauthorized } from "../../errors.js";
import { escapeHtml } from "../../format.js";
import { requireUser } from "../auth/routes.js";
import { signReceiptLink, verifyReceiptToken } from "../../security/receipt-links.js";
import type { AppConfig } from "../../config.js";
import type { ReceiptService } from "./service.js";

const receiptTokenQuerySchema = z.object({ token: z.string().min(10).max(512).optional() });
const RECEIPT_LINK_TTL_SECONDS = 900;

export const registerReceiptRoutes = (app: FastifyInstance, service: ReceiptService, config: AppConfig): void => {
  app.get("/api/receipts/:receiptId", { preHandler: requireUser }, async (request) => {
    const receiptId = readReceiptId(request.params);
    const receipt = await service.get(request.vouchUser!, receiptId);
    return { id: receipt._id.toHexString(), dealId: receipt.dealId.toHexString(), payload: receipt.payload, htmlPath: receipt.htmlPath };
  });

  /**
   * The Mini App cannot open a header-authenticated page in a browser tab, and
   * pasting a bearer token into a URL is unsafe. A short-lived link scoped to one
   * receipt is the browser-safe way to share it.
   */
  app.post("/api/receipts/:receiptId/share", { preHandler: requireUser }, async (request) => {
    const receiptId = readReceiptId(request.params);
    const receipt = await service.get(request.vouchUser!, receiptId);
    const link = signReceiptLink(receipt._id.toHexString(), config.jwtSecret, RECEIPT_LINK_TTL_SECONDS);
    return {
      url: config.publicAppUrl.replace(/\/+$/, "") + "/api/receipts/" + receipt._id.toHexString() + "/html?token=" + encodeURIComponent(link.token),
      expiresAt: link.expiresAt
    };
  });

  app.get("/api/receipts/:receiptId/html", async (request, reply) => {
    const receiptId = readReceiptId(request.params);
    const query = receiptTokenQuerySchema.parse(request.query ?? {});
    const receipt = query.token === undefined
      ? await service.get(requireMiniAppUser(request), receiptId)
      : verifyReceiptToken(receiptId.toHexString(), query.token, config.jwtSecret)
        ? await service.getById(receiptId)
        : null;
    if (!receipt) {
      throw unauthorized("Receipt link is invalid or expired.");
    }
    const rows = Object.entries(receipt.payload).map(([key, value]) =>
      "<tr><th>" + escapeHtml(key) + "</th><td>" + escapeHtml(String(value ?? "")) + "</td></tr>"
    ).join("");
    const html = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Vouch receipt</title>" +
      "<main><h1>Vouch payment receipt</h1><p class=\"meta\">Testnet RUSD escrow settled on CKB.</p><table><tbody>" + rows + "</tbody></table></main>" +
      "<style>body{font:16px system-ui;margin:2rem auto;max-width:48rem;padding:0 1rem;color:#15212d}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.75rem;border-bottom:1px solid #d9e1e7}th{text-transform:capitalize;color:#52616d}.meta{color:#52616d}</style></html>";
    return reply
      .header("cache-control", "no-store")
      .type("text/html; charset=utf-8")
      .send(html);
  });
};

const requireMiniAppUser = (request: FastifyRequest) => {
  if (!request.vouchUser) {
    throw unauthorized();
  }
  return request.vouchUser;
};

const readReceiptId = (params: unknown) => {
  const parsed = z.object({ receiptId: z.string().regex(/^[0-9a-f]{24}$/) }).safeParse(params);
  if (!parsed.success) throw badRequest("invalid_id", "Receipt id is invalid.");
  const id = toObjectId(parsed.data.receiptId);
  if (!id) throw badRequest("invalid_id", "Receipt id is invalid.");
  return id;
};
