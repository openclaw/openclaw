import { describe, expect, it } from "vitest";
import { isLocalProviderBaseUrl } from "./model-provider-local.js";

describe("isLocalProviderBaseUrl", () => {
  it("accepts RFC 6598 carrier-grade NAT IPv4 addresses", () => {
    expect(isLocalProviderBaseUrl("http://100.64.0.1:11434/v1")).toBe(true);
    expect(isLocalProviderBaseUrl("http://100.127.255.254:8000/v1")).toBe(true);
  });

  it("rejects IPv4 addresses immediately outside the CGNAT range", () => {
    expect(isLocalProviderBaseUrl("http://100.63.255.255:11434/v1")).toBe(false);
    expect(isLocalProviderBaseUrl("http://100.128.0.1:11434/v1")).toBe(false);
    expect(isLocalProviderBaseUrl("https://198.51.100.10/v1")).toBe(false);
  });

  it("preserves loopback and RFC 1918 IPv4 behavior", () => {
    expect(isLocalProviderBaseUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLocalProviderBaseUrl("http://[::1]:11434/v1")).toBe(true);
    expect(isLocalProviderBaseUrl("http://10.0.0.5:11434/v1")).toBe(true);
    expect(isLocalProviderBaseUrl("http://172.16.0.5:11434/v1")).toBe(true);
    expect(isLocalProviderBaseUrl("http://192.168.1.10:11434/v1")).toBe(true);
    expect(isLocalProviderBaseUrl("not-a-url")).toBe(false);
  });
});
