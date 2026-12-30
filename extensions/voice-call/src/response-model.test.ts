import { describe, expect, it } from "vitest";
import type { OpenClawPluginApi } from "../api.js";
import { normalizeVoiceCallConfig } from "./config.js";
import { resolveVoiceResponseModel } from "./response-model.js";

const agentRuntime = {
  defaults: {
    provider: "together",
    model: "Qwen/Qwen2.5-7B-Instruct-Turbo",
  },
} as unknown as OpenClawPluginApi["runtime"]["agent"];

describe("resolveVoiceResponseModel", () => {
  const configuredModel = "anthropic/claude-opus-5-5";
  const aliases = {
    agents: { defaults: { models: { "anthropic/claude-sonnet-5-5": { alias: "medium" } } } },
  };
  type Case = {
    name: string;
    cfg: Parameters<typeof resolveVoiceResponseModel>[0]["cfg"];
    agentId: string;
    responseModel?: string;
    expected: ReturnType<typeof resolveVoiceResponseModel>;
  };
  it.each<Case>([
    {
      name: "uses the configured model alias target",
      cfg: aliases,
      agentId: "main",
      responseModel: "medium",
      expected: { provider: "anthropic", model: "claude-sonnet-5-5" },
    },
    {
      name: "keeps an explicit alias target verbatim",
      cfg: aliases,
      agentId: "main",
      responseModel: "anthropic/claude-sonnet-5-5",
      expected: { provider: "anthropic", model: "claude-sonnet-5-5" },
    },
    {
      name: "keeps legacy single-segment overrides on the runtime default provider",
      cfg: aliases,
      agentId: "main",
      responseModel: "gpt-5.4-mini",
      expected: { provider: "together", model: "gpt-5.4-mini" },
    },
    {
      name: "keeps explicit provider/model overrides verbatim",
      cfg: { agents: { ...aliases.agents, entries: { main: { model: configuredModel } } } },
      agentId: "main",
      responseModel: "openai/gpt-5.4-mini",
      expected: { provider: "openai", model: "gpt-5.4-mini" },
    },
    {
      name: "keeps a qualified override when its model id is also an alias for another model",
      cfg: { agents: { defaults: { models: { "openai/gpt-5.4": { alias: "gpt-5.4-mini" } } } } },
      agentId: "main",
      responseModel: "openai/gpt-5.4-mini",
      expected: { provider: "openai", model: "gpt-5.4-mini" },
    },
    {
      name: "keeps an account-qualified override when its model id is also an alias",
      cfg: { agents: { defaults: { models: { "openai/gpt-5.4": { alias: "gpt-5.4-mini" } } } } },
      agentId: "main",
      responseModel: "gpt-5.4-mini@openai:work",
      expected: { provider: "together", model: "gpt-5.4-mini@openai:work" },
    },
    {
      name: "inherits the call agent's configured model when responseModel is unset",
      cfg: { agents: { entries: { support: { model: configuredModel } } } },
      agentId: "support",
      expected: { provider: "anthropic", model: "claude-opus-5-5" },
    },
    {
      name: "inherits the global configured default when the call agent sets no model",
      cfg: {
        agents: { entries: { support: {} }, defaults: { model: { primary: configuredModel } } },
      },
      agentId: "support",
      expected: { provider: "anthropic", model: "claude-opus-5-5" },
    },
  ])("$name", ({ cfg, agentId, responseModel, expected }) => {
    expect(
      resolveVoiceResponseModel({
        cfg,
        agentId,
        voiceConfig: normalizeVoiceCallConfig(responseModel ? { responseModel } : {}),
        agentRuntime,
      }),
    ).toEqual(expected);
  });

  it("refuses to invent a model when nothing is configured", () => {
    expect(() =>
      resolveVoiceResponseModel({
        cfg: {},
        agentId: "main",
        voiceConfig: normalizeVoiceCallConfig({}),
        agentRuntime,
      }),
    ).toThrow("No model configured for voice responses.");
  });
});
