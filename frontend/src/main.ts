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
import { loadWalletKey } from "./wallet-key.js";
import { renderReceipt } from "./views/receipt.js";
import { renderShop } from "./views/shop.js";
import { renderWallet } from "./views/wallet.js";

const b64urlToBuffer = (value: string): ArrayBuffer => {
  const pad = "=".repeat((4 - (value.length % 4)) % 4);
  const b64 = (value + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out.buffer;
};
const bufferToB64url = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer);
  let str = "";
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const host = (): HTMLElement => document.getElementById("app") as HTMLElement;

const TITLES: Record<string, string> = {
  deals: "Deals",
  me: "Profile",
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
  const isDeal = parts[0] === "deal";
  const isListing = parts[0] === "listing";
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
    tab
      ? null
      : (isDeal || isListing)
        ? el("div", { class: "topbar-title-wrap" }, [
            el("h1", { class: "topbar-title", text: title, attrs: { id: "topbar-title" } }),
            el("span", { class: "topbar-subtitle", text: "", attrs: { id: "topbar-subtitle" } })
          ])
        : el("h1", { class: "topbar-title", text: title, attrs: { id: "topbar-title" } }),
    isDeal
      ? el("button", { class: "topbar-shield", html: icons.shield, attrs: { type: "button", "aria-label": "Verified" } })
      : isListing
        ? el("button", { class: "topbar-share", html: icons.share, attrs: { type: "button", "aria-label": "Share", id: "topbar-share" } })
        : parts[0] === "me"
          ? el("button", { class: "topbar-shield", html: icons.shield, attrs: { type: "button", "aria-label": "Verified" } })
          : el("button", { class: "topbar-profile", attrs: { type: "button", "aria-label": "Profile" }, on: { click: () => navigate("/me") } }, [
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
        el("p", { class: "muted", text: "Escrow-protected buying and selling inside Telegram. CKB is locked on CKB testnet, then released with two signatures straight to the seller's wallet." }),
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

const webAuthnSupported = (): boolean => {
  try {
    const n = navigator as any;
    return Boolean(window.PublicKeyCredential && n.credentials?.get && window.isSecureContext);
  } catch {
    return false;
  }
};

const finishBoot = async (api: ApiClient, user: any, config: any): Promise<void> => {
  setSession({ api, user, config });
  void loadWalletKey(user.id);
  const hasCkbWallet = Boolean(user.ckbAddress) || (user.wallets ?? []).some((w: any) => w.type === "ckb");
  const hasPasskey = Boolean(user.hasPasskey);
  let onboarded = false;
  try {
    onboarded = localStorage.getItem("vouch_onboarded_" + user.id) === "1" && hasCkbWallet && hasPasskey;
    if (hasCkbWallet && hasPasskey) localStorage.setItem("vouch_onboarded_" + user.id, "1");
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
};

const renderPasskeyAuthGate = (hostEl: HTMLElement, api: ApiClient, user: any, config: any, onAuthed: (u: any) => void): void => {
  const status = el("p", { class: "muted center", text: "" });
  let polling = false;
  const startRegisterHandoff = (): void => {
    if (polling) return;
    polling = true;
    const token = api.getAccessToken();
    const url = window.location.origin + "/?register=1" + (token ? "&token=" + encodeURIComponent(token) : "");
    try { if (telegram) telegram.openLink(url); else window.open(url, "_blank", "noopener,noreferrer"); }
    catch { try { window.open(url, "_blank", "noopener,noreferrer"); } catch { /* ignore */ } }
    status.textContent = "Continue passkey registration in your browser, then return to Telegram.";
    const started = Date.now();
    const poll = async (): Promise<void> => {
      if (!polling) return;
      if (Date.now() - started > 300000) { polling = false; status.textContent = "Registration timed out. Try again."; return; }
      try {
        const u = await api.me();
        if (u?.hasPasskey) { polling = false; onAuthed(u); return; }
      } catch { /* ignore */ }
      window.setTimeout(() => void poll(), 2000);
    };
    window.setTimeout(() => void poll(), 2000);
  };
  const registerInWebview = async (): Promise<void> => {
    status.textContent = "Waiting for biometric prompt…";
    try {
      const opts = await api.passkeyRegisterOptions();
      const publicKey: any = { ...opts };
      publicKey.challenge = b64urlToBuffer(opts.challenge);
      publicKey.user = { ...opts.user, id: b64urlToBuffer(opts.user.id) };
      if (Array.isArray(opts.excludeCredentials)) {
        publicKey.excludeCredentials = opts.excludeCredentials.map((c: any) => ({ ...c, id: b64urlToBuffer(c.id) }));
      }
      const cred = (await navigator.credentials.create({ publicKey })) as any;
      if (!cred) throw new Error("Passkey creation was cancelled.");
      const response = cred.response as any;
      const json = {
        id: cred.id,
        rawId: bufferToB64url(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: bufferToB64url(response.clientDataJSON),
          attestationObject: bufferToB64url(response.attestationObject)
        },
        clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {}
      };
      const verify = await api.passkeyRegisterVerify(json);
      if (!verify?.verified) throw new Error("Passkey could not be verified.");
      const u = await api.me();
      status.textContent = "";
      onAuthed(u);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Passkey registration failed.";
      if (/not supported|not available/i.test(msg)) startRegisterHandoff();
      else status.textContent = msg;
    }
  };
  const startHandoff = (): void => {
    if (polling) return;
    polling = true;
    const handoffId = (crypto as any).randomUUID ? (crypto as any).randomUUID() : (Math.random().toString(36).slice(2) + Date.now().toString(36));
    const url = window.location.origin + "/?handoff=" + encodeURIComponent(handoffId);
    try {
      if (telegram) telegram.openLink(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      try { window.open(url, "_blank", "noopener,noreferrer"); } catch { /* ignore */ }
    }
    status.textContent = "Continue verification in your browser, then return to Telegram.";
    try { localStorage.setItem("vouch_pending_handoff", handoffId); } catch { /* ignore */ }
    const poll = async (): Promise<void> => {
      if (!polling) return;
      try {
        const res = await api.passkeyHandoffStatus(handoffId);
        if (res.status === "done" && res.accessToken) {
          polling = false;
          api.setAccessToken(res.accessToken);
          try { localStorage.removeItem("vouch_pending_handoff"); } catch { /* ignore */ }
          const u = await api.me();
          onAuthed(u);
          return;
        }
      } catch {
        // ignore and retry
      }
      window.setTimeout(() => void poll(), 1500);
    };
    window.setTimeout(() => void poll(), 2000);
  };
  const passkeyBtn = el("button", { class: "btn btn-primary btn-block", text: "Authenticate with passkey", attrs: { type: "button" }, on: { click: () => {
    void (async () => {
      passkeyBtn.setAttribute("disabled", "true");
      status.textContent = "Waiting for biometric prompt…";
      if (!webAuthnSupported()) {
        startHandoff();
        passkeyBtn.removeAttribute("disabled");
        return;
      }
      try {
        const u = await api.verifyPasskey();
        status.textContent = "";
        onAuthed(u);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Passkey authentication failed.";
        if (/not supported|not available/i.test(msg)) {
          startHandoff();
        } else {
          status.textContent = msg;
        }
        passkeyBtn.removeAttribute("disabled");
      }
    })();
  } } });
  const registerBtn = el("button", { class: "btn btn-secondary btn-block", text: "Register passkey on this device", attrs: { type: "button" }, on: { click: () => {
    void (async () => {
      registerBtn.setAttribute("disabled", "true");
      if (webAuthnSupported()) await registerInWebview();
      else startRegisterHandoff();
      registerBtn.removeAttribute("disabled");
    })();
  } } });
  hostEl.replaceChildren(
    el("div", { class: "page" }, [
      el("div", { class: "boot" }, [
        el("div", { class: "boot-mark", text: "V" }),
        el("h1", { text: "Authenticate to continue" }),
        el("p", { class: "muted center", text: "Your account is protected by a passkey. Verify your identity to open Vouch." })
      ]),
      passkeyBtn,
      status,
      registerBtn
    ])
  );
};

const runBrowserCeremony = async (api: ApiClient, params: { handoffId: string | null; register: boolean; token: string | null }): Promise<void> => {
  if (params.token) {
    try { api.setAccessToken(params.token); } catch { /* ignore */ }
  }
  const hostEl = host();
  const status = el("p", { class: "muted center", text: "" });
  hostEl.replaceChildren(
    el("div", { class: "page" }, [
      el("div", { class: "boot" }, [
        el("div", { class: "boot-mark", text: "V" }),
        el("h1", { text: "Verifying passkey" }),
        el("p", { class: "muted center", text: "Follow the biometric prompt." })
      ]),
      status
    ])
  );
  const finishSuccess = (msg: string): void => {
    const statusLine = el("p", { class: "muted center", text: "Returning you to Telegram…" });
    const returnBtn = el("button", { class: "btn btn-primary btn-block", text: "Return to Telegram", attrs: { type: "button" }, on: { click: () => {
      void (async () => {
        let bot: string | null = null;
        try { const c = await api.config(); bot = c?.botUsername ?? null; } catch { bot = null; }
        const link = bot ? "https://t.me/" + bot : window.location.origin;
        try { window.location.href = link; } catch { /* ignore */ }
      })();
    } } });
    hostEl.replaceChildren(
      el("div", { class: "page" }, [
        el("div", { class: "boot" }, [
          el("div", { class: "boot-mark", text: "V" }),
          el("h1", { text: "Authentication successful" }),
          el("p", { class: "muted center", text: msg })
        ]),
        statusLine,
        returnBtn
      ])
    );
    // Auto-redirect back to the Telegram mini app.
    void (async () => {
      let bot: string | null = null;
      try { const c = await api.config(); bot = c?.botUsername ?? null; } catch { bot = null; }
      const tgLink = bot ? "tg://resolve?domain=" + bot : null;
      const httpsLink = bot ? "https://t.me/" + bot : null;
      window.setTimeout(() => {
        if (tgLink) {
          try { window.location.href = tgLink; } catch { /* ignore */ }
        }
      }, 900);
      window.setTimeout(() => {
        if (httpsLink) {
          try { window.location.href = httpsLink; } catch { /* ignore */ }
        }
      }, 2500);
    })();
  };
  try {
    if (!webAuthnSupported()) {
      status.textContent = "Passkeys are not supported by this browser.";
      return;
    }
    if (params.register) {
      const opts = await api.passkeyRegisterOptions();
      const publicKey: any = { ...opts };
      publicKey.challenge = b64urlToBuffer(opts.challenge);
      publicKey.user = { ...opts.user, id: b64urlToBuffer(opts.user.id) };
      if (Array.isArray(opts.excludeCredentials)) {
        publicKey.excludeCredentials = opts.excludeCredentials.map((c: any) => ({ ...c, id: b64urlToBuffer(c.id) }));
      }
      const cred = (await navigator.credentials.create({ publicKey })) as any;
      if (!cred) throw new Error("Passkey creation was cancelled.");
      const response = cred.response as any;
      const json = {
        id: cred.id,
        rawId: bufferToB64url(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: bufferToB64url(response.clientDataJSON),
          attestationObject: bufferToB64url(response.attestationObject)
        },
        clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {}
      };
      const verify = await api.passkeyRegisterVerify(json);
      if (!verify?.verified) throw new Error("Passkey could not be verified.");
      finishSuccess("Your passkey is ready. Return to Telegram to continue.");
      return;
    }
    if (!params.handoffId) throw new Error("Missing handoff id.");
    // Prefer the credential stored for this account so the authenticator does not
    // pick a stale credential left over from a previous (wiped) database.
    let preferredCredentialId: string | null = null;
    try {
      const u: any = await api.me();
      preferredCredentialId = u?.passkeyCredentialId ?? null;
    } catch { /* ignore - fall back to discoverable */ }
    const { options, challengeToken } = await api.passkeyAuthOptions();
    const publicKey: any = { ...options };
    publicKey.challenge = b64urlToBuffer(options.challenge);
    if (preferredCredentialId) {
      publicKey.allowCredentials = [{ type: "public-key", id: b64urlToBuffer(preferredCredentialId), transports: ["internal"] }];
    } else if (Array.isArray(options.allowCredentials)) {
      publicKey.allowCredentials = options.allowCredentials.map((c: any) => ({ ...c, id: b64urlToBuffer(c.id) }));
    }
    const cred = (await navigator.credentials.get({ publicKey })) as any;
    if (!cred) throw new Error("Passkey authentication was cancelled.");
    const response = cred.response as any;
    const json = {
      id: cred.id,
      rawId: bufferToB64url(cred.rawId),
      type: cred.type,
      response: {
        clientDataJSON: bufferToB64url(response.clientDataJSON),
        authenticatorData: response.authenticatorData ? bufferToB64url(response.authenticatorData) : null,
        signature: response.signature ? bufferToB64url(response.signature) : null,
        userHandle: response.userHandle ? bufferToB64url(response.userHandle) : null
      },
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {}
    };
    await api.passkeyHandoffComplete(params.handoffId, challengeToken, json);
    finishSuccess("Authentication successful. Return to Telegram to continue.");
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Passkey verification failed.";
    status.textContent = msg;
    hostEl.append(el("button", { class: "btn btn-secondary btn-block", text: "Retry", on: { click: () => void runBrowserCeremony(api, params) } }));
  }
};

const boot = async (): Promise<void> => {
  initTelegram();
  const deep = startParamRoute(startParam() ?? new URLSearchParams(window.location.search).get("startapp"));
  const currentHash = window.location.hash;
  const looksLikeAppRoute = currentHash === "" || currentHash === "#" || /^#\/(markets|deals|me|new|edit|listing|deal|receipt)(\/|$)/.test(currentHash);
  if (deep) {
    window.history.replaceState(null, "", "#" + deep);
  } else if (!looksLikeAppRoute) {
    window.history.replaceState(null, "", "#/markets");
  }

  const urlParams = new URLSearchParams(window.location.search);
  const urlInitData = urlParams.get("tgInitData") ?? urlParams.get("tgWebAppData") ?? "";
  let storedInitData = "";
  try { storedInitData = localStorage.getItem("vouch_tg_initdata") ?? ""; } catch { /* ignore */ }
  const initDataValue = telegram?.initData || urlInitData || storedInitData || "";
  if (telegram?.initData) { try { localStorage.setItem("vouch_tg_initdata", telegram.initData); } catch { /* ignore */ } }
  const api = new ApiClient(initDataValue);
  const handoffParam = urlParams.get("handoff");
  const registerParam = urlParams.get("register");
  const tokenParam = urlParams.get("token");
  if (handoffParam || registerParam === "1") {
    await runBrowserCeremony(api, { handoffId: handoffParam, register: registerParam === "1", token: tokenParam });
    return;
  }
  // Recover a passkey handoff that was started before a reload/redirect.
  let pendingHandoff: string | null = null;
  try { pendingHandoff = localStorage.getItem("vouch_pending_handoff"); } catch { pendingHandoff = null; }
  if (pendingHandoff) {
    const started = Date.now();
    while (Date.now() - started < 20000) {
      try {
        const res = await api.passkeyHandoffStatus(pendingHandoff);
        if (res.status === "done" && res.accessToken) {
          api.setAccessToken(res.accessToken);
          try { localStorage.removeItem("vouch_pending_handoff"); } catch { /* ignore */ }
          const user = await api.me();
          const config = await api.config();
          await finishBoot(api, user, config);
          return;
        }
      } catch { /* ignore */ }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    try { localStorage.removeItem("vouch_pending_handoff"); } catch { /* ignore */ }
  }
  try {
    // Try passkey-based authentication first on devices that support it.
    let user: any = null;
    let passkeyAuthed = false;
    if (webAuthnSupported()) {
      try {
        const { options, challengeToken } = await api.passkeyAuthOptions();
        const publicKey: any = { ...options };
        publicKey.challenge = b64urlToBuffer(options.challenge);
        if (Array.isArray(options.allowCredentials)) {
          publicKey.allowCredentials = options.allowCredentials.map((c: any) => ({ ...c, id: b64urlToBuffer(c.id) }));
        }
        const cred = (await navigator.credentials.get({ publicKey })) as any;
        if (cred) {
          const response = cred.response as any;
          const json = {
            id: cred.id,
            rawId: bufferToB64url(cred.rawId),
            type: cred.type,
            response: {
              clientDataJSON: bufferToB64url(response.clientDataJSON),
              authenticatorData: response.authenticatorData ? bufferToB64url(response.authenticatorData) : null,
              signature: response.signature ? bufferToB64url(response.signature) : null,
              userHandle: response.userHandle ? bufferToB64url(response.userHandle) : null
            },
            clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {}
          };
          const result = await api.passkeyAuthVerify(challengeToken, json);
          const tgUserId = telegram?.initDataUnsafe?.user?.id;
          if (tgUserId && String(tgUserId) !== result.user.telegramId) {
            throw new Error("This passkey belongs to a different Telegram account.");
          }
          user = result.user;
          passkeyAuthed = true;
        }
      } catch {
        user = null;
        passkeyAuthed = false;
      }
    }
    if (!user) {
      user = await api.authenticate();
    }
    const config = await api.config();

    const hasPasskey = Boolean(user?.hasPasskey);

    // Require a quick passkey unlock (one tap -> biometric) for accounts with a passkey.
    // This runs on every device, including phones: an account that has a passkey must
    // re-authenticate with that passkey on every reopen, even after the phone is rebooted.
    // (Previously phones without in-webview WebAuthn skipped this gate, which is why no
    // passkey prompt appeared on reopen.)
    if (hasPasskey && !passkeyAuthed) {
      renderPasskeyAuthGate(host(), api, user, config, async (u: any) => {
        await finishBoot(api, u, config);
      });
      return;
    }

    await finishBoot(api, user, config);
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
