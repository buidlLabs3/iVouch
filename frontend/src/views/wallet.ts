import { money } from "../dom.js";
import { el } from "../dom.js";
import { navigate } from "../router.js";
import { session } from "../state.js";
import { icons } from "../icons.js";

export const renderWallet = async (host: HTMLElement): Promise<void> => {
  const { api, user } = session();
  let lockedUsd = "0";
  let lockedCount = 0;
  try {
    const page = await api.deals();
    for (const deal of page.items) {
      if (deal.buyerId === user.id && deal.state === "FUNDED") {
        lockedUsd = String(Number(lockedUsd) + Number(deal.amountUsd));
        lockedCount += 1;
      }
    }
  } catch {
    // Ignore; show zeros.
  }

  const primary = (user.wallets ?? []).find((w) => w.type === "ckb" && w.isDefault) ?? (user.wallets ?? []).find((w) => w.type === "ckb");
  const address = primary?.address ?? user.ckbAddress ?? "—";
  const shortAddr = address.length > 12 ? address.slice(0, 6) + "…" + address.slice(-4) : address;

  const dollarIcon = "<svg viewBox=\"0 0 24 24\" width=\"20\" height=\"20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 7v10\"/><path d=\"M9.5 9.5c0-1.1 1.1-2 2.5-2s2.5.9 2.5 2-1.1 2-2.5 2-2.5.9-2.5 2 1.1 2 2.5 2 2.5-.9 2.5-2\"/></svg>";
  const lockIcon = "<svg viewBox=\"0 0 24 24\" width=\"20\" height=\"20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"5\" y=\"11\" width=\"14\" height=\"9\" rx=\"2\"/><path d=\"M8 11V8a4 4 0 0 1 8 0v3\"/></svg>";
  const boltIcon = "<svg viewBox=\"0 0 24 24\" width=\"20\" height=\"20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M13 2 4 14h7l-1 8 9-12h-7l1-8z\"/></svg>";

  host.replaceChildren(
    // Balance section
    el("div", { class: "wallet-balance" }, [
      el("div", { class: "wallet-balance-label" }, [
        el("span", { text: "BALANCE" }),
        el("span", { class: "wallet-eye", html: "<svg viewBox=\"0 0 24 24\" width=\"14\" height=\"14\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/></svg>" })
      ]),
      el("div", { class: "wallet-balance-amount", text: "$0.00" }),
      el("div", { class: "wallet-balance-row" }, [
        el("span", { text: "0.00 RUSD" }),
        el("span", { class: "wallet-badge", text: "CKB Escrow" })
      ])
    ]),
    // Banner card
    el("div", { class: "wallet-banner" }, [
      el("div", { class: "wallet-banner-text" }, [
        el("h2", { text: "Get tasks & discover" }),
        el("p", { text: "Buy and sell with strangers inside Telegram. RUSD stays locked until both sides confirm." })
      ]),
      el("button", { class: "wallet-banner-btn", text: "Explore markets →", on: { click: () => navigate("/markets") } }),
      el("div", { class: "wallet-banner-watermark", text: "vouch.ckb" })
    ]),
    // Wallets section
    el("div", { class: "wallet-section-head" }, [
      el("h2", { text: "Wallets" }),
      el("span", { class: "wallet-section-addr mono", text: shortAddr })
    ]),
    el("div", { class: "wallet-list" }, [
      el("div", { class: "wallet-card" }, [
        el("div", { class: "wallet-card-icon", html: dollarIcon }),
        el("div", { class: "wallet-card-info" }, [
          el("strong", { text: "RUSD" }),
          el("span", { class: "muted small", text: "Available for escrow" })
        ]),
        el("div", { class: "wallet-card-amount" }, [
          el("strong", { text: "0.00 RUSD" }),
          el("span", { class: "muted small", text: "$0.00" })
        ])
      ]),
      el("div", { class: "wallet-card" }, [
        el("div", { class: "wallet-card-icon", html: lockIcon }),
        el("div", { class: "wallet-card-info" }, [
          el("strong", { text: "Locked in Escrow" }),
          el("span", { class: "muted small", text: lockedCount + " active buyer deal" + (lockedCount === 1 ? "" : "s") })
        ]),
        el("div", { class: "wallet-card-amount" }, [
          el("strong", { text: money(lockedUsd) + " RUSD" }),
          el("span", { class: "wallet-protected", text: "Protected" })
        ])
      ]),
      el("div", { class: "wallet-card" }, [
        el("div", { class: "wallet-card-icon", html: boltIcon }),
        el("div", { class: "wallet-card-info" }, [
          el("strong", { text: "CKB · Fiber" }),
          el("span", { class: "muted small", text: "Channel & network fees" })
        ]),
        el("div", { class: "wallet-card-amount" }, [
          el("strong", { text: "0 CKB" }),
          el("span", { class: "muted small", text: "Ready" })
        ])
      ])
    ])
  );
};