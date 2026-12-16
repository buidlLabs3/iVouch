import { haptic, setBackButton } from "./telegram.js";

type Child = Node | string | null | undefined | false;
type Listener = (event: Event) => void;

export interface ElementProps {
  class?: string;
  text?: string;
  html?: string;
  attrs?: Record<string, string | number | boolean | null | undefined>;
  on?: Partial<Record<keyof HTMLElementEventMap, Listener>>;
}

export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElementProps = {},
  children: Child[] = []
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (props.class) node.className = props.class;
  if (props.text !== undefined) node.textContent = props.text;
  if (props.html !== undefined) node.innerHTML = props.html;
  for (const [key, value] of Object.entries(props.attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    node.setAttribute(key, String(value));
  }
  for (const [event, listener] of Object.entries(props.on ?? {})) {
    if (listener) node.addEventListener(event, listener);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
};

export const clear = (node: HTMLElement): void => {
  node.replaceChildren();
};

export const money = (value: string): string => {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return value;
  return amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export const shortHash = (value: string | null | undefined, head = 8, tail = 6): string => {
  if (!value) return "—";
  if (value.length <= head + tail + 1) return value;
  return value.slice(0, head) + "…" + value.slice(-tail);
};

export const timeAgo = (iso: string): string => {
  const delta = Date.now() - new Date(iso).getTime();
  const minutes = Math.max(0, Math.round(delta / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + "h ago";
  return Math.round(hours / 24) + "d ago";
};

export const countdown = (iso: string): string => {
  const delta = new Date(iso).getTime() - Date.now();
  if (delta <= 0) return "expired";
  const hours = Math.floor(delta / 3_600_000);
  const minutes = Math.floor((delta % 3_600_000) / 60_000);
  return hours + "h " + String(minutes).padStart(2, "0") + "m";
};

export const setHeaderTitle = (title: string): void => {
  const node = document.getElementById("topbar-title");
  if (node) node.textContent = title;
};

export const setHeaderSubtitle = (text: string): void => {
  const node = document.getElementById("topbar-subtitle");
  if (node) node.textContent = text;
};

export const toBaseUnits = (usd: string): string | null => {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,8}))?$/.exec(usd.trim());
  if (!match) return null;
  const whole = BigInt(match[1] ?? "0");
  const fraction = (match[2] ?? "").padEnd(8, "0");
  return (whole * 100_000_000n + BigInt(fraction || "0")).toString();
};

export const toast = (message: string, kind: "info" | "success" | "error" = "info"): void => {
  const host = document.getElementById("toasts");
  if (!host) return;
  const item = el("div", { class: "toast toast-" + kind, text: message, attrs: { role: "status" } });
  host.append(item);
  window.setTimeout(() => item.classList.add("toast-out"), 2600);
  window.setTimeout(() => item.remove(), 3000);
};

export const copy = async (value: string, label = "Copied"): Promise<void> => {
  try {
    await navigator.clipboard.writeText(value);
    haptic.tap();
    toast(label, "success");
  } catch {
    toast("Could not copy. Select the value manually.", "error");
  }
};

export interface SheetOptions {
  title: string;
  subtitle?: string;
}

export const openSheet = (options: SheetOptions): { body: HTMLElement; close: () => void } => {
  const overlay = document.getElementById("overlay");
  if (!overlay) throw new Error("Overlay host is missing.");
  const close = (): void => {
    overlay.classList.remove("overlay-open");
    overlay.hidden = true;
    overlay.replaceChildren();
    setBackButton(null);
  };
  const body = el("div", { class: "sheet-body" });
  const panel = el("div", { class: "sheet", attrs: { role: "dialog", "aria-modal": "true", "aria-label": options.title } }, [
    el("div", { class: "sheet-grab" }),
    el("div", { class: "sheet-head" }, [
      el("div", {}, [
        el("h2", { text: options.title }),
        options.subtitle ? el("p", { class: "muted", text: options.subtitle }) : null
      ]),
      el("button", { class: "icon-btn sheet-close", text: "✕", attrs: { "aria-label": "Close" }, on: { click: close } })
    ]),
    body
  ]);
  overlay.replaceChildren(panel);
  overlay.hidden = false;
  overlay.classList.add("overlay-open");
  overlay.onclick = (event) => {
    if (event.target === overlay) close();
  };
  setBackButton(close);
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      close();
      window.removeEventListener("keydown", onKey);
    }
  };
  window.addEventListener("keydown", onKey);
  return { body, close };
};

export const confirmSheet = (options: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
}): Promise<boolean> => new Promise((resolve) => {
  const sheet = openSheet({ title: options.title });
  const finish = (value: boolean): void => {
    sheet.close();
    resolve(value);
  };
  sheet.body.append(
    el("p", { class: "confirm-copy", text: options.message }),
    el("div", { class: "sheet-actions" }, [
      el("button", { class: "btn btn-secondary", text: "Cancel", on: { click: () => finish(false) } }),
      el("button", {
        class: "btn " + (options.danger ? "btn-danger" : "btn-primary"),
        text: options.confirmLabel,
        on: { click: () => finish(true) }
      })
    ])
  );
});

export const banner = (kind: "info" | "warn" | "error" | "success", title: string, message: string): HTMLElement =>
  el("div", { class: "banner banner-" + kind }, [
    el("strong", { text: title }),
    el("p", { text: message })
  ]);

export const hashRow = (label: string, value: string | null | undefined, href?: string): HTMLElement => {
  const shown = shortHash(value);
  const content = el("div", { class: "hash-row" }, [
    el("span", { class: "hash-label", text: label }),
    href
      ? el("a", { class: "hash-value link", text: shown, attrs: { href, target: "_blank", rel: "noopener noreferrer" } })
      : el("code", { class: "hash-value", text: shown, attrs: { title: value ?? "" } })
  ]);
  if (value) {
    content.append(el("button", { class: "icon-btn small", text: "⧉", attrs: { "aria-label": "Copy " + label }, on: { click: () => void copy(value, label + " copied") } }));
  }
  return content;
};

export const emptyState = (title: string, message: string, action?: HTMLElement): HTMLElement =>
  el("div", { class: "empty" }, [
    el("div", { class: "empty-mark", text: "◌" }),
    el("h3", { text: title }),
    el("p", { text: message }),
    action ?? null
  ]);

export const skeleton = (lines = 3): HTMLElement =>
  el("div", { class: "skeleton-card" }, Array.from({ length: lines }, () => el("div", { class: "skeleton-line" })));

export const stateChip = (state: string): HTMLElement =>
  el("span", { class: "chip chip-" + state.toLowerCase(), text: state.replace("_", " ").toLowerCase() });

export const field = (input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, label: string, hint?: string): HTMLElement =>
  el("label", { class: "field" }, [
    el("span", { class: "field-label", text: label }),
    input,
    hint ? el("span", { class: "field-hint", text: hint }) : null
  ]);

export const button = (
  label: string,
  onClick: () => void,
  variant: "primary" | "secondary" | "danger" | "ghost" = "primary",
  options: { disabled?: boolean; busy?: boolean } = {}
): HTMLButtonElement => {
  const node = el("button", {
    class: "btn btn-" + variant,
    text: label,
    attrs: { type: "button", ...(options.disabled ? { disabled: true } : {}) },
    on: {
      click: () => {
        if (options.busy || options.disabled) return;
        haptic.tap();
        onClick();
      }
    }
  });
  if (options.busy) node.classList.add("is-busy");
  return node;
};

export const setBusy = (node: HTMLElement, busy: boolean, busyLabel = "Working…"): void => {
  if (node instanceof HTMLButtonElement) {
    if (busy && !node.dataset["idleLabel"]) node.dataset["idleLabel"] = node.textContent ?? "";
    node.disabled = busy;
    node.textContent = busy ? busyLabel : node.dataset["idleLabel"] ?? node.textContent;
    node.classList.toggle("is-busy", busy);
  }
};

