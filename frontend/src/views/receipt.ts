import { banner, button, el, hashRow, money, skeleton } from "../dom.js";
import { navigate } from "../router.js";
import { session } from "../state.js";
import { openLink } from "../telegram.js";

const explorer = (hash: string): string => "https://testnet.explorer.nervos.org/transaction/" + hash;

export const renderReceipt = async (host: HTMLElement, dealId: string): Promise<void> => {
  if (!/^[0-9a-f]{24}$/.test(dealId)) {
    host.replaceChildren(banner("error", "Receipt unavailable", "The receipt link is malformed."));
    return;
  }
  const { api } = session();
  host.replaceChildren(skeleton(4));
  try {
    const receipt = await api.receiptForDeal(dealId);
    const payload = receipt.payload;
    const share = async (): Promise<void> => {
      const link = await api.shareReceipt(receipt.id);
      await navigator.clipboard.writeText(link.url);
      openLink(link.url);
    };
    host.replaceChildren(
      el("section", { class: "card" }, [
        el("div", { class: "deal-hero" }, [
          el("div", { class: "amount" }, [document.createTextNode(money(String(payload["amountUsd"] ?? "0"))), el("small", { text: "RUSD" })]),
          el("p", { text: String(payload["listingTitle"] ?? "Vouch deal") })
        ]),
        el("div", { class: "divider" }),
        el("div", { class: "kv" }, [el("span", { class: "k", text: "Buyer" }), el("span", { class: "v", text: String(payload["buyer"] ?? "—") })]),
        el("div", { class: "kv" }, [el("span", { class: "k", text: "Seller" }), el("span", { class: "v", text: String(payload["seller"] ?? "—") })]),
        el("div", { class: "kv" }, [el("span", { class: "k", text: "Completed" }), el("span", { class: "v", text: new Date(String(payload["completedAt"] ?? Date.now())).toLocaleString() })])
      ]),
      el("section", { class: "card" }, [
        el("h2", { text: "On-chain proof" }),
        hashRow("CKB funding", String(payload["fundingTxHash"] ?? ""), explorer(String(payload["fundingTxHash"] ?? ""))),
        hashRow("CKB release", String(payload["releaseTxHash"] ?? ""), explorer(String(payload["releaseTxHash"] ?? ""))),
        payload["fiberPaymentHash"]
          ? hashRow("Fiber payment", String(payload["fiberPaymentHash"]))
          : el("div", { class: "kv" }, [el("span", { class: "k", text: "Settlement" }), el("span", { class: "v", text: String(payload["settlement"] ?? "CKB direct to seller") })]),
        el("p", { class: "muted small", text: payload["fiberPaymentHash"]
          ? "The Fiber hash is the seller payout. The receipt only exists after Fiber reports Success."
          : "The CKB release paid the seller's wallet directly." })
      ]),
      button("Share receipt", () => void share(), "primary"),
      button("Back to deal", () => navigate("/deal/" + dealId), "secondary")
    );
  } catch (error) {
    host.replaceChildren(
      banner("error", "Receipt not ready", error instanceof Error ? error.message : "The receipt appears after the Fiber payout is confirmed."),
      button("Back to deal", () => navigate("/deal/" + dealId), "secondary")
    );
  }
};
