import { ApiClient, NoInitDataError, type AppConfig } from "./api.js";
import { el, openSheet } from "./dom.js";
import { icons } from "./icons.js";
import { runCleanups } from "./lifecycle.js";
import { navigate, routeParts, startParamRoute } from "./router.js";
import { session, setSession } from "./state.js";
import { initTelegram, openLink, setBackButton, startParam, telegram } from "./telegram.js";
import { renderDeal } from "./views/deal.js";
import { needsYou, renderDeals } from "./views/deals.js";
import { renderListing } from "./views/listing.js";
import { renderListingForm } from "./views/listing-form.js";
import { renderNotFound } from "./views/not-found.js";
import { renderOnboarding } from "./views/onboarding.js";
import { renderProfile } from "./views/profile.js";
import { renderReceipt } from "./views/receipt.js";
import { renderShop } from "./views/shop.js";
import { renderWallet } from "./views/wallet.js";

const host = (): HTMLElement => document.getElementById("app") as HTMLElement;

const TITLES: Record<string, string> = {
  deals: "Deals",
  me: "You",
  new: "New listing",
  edit: "Edit listing",
  listing: "Listing",
  deal: "Deal",
  receipt: "Receipt"
};

const tabRoutes = new Set(["/", "/markets", "/deals"]);

const isTabRoute = (parts: string[]): boolean =>
  parts.length === 0 || (parts.length === 1 && (parts[0] === "markets" || parts[0] === "deals"));

const topbar = (parts: string[]): HTMLElement => {
  const tab = isTabRoute(parts);
  const title = tab ? "Vouch" : TITLES[parts[0] ?? ""] ?? "Vouch";
  return el("header", { class: "topbar" }, [
    tab
      ? el("div", { class: "topbar-logo" }, [
          el("img", { class: "topbar-logo-icon", attrs: { src: "/logo.png", alt: "Vouch" } }),
          el("span", { class: "topbar-logo-text", text: "VOUCH" })
        ])
      : el("button", {
          class: "topbar-back",
          html: icons.back,
          attrs: { type: "button", "aria-label": "Back" },
          on: {
            click: () =>
              window.history.length > 1 ? window.history.back() : navigate("/")
          }
        }),
    tab ? null : el("h1", { class: "topbar-title", text: title, attrs: { id: "topbar-title" } }),
    el("button", { class: "topbar-profile", attrs: { type: "button", "aria-label": "Profile" }, on: { click: () => navigate("/me") } }, [
      session().user.photoUrl
        ? el("img", { class: "topbar-profile-avatar", attrs: { src: session().user.photoUrl, alt: "Profile" } })
        : el("span", { html: icons.person })
    ])
  ]);
};

const navItems = [
  { path: "/markets", label: "Markets", icon: icons.shop },
  { path: "/", label: "Wallets", icon: icons.person },
  { path: "/deals", label: "Deals", icon: icons.handshake }
];

const walletTabs = (active: string): HTMLElement =>
  el("div", { class: "wallet-tabs" }, [
    el("button", { class: "wallet-tab" + (active === "/markets" ? " is-active" : ""), text: "Markets", attrs: { type: "button" }, on: { click: () => navigate("/markets") } }),
    el("button", { class: "wallet-tab" + (active === "/" ? " is-active" : ""), text: "Wallets", attrs: { type: "button" }, on: { click: () => navigate("/") } }),
    el("button", { class: "wallet-tab" + (active === "/deals" ? " is-active" : ""), text: "Deals", attrs: { type: "button" }, on: { click: () => navigate("/deals") } })
  ]);

const nav = (active: string): HTMLElement =>
  el("nav", { class: "nav", attrs: { "aria-label": "Main" } },
    navItems.map((item) =>
      el("button", {
        class: "nav-item" + (active === item.path ? " is-active" : ""),
        attrs: { type: "button", "aria-current": active === item.path ? "page" : "false" },
        on: { click: () => navigate(item.path) }
      }, [
        el("span", { class: "nav-icon-wrap" }, [
          el("span", { class: "nav-icon", html: item.icon }),
          item.path === "/deals" ? el("span", { class: "nav-dot hidden", attrs: { id: "nav-dot" } }) : null
        ]),
        el("span", { class: "nav-label", text: item.label })
      ])
    )
  );

const refreshNavDot = (): void => {
  const dot = document.getElementById("nav-dot");
  if (!dot) return;
  const { api, user } = session();
  void api.deals()
    .then((page) => {
      dot.classList.toggle("hidden", !page.items.some((deal) => needsYou(deal, user.id)));
    })
    .catch(() => {
      // A missing badge is not worth surfacing.
    });
};

const renderRoute = async (): Promise<void> => {
  const parts = routeParts();
  const tab = isTabRoute(parts);
  const active = "/" + (parts[0] ?? "");
  runCleanups();
  setBackButton(parts.length > 0 && !tab ? () => window.history.back() : null);

  const app = host();
  const main = el("main", {
    class: "page" + (tab ? " with-nav" : ""),
    attrs: { id: "page" }
  });
  const tabs = tab ? walletTabs(active) : null;
  app.replaceChildren(
    topbar(parts),
    ...(tabs ? [tabs] : []),
    main
  );

  try {
    switch (parts[0]) {
      case undefined:
        renderWallet(main);
        break;
      case "markets":
        await renderShop(main);
        break;
      case "deals":
        await renderDeals(main);
        break;
      case "me":
        await renderProfile(main);
        break;
      case "new":
        await renderListingForm(main, null);
        break;
      case "edit":
        await renderListingForm(main, parts[1] ?? null);
        break;
      case "listing":
        await renderListing(main, parts[1] ?? "");
        break;
      case "deal":
        await renderDeal(main, parts[1] ?? "");
        break;
      case "receipt":
        await renderReceipt(main, parts[1] ?? "");
        break;
      default:
        renderNotFound(main);
    }
    refreshNavDot();
  } catch (error) {
    runCleanups();
    main.replaceChildren(
      el("div", { class: "card" }, [
        el("h2", { text: "Something went wrong" }),
        el("p", { class: "muted", text: error instanceof Error ? error.message : "The screen could not load." }),
        el("button", { class: "btn btn-secondary", text: "Retry", on: { click: () => void renderRoute() } })
      ])
    );
  }
};

const openInTelegram = async (api: ApiClient): Promise<void> => {
  let config: AppConfig | null = null;
  try {
    config = await api.config();
  } catch {
    config = null;
  }
  const botLink = config?.botUsername ? "https://t.me/" + config.botUsername : null;
  host().replaceChildren(
    el("div", { class: "page" }, [
      el("div", { class: "boot" }, [
        el("div", { class: "boot-mark", text: "V" }),
        el("h1", { text: "Open Vouch in Telegram" }),
        el("p", { class: "muted center", text: "Vouch signs you in with Telegram and never asks for a password or private key." })
      ]),
      botLink
        ? el("button", { class: "btn btn-primary btn-block", text: "Open @" + config?.botUsername, on: { click: () => openLink(botLink) } })
        : el("button", {
            class: "btn btn-secondary btn-block",
            text: "Copy this link",
            on: { click: () => void navigator.clipboard.writeText(window.location.href) }
          }),
      el("div", { class: "card" }, [
        el("h2", { text: "What is Vouch?" }),
        el("p", { class: "muted", text: "Escrow-protected buying and selling inside Telegram. RUSD is locked on CKB testnet, then released with two signatures straight to the seller's wallet." }),
        el("p", { class: "muted small", text: "Testnet only. No real funds have value here." })
      ])
    ])
  );
};

const fatal = (error: unknown): void => {
  host().replaceChildren(
    el("div", { class: "page" }, [
      el("div", { class: "card" }, [
        el("h2", { text: "Vouch could not start" }),
        el("p", { class: "muted", text: error instanceof Error ? error.message : "Unknown startup error." }),
        el("button", { class: "btn btn-secondary", text: "Retry", on: { click: () => window.location.reload() } })
      ])
    ])
  );
};

const boot = async (): Promise<void> => {
  initTelegram();
  const deep = startParamRoute(startParam() ?? new URLSearchParams(window.location.search).get("startapp"));
  const currentHash = window.location.hash;
  const looksLikeAppRoute = currentHash === "" || currentHash === "#" || /^#\/(markets|deals|me|new|edit|listing|deal|receipt)(\/|$)/.test(currentHash);
  if (deep) {
    window.history.replaceState(null, "", "#" + deep);
  } else if (!looksLikeAppRoute) {
    // Telegram puts initData in the URL hash; ignore it and start on the Markets screen.
    window.history.replaceState(null, "", "#/markets");
  }

  const api = new ApiClient(telegram?.initData ?? "");
  try {
    const user = await api.authenticate();
    const config = await api.config();
    setSession({ api, user, config });
    const hasCkbWallet = Boolean(user.ckbAddress) || (user.wallets ?? []).some((w: any) => w.type === "ckb");
    let onboarded = false;
    try {
      onboarded = localStorage.getItem("vouch_onboarded_" + user.id) === "1" || hasCkbWallet;
      if (hasCkbWallet) localStorage.setItem("vouch_onboarded_" + user.id, "1");
    } catch { /* ignore */ }
    if (!onboarded) {
      await renderOnboarding(host(), () => {
        try { localStorage.setItem("vouch_onboarded_" + user.id, "1"); } catch { /* ignore */ }
        if (!window.location.hash || window.location.hash === "#") window.history.replaceState(null, "", "#/markets");
        void renderRoute();
        window.addEventListener("hashchange", () => void renderRoute());
      });
      return;
    }
    if (!window.location.hash || window.location.hash === "#") window.history.replaceState(null, "", "#/markets");
    await renderRoute();
    window.addEventListener("hashchange", () => void renderRoute());
  } catch (error) {
    if (error instanceof NoInitDataError) {
      await openInTelegram(api);
      return;
    }
    fatal(error);
  }
};

void boot();

// Surface the escrow-unavailable state once, without blocking browsing.
window.addEventListener("vouch:escrow-unavailable", () => {
  const sheet = openSheet({ title: "Escrow is not available yet", subtitle: "This deployment has not finished testnet setup." });
  sheet.body.append(
    el("p", { class: "confirm-copy", text: "The escrow contract is not configured on this server, so deals fail closed. Browsing and chat still work." }),
    el("button", { class: "btn btn-secondary btn-block", text: "Close", on: { click: sheet.close } })
  );
});
