import { describe, expect, it } from "vitest";
import { resolveModelRoutes } from "./provider-policy-api.js";

describe("Mistral Vibe runtime compatibility", () => {
  it("keeps the existing API route and does not set an automatic native runtime", () => {
    expect(resolveModelRoutes({ provider: "mistral" })).toEqual({
      kind: "routes",
      routes: [
        {
          api: "openai-completions",
          baseUrl: "https://api.mistral.ai/v1",
          authRequirement: "api-key",
          requestTransportOverrides: "none",
          runtimePolicy: { compatibleIds: ["openclaw", "acp-vibe", "vibe"] },
        },
      ],
    });
  });
  it.each(["acp-vibe", "vibe"])("offers %s on the official route", (runtimeId) => {
    expect(
      resolveModelRoutes({
        provider: "mistral",
        routeIntent: { runtimeId, source: "explicit" },
      }),
    ).toMatchObject({
      routes: [{ runtimePolicy: { compatibleIds: ["openclaw", "acp-vibe", "vibe"] } }],
    });
  });
  it("refuses a custom provider endpoint even when the model names the official one", () => {
    expect(
      resolveModelRoutes({
        provider: "mistral",
        routeIntent: { runtimeId: "acp-vibe", source: "explicit" },
        configuredProvider: { baseUrl: "https://proxy.example/v1" },
        configuredModel: { baseUrl: "https://api.mistral.ai/v1" },
      }),
    ).toBeNull();
  });
  it("leaves custom transport and non-chat routes alone", () => {
    expect(
      resolveModelRoutes({
        provider: "mistral",
        configuredProvider: { baseUrl: "https://proxy.example/v1" },
      }),
    ).toBeNull();
    expect(
      resolveModelRoutes({ provider: "mistral", requestTransportOverrides: "present" }),
    ).toBeNull();
    expect(resolveModelRoutes({ provider: "mistral", capability: "embedding" })).toBeNull();
  });
});
