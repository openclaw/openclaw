import { buildAgentRuntimePlan } from "openclaw/plugin-sdk/agent-harness-runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodexConfigReadResponse, JsonObject } from "./protocol.js";
import type {
  CodexThreadConfigurationOptions,
  PreparedCodexThreadPrompt,
} from "./thread-configuration-options.js";
import { fingerprintCodexThreadConfig } from "./thread-fingerprints.js";
import {
  createAppServerOptions,
  createParams,
  resetThreadLifecycleTestFixtures,
} from "./thread-lifecycle.test-fixtures.js";
import { prepareCodexThreadPrompt, resolveCodexOpenClawBaseInstructions } from "./thread-prompt.js";
import {
  buildCodexThreadConfiguration,
  buildThreadResumeParams,
  buildThreadStartParams,
} from "./thread-requests.js";

const modelId = "gpt-5.5";
const nativeUnset: CodexConfigReadResponse = Object.freeze({
  config: Object.freeze({ model_verbosity: null }),
  origins: Object.freeze({}),
  layers: [],
});
const origin = {
  name: { type: "user" as const, file: "/synthetic/codex/config.toml", profile: null },
  version: "authored-verbosity",
};
let prepared: ReturnType<typeof prepareCodexThreadPrompt>;
let outer: ReturnType<typeof buildAgentRuntimePlan>;

beforeEach(() => {
  outer = buildAgentRuntimePlan({
    config: {},
    provider: "openai",
    modelId,
    harnessRuntime: "codex",
  });
  prepared = prepareCodexThreadPrompt(
    { config: {}, modelId, runtimePlan: outer },
    { provider: "openai", modelId },
  );
});
afterEach(resetThreadLifecycleTestFixtures);

function options(
  overrides: Partial<CodexThreadConfigurationOptions> = {},
): CodexThreadConfigurationOptions {
  return {
    appServer: createAppServerOptions(),
    hostSystemAgentActive: false,
    nativeCodeModeEnabled: false,
    nativeConfig: nativeUnset,
    preparedRuntimePrompt: prepared,
    ...overrides,
  };
}

function configuration(overrides: Partial<CodexThreadConfigurationOptions> = {}) {
  return buildCodexThreadConfiguration({ config: {}, modelId }, options(overrides));
}

describe("Codex prepared profile generation", () => {
  it("keeps provisional rendering deferred before applying the actual native agent selection", () => {
    const params = {
      ...createParams("/synthetic/session.jsonl", "/synthetic/workspace", {}),
      agentId: "worker",
      provider: "codex",
      modelId: "codex-native",
      config: {
        agents: {
          defaults: { modelProfile: "fixture/missing" },
          entries: { worker: { modelProfile: "auto" } },
        },
      },
    };
    const provisional = resolveCodexOpenClawBaseInstructions(params, {
      nativeModelProvider: "codex",
      hostSystemAgentActive: false,
    });
    expect(provisional).toContain("## Codex Runtime");

    const native = prepareCodexThreadPrompt(params, { provider: "openai", modelId });
    expect(native.modelProfile?.resolved.context).toMatchObject({
      providerId: "openai",
      canonicalModelId: modelId,
      runtime: "codex",
    });
    expect(native.modelProfile?.resolved.profileId).toBe("openclaw/openai-gpt-5");
    expect(native.modelProfile?.resolved.selection.source).toBe("class");
    expect(() =>
      prepareCodexThreadPrompt({ ...params, agentId: "other" }, { provider: "openai", modelId }),
    ).toThrow("Unknown profile: fixture/missing");
  });

  it.each(["auto", "openclaw/gpt-5"])(
    "carries the agent's %s profile through native start and resume",
    async (modelProfile) => {
      const params = {
        ...createParams("/synthetic/session.jsonl", "/synthetic/workspace", {}),
        agentId: "worker",
        provider: "openai",
        modelId,
        config: {
          agents: {
            defaults: { modelProfile: "openclaw/base" },
            entries: { worker: { modelProfile } },
          },
        },
      };
      const native = prepareCodexThreadPrompt(params, { provider: "openai", modelId });
      expect(native.modelProfile?.resolved.profileId).toBe(
        modelProfile === "auto" ? "openclaw/openai-gpt-5" : modelProfile,
      );
      expect(native.modelProfile?.resolved.selection.source).toBe(
        modelProfile === "auto" ? "class" : "agent-explicit",
      );
      const observed: PreparedCodexThreadPrompt["modelProfile"][] = [];
      const common = {
        ...options({
          preparedRuntimePrompt: native,
          onDeveloperInstructions: (_text, preparedProfile) => {
            observed.push(preparedProfile);
          },
        }),
        cwd: params.workspaceDir,
        dynamicTools: [],
        modelProvider: "openai",
      };
      const start = await buildThreadStartParams(params, common);
      const resume = await buildThreadResumeParams(params, {
        ...common,
        threadId: "native-thread",
      });
      expect(observed).toHaveLength(2);
      expect(observed[0]).toBe(native.modelProfile);
      expect(observed[1]).toBe(native.modelProfile);
      for (const request of [start, resume]) {
        expect(JSON.stringify(request)).not.toMatch(
          /"modelProfile"|"selectionSource"|openclaw\/openai-gpt-5/u,
        );
        expect(request.model).toBe(modelId);
        expect(request.modelProvider).toBe("openai");
        expect(request.config?.model_verbosity).toBe(modelProfile === "auto" ? "low" : undefined);
        expect(request.config).not.toHaveProperty("modelProfile");
        expect(request.baseInstructions).toContain("<persona_latch>");
      }
      expect(resume.threadId).toBe("native-thread");
      expect(start.baseInstructions).toBe(resume.baseInstructions);
    },
  );

  it("lowers the actual native OpenAI profile when config/read reports unset null", () => {
    expect(prepared.modelProfile?.resolved.profileId).toBe("openclaw/openai-gpt-5");
    expect(prepared.modelProfile?.resolved.context).toMatchObject({
      providerId: "openai",
      canonicalModelId: modelId,
      runtime: "codex",
    });
    expect(prepared.modelProfile?.resolved.common?.behavior?.chat?.defaults).toEqual({
      generation: { verbosity: "low" },
      tools: { parallelCalls: true },
    });
    const result = configuration();
    expect(result.config.model_verbosity).toBe("low");
    expect(result.config).not.toHaveProperty("parallel_tool_calls");
    expect(result.config).not.toHaveProperty("parallelToolCalls");
    expect(result.config).not.toHaveProperty("mcp_servers");
  });

  const requestValues = [undefined, null, "high", false, 42] as const;
  it.each(requestValues)("preserves an own request override: %s", (value) => {
    const config: JsonObject = { custom_setting: "retained" };
    Object.defineProperty(config, "model_verbosity", { value, enumerable: true });
    const result = configuration({ config: Object.freeze(config) });
    expect(Object.hasOwn(result.config, "model_verbosity")).toBe(true);
    expect(result.config.model_verbosity).toBe(value);
    expect(result.config.custom_setting).toBe("retained");
    expect(Object.getOwnPropertyDescriptor(config, "model_verbosity")?.value).toBe(value);
  });

  const nativeValues = [null, "high"] as const;
  it.each(nativeValues)("keeps authored native verbosity: %s", (value) => {
    const nativeConfig = {
      config: { model_verbosity: value },
      origins: { model_verbosity: origin },
      layers: [{ ...origin, config: { model_verbosity: value } }],
    } satisfies CodexConfigReadResponse;
    expect(configuration({ nativeConfig }).config).not.toHaveProperty("model_verbosity");
    expect(nativeConfig.config.model_verbosity).toBe(value);
  });

  it.each(["low", "medium", "high"])("keeps a non-null effective native value: %s", (value) => {
    expect(
      configuration({ nativeConfig: { ...nativeUnset, config: { model_verbosity: value } } })
        .config,
    ).not.toHaveProperty("model_verbosity");
  });

  it("does not replace an explicit request with an authored native value", () => {
    const config = { model_verbosity: "medium" };
    const nativeConfig = {
      config: { model_verbosity: "high" },
      origins: { model_verbosity: origin },
      layers: [],
    } satisfies CodexConfigReadResponse;
    expect(configuration({ config, nativeConfig }).config.model_verbosity).toBe("medium");
  });

  it("does not borrow the outer OpenAI defaults for a native provider alias", () => {
    const native = prepareCodexThreadPrompt(
      { config: {}, modelId, runtimePlan: outer },
      { provider: "openclaw_token_sharing", modelId },
    );
    expect(native.modelProfile?.resolved.context.providerId).toBe("openclaw_token_sharing");
    expect(
      native.modelProfile?.resolved.common?.behavior?.chat?.defaults?.generation,
    ).toBeUndefined();
    for (const preparedRuntimePrompt of [native, undefined]) {
      const result = buildCodexThreadConfiguration(
        { config: {}, modelId, runtimePlan: outer },
        options({ preparedRuntimePrompt }),
      );
      expect(result.config).not.toHaveProperty("model_verbosity");
    }
  });

  it.each(["agent:main:session-1", "agent:main:dashboard:incognito-verbosity"])(
    "uses the same prepared config at start and resume without changing identity: %s",
    async (sessionKey) => {
      const params = {
        ...createParams("/synthetic/session.jsonl", "/synthetic/workspace", {}),
        provider: "openai",
        modelId,
        sessionKey,
      };
      const common = {
        ...options(),
        cwd: params.workspaceDir,
        dynamicTools: [],
        modelProvider: "openai",
      };
      const start = await buildThreadStartParams(params, common);
      const resume = await buildThreadResumeParams(params, { ...common, threadId: "same-thread" });
      for (const request of [start, resume]) {
        expect(request.config?.model_verbosity).toBe("low");
        expect(request.model).toBe(modelId);
        expect(request.modelProvider).toBe("openai");
        expect(request.personality).toBe("none");
      }
      expect(resume.threadId).toBe("same-thread");
      expect(start.ephemeral).toBe(sessionKey.includes("incognito") ? true : undefined);
      expect(start.dynamicTools).toEqual([]);
      expect(start.config).toEqual(resume.config);
      const adopted = await buildThreadResumeParams(params, {
        ...common,
        threadId: "native-thread",
        preserveNativeModel: true,
      });
      expect(adopted).not.toHaveProperty("model");
      expect(adopted).not.toHaveProperty("modelProvider");
      expect(adopted.threadId).toBe("native-thread");
    },
  );

  it("keeps immutable generation config in the existing thread fingerprint", () => {
    const first = configuration();
    const repeated = configuration();
    const overridden = configuration({ config: { model_verbosity: "high" } });
    expect(fingerprintCodexThreadConfig(first)).toBe(fingerprintCodexThreadConfig(repeated));
    expect(fingerprintCodexThreadConfig(first)).not.toBe(fingerprintCodexThreadConfig(overridden));
  });
});
