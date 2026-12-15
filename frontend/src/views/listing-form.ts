import type { Listing } from "../api.js";
import { banner, copy, el, openSheet, setBusy, setHeaderTitle, toast, toBaseUnits } from "../dom.js";
import { icons } from "../icons.js";
import { navigate } from "../router.js";
import { session } from "../state.js";

const shareSheet = (title: string, url: string, id?: string): void => {
  const sheet = openSheet({ title: "Listing is live", subtitle: title });
  sheet.body.append(
    el("p", { class: "muted", text: "Send this link to your buyer. It opens Vouch with the listing ready to order." }),
    el("div", { class: "address", text: url }),
    el("div", { class: "sheet-actions" }, [
      el("button", { class: "btn btn-secondary", text: "Copy link", on: { click: () => void copy(url, "Link copied") } }),
      el("button", { class: "btn btn-primary", text: "Open listing", on: { click: () => { sheet.close(); if (id) navigate("/listing/" + id); } } })
    ])
  );
};

export const renderListingForm = async (host: HTMLElement, id: string | null): Promise<void> => {
  const { api, user } = session();
  let existing: Listing | null = null;
  if (id) {
    if (!/^[0-9a-f]{24}$/.test(id)) {
      host.replaceChildren(banner("error", "Listing unavailable", "The listing link is malformed."));
      return;
    }
    try {
      existing = await api.listing(id);
    } catch (error) {
      host.replaceChildren(banner("error", "Listing unavailable", error instanceof Error ? error.message : "It may be hidden."));
      return;
    }
    if (existing.seller.id !== user.id) {
      host.replaceChildren(banner("error", "Not your listing", "Only the seller can edit this listing."));
      return;
    }
  }
  setHeaderTitle(existing ? "Edit listing" : "New listing");

  const title = el("input", { attrs: { maxlength: 120, placeholder: "What are you selling?", autocomplete: "off" } });
  title.value = existing?.title ?? "";
  const description = el("textarea", { attrs: { maxlength: 4000, placeholder: "Condition, what the buyer receives, and delivery details." } });
  description.value = existing?.description ?? "";
  const price = el("input", {
    class: "price-input",
    attrs: { inputmode: "decimal", placeholder: "0.00", autocomplete: "off", "aria-label": "Price in CKB" }
  });
  price.value = existing?.priceUsd ?? "";

  const titleCount = el("span", { class: "counter", text: title.value.length + " / 120" });
  const descriptionCount = el("span", { class: "counter", text: description.value.length + " / 4000" });
  const exact = el("span", { class: "field-hint mono" });

  const updateExact = (): void => {
    const units = toBaseUnits(price.value);
    exact.textContent = units
      ? "Exact: " + units + " base units (8 decimals)"
               : "Exact: enter a CKB price to see base units";
  };
  updateExact();

  title.addEventListener("input", () => { titleCount.textContent = title.value.length + " / 120"; });
  description.addEventListener("input", () => { descriptionCount.textContent = description.value.length + " / 4000"; });
  price.addEventListener("input", updateExact);

  const submit = el("button", { class: "btn btn-primary btn-block", text: existing ? "Save changes" : "Publish listing" });
  const errors = el("div", { class: "stack" });

  const ready = Boolean(user.ckbAddress);
  const readiness = el("section", { class: "readiness" + (ready ? "" : " readiness-warn") }, [
    el("span", { class: "readiness-icon", html: ready ? icons.checkCircle : icons.warning }),
    el("span", {
      class: "readiness-text",
      text: ready ? "CKB payout address ready" : "Add your CKB payout address"
    }),
    el("button", {
      class: "link-btn",
      text: ready ? "Edit" : "Set up",
      attrs: { type: "button" },
      on: { click: () => navigate("/me") }
    })
  ]);

  submit.addEventListener("click", () => {
    void (async () => {
      const payload = { title: title.value.trim(), description: description.value.trim(), priceUsd: price.value.trim() };
      if (payload.title.length < 3) {
        toast("Title needs at least 3 characters", "error");
        return;
      }
      if (payload.description.length < 10) {
        toast("Description needs at least 10 characters", "error");
        return;
      }
      if (!/^(0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/.test(payload.priceUsd) || Number(payload.priceUsd) <= 0) {
        toast("Price must be a positive amount with at most 2 decimals", "error");
        return;
      }
      setBusy(submit, true, existing ? "Saving…" : "Publishing…");
      errors.replaceChildren();
      try {
        const listing = existing
          ? await api.updateListing(existing.id, payload)
          : await api.createListing(payload);
        if (existing) {
          toast("Listing updated", "success");
          navigate("/listing/" + listing.id);
        } else {
          shareSheet(listing.title, listing.shareUrl, listing.id);
        }
      } catch (error) {
        errors.append(banner("error", "Could not save", error instanceof Error ? error.message : "Try again."));
        setBusy(submit, false);
      }
    })();
  });

  host.replaceChildren(
    el("div", { class: "form-stack" }, [
      el("label", { class: "field" }, [
        el("span", { class: "field-label", text: "Price (CKB)" }),
        el("div", { class: "price-wrap" }, [
          el("span", { class: "price-prefix", text: "$" }),
          price,
          el("span", { class: "price-suffix", text: "CKB" })
        ]),
        exact
      ]),
      el("label", { class: "field" }, [
        el("span", { class: "field-head" }, [
          el("span", { class: "field-label", text: "Title" }),
          titleCount
        ]),
        title
      ]),
      el("label", { class: "field" }, [
        el("span", { class: "field-head" }, [
          el("span", { class: "field-label", text: "Description" }),
          descriptionCount
        ]),
        description,
        el("span", { class: "field-hint", text: "State delivery expectations clearly; buyers fund escrow before you ship." })
      ])
    ]),
    readiness,
    errors,
    el("div", { class: "action-bar" }, [submit])
  );
};
