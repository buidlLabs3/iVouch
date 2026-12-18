import { banner, copy, el, setBusy, toast } from "../dom.js";
import { icons } from "../icons.js";
import { navigate } from "../router.js";
import { refreshUser, session } from "../state.js";
import type { Wallet } from "../api.js";

export const renderProfile = async (host: HTMLElement): Promise<void> => {
  const { api, user } = session();

  const name = el("input", { class: "profile-input", attrs: { placeholder: "your_handle", maxlength: 24, autocomplete: "off", autocapitalize: "none" } });
  name.value = user.vouchName ?? "";
  const fiber = el("input", { class: "profile-input profile-input-mono", attrs: { placeholder: "0x02… compressed pubkey", maxlength: 66, autocomplete: "off", autocapitalize: "none" } });
  fiber.value = user.fiberPubkey ?? "";

  const walletsHost = el("div", { class: "profile-wallets" });
  const newWalletInput = el("input", { class: "profile-input profile-input-mono", attrs: { placeholder: "ckt1… testnet address", maxlength: 128, autocomplete: "off", autocapitalize: "none" } });
  const addWalletBtn = el("button", { class: "mini-btn", text: "Add", attrs: { type: "button" } });

  const telegramWallet = (user.wallets ?? []).find((wallet) => wallet.type === "telegram") ?? {
    id: "telegram:" + user.telegramId,
    type: "telegram" as const,
    label: user.telegramUsername ?? "Telegram",
    address: user.telegramId,
    isDefault: true,
    createdAt: new Date().toISOString()
  };

  let ckbWallets: Wallet[] = (user.wallets ?? []).filter((wallet) => wallet.type === "ckb").map((wallet) => ({ ...wallet }));
  if (ckbWallets.length === 0 && user.ckbAddress) {
    ckbWallets = [{ id: "ckb:" + user.ckbAddress, type: "ckb", label: null, address: user.ckbAddress, isDefault: true, createdAt: new Date().toISOString() }];
  }
  let primaryAddress = user.ckbAddress ?? (ckbWallets.find((wallet) => wallet.isDefault)?.address ?? ckbWallets[0]?.address ?? null);

  const renderWallets = (): void => {
    walletsHost.replaceChildren(
      ...ckbWallets.map((wallet, index) =>
        el("div", { class: "profile-wallet-row" }, [
          el("span", { class: "profile-wallet-dot " + (wallet.address === primaryAddress ? "is-primary" : ""), text: wallet.address === primaryAddress ? "✓" : "·" }),
          el("div", { class: "grow" }, [
            el("span", { class: "profile-wallet-label", text: wallet.label ?? ("CKB wallet " + (index + 1)) }),
            el("small", { class: "mono", text: wallet.address })
          ]),
          el("div", { class: "row-actions" }, [
            wallet.address !== primaryAddress
              ? el("button", { class: "mini-btn", text: "Make primary", attrs: { type: "button" }, on: { click: () => { primaryAddress = wallet.address; renderWallets(); } } })
              : el("span", { class: "chip chip-active", text: "Primary" }),
            el("button", { class: "mini-btn", text: "Remove", attrs: { type: "button" }, on: { click: () => { ckbWallets = ckbWallets.filter((item) => item.address !== wallet.address); if (primaryAddress === wallet.address) primaryAddress = ckbWallets[0]?.address ?? null; renderWallets(); } } })
          ])
        ])
      ),
      ckbWallets.length === 0
        ? el("p", { class: "muted small", text: "No CKB wallets yet. Add one to buy or sell." })
        : el("span", { class: "hidden" })
    );
  };
  renderWallets();

  addWalletBtn.addEventListener("click", () => {
    const value = newWalletInput.value.trim();
    if (value.length < 20) {
      toast("Enter a valid CKB testnet address", "error");
      return;
    }
    if (ckbWallets.some((wallet) => wallet.address === value)) {
      toast("Wallet already added", "error");
      return;
    }
    ckbWallets = [...ckbWallets, { id: "ckb:" + value, type: "ckb", label: null, address: value, isDefault: ckbWallets.length === 0, createdAt: new Date().toISOString() }];
    if (!primaryAddress) primaryAddress = value;
    newWalletInput.value = "";
    renderWallets();
  });

  const errors = el("div", { class: "stack" });
  const save = el("button", { class: "btn btn-primary btn-block profile-save", text: "Save profile" });

  const initials = (user.vouchName ?? user.firstName ?? "?").slice(0, 2).toUpperCase();

  save.addEventListener("click", () => {
    void (async () => {
      const patch: { vouchName?: string; ckbAddress?: string | null; fiberPubkey?: string | null; wallets?: Array<{ id?: string; type: "telegram" | "ckb"; label?: string | null; address: string; isDefault?: boolean }> } = {};
      if (name.value.trim() !== (user.vouchName ?? "")) {
        if (name.value.trim() === "") {
          toast("Vouch name cannot be empty", "error");
          return;
        }
        patch.vouchName = name.value.trim().toLowerCase();
      }
      const normalizedCkb = ckbWallets.map((wallet) => ({ ...wallet, isDefault: wallet.address === primaryAddress }));
      const nextWallets = [telegramWallet, ...normalizedCkb];
      const walletsChanged = JSON.stringify(nextWallets) !== JSON.stringify(user.wallets ?? []);
      if (walletsChanged) patch.wallets = nextWallets;
      const nextPrimary = primaryAddress;
      if (nextPrimary !== (user.ckbAddress ?? null)) patch.ckbAddress = nextPrimary;
      if (fiber.value.trim() !== (user.fiberPubkey ?? "")) patch.fiberPubkey = fiber.value.trim() || null;
      if (Object.keys(patch).length === 0) {
        toast("Nothing changed");
        return;
      }
      setBusy(save, true, "Saving…");
      errors.replaceChildren();
      try {
        await api.updateProfile(patch);
        await refreshUser();
        toast("Profile saved", "success");
        void renderProfile(host);
      } catch (error) {
        errors.append(banner("error", "Could not save profile", error instanceof Error ? error.message : "Try again."));
        setBusy(save, false);
      }
    })();
  });

  const ckbDisplay = primaryAddress ?? "";

  host.replaceChildren(
    el("div", { class: "profile-user" }, [
      el("div", { class: "profile-avatar" }, [
        user.photoUrl
          ? el("img", { class: "profile-avatar-img", attrs: { src: user.photoUrl, alt: user.vouchName ?? user.firstName } })
          : el("span", { class: "profile-avatar-initials", text: initials }),
        el("button", { class: "profile-avatar-camera", attrs: { type: "button", "aria-label": "Change photo" } }, [
          el("span", { class: "profile-camera-icon", html: cameraSvg })
        ])
      ]),
      el("div", { class: "profile-user-info" }, [
        el("strong", { class: "profile-name", text: "@" + (user.vouchName ?? user.firstName ?? "") }),
        el("span", { class: "profile-handle", text: "Telegram · @" + (user.telegramUsername ?? user.telegramId) })
      ])
    ]),
    el("section", { class: "profile-card" }, [
      el("div", { class: "profile-field" }, [
        el("div", { class: "profile-field-head" }, [
          el("span", { class: "profile-field-label", text: "Username" })
        ]),
        el("div", { class: "profile-input-wrap" }, [
          el("span", { class: "profile-input-icon", html: icons.person }),
          name
        ])
      ]),
      el("div", { class: "profile-field" }, [
        el("div", { class: "profile-field-head" }, [
          el("span", { class: "profile-field-label", text: "CKB address" }),
          el("span", { class: "profile-badge profile-badge-green", text: "Primary" })
        ]),
        el("div", { class: "profile-input-wrap" }, [
          el("input", { class: "profile-input profile-input-mono", attrs: { readonly: "true", value: shortAddr(ckbDisplay) } }),
          el("button", { class: "profile-copy-btn", attrs: { type: "button", "aria-label": "Copy CKB address" }, html: icons.copy, on: { click: () => void copy(ckbDisplay, "CKB address copied") } })
        ]),
        walletsHost,
        el("div", { class: "row", attrs: { style: "gap: 8px; margin-top: 8px;" } }, [newWalletInput, addWalletBtn])
      ]),
      el("div", { class: "profile-field" }, [
        el("div", { class: "profile-field-head" }, [
          el("span", { class: "profile-field-label", text: "Fiber invoice address" }),
          el("span", { class: "profile-badge", text: "Payout" })
        ]),
        el("div", { class: "profile-input-wrap" }, [
          fiber,
          el("button", { class: "profile-copy-btn", attrs: { type: "button", "aria-label": "Copy fiber address" }, html: icons.copy, on: { click: () => void copy(fiber.value, "Fiber address copied") } })
        ])
      ]),
      errors,
      save
    ]),
    user.isArbiter
      ? el("section", { class: "card" }, [
          el("div", { class: "card-title" }, [el("h2", { text: "Platform arbiter" }), el("span", { class: "chip chip-disputed", text: "Enabled" })]),
          el("p", { class: "muted small", text: "You can resolve disputed deals. Refunds only submit after the escrow timeout block." }),
          el("button", { class: "btn btn-secondary btn-block", text: "Review disputed deals", on: { click: () => navigate("/deals") } })
        ])
      : el("span", { class: "hidden" })
  );
};

function shortAddr(value: string): string {
  if (!value) return "";
  if (value.length <= 22) return value;
  return value.slice(0, 12) + "..." + value.slice(-10);
}

const cameraSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>';
