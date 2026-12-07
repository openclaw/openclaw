// @vitest-environment node
// Control UI tests cover canonical per-agent model config writes.
import { describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewayPhase } from "../../app/gateway.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { createAgentConfigActions } from "./agent-config-actions.ts";

function createRuntimeConfig(sourceConfig: Record<string, unknown>) {
  const client = {
    request: vi.fn(async (method: string) =>
      method === "config.get"
        ? {
            sourceConfig,
            hash: "hash-1",
            valid: true,
            issues: [],
          }
        : { hash: "hash-2" },
    ),
  } as unknown as GatewayBrowserClient;
  const snapshot = {
    client,
    phase: "connected" as ApplicationGatewayPhase,
    sessionKey: "main",
  };
  return createRuntimeConfigCapability({
    snapshot,
    subscribe: () => () => undefined,
  });
}

function modelActionsFor(runtimeConfig: ReturnType<typeof createRuntimeConfig>) {
  return createAgentConfigActions({
    getRuntimeConfig: () => runtimeConfig,
    getReport: () => null,
    canUpdate: () => true,
    onPrimaryChanged: () => undefined,
  }).models;
}

describe("agent model config", () => {
  it("rechecks the current agent and permissions before editing the current config", async () => {
    const original = createRuntimeConfig({ agents: { entries: { main: {} } } });
    const replacement = createRuntimeConfig({ agents: { entries: { scout: {} } } });
    await Promise.all([original.ensureLoaded(), replacement.ensureLoaded()]);
    let current = original;
    let selected = "main";
    let allowed = true;
    const onPrimaryChanged = vi.fn();
    const actions = createAgentConfigActions({
      getRuntimeConfig: () => current,
      getReport: () => null,
      canUpdate: (agentId) => allowed && agentId === selected,
      onPrimaryChanged,
    }).models;
    current = replacement;
    selected = "scout";
    actions.onModelChange("main", "fixture/chat");
    actions.onDecisionModelChange("main", "typesafe/jev-latest");
    actions.onModelFallbacksChange("main", ["fixture/fallback"]);
    allowed = false;
    actions.onModelChange("scout", "fixture/chat");
    actions.onDecisionModelChange("scout", "typesafe/jev-latest");
    actions.onModelFallbacksChange("scout", ["fixture/fallback"]);
    expect(original.state.configFormDirty).toBe(false);
    expect(replacement.state.configFormDirty).toBe(false);
    expect(onPrimaryChanged).not.toHaveBeenCalled();
    allowed = true;
    actions.onModelChange("scout", "fixture/chat");
    actions.onDecisionModelChange("scout", "");
    actions.onModelFallbacksChange("scout", ["fixture/fallback"]);
    expect(replacement.state.configForm).toEqual({
      agents: {
        entries: {
          scout: {
            model: { primary: "fixture/chat", fallbacks: ["fixture/fallback"] },
            decisionModel: "",
          },
        },
      },
    });
    expect(original.state.configFormDirty).toBe(false);
    expect(onPrimaryChanged).toHaveBeenCalledOnce();
    original.dispose();
    replacement.dispose();
  });
  it("keeps the agent's own utility fallbacks for every utility choice", async () => {
    const defaults = { utilityModel: "openai/gpt-5-mini" };
    const fallbacks = ["local/backup"];
    const runtimeConfig = createRuntimeConfig({
      agents: {
        defaults,
        entries: { main: { utilityModel: { primary: "anthropic/claude-sonnet-4-6", fallbacks } } },
      },
    });
    await runtimeConfig.ensureLoaded();
    const utilityModel = () =>
      (runtimeConfig.state.configForm as { agents: { entries: { main: Record<string, unknown> } } })
        .agents.entries.main.utilityModel;
    const actions = modelActionsFor(runtimeConfig);
    actions.onUtilityModelChange("main", "openai/gpt-5.4");
    expect(utilityModel()).toEqual({ primary: "openai/gpt-5.4", fallbacks });
    actions.onUtilityModelChange("main", "");
    expect(utilityModel()).toEqual({ primary: "", fallbacks });
    actions.onUtilityModelChange("main", null);
    expect(utilityModel()).toEqual({ fallbacks });
    runtimeConfig.dispose();
  });
  it("writes a bare utility model and clears it back to inheritance without fallbacks", async () => {
    const runtimeConfig = createRuntimeConfig({ agents: { entries: { main: {} } } });
    await runtimeConfig.ensureLoaded();
    const actions = modelActionsFor(runtimeConfig);
    actions.onUtilityModelChange("main", "openai/gpt-5.4");
    expect(runtimeConfig.state.configForm).toEqual({
      agents: { entries: { main: { utilityModel: "openai/gpt-5.4" } } },
    });
    actions.onUtilityModelChange("main", null);
    expect(runtimeConfig.state.configForm).toEqual({ agents: { entries: { main: {} } } });
    runtimeConfig.dispose();
  });
  it("distinguishes an explicit decision disable from inheritance without changing other settings", async () => {
    const defaults = { decisionModel: "typesafe/jev-latest", model: "openai/gpt-5.4" };
    const runtimeConfig = createRuntimeConfig({ agents: { defaults } });
    await runtimeConfig.ensureLoaded();
    modelActionsFor(runtimeConfig).onDecisionModelChange("main", null);
    expect(runtimeConfig.state.configFormDirty).toBe(false);
    modelActionsFor(runtimeConfig).onDecisionModelChange("main", "");
    expect(runtimeConfig.state.configForm).toEqual({
      agents: { defaults, entries: { main: { decisionModel: "" } } },
    });
    modelActionsFor(runtimeConfig).onDecisionModelChange("main", "typesafe/jev-preview");
    expect(runtimeConfig.state.configForm).toEqual({
      agents: { defaults, entries: { main: { decisionModel: "typesafe/jev-preview" } } },
    });
    modelActionsFor(runtimeConfig).onDecisionModelChange("main", null);
    expect(runtimeConfig.state.configForm).toEqual({ agents: { defaults, entries: { main: {} } } });
    runtimeConfig.dispose();
  });
  it("sets and clears the agent's thinking default without touching the global one", async () => {
    const defaults = { thinkingDefault: "low" };
    const runtimeConfig = createRuntimeConfig({ agents: { defaults, entries: { coder: {} } } });
    await runtimeConfig.ensureLoaded();
    modelActionsFor(runtimeConfig).onThinkingDefaultChange("coder", "high");
    expect(runtimeConfig.state.configForm).toEqual({
      agents: { defaults, entries: { coder: { thinkingDefault: "high" } } },
    });
    modelActionsFor(runtimeConfig).onThinkingDefaultChange("coder", null);
    expect(runtimeConfig.state.configForm).toEqual({
      agents: { defaults, entries: { coder: {} } },
    });
    runtimeConfig.dispose();
  });
  it("writes primary and fallback changes through keyed agent entries", async () => {
    const runtimeConfig = createRuntimeConfig({
      agents: {
        defaults: { model: { primary: "openai/gpt-5.4" } },
        entries: { main: {} },
      },
    });
    await runtimeConfig.ensureLoaded();

    modelActionsFor(runtimeConfig).onModelChange("main", "anthropic/claude-sonnet-4-6");
    modelActionsFor(runtimeConfig).onModelFallbacksChange("main", ["openai/gpt-5.4"]);

    expect(runtimeConfig.state.configForm).toEqual({
      agents: {
        defaults: { model: { primary: "openai/gpt-5.4" } },
        entries: {
          main: {
            model: {
              primary: "anthropic/claude-sonnet-4-6",
              fallbacks: ["openai/gpt-5.4"],
            },
          },
        },
      },
    });
    expect(runtimeConfig.state.configForm?.agents).not.toHaveProperty("list");
    runtimeConfig.dispose();
  });

  it("preserves inherited primary and shared defaults when editing fallbacks", async () => {
    const defaults = { model: { primary: "openai/gpt-5.4", fallbacks: ["google/gemini-3-pro"] } };
    const runtimeConfig = createRuntimeConfig({
      agents: { defaults, entries: { main: {} } },
    });
    await runtimeConfig.ensureLoaded();

    modelActionsFor(runtimeConfig).onModelFallbacksChange("main", [
      "google/gemini-3-pro",
      "anthropic/claude-sonnet-4-6",
    ]);

    expect(runtimeConfig.state.configForm).toEqual({
      agents: {
        defaults,
        entries: {
          main: {
            model: { fallbacks: ["google/gemini-3-pro", "anthropic/claude-sonnet-4-6"] },
          },
        },
      },
    });
    runtimeConfig.dispose();
  });

  it.each([
    {
      name: "an inherited primary",
      defaultModel: { primary: "openai/gpt-5.4", fallbacks: ["google/gemini-3-pro"] },
      model: { fallbacks: ["anthropic/claude-sonnet-4-6"] },
      expectedModel: { fallbacks: [] },
    },
    {
      name: "an authored primary",
      defaultModel: { primary: "google/gemini-3-pro" },
      model: { primary: "openai/gpt-5.4", fallbacks: ["anthropic/claude-sonnet-4-6"] },
      expectedModel: { primary: "openai/gpt-5.4", fallbacks: [] },
    },
  ])(
    "keeps an explicitly cleared fallback chain with $name",
    async ({ defaultModel, model, expectedModel }) => {
      const defaults = { model: defaultModel };
      const otherAgent = { model: "google/gemini-3-pro" };
      const runtimeConfig = createRuntimeConfig({
        agents: {
          defaults,
          entries: { main: { name: "Main", model }, other: otherAgent },
        },
      });
      await runtimeConfig.ensureLoaded();

      modelActionsFor(runtimeConfig).onModelFallbacksChange("main", []);

      expect(runtimeConfig.state.configForm).toEqual({
        agents: {
          defaults,
          entries: {
            main: { name: "Main", model: expectedModel },
            other: otherAgent,
          },
        },
      });
      runtimeConfig.dispose();
    },
  );

  it("creates an empty override for an implicit agent only after an explicit clear", async () => {
    const defaults = { model: { fallbacks: ["google/gemini-3-pro"] } };
    const runtimeConfig = createRuntimeConfig({ agents: { defaults } });
    await runtimeConfig.ensureLoaded();
    expect(runtimeConfig.state.configForm).toEqual({ agents: { defaults } });
    expect(runtimeConfig.state.configFormDirty).toBe(false);

    modelActionsFor(runtimeConfig).onModelFallbacksChange("main", []);

    expect(runtimeConfig.state.configForm).toEqual({
      agents: { defaults, entries: { main: { model: { fallbacks: [] } } } },
    });
    runtimeConfig.dispose();
  });

  it.each([{ fallbacks: ["openai/gpt-5.4"] }, { fallbacks: [] }])(
    "keeps authored fallbacks $fallbacks when the primary model is cleared",
    async ({ fallbacks }) => {
      const runtimeConfig = createRuntimeConfig({
        agents: {
          defaults: { model: { primary: "openai/gpt-5.4" } },
          entries: {
            main: {
              model: { primary: "anthropic/claude-sonnet-4-6", fallbacks },
            },
          },
        },
      });
      await runtimeConfig.ensureLoaded();

      modelActionsFor(runtimeConfig).onModelChange("main", null);

      expect(runtimeConfig.state.configForm).toEqual({
        agents: {
          defaults: { model: { primary: "openai/gpt-5.4" } },
          entries: {
            main: { model: { fallbacks } },
          },
        },
      });
      runtimeConfig.dispose();
    },
  );

  it("still removes the model node when clearing a primary with no fallbacks", async () => {
    const runtimeConfig = createRuntimeConfig({
      agents: {
        entries: { main: { model: "anthropic/claude-sonnet-4-6" } },
      },
    });
    await runtimeConfig.ensureLoaded();

    modelActionsFor(runtimeConfig).onModelChange("main", null);

    expect(runtimeConfig.state.configForm).toEqual({
      agents: { entries: { main: {} } },
    });
    runtimeConfig.dispose();
  });

  const chainEntry = (model: string, profile = "", thinking = "") => ({
    model,
    profile,
    thinking,
  });

  it("refuses to persist an invalid model chain", async () => {
    const runtimeConfig = createRuntimeConfig({
      auth: { profiles: { "anthropic:work": {}, "anthropic:personal": {} } },
      agents: {
        defaults: { model: { primary: "openai/gpt-5.4" } },
        entries: { main: { model: { primary: "anthropic/claude-opus-5-5" } } },
      },
    });
    await runtimeConfig.ensureLoaded();
    const before = structuredClone(runtimeConfig.state.configForm);
    const actions = modelActionsFor(runtimeConfig);

    // Duplicate model + profile, an unknown account, and an account from another provider.
    expect(
      actions.onModelChainChange("main", {
        primary: chainEntry("anthropic/claude-opus-5-5"),
        fallbacks: [chainEntry("anthropic/claude-opus-5-5")],
      }),
    ).toBe(false);
    expect(
      actions.onModelChainChange("main", {
        primary: chainEntry("anthropic/claude-opus-5-5", "ghost:profile"),
        fallbacks: [],
      }),
    ).toBe(false);
    expect(
      actions.onModelChainChange("main", {
        primary: chainEntry("openai/gpt-5.4", "anthropic:work"),
        fallbacks: [],
      }),
    ).toBe(false);

    expect(runtimeConfig.state.configForm).toEqual(before);
    expect(runtimeConfig.state.configFormDirty).toBe(false);
    runtimeConfig.dispose();
  });

  it("stages a valid chain with model, profile and thinking per entry", async () => {
    const runtimeConfig = createRuntimeConfig({
      auth: { profiles: { "anthropic:work": {} } },
      agents: {
        defaults: { model: { primary: "openai/gpt-5.4" } },
        entries: { main: { model: { primary: "anthropic/claude-opus-5-5" } } },
      },
    });
    await runtimeConfig.ensureLoaded();

    expect(
      modelActionsFor(runtimeConfig).onModelChainChange("main", {
        primary: chainEntry("anthropic/claude-opus-5-5", "anthropic:work", "high"),
        fallbacks: [chainEntry("openai/gpt-5.4", "", "medium")],
      }),
    ).toBe(true);

    expect(runtimeConfig.state.configForm).toEqual({
      auth: { profiles: { "anthropic:work": {} } },
      agents: {
        defaults: { model: { primary: "openai/gpt-5.4" } },
        entries: {
          main: {
            model: {
              primary: "anthropic/claude-opus-5-5@anthropic:work",
              primaryThinking: "high",
              fallbacks: [{ model: "openai/gpt-5.4", thinking: "medium" }],
            },
          },
        },
      },
    });
    runtimeConfig.dispose();
  });

  it("keeps the authored model setting shape when a chain edit changes nothing", async () => {
    const runtimeConfig = createRuntimeConfig({
      agents: {
        entries: { main: { model: { primary: "anthropic/claude-opus-5-5", fallbacks: [] } } },
      },
    });
    await runtimeConfig.ensureLoaded();
    modelActionsFor(runtimeConfig).onModelChainChange("main", {
      primary: chainEntry("anthropic/claude-opus-5-5"),
      fallbacks: [],
    });
    expect(runtimeConfig.state.configForm).toEqual({
      agents: {
        entries: { main: { model: { primary: "anthropic/claude-opus-5-5", fallbacks: [] } } },
      },
    });
    runtimeConfig.dispose();
  });

  it("keeps an authored primary when the last fallback is cleared", async () => {
    const runtimeConfig = createRuntimeConfig({
      agents: {
        entries: {
          main: { model: { primary: "anthropic/claude-opus-5-5", fallbacks: ["openai/gpt-5.4"] } },
        },
      },
    });
    await runtimeConfig.ensureLoaded();
    modelActionsFor(runtimeConfig).onModelChainChange("main", {
      primary: chainEntry("anthropic/claude-opus-5-5"),
      fallbacks: [],
    });
    expect(runtimeConfig.state.configForm).toEqual({
      agents: {
        entries: { main: { model: { primary: "anthropic/claude-opus-5-5", fallbacks: [] } } },
      },
    });
    runtimeConfig.dispose();
  });
});
