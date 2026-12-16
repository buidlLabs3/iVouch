import { ApiError, newIdempotencyKey, type Listing } from "../api.js";
import { banner, button, confirmSheet, copy, el, hashRow, money, openSheet, setBusy, setHeaderTitle, stateChip, toast } from "../dom.js";
import { navigate } from "../router.js";
import { session } from "../state.js";
import { haptic } from "../telegram.js";

const shareSheet = (title: string, url: string): void => {
  const sheet = openSheet({ title: "Share this listing", subtitle: title });
  const link = el("div", { class: "address", text: url });
  sheet.body.append(
    el("p", { class: "muted small", text: "Opening the link starts the Vouch Mini App with this listing." }),
    link,
    el("div", { class: "sheet-actions" }, [
      el("button", { class: "btn btn-secondary", text: "Copy", on: { click: () => void copy(url, "Link copied") } }),
      el("button", {
        class: "btn btn-primary",
        text: "Send in Telegram",
        on: {
          click: () =>
            window.open("https://t.me/share/url?url=" + encodeURIComponent(url) + "&text=" + encodeURIComponent(title), "_blank", "noopener,noreferrer")
        }
      })
    ])
  );
};

export const renderListing = async (host: HTMLElement, id: string): Promise<void> => {
  if (!/^[0-9a-f]{24}$/.test(id)) {
    host.replaceChildren(banner("error", "Listing unavailable", "The listing link is malformed."));
    return;
  }
  const { api, user, config } = session();
  setHeaderTitle("Listing");
  let listing: Listing;
  try {
    listing = await api.listing(id);
    setHeaderTitle(listing.title);
  } catch (error) {
    host.replaceChildren(
      banner("error", "Listing unavailable", error instanceof Error ? error.message : "It may have been hidden or removed.")
    );
    host.append(button("Back to Shop", () => navigate("/"), "secondary"));
    return;
  }

  const owned = listing.seller.id === user.id;
  const readiness = [
    { ok: Boolean(user.ckbAddress), label: "CKB testnet address" },
    { ok: Boolean(config.escrowConfigured), label: "Escrow contract configured" }
  ];
  const blocked = readiness.filter((item) => !item.ok);

  const price = el("div", { class: "deal-hero" }, [
    el("div", { class: "amount" }, [document.createTextNode(money(listing.priceUsd)), el("small", { text: "CKB" })]),
    el("p", { text: "Listed by " + (listing.seller.vouchName ?? listing.seller.firstName) })
  ]);

  const details = el("section", { class: "card" }, [
    el("h2", { text: listing.title }),
    el("p", { class: "muted", text: listing.description }),
    el("div", { class: "divider" }),
    el("div", { class: "kv" }, [el("span", { class: "k", text: "Price" }), el("span", { class: "v", text: money(listing.priceUsd) + " CKB" })]),
    el("div", { class: "kv" }, [el("span", { class: "k", text: "Network" }), el("span", { class: "v", text: "CKB testnet" })]),
    el("div", { class: "kv" }, [el("span", { class: "k", text: "Protection" }), el("span", { class: "v", text: "2-signature escrow + timeout refund" })]),
    hashRow("Share target", listing.shareUrl)
  ]);

  host.replaceChildren(price, details);

  if (owned) {
    host.append(
      el("section", { class: "card" }, [
        el("div", { class: "card-title" }, [el("h2", { text: "Your listing" }), stateChip(listing.status ?? "ACTIVE")]),
        el("p", { class: "card-sub", text: "Buyers see this listing in Discover. Hiding it keeps existing deals intact." }),
        el("div", { class: "fab-row" }, [
          button("Edit", () => navigate("/edit/" + listing.id), "secondary"),
          button("Share", () => shareSheet(listing.title, listing.shareUrl), "secondary"),
          button(listing.status === "HIDDEN" ? "Unhide" : "Hide", () => {
            void (async () => {
              try {
                const next = listing.status === "HIDDEN" ? "ACTIVE" : "HIDDEN";
                listing = await api.updateListing(listing.id, { status: next });
                toast("Listing " + (next === "HIDDEN" ? "hidden" : "visible"), "success");
                await renderListing(host, id);
              } catch (error) {
                toast(error instanceof Error ? error.message : "Could not update listing", "error");
              }
            })();
          }, "ghost")
        ])
      ])
    );
    return;
  }

  if (!config.escrowConfigured) {
    host.append(banner("warn", "Escrow not configured", "This deployment cannot create escrow deals yet. The listing is still shareable."));
  } else if (blocked.length > 0) {
    host.append(
      el("section", { class: "card" }, [
        el("h2", { text: "Before you buy" }),
        ...readiness.map((item) =>
          el("div", { class: "check-row" }, [
            el("span", { class: "check-dot " + (item.ok ? "check-ok" : "check-missing"), text: item.ok ? "✓" : "!" }),
            el("div", { class: "grow", text: item.label })
          ])
        ),
        button("Open profile setup", () => navigate("/me"), "secondary")
      ])
    );
  }

  const buy = el("button", { class: "btn btn-primary btn-block", text: "Start escrow deal" });
  buy.disabled = !config.escrowConfigured || !user.ckbAddress;
  buy.addEventListener("click", () => {
    void (async () => {
      haptic.tap();
      setBusy(buy, true, "Checking…");
      try {
        const page = await api.deals();
        const existing = page.items.find((d) => d.listingId === listing.id && d.buyerId === user.id && d.state !== "REFUNDED");
        if (existing) {
          haptic.success();
          setBusy(buy, false);
          navigate("/deal/" + existing.id);
          return;
        }
      } catch {
        // Fall through to creating a new deal.
      }
      const confirmed = await confirmSheet({
        title: "Start this deal?",
        message: "Vouch creates a private deal room and a dedicated CKB escrow address for " + money(listing.priceUsd) + " CKB. Nothing is charged until you send the exact CKB amount.",
        confirmLabel: "Create deal"
      });
      if (!confirmed) { setBusy(buy, false); return; }
      setBusy(buy, true, "Creating deal…");
      try {
        const deal = await api.createDeal(listing.id, newIdempotencyKey("deal"));
        haptic.success();
        navigate("/deal/" + deal.id);
      } catch (error) {
        setBusy(buy, false);
        const message = error instanceof ApiError && error.code === "ckb_address_required"
          ? "Add a CKB testnet address to your profile before buying."
          : error instanceof Error ? error.message : "The deal could not be created.";
        toast(message, "error");
      }
    })();
  });

  host.append(
    el("section", { class: "card" }, [
      el("h2", { text: "How escrow protects you" }),
      el("p", { class: "muted small", text: "1. Your CKB is locked in a CKB escrow cell owned by you, the seller, and the platform." }),
      el("p", { class: "muted small", text: "2. The seller delivers, then you release the escrow." }),
      el("p", { class: "muted small", text: "3. You sign the release. If you never do, the contract lets you refund after the timeout." }),
      buy
    ])
  );
};
