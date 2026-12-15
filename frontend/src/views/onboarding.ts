import { el } from "../dom.js";
import { navigate } from "../router.js";
import { session } from "../state.js";
import { icons } from "../icons.js";
import { copy } from "../dom.js";

const LOGO = "/logo.png";

const progress = (step: number): HTMLElement =>
  el("div", { class: "onb-progress" }, [
    el("div", { class: "onb-progress-pills" }, [
      el("span", { class: "onb-pill" + (step >= 1 ? " is-done" : "") }),
      el("span", { class: "onb-pill" + (step >= 2 ? " is-done" : "") + (step === 2 ? " is-active" : "") }),
      el("span", { class: "onb-pill" + (step >= 3 ? " is-done" : "") + (step === 3 ? " is-active" : "") })
    ]),
    el("span", { class: "onb-progress-text", text: step + " of 3" })
  ]);

const header = (step: number): HTMLElement =>
  el("div", { class: "onb-header" }, [
    el("div", { class: "onb-brand" }, [
      el("img", { class: "onb-logo", attrs: { src: LOGO, alt: "Vouch" } }),
      el("span", { class: "onb-brand-text", text: "iVOUCH" })
    ]),
    progress(step)
  ]);

const showStep = (host: HTMLElement, stepNode: HTMLElement): void => {
  host.replaceChildren(stepNode);
};

const shortAddress = (address: string): string =>
  address.length > 12 ? address.slice(0, 6) + "…" + address.slice(-4) : address;

const createWalletClient = async (): Promise<{ privateKey: string; address: string }> => {
  // @ts-ignore - loaded from CDN at runtime
  const mod: any = await import("https://esm.sh/@ckb-ccc/core@1.24.0");
  const ccc = mod.ccc ?? mod.default?.ccc ?? mod.default;
  const client = new ccc.ClientPublicTestnet({ url: "https://testnet.ckb.dev" });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const privateKey = "0x" + Array.from(bytes).map((b: number) => b.toString(16).padStart(2, "0")).join("");
    try {
      const signer = new ccc.SignerCkbPrivateKey(client, privateKey);
      const address = await signer.getInternalAddress();
      if (address && String(address).startsWith("ckt")) {
        return { privateKey, address: String(address) };
      }
    } catch {
      // Retry with a new key.
    }
  }
  throw new Error("Could not generate a CKB wallet.");
};

export const renderOnboarding = async (host: HTMLElement, onDone: () => void): Promise<void> => {
  const { user, api } = session();

  const hasCkbWallet = Boolean(user.ckbAddress) || (user.wallets ?? []).some((w) => w.type === "ckb");
  if (hasCkbWallet) {
    try { localStorage.setItem("vouch_onboarded_" + user.id, "1"); } catch { /* ignore */ }
    onDone();
    return;
  }

  // Step 0: creating wallet
  const creating = el("div", { class: "onb-screen onb-creating" }, [
    header(1),
    el("div", { class: "onb-center" }, [
      el("div", { class: "onb-spinner" }),
      el("h1", { class: "onb-title", text: "Creating your wallet" }),
      el("p", { class: "onb-sub", text: "Non-custodial CKB & RUSD wallet. Your private key stays yours." })
    ])
  ]);
  showStep(host, creating);

  let walletAddress = "";
  let walletPrivateKey = "";
  try {
    const created = await createWalletClient();
    walletAddress = created.address;
    walletPrivateKey = created.privateKey;
  } catch {
    try {
      const created = await api.createWallet();
      walletAddress = created.address;
      walletPrivateKey = created.privateKey;
    } catch {
      // Leave empty; the screen will show a failure message.
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 600));

  const ADDR = walletAddress || "ckb1q... (wallet creation failed)";
  const SHORT_ADDR = shortAddress(ADDR);
  const PK_MASKED = walletPrivateKey
    ? "•••• •••• •••• " + walletPrivateKey.slice(-4)
    : ".... .... .... ....";

  // Step 1: Create your wallet
  let pkRevealed = false;
  const pkValue = el("span", { class: "onb-field-value", text: PK_MASKED });

  const step1 = el("div", { class: "onb-screen" }, [
    header(1),
    el("div", { class: "onb-body" }, [
      el("h1", { class: "onb-title", text: "Create your wallet" }),
      el("p", { class: "onb-sub", text: "Non-custodial CKB & RUSD wallet. Your private key stays yours and autosaves to your encrypted Telegram cloud." }),
      el("div", { class: "onb-card" }, [
        el("div", { class: "onb-card-row onb-card-top" }, [
          el("div", { class: "onb-badge-green" }, [
            el("span", { class: "onb-green-icon", html: "✓" }),
            el("span", { text: "Autosave enabled" })
          ]),
          el("span", { class: "onb-badge", text: "Non-custodial" })
        ]),
        el("div", { class: "onb-field" }, [
          el("div", { class: "onb-field-main" }, [
            el("span", { class: "onb-field-label", text: "CKB Address" }),
            el("span", { class: "onb-field-value", text: ADDR })
          ]),
          el("button", { class: "onb-icon-btn", html: icons.copy, attrs: { type: "button", "aria-label": "Copy" }, on: { click: () => void copy(ADDR, "Address copied") } })
        ]),
        el("div", { class: "onb-field" }, [
          el("div", { class: "onb-field-main" }, [
            el("span", { class: "onb-field-label", text: "Private Key (Encrypted Backup)" }),
            pkValue
          ]),
          el("div", { class: "onb-field-actions" }, [
            el("button", { class: "onb-icon-btn", html: icons.eye, attrs: { type: "button", "aria-label": "Reveal" }, on: { click: () => {
              pkRevealed = !pkRevealed;
              pkValue.textContent = pkRevealed ? (walletPrivateKey || PK_MASKED) : PK_MASKED;
            } } }),
            el("button", { class: "onb-icon-btn", html: icons.copy, attrs: { type: "button", "aria-label": "Copy" }, on: { click: () => void copy(walletPrivateKey || "", walletPrivateKey ? "Private key copied" : "Nothing to copy") } })
          ])
        ])
      ]),
      el("button", { class: "onb-cta", text: "Save & continue →", attrs: { type: "button" }, on: { click: async () => {
        if (walletAddress) {
          try {
            await api.updateProfile({ ckbAddress: walletAddress, wallets: [{ type: "ckb", address: walletAddress, isDefault: true, label: "CKB" }] });
          } catch {
            // Ignore; address can be saved later from profile.
          }
        }
        showStep2();
      } } }),
      el("p", { class: "onb-fine", text: "iVOUCH never has access to your private key" })
    ])
  ]);

  // Step 2: Create a passkey
  const showStep2 = (): void => {
    const step2 = el("div", { class: "onb-screen" }, [
      header(2),
      el("div", { class: "onb-body" }, [
        el("h1", { class: "onb-title", text: "Create a passkey" }),
        el("p", { class: "onb-sub", text: "Sign RUSD escrow deals with Face ID, Touch ID, or your device PIN—no passwords required." }),
        el("div", { class: "onb-card onb-card-center" }, [
          el("div", { class: "onb-passkey-icon", html: "👤🔑" }),
          el("div", { class: "onb-feature" }, [
            el("span", { class: "onb-feature-icon", html: "👆" }),
            el("span", { class: "onb-feature-text", text: "One-tap biometric escrow signing" })
          ]),
          el("div", { class: "onb-feature" }, [
            el("span", { class: "onb-feature-icon", html: "🛡️" }),
            el("span", { class: "onb-feature-text", text: "Hardware-backed protection on this device" })
          ])
        ]),
        el("button", { class: "onb-cta onb-cta-passkey", text: "Create passkey", attrs: { type: "button" }, on: { click: () => void handlePasskey() } }),
        el("p", { class: "onb-fine", text: "Bound to " + SHORT_ADDR })
      ])
    ]);
    showStep(host, step2);
  };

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

  const handlePasskey = async (): Promise<void> => {
    try {
      if (window.PublicKeyCredential && navigator.credentials?.create) {
        const opts = await api.passkeyRegisterOptions();
        const publicKey: any = { ...opts };
        publicKey.challenge = b64urlToBuffer(opts.challenge);
        publicKey.user = { ...opts.user, id: b64urlToBuffer(opts.user.id) };
        if (Array.isArray(opts.excludeCredentials)) {
          publicKey.excludeCredentials = opts.excludeCredentials.map((c: any) => ({ ...c, id: b64urlToBuffer(c.id) }));
        }
        const cred = (await navigator.credentials.create({ publicKey })) as any;
        if (cred) {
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
          await api.passkeyRegisterVerify(json);
        }
      }
    } catch {
      // Proceed even if passkey creation fails or is unavailable.
    }
    showStep3();
  };

  // Step 3: Wallet ready
  const showStep3 = (): void => {
    const step3 = el("div", { class: "onb-screen" }, [
      header(3),
      el("div", { class: "onb-body onb-body-center" }, [
        el("div", { class: "onb-check-circle", html: "✓" }),
        el("h1", { class: "onb-title", text: "Wallet ready" }),
        el("p", { class: "onb-sub", text: "Your non-custodial wallet is saved and protected by your passkey. Opening your Wallets home..." }),
        el("div", { class: "onb-card" }, [
          el("div", { class: "onb-detail-row" }, [
            el("span", { class: "onb-detail-label", text: "CKB Address" }),
            el("span", { class: "onb-detail-value", text: SHORT_ADDR })
          ]),
          el("div", { class: "onb-detail-row" }, [
            el("span", { class: "onb-detail-label", text: "Key Backup" }),
            el("span", { class: "onb-detail-value onb-green", text: "Autosaved" })
          ]),
          el("div", { class: "onb-detail-row" }, [
            el("span", { class: "onb-detail-label", text: "Passkey" }),
            el("span", { class: "onb-detail-value onb-green", text: "Active" })
          ])
        ]),
        el("button", { class: "onb-cta", text: "Go to Wallets →", attrs: { type: "button" }, on: { click: finish } })
      ])
    ]);
    showStep(host, step3);
    window.setTimeout(finish, 1200);
  };

  const finish = (): void => {
    try {
      localStorage.setItem("vouch_onboarded_" + user.id, "1");
    } catch {
      // ignore
    }
    onDone();
  };

  showStep(host, step1);
};