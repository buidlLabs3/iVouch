import { describe, expect, it } from "vitest";
import { usdToRusd, escapeHtml } from "../src/format.js";

describe("RUSD amount conversion", () => {
  it("converts whole and fractional dollars to eight decimal base units", () => {
    expect(usdToRusd("4", 8)).toBe("400000000");
    expect(usdToRusd("0.09", 8)).toBe("9000000");
    expect(usdToRusd("18.37", 8)).toBe("1837000000");
  });

  it("rejects malformed values and excess precision", () => {
    expect(() => usdToRusd("01.00", 8)).toThrow();
    expect(() => usdToRusd("1.000000001", 8)).toThrow();
    expect(() => usdToRusd("-1", 8)).toThrow();
  });
});

describe("receipt HTML escaping", () => {
  it("escapes markup characters", () => {
    expect(escapeHtml(`<script a="b">'&`)).toBe("&lt;script a=&quot;b&quot;&gt;&#39;&amp;");
  });
});
