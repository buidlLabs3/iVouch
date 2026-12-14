import type { Listing } from "../api.js";
import { banner, clear, copy, el, emptyState, money, skeleton, toast } from "../dom.js";
import { icons } from "../icons.js";
import { navigate } from "../router.js";
import { session } from "../state.js";

export const renderShop = async (host: HTMLElement): Promise<void> => {
  const { api, config, user } = session();
  let mode: "discover" | "mine" = "discover";
  let cursor: string | null = null;
  let items: Listing[] = [];

  const listHost = el("div", { class: "listing-list" });
  const moreRow = el("div", { class: "list-more" });
  const hint = el("p", {
    class: "bot-hint hidden",
    text: "Bot shortcut: /sell <price> | <title> | <description>"
  });

  const segmented = el("div", { class: "segmented shop-tabs", attrs: { role: "tablist" } }, [
    el("button", {
      class: "seg",
      text: "Discover",
      attrs: { type: "button", role: "tab", "aria-selected": "true", "data-mode": "discover" }
    }),
    el("button", {
      class: "seg",
      text: "Mine",
      attrs: { type: "button", role: "tab", "aria-selected": "false", "data-mode": "mine" }
    })
  ]);
  const [discoverTab, mineTab] = Array.from(segmented.querySelectorAll<HTMLButtonElement>("button"));

  const sell = el("button", {
    class: "btn btn-primary sell-btn",
    attrs: { type: "button", "aria-label": "Sell something" },
    on: { click: () => navigate("/new") }
  });
  sell.innerHTML = icons.plus + "<span>Sell</span>";

  const selectMode = (next: "discover" | "mine"): void => {
    if (mode === next) return;
    mode = next;
    discoverTab?.setAttribute("aria-selected", String(next === "discover"));
    mineTab?.setAttribute("aria-selected", String(next === "mine"));
    hint.classList.toggle("hidden", next !== "mine");
    void load(true);
  };

  discoverTab?.addEventListener("click", () => selectMode("discover"));
  mineTab?.addEventListener("click", () => selectMode("mine"));

  const openListing = (listing: Listing): void => navigate("/listing/" + listing.id);

  const updateStatus = (listing: Listing, status: "ACTIVE" | "HIDDEN"): void => {
    void (async () => {
      try {
        await api.updateListing(listing.id, { status });
        toast(status === "ACTIVE" ? "Listing is visible in Discover" : "Listing hidden from Discover", "success");
        await load(true);
      } catch (error) {
        toast(error instanceof Error ? error.message : "Could not update the listing", "error");
      }
    })();
  };

  const listingCard = (listing: Listing): HTMLElement => {
    const owned = mode === "mine";
    const status = listing.status ?? "ACTIVE";
    const hidden = owned && status === "HIDDEN";

    const foot: HTMLElement = owned
      ? el("div", { class: "listing-foot" }, [
          hidden
            ? el("span", { class: "listing-hidden-note", text: "Not visible in Discover" })
            : el("span", { class: "chip chip-active", text: "Active" }),
          el("div", { class: "card-actions" }, [
            hidden
              ? null
              : el("button", {
                  class: "mini-btn",
                  html: icons.share + "<span>Share</span>",
                  attrs: { type: "button" },
                  on: {
                    click: (event) => {
                      event.stopPropagation();
                      void copy(listing.shareUrl, "Share link copied");
                    }
                  }
                }),
            el("button", {
              class: "mini-btn" + (hidden ? " mini-btn-soft" : ""),
              html: (hidden ? icons.eye : icons.eyeOff) + "<span>" + (hidden ? "Unhide" : "Hide") + "</span>",
              attrs: { type: "button" },
              on: {
                click: (event) => {
                  event.stopPropagation();
                  updateStatus(listing, hidden ? "ACTIVE" : "HIDDEN");
                }
              }
            })
          ])
        ])
      : el("div", { class: "listing-foot" }, [
          el("span", { class: "seller", text: "@" + (listing.seller.vouchName ?? listing.seller.firstName) })
        ]);

    const card = el("article", {
      class: "listing-card" + (hidden ? " listing-card-hidden" : ""),
      attrs: { tabindex: "0", role: "button", "aria-label": listing.title },
      on: {
        click: () => openListing(listing),
        keydown: (event) => {
          if (event instanceof KeyboardEvent && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            openListing(listing);
          }
        }
      }
    }, [
      el("div", { class: "listing-top" }, [
        el("h3", { class: "listing-title", text: listing.title }),
        el("div", { class: "price" }, [
          document.createTextNode(money(listing.priceUsd)),
          el("span", { class: "unit", text: "RUSD" })
        ])
      ]),
      el("p", { class: "listing-desc", text: listing.description }),
      foot
    ]);
    return card;
  };

  const renderItems = (): void => {
    clear(listHost);
    clear(moreRow);
    if (items.length === 0) {
      listHost.append(
        emptyState(
          mode === "discover" ? "No listings yet" : "You have no listings",
          mode === "discover" ? "Be the first to sell something with Vouch escrow." : "Create a listing and share its link with a buyer.",
          (() => {
            const action = document.createElement("button");
            action.className = "btn btn-primary";
            action.textContent = "Create a listing";
            action.addEventListener("click", () => navigate("/new"));
            return action;
          })()
        )
      );
      return;
    }
    for (const listing of items) listHost.append(listingCard(listing));
    if (cursor) {
      const more = document.createElement("button");
      more.className = "btn btn-secondary btn-block";
      more.textContent = "Load more";
      more.addEventListener("click", () => void load(false));
      moreRow.append(more);
    }
  };

  const load = async (reset: boolean): Promise<void> => {
    try {
      if (reset) {
        items = [];
        cursor = null;
        clear(listHost);
        listHost.append(skeleton(3));
      }
      const page = mode === "discover"
        ? await api.listings(cursor ?? undefined)
        : await api.myListings(cursor ?? undefined);
      items = reset ? page.items : [...items, ...page.items];
      cursor = page.nextCursor;
      renderItems();
    } catch (error) {
      clear(listHost);
      listHost.append(banner("error", "Could not load listings", error instanceof Error ? error.message : "Try again."));
      toast("Could not load listings", "error");
    }
  };

  host.replaceChildren(el("div", { class: "shop-head" }, [segmented, sell]));
  if (!config.escrowConfigured) {
    host.append(banner("warn", "Escrow setup incomplete", "Deals are disabled on this deployment until the testnet contract is configured. You can still browse and create listings."));
  }
  if (!user.ckbAddress) {
    host.append(
      el("div", { class: "card" }, [
        el("div", { class: "card-title" }, [el("h2", { text: "Finish your payout setup" })]),
        el("p", { class: "card-sub", text: "Add a CKB testnet address before buying or selling. It takes one minute." }),
        el("button", { class: "btn btn-primary btn-block", text: "Open profile", on: { click: () => navigate("/me") } })
      ])
    );
  }
  host.append(listHost, moreRow, hint);
  await load(true);
};
