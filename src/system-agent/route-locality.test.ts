import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isLocalSystemAgentRoute } from "./route-locality.js";

describe("isLocalSystemAgentRoute", () => {
  it.each([
    { baseUrl: "http://127.0.0.1:8080/v1", expected: true },
    { baseUrl: "https://models.example.com/v1", expected: false },
    { baseUrl: "http://127.0.0.1:8080/v1", remote: true as const, expected: false },
    { baseUrl: "http://192.168.1.10:8080/v1", expected: true },
    { baseUrl: "http://models.local:8080/v1", expected: true },
  ])("classifies a custom endpoint $baseUrl (remote=$remote)", ({ baseUrl, remote, expected }) => {
    const provider = "custom-127-0-0-1-8080";
    const runConfig: OpenClawConfig = {
      models: { providers: { [provider]: { baseUrl, ...(remote ? { remote } : {}), models: [] } } },
    };
    expect(
      isLocalSystemAgentRoute({
        runConfig,
        agentId: "main",
        provider,
        model: "fixture-model",
        modelLabel: `${provider}/fixture-model`,
      }),
    ).toBe(expected);
  });

  it.each([
    { provider: "ollama", expected: true },
    { provider: "openai", expected: false },
    { provider: "custom-unknown", expected: false },
  ])("preserves metadata locality for $provider without an endpoint", ({ provider, expected }) => {
    expect(
      isLocalSystemAgentRoute({
        runConfig: {},
        agentId: "main",
        provider,
        model: "fixture-model",
        modelLabel: `${provider}/fixture-model`,
      }),
    ).toBe(expected);
  });
});
