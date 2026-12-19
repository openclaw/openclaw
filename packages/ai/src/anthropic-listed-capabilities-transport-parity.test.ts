import { describe, expect, it } from "vitest";
import {
  captureAnthropicRequest,
  registerParityHostLifecycle,
} from "./provider-transport-parity.test-support.js";

// Rows from Anthropic's model listing carry the capabilities it advertised; both
// request builders must follow them instead of the model-id rules.
function listedModel(id: string, claudeCapabilities: Record<string, boolean>) {
  return {
    id,
    params: { claudeCapabilities },
    thinkingLevelMap: {
      xhigh: claudeCapabilities.xhighEffort ? "xhigh" : null,
      max: claudeCapabilities.maxEffort ? "max" : null,
    },
  };
}

describe("Anthropic listed capabilities transport parity", () => {
  registerParityHostLifecycle();

  it.each([
    { id: "claude-sonnet-5" },
    { id: "claude-opus-5", provider: "opencode" },
    { id: "claude-mythos-5" },
    { id: "claude-next" },
    { id: "deployment", params: { canonicalModelId: "claude-opus-5" }, reasoning: false },
  ])("honors excluded default effort on $id", async (model) => {
    for (const implementation of ["provider", "transport"] as const) {
      for (const reasoning of [undefined, "high", "low"] as const) {
        const { payload } = await captureAnthropicRequest(implementation, {
          model: { ...model, thinkingLevelMap: { high: null, xhigh: null, max: null } },
          reasoning,
        });
        expect(payload.thinking).toMatchObject({ type: "adaptive" });
        expect(payload.output_config).toEqual({ effort: reasoning === "low" ? "low" : "medium" });
      }
    }
  });

  it.each(["claude-sonnet-5", "claude-opus-5"])(
    "keeps the native default on %s unless mapped",
    async (id) => {
      for (const implementation of ["provider", "transport"] as const) {
        const original = await captureAnthropicRequest(implementation, {
          model: { id, reasoning: false },
          reasoning: undefined,
        });
        expect(original.payload.output_config).toEqual({ effort: "high" });
        for (const high of ["medium", null] as const) {
          const mapped = await captureAnthropicRequest(implementation, {
            model: { id, reasoning: false, thinkingLevelMap: { high, xhigh: null, max: null } },
            reasoning: undefined,
          });
          expect(mapped.payload.output_config).toEqual({ effort: "medium" });
        }
      }
    },
  );

  it("shapes an unknown listed model from its advertised capabilities", async () => {
    const model = listedModel("claude-sonnet-9", {
      adaptiveThinking: true,
      disabledThinking: true,
      xhighEffort: true,
      maxEffort: true,
    });
    for (const implementation of ["provider", "transport"] as const) {
      const { payload } = await captureAnthropicRequest(implementation, {
        model,
        reasoning: "xhigh",
        temperature: 0.2,
      });
      expect(payload.thinking).toMatchObject({ type: "adaptive" });
      expect(payload.output_config).toEqual({ effort: "xhigh" });
      expect(payload).not.toHaveProperty("temperature");
    }
  });

  it.each(["claude-sonnet-4-6", "claude-sonnet-5"])(
    "uses budget thinking when the listing withholds adaptive support for %s",
    async (id) => {
      const model = listedModel(id, {
        adaptiveThinking: false,
        xhighEffort: false,
        maxEffort: false,
      });
      for (const implementation of ["provider", "transport"] as const) {
        const { payload } = await captureAnthropicRequest(implementation, {
          model,
          reasoning: "high",
        });
        expect(payload.thinking).toMatchObject({ type: "enabled" });
        expect(payload.thinking).toHaveProperty("budget_tokens", 3_072);
        expect(payload).not.toHaveProperty("output_config");
      }
    },
  );

  it("keeps thinking on when the listing rejects disabled thinking", async () => {
    const model = listedModel("claude-zephyr-1", {
      adaptiveThinking: true,
      disabledThinking: false,
      xhighEffort: true,
      maxEffort: true,
    });
    for (const implementation of ["provider", "transport"] as const) {
      const { payload } = await captureAnthropicRequest(implementation, {
        model,
        reasoning: "off",
      });
      expect(payload.thinking).toMatchObject({ type: "adaptive" });
      expect(payload.output_config).toEqual({ effort: "low" });
    }
  });
});
