import { describe, expect, it } from "vitest";
import {
  isLocalGenerationModel,
  isLocalProviderBaseUrl,
  isLocalProviderHostname,
} from "./model-provider-local.js";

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

  it("recognizes a single DNS root dot on local hostnames", () => {
    expect(isLocalProviderBaseUrl("http://localhost.:11434/v1")).toBe(true);
    expect(isLocalProviderBaseUrl("http://inference.local.:8080/v1")).toBe(true);
    expect(isLocalProviderBaseUrl("http://127.0.0.1.:11434/v1")).toBe(true);
    expect(isLocalProviderHostname("localhost.")).toBe(true);
    expect(isLocalProviderHostname("inference.local.")).toBe(true);
    expect(isLocalProviderHostname("localhost")).toBe(true);
    expect(
      isLocalGenerationModel({
        provider: "ollama",
        id: "llama3",
        baseUrl: "http://localhost.:11434/v1",
      }),
    ).toBe(true);
  });

  it("rejects malformed or remote hostnames with a trailing dot", () => {
    expect(isLocalProviderBaseUrl("http://localhost..:11434/v1")).toBe(false);
    expect(isLocalProviderBaseUrl("http://inference.local.example.:8080/v1")).toBe(false);
    expect(isLocalProviderBaseUrl("http://example.com.:8080/v1")).toBe(false);
    expect(isLocalProviderBaseUrl("http://notlocalhost.:8080/v1")).toBe(false);
    expect(isLocalProviderHostname("localhost..")).toBe(false);
    expect(isLocalProviderHostname("localhost.example.")).toBe(false);
    expect(isLocalProviderHostname("notlocalhost.")).toBe(false);
    expect(isLocalProviderHostname("example.com.")).toBe(false);
  });
});
