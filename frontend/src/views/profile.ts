import { banner, el, field, setBusy, toast } from "../dom.js";
import { navigate } from "../router.js";
import { refreshUser, session } from "../state.js";
import type { Wallet } from "../api.js";

export const renderProfile = async (host: HTMLElement): Promise<void> => {
  const { api, user } = session();

  const name = el("input", { attrs: { placeholder: "your_handle", maxlength: 24, autocomplete: "off", autocapitalize: "none" } });
  name.value = user.vouchName ?? "";
  const fiber = el("input", { attrs: { placeholder: "0x02… compressed pubkey", maxlength: 66, autocomplete: "off", autocapitalize: "none" } });
  fiber.value = user.fiberPubkey ?? "";

  const walletsHost = el("div", { class: "stack" });
  const newWalletInput = el("input", { attrs: { placeholder: "ckt1… testnet address", maxlength: 128, autocomplete: "off", autocapitalize: "none" } });
  const addWalletBtn = el("button", { class: "btn btn-secondary", text: "Add wallet" });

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
      el("div", { class: "check-row" }, [
        el("span", { class: "check-dot check-ok", text: "✓" }),
        el("div", { class: "grow" }, [
          el("span", { text: "Telegram (default wallet)" }),
          el("small", { text: "@" + (user.telegramUsername ?? user.telegramId) })
        ])
      ]),
      ...ckbWallets.map((wallet, index) =>
        el("div", { class: "check-row" }, [
          el("span", { class: "check-dot " + (wallet.address === primaryAddress ? "check-ok" : "check-missing"), text: wallet.address === primaryAddress ? "✓" : "·" }),
          el("div", { class: "grow" }, [
            el("span", { text: wallet.label ?? ("CKB wallet " + (index + 1)) }),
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
        ? el("p", { class: "muted small", text: "No manual CKB wallets yet. Add one to buy or sell." })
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
  const save = el("button", { class: "btn btn-primary btn-block", text: "Save profile" });

  const checklist = el("div", { class: "checklist" }, [
    el("div", { class: "check-row" }, [
      el("span", { class: "check-dot check-ok", text: "✓" }),
      el("div", { class: "grow" }, [el("span", { text: "Telegram account" }), el("small", { text: "@" + (user.telegramUsername ?? "connected") })])
    ]),
    el("div", { class: "check-row" }, [
      el("span", { class: "check-dot " + (user.vouchName ? "check-ok" : "check-missing"), text: user.vouchName ? "✓" : "!" }),
      el("div", { class: "grow" }, [el("span", { text: "Public Vouch name" }), el("small", { text: "Shown on your listings" })])
    ]),
    el("div", { class: "check-row" }, [
      el("span", { class: "check-dot " + (primaryAddress ? "check-ok" : "check-missing"), text: primaryAddress ? "✓" : "!" }),
      el("div", { class: "grow" }, [el("span", { text: "Primary CKB wallet" }), el("small", { text: "Needed to buy or sell" })])
    ]),
    el("div", { class: "check-row" }, [
      el("span", { class: "check-dot check-ok", text: "✓" }),
      el("div", { class: "grow" }, [el("span", { text: "Payout mode" }), el("small", { text: user.fiberPubkey ? "External Fiber node (registered)" : "Vouch-managed: Vouch pays your CKB address directly" })])
    ])
  ]);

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
        const updated = await refreshUser();
        toast("Profile saved", "success");
        void renderProfile(host);
        return updated;
      } catch (error) {
        errors.append(banner("error", "Could not save profile", error instanceof Error ? error.message : "Try again."));
        setBusy(save, false);
        return null;
      }
    })();
  });

  host.replaceChildren(
    el("div", { class: "identity" }, [
      user.photoUrl
        ? el("img", { class: "avatar avatar-img", attrs: { src: user.photoUrl, alt: user.vouchName ?? user.firstName } })
        : el("span", { class: "avatar", text: (user.vouchName ?? user.firstName).slice(0, 1).toUpperCase() }),
      el("div", {}, [
        el("strong", { text: user.vouchName ?? user.firstName }),
        el("span", { class: "muted small", text: "@" + (user.vouchName ?? user.telegramUsername ?? "telegram") })
      ])
    ]),
    el("section", { class: "card" }, [
      el("div", { class: "card-title" }, [el("h2", { text: "Readiness" })]),
      checklist,
      el("p", { class: "muted small", text: "Vouch never holds your keys. It only checks that the address and node key you register match what you sign with." })
    ]),
    el("section", { class: "card stack" }, [
      el("h2", { text: "Payout setup" }),
      field(name, "Vouch name", "Lowercase letters, numbers, underscore. 3–24 characters."),
      el("button", { class: "mini-btn", text: "Reset to Telegram name", attrs: { type: "button" }, on: { click: () => { name.value = (user.telegramUsername ?? user.firstName).toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 24); } } }),
      el("div", { class: "field" }, [
        el("span", { class: "field-label", text: "Wallets" }),
        walletsHost,
        el("div", { class: "row", attrs: { style: "gap: 8px; margin-top: 8px;" } }, [newWalletInput, addWalletBtn])
      ]),
      field(fiber, "External Fiber payout node public key", "Optional. Leave empty to use Vouch-managed payout (Vouch pays your CKB address directly). Paste a compressed key (0x02/03 + 64 hex) to receive payouts over your own Fiber node instead."),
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