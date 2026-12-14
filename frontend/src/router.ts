export const routeParts = (): string[] =>
  window.location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);

export const navigate = (path: string, replace = false): void => {
  const target = "#" + (path.startsWith("/") ? path : "/" + path);
  if (window.location.hash === target) {
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    return;
  }
  if (replace) {
    window.history.replaceState(null, "", target);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    return;
  }
  window.location.hash = target;
};

export const startParamRoute = (value: string | null): string | null => {
  if (!value) return null;
  const match = /^(deal|listing)_([0-9a-f]{24})$/.exec(value);
  if (!match?.[1] || !match[2]) return null;
  return "/" + match[1] + "/" + match[2];
};
