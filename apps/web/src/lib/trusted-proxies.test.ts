import { describe, expect, it } from "vitest";
import { trustedProxies } from "./trusted-proxies";
import { register } from "../instrumentation";

describe("TRUSTED_PROXIES", () => {
  it("defaults by environment and accepts whole numbers from 0 to 10", () => {
    expect(trustedProxies({ NODE_ENV: "production" })).toBe(0);
    expect(trustedProxies({ NODE_ENV: "development" })).toBe(1);
    expect(trustedProxies({ NODE_ENV: "production", TRUSTED_PROXIES: "" })).toBe(0);
    expect(trustedProxies({ NODE_ENV: "production", TRUSTED_PROXIES: " 2\r" })).toBe(2);
    expect(trustedProxies({ TRUSTED_PROXIES: "0" })).toBe(0);
  });

  it.each(["one", "-1", "1.5", "11", "1e1", "0x1"])("refuses %j", (value) => {
    expect(() => trustedProxies({ TRUSTED_PROXIES: value })).toThrow(
      /TRUSTED_PROXIES must be a whole number/,
    );
  });

  it("is checked when the server starts", () => {
    const before = process.env.TRUSTED_PROXIES;
    process.env.TRUSTED_PROXIES = "one";
    try {
      expect(() => register()).toThrow(/TRUSTED_PROXIES/);
    } finally {
      if (before === undefined) delete process.env.TRUSTED_PROXIES;
      else process.env.TRUSTED_PROXIES = before;
    }
  });
});
