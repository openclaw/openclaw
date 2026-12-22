import { expect, it } from "vitest";
import { normalizeThinkLevel } from "../auto-reply/thinking.shared.js";
import { resolveLegacyGoogleAdaptiveLevel } from "./google-adaptive-thinking.js";
import {
  resolveThinkingDefault,
  resolveAttemptThinkingSelection,
} from "./model-thinking-default.js";
import { resolveCandidateThinkingLevel } from "./thinking-runtime.js";

it.each([
  ["google", "gemini-3.5-flash-lite", "google-generative-ai", "minimal"],
  ["google", "gemini-3.5-flash-lite", "google-interactions", "high"],
  ["google", "gemini-4-carbon", "google-interactions", "high"],
  ["google", "gemini-4-carbon", "google-generative-ai", "medium"],
  ["google-vertex", "gemini-4-argon", "google-vertex", "medium"],
  ["google-gemini-cli", "gemini-3.8-flash", "google-gemini-cli", "medium"],
  ["google", "gemini-4-neon", "google-generative-ai", "high"],
  ["google", "gemini-4-hydrogen", "google-generative-ai", "high"],
  ["google", "gemini-helium", "google-generative-ai", "high"],
  ["google", "models/gemini-4-helium", "google-generative-ai", "high"],
  ["google", "gemma-4-26b-a4b-it", "google-generative-ai", "high"],
  ["google", "gemini-2.5-pro", "google-interactions", undefined],
  ["openrouter", "google/gemini-4-carbon", "openai-completions", undefined],
  ["google", "unrelated", "google-generative-ai", undefined],
] as const)("preserves %s/%s on %s", (provider, modelId, api, expected) => {
  expect(
    resolveLegacyGoogleAdaptiveLevel({
      provider,
      modelId,
      api,
      level: normalizeThinkLevel("auto"),
    }),
  ).toBe(expected);
});

it("keeps inherited and session intent across auth retries without rewriting either", () => {
  const provider = "google";
  const modelId = "gemini-3.5-flash-lite";
  const cfg = { agents: { defaults: { thinkingDefault: "adaptive" as const } } };
  const session = { thinkingLevel: "auto" };
  const before = JSON.stringify({ cfg, session });
  for (const level of [
    resolveThinkingDefault({ cfg, provider, model: modelId }),
    normalizeThinkLevel(session.thinkingLevel),
  ]) {
    const requested = resolveCandidateThinkingLevel({
      provider,
      modelId,
      level,
      agentRuntime: "openclaw",
    });
    expect(requested).toBe("adaptive");
    expect(
      resolveAttemptThinkingSelection({
        cfg,
        provider,
        model: modelId,
        agentRuntime: "openclaw",
        level,
        catalog: [{ provider, id: modelId, name: modelId, reasoning: true }],
      }).level,
    ).toBe("adaptive");
    const route = { provider, modelId, level: requested };
    expect(
      ["google-interactions", "google-generative-ai", "google-interactions"].map((api) =>
        resolveLegacyGoogleAdaptiveLevel({ ...route, api }),
      ),
    ).toEqual(["high", "minimal", "high"]);
  }
  expect(JSON.stringify({ cfg, session })).toBe(before);
});

it("keeps explicit efforts and respects excluded high", () => {
  const model = { provider: "google", modelId: "gemini-helium", api: "google-generative-ai" };
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "ultra"] as const) {
    expect(resolveLegacyGoogleAdaptiveLevel({ ...model, level })).toBeUndefined();
  }
  expect(
    resolveLegacyGoogleAdaptiveLevel({
      ...model,
      level: "adaptive",
      thinkingLevelMap: { high: null },
    }),
  ).toBe("medium");
});
