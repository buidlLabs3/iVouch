interface TelegramHaptics {
  impactOccurred(style: "light" | "medium" | "heavy" | "rigid" | "soft"): void;
  notificationOccurred(type: "error" | "success" | "warning"): void;
  selectionChanged(): void;
}

interface TelegramBackButton {
  show(): void;
  hide(): void;
  onClick(callback: () => void): void;
  offClick(callback: () => void): void;
}

export interface TelegramWebApp {
  initData: string;
  initDataUnsafe: {
    start_param?: string;
    user?: { id: number; first_name: string; last_name?: string; username?: string };
  };
  colorScheme: "light" | "dark";
  themeParams: Record<string, string | undefined>;
  viewportStableHeight?: number;
  ready(): void;
  expand(): void;
  openLink(url: string): void;
  CloudStorage?: {
    setItem(key: string, value: string, callback?: (error: string | null, stored?: boolean) => void): void;
    getItem(key: string, callback: (error: string | null, value?: string) => void): void;
    removeItem(key: string, callback?: (error: string | null, removed?: boolean) => void): void;
  };
  setHeaderColor?(color: string): void;
  setBackgroundColor?(color: string): void;
  disableVerticalSwipes?(): void;
  HapticFeedback?: TelegramHaptics;
  BackButton?: TelegramBackButton;
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

export const telegram: TelegramWebApp | undefined = window.Telegram?.WebApp;

const themeKeys: Array<[string, string]> = [
  ["bg_color", "--tg-bg"],
  ["secondary_bg_color", "--tg-secondary-bg"],
  ["text_color", "--tg-text"],
  ["hint_color", "--tg-hint"],
  ["link_color", "--tg-link"],
  ["button_color", "--tg-button"],
  ["button_text_color", "--tg-button-text"],
  ["section_bg_color", "--tg-section"],
  ["section_separator_color", "--tg-separator"],
  ["destructive_text_color", "--tg-danger"]
];

export const initTelegram = (): void => {
  if (!telegram) return;
  telegram.ready();
  telegram.expand();
  telegram.disableVerticalSwipes?.();
  for (const [key, variable] of themeKeys) {
    const value = telegram.themeParams[key];
    if (value) document.documentElement.style.setProperty(variable, value);
  }
  document.documentElement.dataset["scheme"] = telegram.colorScheme;
  const background = telegram.themeParams["bg_color"];
  if (background) {
    telegram.setHeaderColor?.(background);
    telegram.setBackgroundColor?.(background);
  }
};

export const startParam = (): string | null => {
  if (telegram?.initDataUnsafe.start_param) return telegram.initDataUnsafe.start_param;
  const query = new URLSearchParams(window.location.search).get("tgWebAppStartParam");
  return query ?? null;
};

export const initData = (): string => telegram?.initData ?? "";

export const haptic = {
  tap(): void {
    telegram?.HapticFeedback?.impactOccurred("light");
  },
  select(): void {
    telegram?.HapticFeedback?.selectionChanged();
  },
  success(): void {
    telegram?.HapticFeedback?.notificationOccurred("success");
  },
  error(): void {
    telegram?.HapticFeedback?.notificationOccurred("error");
  },
  warning(): void {
    telegram?.HapticFeedback?.notificationOccurred("warning");
  }
};

let backHandler: (() => void) | null = null;

export const setBackButton = (handler: (() => void) | null): void => {
  const button = telegram?.BackButton;
  if (!button) return;
  if (backHandler) button.offClick(backHandler);
  backHandler = handler;
  if (handler) {
    button.onClick(handler);
    button.show();
  } else {
    button.hide();
  }
};

export const openLink = (url: string): void => {
  if (telegram) {
    telegram.openLink(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
};
