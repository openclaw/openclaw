import { expect, it } from "vitest";
import type { AgentDefaultsConfig, AgentModelEntryConfig } from "../config/types.agent-defaults.js";
import type { AgentEntryConfig } from "../config/types.agents.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  hasAuthoredProviderRequestParams,
  resolveConfiguredCyberAccessProgram,
  resolveModelExtraParamSources,
} from "./model-extra-params.js";

const modelKey = "openai/fixture-model";
const sources = ["default", "model", "agent-model", "agent"] as const;
function configuration(
  source: (typeof sources)[number],
  params: Record<string, unknown>,
): OpenClawConfig {
  return {
    agents: {
      defaults: {
        params: source === "default" ? params : undefined,
        models: { [modelKey]: { params: source === "model" ? params : undefined } },
      },
      entries: {
        fixture: {
          params: source === "agent" ? params : undefined,
          models: { [modelKey]: { params: source === "agent-model" ? params : undefined } },
        },
      },
    },
  };
}
function classify(config: OpenClawConfig) {
  return hasAuthoredProviderRequestParams({
    config,
    agentId: "fixture",
    provider: "openai",
    modelId: "fixture-model",
  });
}
it("keeps canonical request params ahead of an undeclared doubled spelling", () => {
  const config = {
    agents: {
      defaults: {
        models: {
          "openrouter/auto": { params: { streaming: false } },
          "openrouter/openrouter/auto": { params: { streaming: true, temperature: 0.8 } },
        },
      },
    },
  };
  expect(
    resolveModelExtraParamSources({ config, provider: "openrouter", modelId: "openrouter/auto" })
      .modelParams,
  ).toEqual({ streaming: false });
});

it("keeps repetition recovery local to the selected model and agent, outside provider parameters", () => {
  const read = (config: OpenClawConfig, id = "fixture-model", agentId = "fixture") =>
    resolveModelExtraParamSources({ config, provider: "openai", modelId: id, agentId });
  for (const source of sources) {
    for (const value of ["continue-once", "stop", true, null]) {
      const config = configuration(source, { repetitionRecovery: value });
      expect(classify(config)).toBe(false);
      const { continueAfterRepetition, ...providerSources } = read(config);
      expect(continueAfterRepetition).toBe(
        (source === "model" || source === "agent-model") && value === "continue-once",
      );
      for (const params of Object.values(providerSources)) {
        expect(params ?? {}).not.toHaveProperty("repetitionRecovery");
      }
      expect(classify(configuration(source, { repetitionRecovery: value, temperature: 0.4 }))).toBe(
        true,
      );
    }
  }
  expect(
    read(configuration("model", { repetitionGuard: "aggressive" })).continueAfterRepetition,
  ).toBe(false);
  for (const override of ["stop", "invalid", null]) {
    const config: OpenClawConfig = {
      agents: {
        defaults: { models: { [modelKey]: { params: { repetitionRecovery: "continue-once" } } } },
        entries: {
          fixture: { models: { [modelKey]: { params: { repetitionRecovery: override } } } },
        },
      },
    };
    expect(read(config).continueAfterRepetition).toBe(false);
    expect(read(config, "fixture-model", "other").continueAfterRepetition).toBe(true);
    expect(read(config, "fallback-model", "other").continueAfterRepetition).toBe(false);
  }
});

it("does not broaden default or agent-wide typed control exemptions", () => {
  for (const source of sources) {
    expect(classify(configuration(source, { fastMode: true }))).toBe(
      source === "default" || source === "agent",
    );
  }
});

it.each([undefined, "standard", "aggressive", "agressive", true, null])(
  "keeps local repetition policy out of provider routing at every scope: %s",
  (repetitionGuard) => {
    for (const source of sources) {
      expect(classify(configuration(source, { repetitionGuard }))).toBe(false);
      expect(classify(configuration(source, { repetitionGuard, temperature: 0.4 }))).toBe(true);
    }
  },
);

it("resolves inherited access configuration without merging objects or inventing defaults", () => {
  const defaultModel: AgentModelEntryConfig = {};
  const agentModel: AgentModelEntryConfig = {};
  const defaults: AgentDefaultsConfig = { models: { [modelKey]: defaultModel } };
  const agent: AgentEntryConfig = { models: { [modelKey]: agentModel } };
  const config: OpenClawConfig = { agents: { defaults, entries: { fixture: agent } } };
  const read = (fallback?: "standard") =>
    resolveConfiguredCyberAccessProgram(
      {
        config,
        agentId: "fixture",
        provider: "openai",
        modelId: "fixture-model",
      },
      fallback,
    );
  expect(read()).toBeUndefined();
  expect(read("standard")).toBe("standard");
  defaults.params = { accessPrograms: { cyber: "daybreak_blue" } };
  expect(read()).toBe("daybreak_blue");
  defaultModel.params = { accessPrograms: { cyber: "daybreak_red" } };
  expect(read()).toBe("daybreak_red");
  agentModel.params = {
    accessPrograms: { cyber: "standard" },
  };
  expect(read()).toBe("standard");
  agent.params = { accessPrograms: { cyber: "daybreak_blue" } };
  expect(read()).toBe("daybreak_blue");
  for (const accessPrograms of [
    {},
    undefined,
    null,
    { cyber: "future" },
    { cyber: "daybreak_blue", extra: true },
  ]) {
    agent.params = { accessPrograms };
    expect(read()).toBeUndefined();
    expect(read("standard")).toBeUndefined();
  }
});
