import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AgentModelSchema } from "../config/zod-schema.agent-model.js";
import { resolveModelCandidateChain } from "./model-fallback-candidates.js";

/**
 * The candidate chain decides which model runs first and how failover steps
 * through the plan. Object-form fallback entries must resolve to the same refs as
 * their bare form, and the same model on two auth profiles must stay two ordered
 * candidates instead of collapsing into one.
 */
type Fallbacks = NonNullable<Extract<z.input<typeof AgentModelSchema>, object>["fallbacks"]>;

const baseCfg = (fallbacks: Fallbacks): OpenClawConfig => ({
  plugins: { enabled: false },
  agents: {
    defaults: { model: { primary: "anthropic/claude-opus-5-5", fallbacks } },
  },
});

function plan(fallbacks: Fallbacks) {
  return resolveModelCandidateChain({
    cfg: baseCfg(fallbacks),
    provider: "anthropic",
    model: "claude-opus-5-5",
    manifestPlugins: [],
  }).map((candidate) => ({
    provider: candidate.provider,
    model: candidate.model,
    profile: candidate.profile ?? candidate.configuredFallbackProfileId ?? null,
    origin: candidate.routeOrigin,
  }));
}

describe("model candidate chain entries", () => {
  it("resolves an object-form fallback entry to its bare ref", () => {
    expect(
      plan([{ model: "openai/gpt-5.4", thinking: "medium" }, "deepseek/deepseek-chat"]),
    ).toEqual([
      { provider: "anthropic", model: "claude-opus-5-5", profile: null, origin: "requested" },
      { provider: "openai", model: "gpt-5.4", profile: null, origin: "configured-fallback" },
      {
        provider: "deepseek",
        model: "deepseek-chat",
        profile: null,
        origin: "configured-fallback",
      },
    ]);
  });

  it("keeps the same model on two auth profiles as two ordered candidates", () => {
    expect(plan(["anthropic/claude-opus-5-5@anthropic:work", "openai/gpt-5.4"])).toEqual([
      { provider: "anthropic", model: "claude-opus-5-5", profile: null, origin: "requested" },
      {
        provider: "anthropic",
        model: "claude-opus-5-5",
        profile: "anthropic:work",
        origin: "configured-fallback",
      },
      { provider: "openai", model: "gpt-5.4", profile: null, origin: "configured-fallback" },
    ]);
  });

  it("still collapses an identical model and profile repeat", () => {
    expect(
      plan([
        { model: "openai/gpt-5.4", thinking: "medium" },
        { model: "openai/gpt-5.4", thinking: "high" },
      ]),
    ).toEqual([
      { provider: "anthropic", model: "claude-opus-5-5", profile: null, origin: "requested" },
      { provider: "openai", model: "gpt-5.4", profile: null, origin: "configured-fallback" },
    ]);
  });
});
