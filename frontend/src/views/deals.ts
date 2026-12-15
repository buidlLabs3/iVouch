import type { DealDetail, DealState } from "../api.js";
import { banner, clear, el, emptyState, money, skeleton, stateChip, timeAgo, toast } from "../dom.js";
import { navigate } from "../router.js";
import { session } from "../state.js";

type Filter = "ALL" | "NEEDS" | DealState;

const filters: Array<{ key: Filter; label: string }> = [
  { key: "ALL", label: "All" },
  { key: "NEEDS", label: "Needs you" },
  { key: "AWAITING_FUND", label: "Funding" },
  { key: "FUNDED", label: "Active" },
  { key: "DISPUTED", label: "Disputed" },
  { key: "RELEASED", label: "Released" },
  { key: "REFUNDED", label: "Refunded" }
];

export const needsYou = (deal: DealDetail, userId: string): boolean => {
  if (deal.state === "AWAITING_FUND") return deal.buyerId === userId;
  if (deal.state === "FUNDED") {
    if (deal.sellerId === userId) return !deal.invoiceSubmitted;
    return deal.invoiceSubmitted;
  }
  return false;
};

export const renderDeals = async (host: HTMLElement): Promise<void> => {
  const { api, user } = session();
  let filter: Filter = "ALL";
  let items: DealDetail[] = [];
  const list = el("div", { class: "stack" });
  const tabs = el("div", { class: "tabs", attrs: { role: "tablist" } });

  const dealCard = (deal: DealDetail): HTMLElement => {
    const counterparty = deal.buyerId === user.id ? deal.seller : deal.buyer;
    const role = deal.buyerId === user.id ? "You are buying" : "You are selling";
    const card = el("article", { class: "card listing-card" }, [
      el("div", { class: "listing-meta" }, [
        el("h3", { class: "clamp-2", text: deal.listing.title }),
        el("div", { class: "price", text: money(deal.amountUsd) }, [el("small", { text: "RUSD" })])
      ]),
      el("div", { class: "row-between" }, [
        el("span", { class: "seller", text: role + " · " + (counterparty.vouchName ?? counterparty.firstName) }),
        stateChip(deal.state)
      ]),
      el("div", { class: "row-between" }, [
        el("span", { class: "muted small", text: timeAgo(deal.updatedAt) }),
        needsYou(deal, user.id) ? el("span", { class: "chip chip-awaiting_fund", text: "Needs you" }) : el("span", { class: "muted small", text: "Open" })
      ])
    ]);
    card.addEventListener("click", () => navigate("/deal/" + deal.id));
    return card;
  };

  const paint = (): void => {
    for (const tab of Array.from(tabs.querySelectorAll("button"))) {
      tab.setAttribute("aria-selected", String(tab.dataset["filter"] === filter));
    }
    clear(list);
    if (items.length === 0) {
      list.append(emptyState(
        filter === "NEEDS" ? "Nothing needs you" : "No deals here",
        filter === "NEEDS" ? "When a deal needs your signature or invoice, it appears here." : "Start from a listing in Shop.",
        undefined
      ));
      if (filter !== "NEEDS") {
        const action = document.createElement("button");
        action.className = "btn btn-primary";
        action.textContent = "Browse listings";
        action.addEventListener("click", () => navigate("/markets"));
        list.querySelector(".empty")?.append(action);
      }
      return;
    }
    for (const deal of items) list.append(dealCard(deal));
  };

  const load = async (): Promise<void> => {
    clear(list);
    list.append(skeleton(3));
    try {
      const page = await api.deals(filter === "ALL" || filter === "NEEDS" ? undefined : filter);
      items = filter === "NEEDS" ? page.items.filter((deal) => needsYou(deal, user.id)) : page.items;
      paint();
    } catch (error) {
      clear(list);
      list.append(banner("error", "Could not load deals", error instanceof Error ? error.message : "Try again."));
      toast("Could not load deals", "error");
    }
  };

  for (const entry of filters) {
    tabs.append(el("button", {
      class: "tab",
      text: entry.label,
      attrs: { role: "tab", "aria-selected": String(entry.key === filter), "data-filter": entry.key },
      on: {
        click: () => {
          filter = entry.key;
          void load();
        }
      }
    }));
  }

  host.replaceChildren(tabs, list);
  await load();
};
