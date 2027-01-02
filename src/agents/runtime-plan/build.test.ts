import {
  createNativeOpenAIResponsesModel,
  createParameterFreeTool,
  normalizedParameterFreeSchema,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetConfigRuntimeState } from "../../config/config.js";
import {
  resolveProviderFollowupFallbackRoute,
  resolveProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../plugins/provider-hook-runtime.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import * as providerRuntime from "../../plugins/provider-runtime.js";
import type { ProviderResolvePromptOverlayContext } from "../../plugins/provider-runtime.types.js";
import type { ProviderSystemPromptContributionContext } from "../../plugins/types.js";
import { readAccessProgramFallback } from "../access-program-fallback.js";
import * as profilePrompts from "../model-profile-prompt.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import type { PreparedModelProfile } from "../model-profile.types.js";
import * as modelProfiles from "../model-profiles/built-in.js";
import {
  GPT5_BEHAVIOR_CONTRACT,
  GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY,
} from "../model-profiles/openai-personality.js";
import { buildSystemPromptReport } from "../system-prompt-report.js";
import { buildAgentRuntimePlan } from "./build.js";

const resolveProviderIdForAuth = vi.hoisted(() => vi.fn((provider: string) => provider));

vi.mock("../provider-auth-aliases.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../provider-auth-aliases.js")>()),
  resolveProviderIdForAuth,
}));

vi.mock("../../plugins/provider-hook-runtime.js", () => ({
  clearProviderRuntimePluginCacheForTest: vi.fn(),
  testing: {
    clearProviderRuntimePluginCacheForTest: vi.fn(),
  },
  ensureProviderRuntimePluginHandle: vi.fn(
    (params) => params.runtimeHandle ?? { provider: "openai" },
  ),
  getModelProviderRuntimePluginHandle: () => undefined,
  resolveProviderAuthProfileId: vi.fn(() => undefined),
  resolveProviderFollowupFallbackRoute: vi.fn(() => undefined),
  resolveProviderPluginsForHooks: vi.fn(() => []),
  resolveProviderRuntimePlugin: vi.fn(() => undefined),
  resolveProviderRuntimePluginHandle: vi.fn(() => ({ provider: "openai" })),
}));

const gpt54Model = { ...createNativeOpenAIResponsesModel(), baseUrl: undefined };
const apiModel = { ...gpt54Model, baseUrl: "https://api.openai.com/v1" };

function buildPlan(overrides: Partial<Parameters<typeof buildAgentRuntimePlan>[0]>) {
  return buildAgentRuntimePlan({
    provider: "openai",
    modelId: "gpt-5.4",
    modelApi: "openai-responses",
    config: {},
    workspaceDir: "/tmp/openclaw-runtime-plan",
    model: gpt54Model,
    ...overrides,
  });
}

type PreparedHandle = ProviderRuntimePluginHandle & { modelId: string; prepared: true };
function preparedHandle(
  plugin: PreparedHandle["plugin"],
  overrides: Partial<PreparedHandle> = {},
): PreparedHandle {
  return {
    provider: "openai",
    modelId: "gpt-5.4",
    prepared: true,
    workspaceDir: "/tmp/openclaw-runtime-plan",
    plugin,
    ...overrides,
  };
}

describe("AgentRuntimePlan", () => {
  it("defers configured profile selection until an explicit deferred plan needs transport", () => {
    const config = {
      agents: {
        defaults: { modelProfile: "fixture/missing" },
        entries: { worker: { modelProfile: "auto" } },
      },
    };
    const resolve = vi.spyOn(modelProfiles, "resolveBuiltInModelProfile");
    try {
      const deferred = buildPlan({ config, harnessRuntime: "codex", modelProfile: undefined });
      expect(deferred.modelProfile).toBeUndefined();
      expect(deferred.prompt.formatModelProfileInstructions?.("Caller")).toBe("Caller");
      expect(
        deferred.prompt.resolveSystemPromptContribution({
          provider: "openai",
          modelId: "gpt-5.4",
          promptMode: "full",
        }),
      ).toBeUndefined();
      expect(resolve).not.toHaveBeenCalled();

      expect(() => deferred.transport.extraParams).toThrow("Unknown profile: fixture/missing");
      const selected = buildPlan({ config, agentId: "worker", harnessRuntime: "codex" });
      expect(selected.modelProfile?.resolved.profileId).toBe("openclaw/openai-gpt-5");
      expect(selected.modelProfile?.resolved.selection.source).toBe("class");
      expect(() => buildPlan({ config, harnessRuntime: "codex" })).toThrow(
        "Unknown profile: fixture/missing",
      );
    } finally {
      resolve.mockRestore();
    }
  });

  it("replaces a stale candidate selection while preserving explicit native prompt deferral", () => {
    const original = prepareCandidateModelProfile({
      provider: "openai",
      modelId: "gpt-5.4",
      wireModelId: gpt54Model.id,
      runtime: "openclaw",
    });
    const plan = buildPlan({
      config: { agents: { defaults: { modelProfile: "openclaw/base" } } },
      preparedModelProfile: original,
    });
    expect(plan.modelProfile?.resolved.profileId).toBe("openclaw/base");
    expect(plan.modelProfile?.resolved.selection.source).toBe("defaults-explicit");
    expect(original.modelProfile.resolved.profileId).toBe("openclaw/gpt-5");
    const deferred = buildPlan({
      config: { agents: { defaults: { modelProfile: "openclaw/base" } } },
      preparedModelProfile: original,
      modelProfile: undefined,
    });
    expect(deferred.modelProfile).toBeUndefined();
    expect(
      deferred.prompt.resolveSystemPromptContribution({
        provider: "openai",
        modelId: "gpt-5.4",
        promptMode: "full",
      }),
    ).toBeUndefined();
  });

  afterEach(() => resetConfigRuntimeState());

  it("reuses a profile only while the selected model stays in its size class", () => {
    const preparedModelProfile = prepareCandidateModelProfile({
      provider: "openai",
      modelId: "gpt-5.4",
      wireModelId: gpt54Model.id,
      selectedModel: { parameterCount: 10_000_000_000 },
      runtime: "openclaw",
    });
    const select = (parameterCount?: number) => {
      const model = { ...gpt54Model, parameterCount };
      return buildPlan({ model, preparedModelProfile }).modelProfile;
    };
    expect(select(20_000_000_000)).toBe(preparedModelProfile.modelProfile);
    expect(select(20_000_000_001)?.resolved.context.modelSizeClass).toBe("medium");
    expect(select()?.resolved.context).not.toHaveProperty("modelSizeClass");
    expect(preparedModelProfile.modelProfile.resolved.context.modelSizeClass).toBe("small");
  });

  it("consumes the candidate's prepared profile without selecting another", () => {
    const prepared = prepareCandidateModelProfile({
      provider: "openai",
      modelId: "gpt-5.4",
      wireModelId: gpt54Model.id,
      runtime: "openclaw",
    });
    const resolve = vi.spyOn(modelProfiles, "resolveBuiltInModelProfile");
    try {
      const plan = buildPlan({ preparedModelProfile: prepared });
      const contribution = plan.prompt.resolveSystemPromptContribution({
        provider: "openai",
        modelId: "gpt-5.4",
        promptMode: "full",
      });
      void plan.transport.extraParams;
      expect(plan.modelProfile).toBe(prepared.modelProfile);
      expect(contribution?.stablePrefix).toContain("<persona_latch>");
      const report = buildSystemPromptReport({
        source: "run",
        generatedAt: 0,
        modelProfile: plan.modelProfile,
        bootstrapMaxChars: 100,
        injectedWorkspaceFiles: [],
        systemPrompt: contribution?.stablePrefix ?? "",
        skillsPrompt: "",
        tools: [],
      });
      expect(report.modelProfile).toMatchObject({
        profileId: "openclaw/gpt-5",
        selectionSource: "class",
      });
      expect(JSON.stringify(report)).not.toContain("<persona_latch>");
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
  });

  it.each([false, true])(
    "keeps the captured profile policy authoritative (present: %s)",
    (present) => {
      const retainedLowerer = vi.fn(() => ({ owner: "retained" }));
      const capturedLowerer = vi.fn(() => ({ owner: "captured" }));
      const retainedPrompt = vi.fn(() => ({ stablePrefix: "Retained prompt owner." }));
      const prepared = prepareCandidateModelProfile({
        provider: "openai",
        modelId: "gpt-5.4",
        runtime: "openclaw",
        policy: present ? { prepareModelProfileExtraParams: capturedLowerer } : undefined,
      });
      const plan = buildPlan({
        preparedModelProfile: prepared,
        providerRuntimeHandle: preparedHandle({
          id: "openai",
          label: "Retained provider",
          auth: [],
          prepareModelProfileExtraParams: retainedLowerer,
          resolveSystemPromptContribution: retainedPrompt,
        }),
      });
      expect(plan.transport.extraParams).toEqual(present ? { owner: "captured" } : {});
      expect(retainedLowerer).not.toHaveBeenCalled();
      expect(capturedLowerer).toHaveBeenCalledTimes(present ? 1 : 0);
      plan.prompt.resolveSystemPromptContribution({
        provider: "openai",
        modelId: "gpt-5.4",
        promptMode: "full",
      });
      expect(retainedPrompt).toHaveBeenCalledOnce();
    },
  );

  it("prepares one immutable model profile per selected attempt", () => {
    const resolve = vi.spyOn(modelProfiles, "resolveBuiltInModelProfile");
    try {
      const first = buildPlan({ harnessRuntime: "openclaw" });
      void first.transport.extraParams;
      void first.transcript.policy;
      const firstPrompt = first.prompt.resolveSystemPromptContribution({
        provider: "openai",
        modelId: "gpt-5.4",
        promptMode: "full",
      });
      expect(firstPrompt?.stablePrefix).toContain("<persona_latch>");
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(first.modelProfile?.resolved.context).toMatchObject({
        providerId: "openai",
        canonicalModelId: "gpt-5.4",
        runtime: "embedded",
        task: "chat",
      });
      expect(Object.isFrozen(first.modelProfile)).toBe(true);
      const next = buildPlan({ modelId: "fallback-model", harnessRuntime: "codex" });
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(next.modelProfile?.resolved.context).toMatchObject({
        canonicalModelId: "fallback-model",
        runtime: "codex",
      });
      expect(next.modelProfile?.toolSearch).toBeUndefined();
      expect(first.modelProfile?.resolved.context.canonicalModelId).toBe("gpt-5.4");
    } finally {
      resolve.mockRestore();
    }
  });

  it("defers the native prompt profile while preparing original transport defaults once", () => {
    const resolve = vi.spyOn(modelProfiles, "resolveBuiltInModelProfile");
    try {
      const plan = buildPlan({ harnessRuntime: "codex", modelProfile: undefined });
      expect(plan.modelProfile).toBeUndefined();
      expect(
        plan.prompt.resolveSystemPromptContribution({
          provider: "openai",
          modelId: "gpt-5.4",
          promptMode: "full",
        }),
      ).toBeUndefined();
      expect(plan.transport.extraParams).toMatchObject({
        parallel_tool_calls: true,
        text_verbosity: "low",
      });
      expect(resolve).toHaveBeenCalledExactlyOnceWith(
        {
          providerId: "openai",
          canonicalModelId: "gpt-5.4",
          wireModelId: gpt54Model.id,
          runtime: "codex",
          task: "chat",
        },
        undefined,
        expect.any(Object),
      );
    } finally {
      resolve.mockRestore();
    }
  });

  it("reuses the prepared native transport without resolving its deferred prompt profile", () => {
    const prepared = prepareCandidateModelProfile({
      provider: "openai",
      modelId: "gpt-5.4",
      wireModelId: gpt54Model.id,
      runtime: "codex",
      policy: resolveProviderModelProfilePolicy({ provider: "openai" }),
    });
    const resolve = vi.spyOn(modelProfiles, "resolveBuiltInModelProfile");
    try {
      const plan = buildPlan({
        harnessRuntime: "codex",
        modelProfile: undefined,
        preparedModelProfile: prepared,
      });
      expect(plan.modelProfile).toBeUndefined();
      expect(plan.transport.extraParams).toMatchObject({
        parallel_tool_calls: true,
        text_verbosity: "low",
      });
      expect(plan.prompt.formatModelProfileInstructions?.("Caller")).toBe("Caller");
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
  });

  it.each([false, true])(
    "renders a supplied resolved profile without derived metadata (null: %s)",
    (cleared) => {
      const resolve = prepareOpenClawModelProfiles(
        {
          schemaVersion: 2,
          profiles: [
            {
              apiVersion: "agentprofiles.io/v2",
              kind: "AgentProfile",
              metadata: { namespace: "fixture", name: "supplied" },
              spec: {
                common: {
                  behavior: {
                    chat: {
                      prompt: {
                        instructions: cleared ? null : { text: "Supplied instructions." },
                        sectionReplacements: {
                          interaction_style: cleared ? null : { text: "Supplied style." },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
          bindings: [],
        },
        { fallbackProfileId: "fixture/supplied" },
      );
      const selected = resolve({
        runtime: "embedded",
        task: "chat",
        providerId: "openai",
        canonicalModelId: "gpt-5.4",
      });
      const supplied: PreparedModelProfile = { resolved: selected.resolved };
      const owner = vi.fn((_context: ProviderSystemPromptContributionContext) => ({
        dynamicSuffix: "Provider-owned turn policy.",
      }));
      const config = { plugins: { entries: { openai: { config: { personality: "off" } } } } };
      const handle = preparedHandle({
        id: "openai",
        label: "OpenAI",
        auth: [],
        resolveSystemPromptContribution: owner,
      });
      const context = {
        provider: "openai",
        modelId: "gpt-5.4",
        promptMode: "full" as const,
        config,
      };
      const plan = buildPlan({ config, modelProfile: supplied, providerRuntimeHandle: handle });
      const deferred = buildPlan({
        config,
        modelProfile: undefined,
        providerRuntimeHandle: handle,
      });
      expect(plan.prompt.formatModelProfileInstructions?.("Caller")).toBe(
        cleared ? "Caller" : "Supplied style.\n\nSupplied instructions.\n\nCaller",
      );
      expect(plan.prompt.formatModelProfileInstructions?.("Next")).toBe(
        cleared ? "Next" : "Supplied style.\n\nSupplied instructions.\n\nNext",
      );
      expect(deferred.prompt.formatModelProfileInstructions?.("Caller")).toBe("Caller");
      expect(owner).not.toHaveBeenCalled();
      for (const contribution of [
        plan.prompt.resolveSystemPromptContribution(context),
        deferred.prompt.resolveSystemPromptContribution(context, { modelProfile: supplied }),
      ]) {
        expect(contribution?.stablePrefix).toBe(cleared ? undefined : "Supplied instructions.");
        expect(contribution?.sectionOverrides?.interaction_style).toBe(
          cleared ? undefined : "Supplied style.",
        );
        expect(contribution?.dynamicSuffix).toBe("Provider-owned turn policy.");
      }
      expect(owner.mock.calls.at(-1)?.[0]).toMatchObject({
        profilePromptOrigins: {
          instructions: "fixture/supplied",
          sectionReplacements: { interaction_style: "fixture/supplied" },
        },
      });
    },
  );

  it("binds an explicit profile without changing the prompt provider owner", () => {
    const owner = vi.fn(() => ({ stablePrefix: "provider-owned prompt" }));
    const handle = preparedHandle({
      id: "openai",
      label: "OpenAI",
      auth: [],
      resolveSystemPromptContribution: owner,
    });
    const plan = buildPlan({ providerRuntimeHandle: handle });
    const instructions = plan.prompt.formatModelProfileInstructions?.("Caller");
    const nativeProfile = modelProfiles.resolveBuiltInModelProfile({
      providerId: "openclaw_token_sharing",
      canonicalModelId: "gpt-5.4",
      runtime: "codex",
      task: "chat",
    });
    const resolve = vi.spyOn(providerRuntime, "resolveProviderSystemPromptContribution");
    const context = { provider: "openai", modelId: "gpt-5.4", promptMode: "full" as const };
    try {
      for (const prepared of [
        undefined,
        { modelProfile: nativeProfile },
        { modelProfile: undefined },
      ]) {
        expect(
          plan.prompt.resolveSystemPromptContribution(context, prepared)?.stablePrefix,
        ).toContain("provider-owned prompt");
        expect(resolve).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "openai",
            runtimeHandle: handle,
            modelProfile: prepared ? prepared.modelProfile : plan.modelProfile,
          }),
        );
        expect(plan.prompt.formatModelProfileInstructions?.("Caller")).toBe(instructions);
      }
      expect(owner).toHaveBeenCalledTimes(3);
    } finally {
      resolve.mockRestore();
    }
  });

  it.each(["gpt-5.4", "another-model"])(
    "lazily captures native profile guidance once for %s",
    (modelId) => {
      const resolve = vi.spyOn(profilePrompts, "resolveModelProfilePrompt");
      try {
        const config = { plugins: { entries: { openai: { config: { personality: "off" } } } } };
        const plan = buildPlan({ config, modelId, model: { ...gpt54Model, id: modelId } });
        expect(resolve).not.toHaveBeenCalled();
        const first = plan.prompt.formatModelProfileInstructions?.("First");
        expect(first).toBe(modelId === "gpt-5.4" ? `${GPT5_BEHAVIOR_CONTRACT}\n\nFirst` : "First");
        expect(plan.prompt.formatModelProfileInstructions?.("Next")).toBe(
          first?.replace(/First$/u, "Next"),
        );
        expect(resolve).toHaveBeenCalledTimes(1);
        const contribution = resolve.mock.results[0]?.value;
        if (modelId === "gpt-5.4") {
          expect(contribution?.sectionOverrides).toEqual({});
          expect(Object.isFrozen(contribution)).toBe(true);
          expect(Object.isFrozen(contribution?.sectionOverrides)).toBe(true);
        } else {
          expect(contribution).toBeUndefined();
        }
      } finally {
        resolve.mockRestore();
      }
    },
  );

  it("uses the chosen profile provider for native personality policy", () => {
    const modelProfile = modelProfiles.resolveBuiltInModelProfile(
      {
        providerId: "openrouter",
        canonicalModelId: "openai/gpt-5.4",
        runtime: "acp-opencode",
        task: "chat",
      },
      { agent: "openclaw/gpt-5" },
    );
    const plan = buildPlan({
      config: { plugins: { entries: { openai: { config: { personality: "off" } } } } },
      modelProfile,
    });
    expect(plan.prompt.formatModelProfileInstructions?.("Caller")).toContain(
      "Warm, collaborative, quietly supportive teammate.",
    );
  });

  it.each(["gpt-5.4", "another-model"])(
    "keeps provider prompt contributions live once for %s",
    (modelId) => {
      const overlay = vi.fn(() => ({ stablePrefix: "Provider overlay." }));
      const contribution = vi.fn(() => ({ dynamicSuffix: "Provider turn guidance." }));
      const plan = buildPlan({
        modelId,
        providerRuntimeHandle: preparedHandle(
          {
            id: "openai",
            label: "OpenAI",
            auth: [],
            resolvePromptOverlay: overlay,
            resolveSystemPromptContribution: contribution,
          },
          { modelId },
        ),
      });
      const result = plan.prompt.resolveSystemPromptContribution({
        provider: "openai",
        modelId,
        promptMode: "full",
      });
      expect(result?.stablePrefix).toContain("Provider overlay.");
      expect(result?.dynamicSuffix).toBe("Provider turn guidance.");
      expect(result?.stablePrefix?.includes("<persona_latch>")).toBe(modelId === "gpt-5.4");
      expect(overlay).toHaveBeenCalledOnce();
      expect(contribution).toHaveBeenCalledOnce();
    },
  );

  it("refreshes friendly-off-friendly projections without changing a retained profile or prior outputs", () => {
    const overlay = vi.fn((_context: ProviderResolvePromptOverlayContext) => ({
      sectionOverrides: { execution_bias: "Provider-owned execution policy." },
    }));
    const contribution = vi.fn((_context: ProviderSystemPromptContributionContext) => ({
      dynamicSuffix: "Provider turn guidance.",
    }));
    const plan = buildPlan({
      providerRuntimeHandle: preparedHandle({
        id: "openai",
        label: "OpenAI",
        auth: [],
        resolvePromptOverlay: overlay,
        resolveSystemPromptContribution: contribution,
      }),
    });
    const profile = plan.modelProfile;
    const original = structuredClone(profile);
    expect(profile?.resolved.profileId).toBe("openclaw/openai-gpt-5");
    expect(Object.isFrozen(profile)).toBe(true);
    expect(Object.isFrozen(profile?.resolved.common?.behavior?.chat?.prompt)).toBe(true);
    const personalities = ["friendly", "off", "friendly"];
    const outputs = personalities.map((personality) =>
      plan.prompt.resolveSystemPromptContribution({
        provider: "openai",
        modelId: "gpt-5.4",
        promptMode: "full",
        config: { plugins: { entries: { openai: { config: { personality } } } } },
      }),
    );
    for (const [index, personality] of personalities.entries()) {
      const style =
        personality === "off" ? {} : { interaction_style: GPT5_FRIENDLY_CHAT_PROMPT_OVERLAY };
      expect(overlay.mock.calls[index]?.[0].baseOverlay).toEqual({
        stablePrefix: GPT5_BEHAVIOR_CONTRACT,
        sectionOverrides: style,
      });
      expect(outputs[index]).toEqual({
        stablePrefix: GPT5_BEHAVIOR_CONTRACT,
        dynamicSuffix: "Provider turn guidance.",
        sectionOverrides: { ...style, execution_bias: "Provider-owned execution policy." },
      });
      expect(contribution.mock.calls[index]?.[0].profilePromptOrigins).toEqual({
        instructions: "openclaw/gpt-5",
        sectionReplacements: { interaction_style: "openclaw/gpt-5" },
      });
    }
    expect(outputs[2]).not.toBe(outputs[0]);
    expect(overlay.mock.calls[2]?.[0].baseOverlay).not.toBe(overlay.mock.calls[0]?.[0].baseOverlay);
    expect(overlay).toHaveBeenCalledTimes(3);
    expect(contribution).toHaveBeenCalledTimes(3);
    expect(plan.modelProfile).toBe(profile);
    expect(profile).toEqual(original);
  });

  it("defers default transport extra params until they are read", () => {
    const prepareProviderExtraParamsMock = vi.fn(() => undefined);
    const providerRuntimeHandle = preparedHandle({
      id: "openai",
      label: "OpenAI",
      auth: [],
      prepareExtraParams: prepareProviderExtraParamsMock,
    });
    const plan = buildPlan({
      providerRuntimeHandle,
      preparedAuthPlan: {
        providerForAuth: "openai",
        authProfileProviderForAuth: "openai",
        selectedAuthMode: "oauth",
        selectedAuthFlow: "test-subscription",
      },
    });

    expect(prepareProviderExtraParamsMock).not.toHaveBeenCalled();
    expect(plan.transport.extraParams).toMatchObject({
      parallel_tool_calls: true,
      text_verbosity: "low",
    });
    expect(prepareProviderExtraParamsMock).toHaveBeenCalledTimes(1);
    expect(prepareProviderExtraParamsMock).toHaveBeenCalledWith(
      expect.objectContaining({ auth: { mode: "oauth", authFlow: "test-subscription" } }),
    );
    void plan.transport.extraParams;
    expect(prepareProviderExtraParamsMock).toHaveBeenCalledTimes(1);
  });

  it("keeps prepared extra params within their provider generation and attempt", () => {
    const config = { agents: { defaults: { params: { temperature: 0.1 } } } };
    const buildOwnedPlan = (owner: string) => {
      const providerRuntimeHandle = preparedHandle(
        {
          id: "fixture-provider",
          label: "Fixture",
          auth: [],
          prepareExtraParams: ({ extraParams }) => ({ ...extraParams, owner }),
        },
        { provider: "fixture-provider", modelId: "fixture-model", workspaceDir: undefined },
      );
      return buildAgentRuntimePlan({
        config,
        provider: "fixture-provider",
        modelId: "fixture-model",
        providerRuntimeHandle,
      });
    };
    const first = buildOwnedPlan("first");
    expect(first.transport.extraParams).toEqual({ temperature: 0.1, owner: "first" });
    const replacement = buildOwnedPlan("replacement");
    expect(replacement.transport.extraParams).toEqual({ temperature: 0.1, owner: "replacement" });
    config.agents.defaults.params.temperature = 0.7;
    const updated = buildOwnedPlan("updated");
    expect(updated.transport.extraParams).toEqual({ temperature: 0.7, owner: "updated" });
    expect(first.transport.extraParams).toEqual({ temperature: 0.1, owner: "first" });
  });

  it.each(["openclaw", "codex"])(
    "resolves Access defaults for existing sessions in %s",
    (runtime) => {
      const config = (accessPrograms?: Record<string, unknown>) => ({
        agents: { defaults: { params: accessPrograms === undefined ? {} : { accessPrograms } } },
      });
      const build = (
        accessPrograms?: Record<string, unknown>,
        cyberAccessPrograms?: Parameters<typeof buildAgentRuntimePlan>[0]["cyberAccessPrograms"],
      ) =>
        buildPlan({
          config: config(accessPrograms),
          cyberAccessPrograms,
          harnessId: runtime,
          harnessRuntime: runtime,
          model: apiModel,
          modelRoute: {
            provider: "openai",
            modelId: "gpt-5.4",
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            authRequirement: "api-key",
            requestTransportOverrides: "none",
          },
        });
      expect(build().transport.resolveExtraParams().accessPrograms).toEqual({ cyber: "standard" });
      expect(build(undefined, ["daybreak_red"]).transport.extraParams.accessPrograms).toEqual({
        cyber: "standard",
      });
      expect(
        build(undefined, ["standard", "daybreak_blue"]).transport.extraParams.accessPrograms,
      ).toEqual({ cyber: "standard" });
      expect(
        build({ cyber: "standard" }, ["daybreak_red"]).transport.extraParams.accessPrograms,
      ).toEqual({ cyber: "standard" });
      expect(
        build({ cyber: "daybreak_blue" }, ["standard", "daybreak_red"]).transport.extraParams
          .accessPrograms,
      ).toEqual({ cyber: "standard" });
      expect(
        build({ cyber: "daybreak_red" }, ["standard", "daybreak_blue"]).transport.extraParams
          .accessPrograms,
      ).toEqual({ cyber: "daybreak_blue" });
      const configured = build({ cyber: "daybreak_blue" });
      expect(configured.transport.resolveExtraParams().accessPrograms).toEqual({
        cyber: "daybreak_blue",
      });
      expect(
        configured.transport.resolveExtraParams({
          extraParamsOverride: { accessPrograms: { cyber: "daybreak_red" } },
        }).accessPrograms,
      ).toEqual({ cyber: "daybreak_red" });
      expect(build({}).transport.resolveExtraParams().accessPrograms).toEqual({});
      expect(
        readAccessProgramFallback(
          build({ cyber: "daybreak_blue" }, ["standard"]).transport.extraParams,
        ),
      ).toEqual({ previous: "daybreak_blue", program: "standard" });
      expect(
        readAccessProgramFallback(build({ cyber: "daybreak_blue" }).transport.extraParams),
      ).toBeUndefined();
      expect(
        readAccessProgramFallback(build(undefined, ["daybreak_red"]).transport.extraParams),
      ).toBeUndefined();
    },
  );

  it("records auth and observability and resolves transport and prompt policy", () => {
    const plan = buildPlan({
      harnessId: "codex",
      harnessRuntime: "codex",
      authProfileProvider: "openai",
      sessionAuthProfileId: "openai:work",
      model: apiModel,
    });

    expect(plan).toMatchObject({
      auth: {
        providerForAuth: "openai",
        authProfileProviderForAuth: "openai",
        harnessAuthProvider: "openai",
        forwardedAuthProfileId: "openai:work",
      },
      observability: { resolvedRef: "openai/gpt-5.4", harnessId: "codex" },
    });
    expect(
      plan.transport.resolveExtraParams({
        extraParamsOverride: { parallel_tool_calls: false },
        resolvedTransport: "websocket",
      }),
    ).toMatchObject({
      parallel_tool_calls: false,
      text_verbosity: "low",
    });
    expect(
      plan.prompt.resolveSystemPromptContribution({
        provider: "openai",
        modelId: "gpt-5.4",
        promptMode: "full",
      })?.stablePrefix,
    ).toContain("<persona_latch>");
  });

  it("applies prepared provider tool-schema normalization through the plan", () => {
    const plan = buildPlan({ model: apiModel });
    const normalized = plan.tools.normalize([createParameterFreeTool()] as never);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]?.name).toBe("ping");
    expect(normalized[0]?.parameters).toStrictEqual({});

    const prepared = buildPlan({
      model: apiModel,
      providerRuntimeHandle: preparedHandle({
        id: "openai",
        label: "OpenAI",
        auth: [],
        normalizeToolSchemas: ({ tools }) =>
          tools.map((tool) => ({ ...tool, parameters: normalizedParameterFreeSchema() })),
      }),
    });
    expect(
      prepared.tools.normalize([createParameterFreeTool()] as never)[0]?.parameters,
    ).toStrictEqual(normalizedParameterFreeSchema());
  });

  it("reuses the provider handle prepared before plan construction", () => {
    vi.mocked(resolveProviderFollowupFallbackRoute).mockClear();

    const suppliedHandle = preparedHandle(undefined, {
      config: { plugins: { allow: ["openai"] } },
      env: process.env,
    });

    const plan = buildPlan({ providerRuntimeHandle: suppliedHandle });

    expect(plan.providerRuntimeHandle).toBe(suppliedHandle);

    plan.delivery.resolveFollowupRoute({
      payload: { text: "hello" },
      originRoutable: false,
      dispatcherAvailable: true,
    });

    expect(vi.mocked(resolveProviderFollowupFallbackRoute).mock.lastCall?.[0].runtimeHandle).toBe(
      suppliedHandle,
    );
  });

  it("threads prepared tool metadata without discovery", () => {
    const metadataSnapshot = { plugins: [] };
    vi.mocked(resolveProviderRuntimePluginHandle).mockClear();
    resolveProviderIdForAuth.mockClear();
    const plan = buildAgentRuntimePlan({
      provider: "openai",
      modelId: "gpt-5.4",
      metadataSnapshot,
    });

    expect(plan.tools.preparedPlanning?.metadataSnapshot).toBe(metadataSnapshot);
    expect(resolveProviderRuntimePluginHandle).toHaveBeenCalledWith(
      expect.objectContaining({ pluginMetadataSnapshot: metadataSnapshot }),
    );
    expect(resolveProviderIdForAuth).toHaveBeenCalledWith(
      "openai",
      expect.objectContaining({ metadataSnapshot }),
    );
  });
});
