import { expect, it } from "vitest";
import {
  applyMinimaxRequestPricing,
  buildMinimaxApiModelDefinition,
  MINIMAX_API_BASE_URL,
  MINIMAX_CN_API_BASE_URL,
} from "./model-definitions.js";

const id = "MiniMax-M4";
const all = ["input", "output", "cacheRead", "cacheWrite"];
const direct = { provider: "minimax", id, baseUrl: MINIMAX_API_BASE_URL };
const prepare = (model = direct, apiKey = "sk-api-fixture", authMode = "api-key") =>
  applyMinimaxRequestPricing({
    provider: model.provider,
    modelId: model.id,
    model,
    capability: "chat",
    env: {},
    apiKey,
    authMode,
  });

it("quotes only measured M4 buckets on the international pay-as-you-go route", () => {
  expect(buildMinimaxApiModelDefinition(id).cost.unpriced).toEqual(all);
  expect(buildMinimaxApiModelDefinition("MiniMax-M4-Unlisted").cost.unpriced).toEqual(all);
  for (const baseUrl of [MINIMAX_API_BASE_URL, "https://api.minimax.io/v1/"]) {
    // Returning a key would mark it as exchanged and drop the configured auth header.
    expect(prepare({ ...direct, baseUrl })).toEqual({
      fallbackPricing: {
        provider: "minimax",
        modelId: id,
        baseUrl,
        rates: { input: 0.8, output: 3.1, cacheRead: 0.05 },
      },
    });
  }
  for (const model of [
    { ...direct, baseUrl: MINIMAX_CN_API_BASE_URL },
    { ...direct, baseUrl: "https://api.minimax.io.proxy.example/v1" },
    { ...direct, baseUrl: "https://api.minimax.io/another-service" },
    { ...direct, provider: "minimax-portal" },
    { ...direct, id: "MiniMax-M4-Unlisted" },
  ]) {
    expect(prepare(model)).toBeUndefined();
  }
  for (const [apiKey, mode] of [
    ["sk-cp-fixture", "api-key"],
    ["unknown", "api-key"],
    ["sk-api-fixture", "oauth"],
    ["sk-api-fixture", "none"],
  ]) {
    expect(prepare(direct, apiKey, mode)).toBeUndefined();
  }
});
