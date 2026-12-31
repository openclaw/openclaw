import assert from "node:assert/strict";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  createAssistantMessageEventStream,
  streamSimple,
  type Context,
  type Model,
} from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  capturePluginRegistration,
  registerSingleProviderPlugin,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { buildOpenAICompletionsParams } from "openclaw/plugin-sdk/provider-transport-runtime";
import { makeAgentAssistantMessage } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { buildZaiCatalogModels, ZAI_CODING_GLOBAL_BASE_URL } from "./model-definitions.js";
import { ZAI_GLM_52_DEFAULT_THINKING_LEVELS } from "./model-profiles/glm-5-2.generated.js";
import { ZAI_GLM_53_DEFAULT_THINKING_LEVELS } from "./model-profiles/glm-5-3.generated.js";
import { ZAI_GLM_BINARY_DEFAULT_THINKING_LEVELS } from "./model-profiles/glm-binary.generated.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import setupPlugin from "./setup-api.js";

const ZAI_CLAUDE_AGENT_SDK_BACKEND_ID = "zai-claude-agent-sdk";
const ZAI_ANTHROPIC_BASE_URL = "https://api.z.ai/api/anthropic";

function expectFields(model: unknown, fields: Record<string, unknown>) {
  expect(model).toEqual(expect.objectContaining(fields));
}

const modelFields = {
  provider: "zai",
  api: "openai-completions",
  baseUrl: "https://api.z.ai/api/paas/v4",
  reasoning: true,
  input: ["text"],
} as const;
const createGlm47Template = (): Model<"openai-completions"> => ({
  ...modelFields,
  id: "glm-4.7",
  name: "GLM-4.7",
  input: ["text"],
  cost: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  contextWindow: 204800,
  maxTokens: 131072,
});

async function resolveModel(
  modelId: string,
  baseUrl?: string,
  template: Model<"openai-completions"> | null = createGlm47Template(),
) {
  const provider = await registerSingleProviderPlugin(plugin);
  return provider.resolveDynamicModel?.({
    provider: "zai",
    modelId,
    modelRegistry: {
      find: (_provider: string, id: string) => (id === "glm-4.7" ? template : null),
    },
    providerConfig: { baseUrl },
  } as never);
}

async function createStreamCapture(
  params: Pick<ProviderWrapStreamFnContext, "extraParams" | "thinkingLevel"> & {
    modelId?: string;
    model?: Model<"openai-completions">;
  },
  direct = false,
) {
  const provider = await registerSingleProviderPlugin(plugin);
  const { model: fixtureModel, modelId = fixtureModel?.id ?? "glm-5.1", ...wrapParams } = params;
  let payload: Record<string, unknown> = {};
  const streamFn: StreamFn = (model, streamContext, options) => {
    payload = buildOpenAICompletionsParams(model, streamContext, options);
    options?.onPayload?.(payload, model);
    return createAssistantMessageEventStream();
  };
  const wrap = direct ? provider.wrapSimpleCompletionStreamFn : provider.wrapStreamFn;
  const wrapped = wrap?.({
    provider: "zai",
    modelId,
    extraParams: {},
    ...wrapParams,
    streamFn,
  });
  if (!wrapped) {
    throw new Error("Expected Z.AI stream wrapper");
  }
  return (context: Context = { messages: [] }, options: Parameters<StreamFn>[2] = {}) => {
    payload = {};
    void wrapped(fixtureModel ?? { ...createGlm47Template(), id: modelId }, context, options);
    return payload;
  };
}

describe("zai provider plugin", () => {
  it("declares lazy activation ownership for its Agent SDK backend", () => {
    expect(manifest.activation.onAgentHarnesses).toEqual([ZAI_CLAUDE_AGENT_SDK_BACKEND_ID]);
  });

  it.each([
    ["runtime", plugin],
    ["setup", setupPlugin],
  ] as const)(
    "%s registers an Agent SDK backend with provider-scoped authentication",
    (_entry, entry) => {
      const captured = capturePluginRegistration({ register: entry.register });
      expect(captured.cliBackends.map((candidate) => candidate.id)).toContain(
        ZAI_CLAUDE_AGENT_SDK_BACKEND_ID,
      );

      const registration = captured.cliBackends.find(
        (candidate) => candidate.id === ZAI_CLAUDE_AGENT_SDK_BACKEND_ID,
      );
      if (!registration?.loadRuntime) {
        throw new Error("Z.AI entry did not register its Agent SDK backend.");
      }

      expect(registration.config.command).toBe("");
      const backend = registration.loadRuntime();
      expect(backend).toMatchObject({
        id: ZAI_CLAUDE_AGENT_SDK_BACKEND_ID,
        modelProvider: "zai",
        bundleMcp: true,
        bundleMcpMode: "claude-config-file",
        nativeToolMode: "selectable",
        ownsNativeCompaction: true,
        subscriptionAuthDispatch: false,
        config: {
          command: "claude",
          jsonlDialect: "claude-stream-json",
          liveSession: "claude-stdio",
          clearEnv: expect.arrayContaining([
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_AUTH_TOKEN",
            "ZAI_API_KEY",
            "Z_AI_API_KEY",
          ]),
        },
      });
      const prepared = registration.prepareExecution?.({
        provider: "zai",
        modelId: "glm-4.7",
        workspaceDir: "/tmp/openclaw-zai-agent-sdk",
        executionMode: "agent",
        authCredential: { type: "api_key", key: "zai-test-key" },
      } as never);
      expect(prepared).toBeDefined();
      return Promise.resolve(prepared).then((execution) => {
        // The credential descriptor is provider-private and intentionally absent
        // from the public prepared-execution contract.
        const privateExecution = execution as
          | (NonNullable<typeof execution> & {
              secretInput?: { createData: () => Buffer };
            })
          | undefined;
        expect(execution).toMatchObject({
          env: {
            ANTHROPIC_BASE_URL: ZAI_ANTHROPIC_BASE_URL,
          },
          secretInput: {
            envName: "ANTHROPIC_AUTH_TOKEN",
          },
        });
        expect(privateExecution?.secretInput?.createData().toString("utf8")).toBe("zai-test-key");
        expect(execution?.executeV2).toBeTypeOf("function");
        return execution?.cleanup?.();
      });
    },
  );

  it("uses catalog metadata over the template and honors a custom endpoint", async () => {
    const baseUrl = "https://proxy.example.test/zai";
    expectFields(await resolveModel("glm-5.3-flash", baseUrl), {
      ...modelFields,
      id: "glm-5.3-flash",
      baseUrl,
      input: ["text", "image"],
      contextWindow: 1_048_576,
      maxTokens: 131_072,
      cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
    });
  });

  it("falls back to manifest baseUrl when both providerConfig and template model are unavailable", async () => {
    expectFields(await resolveModel("glm-5.3", undefined, null), {
      ...modelFields,
      id: "glm-5.3",
    });
  });

  it("still synthesizes unknown GLM-5 variants from the GLM-4.7 template", async () => {
    expectFields(await resolveModel("glm-5.5-preview"), {
      ...modelFields,
      id: "glm-5.5-preview",
    });
  });

  it.each([true, false])(
    "retains the configured GLM 5.2 off control after a payload edit (direct %s)",
    async (direct) => {
      const model = {
        ...createGlm47Template(),
        id: "glm-5.2",
        baseUrl: "https://proxy.example.test/v1",
      };
      for (const [compat, expected] of [
        [
          {
            supportsReasoningEffort: true,
            supportedReasoningEfforts: ["none", "high"],
            reasoningEffortMap: { off: "none" },
          },
          { reasoning_effort: "none" },
        ],
        [
          {
            supportsReasoningEffort: true,
            supportedReasoningEfforts: ["low", "high"],
            reasoningEffortMap: { off: "low" },
          },
          { reasoning_effort: "low" },
        ],
        [
          {
            supportsReasoningEffort: true,
            supportedReasoningEfforts: ["high"],
            reasoningEffortMap: { off: "none" },
          },
          {},
        ],
        [{ thinkingFormat: "qwen" }, { enable_thinking: false }],
      ] satisfies [NonNullable<Model<"openai-completions">["compat"]>, Record<string, unknown>][]) {
        const capture = await createStreamCapture(
          { model: { ...model, compat }, thinkingLevel: "off" },
          direct,
        );
        const sent = capture(undefined, {
          reasoning: "off",
          onPayload: (body) => {
            expect(body).toMatchObject({ ...expected, thinking: { type: "disabled" } });
            Object.assign(body as object, { enable_thinking: true, reasoning_effort: "high" });
          },
        });
        expect(sent).toMatchObject({ ...expected, thinking: { type: "disabled" } });
        if (!("reasoning_effort" in expected)) {
          expect(sent).not.toHaveProperty("reasoning_effort");
        }
        if (!("enable_thinking" in expected)) {
          expect(sent).not.toHaveProperty("enable_thinking");
        }
        const replacement = { reasoning_effort: "high", enable_thinking: true };
        capture(undefined, { reasoning: "off", onPayload: () => replacement });
        expect(replacement).toMatchObject({ ...expected, thinking: { type: "disabled" } });
        if (!("reasoning_effort" in expected)) {
          expect(replacement).not.toHaveProperty("reasoning_effort");
        }
      }
    },
  );

  it.each([true, false])(
    "omits an enabled fallback for a disabled GLM alias (direct %s)",
    async (direct) => {
      const model: Model<"openai-completions"> = {
        ...createGlm47Template(),
        id: "glm-5.2",
        baseUrl: "https://proxy.example.test/v1",
        compat: {
          supportsReasoningEffort: true,
          supportedReasoningEfforts: ["high"],
          reasoningEffortMap: { high: " oFF " },
        },
      };
      const capture = await createStreamCapture({ model, thinkingLevel: "high" }, direct);
      const replacement = { reasoning_effort: "high" };
      const sent = capture(undefined, { reasoning: "high", onPayload: () => replacement });
      for (const body of [sent, replacement]) {
        expect(body).toHaveProperty("thinking.type", "disabled");
        expect(body).not.toHaveProperty("reasoning_effort");
      }
    },
  );

  it.each([false, true])("preserves a binary-only GLM proxy switch (direct %s)", async (direct) => {
    for (const thinkingFormat of ["qwen", "qwen-chat-template"] as const) {
      for (const id of ["glm-5.2", "glm-5.3"]) {
        const model = {
          ...createGlm47Template(),
          id,
          baseUrl: "https://proxy.example.test/v1",
          compat: { thinkingFormat, supportsReasoningEffort: false },
        };
        for (const thinkingLevel of ["off", "high"] as const) {
          for (const configured of [undefined, false, true]) {
            const control = { enable_thinking: configured };
            const body =
              configured === undefined
                ? {}
                : thinkingFormat === "qwen"
                  ? control
                  : { chat_template_kwargs: Object.freeze(control) };
            const capture = await createStreamCapture(
              {
                model,
                thinkingLevel,
                extraParams: { extra_body: body },
              },
              direct,
            );
            const sent = capture(undefined, {
              reasoning: thinkingLevel,
              onPayload: (payload) => {
                Object.assign(payload as object, body);
              },
            });
            const enabled = configured ?? (id === "glm-5.3" || thinkingLevel !== "off");
            const field =
              thinkingFormat === "qwen"
                ? "enable_thinking"
                : "chat_template_kwargs.enable_thinking";
            expect(sent).toHaveProperty(field, enabled);
            expect(sent).toHaveProperty("thinking.type", enabled ? "enabled" : "disabled");
            expect(sent).not.toHaveProperty("reasoning_effort");
            expect(sent).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
          }
        }
      }
    }
  });

  it.each([false, true])(
    "validates effort inside the configured GLM template (direct %s)",
    async (direct) => {
      for (const supportedReasoningEfforts of [["low"], []]) {
        const template = Object.freeze({ reasoning_effort: "low", preserve_thinking: true });
        const capture = await createStreamCapture(
          {
            model: {
              ...createGlm47Template(),
              id: "glm-5.2",
              compat: { thinkingFormat: "qwen-chat-template", supportedReasoningEfforts },
            },
            thinkingLevel: "high",
            extraParams: { chat_template_kwargs: template },
          },
          direct,
        );
        const sent = capture(undefined, {
          reasoning: "high",
          onPayload: (payload) => {
            Object.assign(payload as object, { chat_template_kwargs: template });
          },
        });
        expect(sent).not.toHaveProperty("reasoning_effort");
        expect(sent.chat_template_kwargs).toEqual({
          enable_thinking: true,
          preserve_thinking: true,
          ...(supportedReasoningEfforts.length ? { reasoning_effort: "low" } : {}),
        });
      }
    },
  );

  it.each([false, true])(
    "retains an already encoded low inside the GLM template (direct %s)",
    async (direct) => {
      const capture = await createStreamCapture(
        {
          model: {
            ...createGlm47Template(),
            id: "glm-5.2",
            compat: { thinkingFormat: "qwen-chat-template", supportedReasoningEfforts: ["low"] },
          },
          thinkingLevel: "low",
        },
        direct,
      );
      const sent = capture(undefined, { reasoning: "low" });
      expect(sent).not.toHaveProperty("reasoning_effort");
      expect(sent).toHaveProperty("chat_template_kwargs.reasoning_effort", "low");
    },
  );

  it.each([
    ["qwen", { enable_thinking: false }, "enable_thinking"],
    [
      "qwen-chat-template",
      { chat_template_kwargs: { enable_thinking: false } },
      "chat_template_kwargs.enable_thinking",
    ],
    ["together", { reasoning: { enabled: false } }, "reasoning.enabled"],
    ["openrouter", { reasoning: { enabled: false } }, "reasoning.enabled"],
  ] as const)(
    "keeps a per-request %s switch off only on optional GLM routes",
    async (thinkingFormat, patch, field) => {
      for (const direct of [false, true]) {
        for (const id of ["glm-5.2", "glm-5.3"]) {
          const send = await createStreamCapture(
            {
              model: {
                ...createGlm47Template(),
                id,
                compat: { thinkingFormat, supportedReasoningEfforts: [] },
              },
              thinkingLevel: "high",
            },
            direct,
          );
          const result = send(undefined, {
            reasoning: "high",
            onPayload: (payload) => {
              assert(payload && typeof payload === "object");
              Reflect.deleteProperty(payload, "reasoning_effort");
              Object.assign(payload, patch);
            },
          });
          expect(result).toHaveProperty(field, id === "glm-5.3");
          expect(result).toHaveProperty("thinking.type", id === "glm-5.3" ? "enabled" : "disabled");
          expect(result).not.toHaveProperty("reasoning_effort");
        }
      }
    },
  );

  it.each([
    ["glm-5.2", "none", "low"],
    ["glm-5.2", "off", "low"],
    ["glm-5.3", "none", "custom-tier"],
    ["glm-5.3", "off", "custom-tier"],
  ] as const)("keeps the %s switch consistent after a %s edit", async (id, effort, other) => {
    for (const direct of [false, true]) {
      const send = await createStreamCapture(
        {
          model: {
            ...createGlm47Template(),
            id,
            compat: { supportedReasoningEfforts: [effort, other] },
          },
          thinkingLevel: "high",
        },
        direct,
      );
      const result = send(undefined, {
        reasoning: "high",
        onPayload: (payload) => {
          assert(payload && typeof payload === "object");
          Object.assign(payload, { reasoning_effort: effort });
        },
      });
      if (id === "glm-5.3") {
        expect(result).toHaveProperty("thinking.type", "enabled");
        expect(result).not.toHaveProperty("reasoning_effort");
      } else {
        expect(result).toMatchObject({ reasoning_effort: effort, thinking: { type: "disabled" } });
      }
    }
  });

  it.each([
    ["glm-5.2", null, false],
    ["glm-5.3", null, false],
    ["glm-5.2", "custom-tier", false],
    ["glm-5.3", "custom-tier", false],
    ["glm-5.3", "custom-tier", true],
  ] as const)(
    "honors the %s switch policy with effort %j and disabled alias %s",
    async (id, effort, alias) => {
      const scalar = { reasoning_effort: effort };
      for (const direct of [false, true]) {
        const send = await createStreamCapture(
          {
            model: {
              ...createGlm47Template(),
              id,
              compat: {
                thinkingFormat: "qwen",
                ...(alias && { reasoningEffortMap: { high: "none" } }),
                ...(effort
                  ? { supportedReasoningEfforts: [effort] }
                  : { supportsReasoningEffort: false }),
              },
            },
            thinkingLevel: "high",
            extraParams: effort ? {} : { extra_body: scalar },
          },
          direct,
        );
        const result = send(undefined, {
          reasoning: "high",
          onPayload: (payload) => {
            assert(payload && typeof payload === "object");
            Object.assign(payload, scalar, alias ? {} : { enable_thinking: false });
          },
        });
        const mandatory = id === "glm-5.3";
        expect(result).toMatchObject({
          ...scalar,
          enable_thinking: mandatory,
          thinking: { type: mandatory ? "enabled" : "disabled" },
        });
      }
    },
  );

  it("restores a configured disabled GLM switch after an in-place edit to an admitted turn", async () => {
    const capture = await createStreamCapture({
      model: {
        ...createGlm47Template(),
        id: "glm-5.2",
        compat: { thinkingFormat: "qwen-chat-template", supportedReasoningEfforts: ["high"] },
      },
      thinkingLevel: "high",
      extraParams: { chat_template_kwargs: { enable_thinking: false } },
    });
    const sent = capture(undefined, {
      reasoning: "high",
      onPayload: (payload) => {
        Object.assign(payload as object, { chat_template_kwargs: { enable_thinking: true } });
      },
    });
    expect(sent).toHaveProperty("chat_template_kwargs.enable_thinking", false);
    expect(sent).not.toHaveProperty("reasoning_effort");
  });

  it.each([false, true])(
    "keeps an undeclared proxy's switch and admitted in-place edit (direct %s)",
    async (direct) => {
      const model = {
        ...createGlm47Template(),
        id: "glm-5.2",
        compat: { supportedReasoningEfforts: ["low", "high"] },
      };
      const disabled = await createStreamCapture(
        {
          model,
          thinkingLevel: "off",
          extraParams: { extra_body: { enable_thinking: false } },
        },
        direct,
      );
      expect(
        disabled(undefined, {
          reasoning: "off",
          onPayload: (payload) => {
            Object.assign(payload as object, { enable_thinking: false });
          },
        }),
      ).toHaveProperty("enable_thinking", false);
      for (const enabled of [undefined, true]) {
        const extraParams = enabled ? { extra_body: { enable_thinking: enabled } } : undefined;
        const capture = await createStreamCapture(
          { model, thinkingLevel: "high", extraParams },
          direct,
        );
        for (const effort of ["low", "max"]) {
          const sent = capture(undefined, {
            reasoning: "high",
            onPayload: (payload) => {
              Object.assign(payload as object, {
                reasoning_effort: effort,
                enable_thinking: false,
              });
            },
          });
          expect(sent.reasoning_effort).toBe(effort === "low" ? "low" : "high");
          if (enabled) {
            expect(sent.enable_thinking).toBe(true);
          }
        }
      }
    },
  );

  it("keeps older GLM models' thinking binary", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    expect(
      provider.resolveThinkingProfile?.({
        provider: "zai",
        modelId: "glm-5.1",
        reasoning: true,
      } as never),
    ).toEqual({
      levels: [
        { id: "off", label: "off" },
        { id: "low", label: "on" },
      ],
      defaultLevel: "off",
    });
  });

  it("disables the active GLM chat template even after a clamped alias and payload replacement", async () => {
    const model: Model<"openai-completions"> = {
      ...createGlm47Template(),
      id: "glm-5.2",
      baseUrl: "https://proxy.example.test/v1",
      compat: {
        thinkingFormat: "qwen-chat-template",
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["high"],
        reasoningEffortMap: { max: "none" },
      },
    };
    const capture = await createStreamCapture({ model, thinkingLevel: "max" });
    const replacement = {
      chat_template_kwargs: {
        enable_thinking: true,
        reasoning_effort: "high",
        preserve_thinking: false,
      },
    };
    const sent = capture(undefined, { reasoning: "high", onPayload: () => replacement });
    for (const body of [sent, replacement]) {
      expect(body).toHaveProperty("thinking.type", "disabled");
      expect(body).toHaveProperty("chat_template_kwargs.enable_thinking", false);
      expect(body).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
    }
    expect(replacement.chat_template_kwargs.preserve_thinking).toBe(false);
  });

  it("uses a changed binary default only for an omitted direct choice on its exact IDs", async () => {
    const levels = ZAI_GLM_BINARY_DEFAULT_THINKING_LEVELS;
    const fallback = vi
      .spyOn(levels, "get")
      .mockImplementation((id) => (levels.has(id) ? "low" : undefined));
    try {
      const provider = await registerSingleProviderPlugin(plugin);
      for (const modelId of ["glm-5-turbo", "glm-5v-turbo", "glm-5.1"]) {
        const model = { ...createGlm47Template(), id: modelId };
        const wrap = provider.wrapSimpleCompletionStreamFn?.({
          provider: "zai",
          modelId,
          model,
          streamFn: streamSimple,
        });
        assert(wrap);
        const captured = new Error("captured binary request");
        const onPayload = vi.fn(() => {
          throw captured;
        });
        const stream = await wrap(
          model,
          { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
          { apiKey: "fixture", onPayload },
        );
        expect((await stream.result()).errorMessage).toContain(captured.message);
        expect(onPayload).toHaveBeenCalledWith(
          expect.objectContaining({ thinking: { type: "enabled", clear_thinking: false } }),
          model,
        );
        expect(onPayload).not.toHaveBeenCalledWith(
          expect.objectContaining({ reasoning_effort: expect.anything() }),
          model,
        );
        const direct = await createStreamCapture({ modelId }, true);
        expect(direct(undefined, { reasoning: "off" }).thinking).toEqual({ type: "disabled" });
        const managed = await createStreamCapture({ modelId, thinkingLevel: "off" });
        expect(managed().thinking).toEqual({ type: "disabled" });
      }
      const sibling = await createStreamCapture({ modelId: "glm-4.7" }, true);
      expect(sibling().thinking).toEqual({ type: "disabled" });
    } finally {
      fallback.mockRestore();
    }
  });

  it("keeps the GLM-5.2 direct default separate from requests and family variants", async () => {
    const levels = ZAI_GLM_52_DEFAULT_THINKING_LEVELS;
    const fallback = vi
      .spyOn(levels, "get")
      .mockImplementation((id) => (levels.has(id) ? "max" : undefined));
    try {
      const modelId = "glm-5.2";
      const direct = await createStreamCapture({ modelId }, true);
      expect(direct().reasoning_effort).toBe("max");
      expect(direct(undefined, { reasoning: "low" }).reasoning_effort).toBe("high");
      expect(direct(undefined, { reasoning: "off" }).thinking).toEqual({ type: "disabled" });
      const managed = await createStreamCapture({ modelId });
      expect(managed()).not.toHaveProperty("reasoning_effort");
      for (const sibling of ["glm-5.2-flash", "glm-5.2-preview", "glm-5.1"]) {
        const capture = await createStreamCapture({ modelId: sibling }, true);
        expect(capture().thinking).toEqual({ type: "disabled" });
      }
    } finally {
      fallback.mockRestore();
    }
  });

  it("uses a changed GLM-5.3 profile for direct omission only on its exact IDs", async () => {
    const levels = ZAI_GLM_53_DEFAULT_THINKING_LEVELS;
    const fallback = vi
      .spyOn(levels, "get")
      .mockImplementation((id) => (levels.has(id) ? "low" : undefined));
    try {
      for (const modelId of [
        "glm-5.3",
        "glm-5.3-flash",
        "glm-5.3-flashx",
        "glm-5.3-flashx-legal",
      ]) {
        const direct = await createStreamCapture({ modelId }, true);
        expect(direct().reasoning_effort).toBe("low");
        expect(direct(undefined, { reasoning: "high" }).reasoning_effort).toBe("high");
        const managed = await createStreamCapture({ modelId });
        expect(managed()).not.toHaveProperty("reasoning_effort");
      }
      const preview = await createStreamCapture({ modelId: "glm-5.3-flash-preview" }, true);
      expect(preview().reasoning_effort).toBe("max");
    } finally {
      fallback.mockRestore();
    }
  });

  it("applies Z.AI effort policy to each direct completion request", async () => {
    for (const modelId of [
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-flashx",
      "glm-5.3-flashx-legal",
      "glm-5.2",
      "glm-5.1",
    ]) {
      const capture = await createStreamCapture({ modelId }, true);
      for (const reasoning of [undefined, "off", "low", "high", "max"] as const) {
        const payload = capture(undefined, { reasoning });
        expect(payload.tool_stream).toBe(true);
        if (modelId.startsWith("glm-5.3")) {
          const effort = { off: "low", low: "low", high: "high", max: "max" };
          expect(payload.reasoning_effort).toBe(effort[reasoning ?? "max"]);
          expect(payload).not.toHaveProperty("thinking");
          expect(payload).not.toHaveProperty("enable_thinking");
        } else if (reasoning === undefined || reasoning === "off") {
          expect(payload.thinking).toEqual({ type: "disabled" });
        } else if (modelId === "glm-5.2") {
          expect(payload.reasoning_effort).toBe(reasoning === "max" ? "max" : "high");
          expect(payload).not.toHaveProperty("thinking");
          expect(payload).not.toHaveProperty("enable_thinking");
        }
      }
    }
  });

  it.each(["glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal"])(
    "leaves raw %s omission untouched until a level is selected",
    async (modelId) => {
      const row = buildZaiCatalogModels().find(({ id }) => id === modelId);
      assert(row);
      const model: Model<"openai-completions"> = {
        ...row,
        provider: "zai",
        api: "openai-completions",
        baseUrl: modelFields.baseUrl,
        input: row.input.filter((kind) => kind === "text" || kind === "image"),
      };
      const raw = await createStreamCapture({ model });
      const baseline = raw();
      expect(baseline.tool_stream).toBe(true);
      expect(baseline).not.toHaveProperty("reasoning_effort");
      for (const thinkingLevel of ["low", "high", "max"] as const) {
        const send = await createStreamCapture({ model, thinkingLevel });
        expect(send()).toMatchObject({ reasoning_effort: thinkingLevel, tool_stream: true });
      }
    },
  );

  it.each(["glm-5.3", "glm-5.3-flash", "glm-5.2"])(
    "enforces the selected %s effort restrictions after payload edits",
    async (id) => {
      const base = { ...createGlm47Template(), id };
      const raise: NonNullable<Parameters<StreamFn>[2]>["onPayload"] = (body) => {
        Object.assign(body as object, { reasoning_effort: "max" });
      };
      for (const direct of [false, true]) {
        const limited = await createStreamCapture(
          {
            model: { ...base, thinkingLevelMap: { max: null } },
            thinkingLevel: "max",
          },
          direct,
        );
        expect(limited(undefined, { onPayload: raise })).toMatchObject({
          reasoning_effort: "high",
          tool_stream: true,
        });
        const mapped = await createStreamCapture(
          {
            model: { ...base, compat: { reasoningEffortMap: { max: "high" } } },
            thinkingLevel: "max",
          },
          direct,
        );
        expect(mapped().reasoning_effort).toBe("high");
        const stock = await createStreamCapture({ model: base, thinkingLevel: "max" }, direct);
        expect(
          stock(undefined, {
            onPayload: (body) => {
              Object.assign(body as object, { reasoning_effort: "high" });
            },
          }),
        ).toHaveProperty("reasoning_effort", "high");
        if (id === "glm-5.2") {
          const off = await createStreamCapture({ model: base, thinkingLevel: "off" }, direct);
          expect(off(undefined, { onPayload: raise })).not.toHaveProperty("reasoning_effort");
        }
        const low = await createStreamCapture(
          {
            model: { ...base, compat: { supportedReasoningEfforts: ["low"] } },
            thinkingLevel: "max",
          },
          direct,
        );
        const payload = low(undefined, { onPayload: raise });
        if (id === "glm-5.2") {
          expect(payload).not.toHaveProperty("reasoning_effort");
        } else {
          expect(payload).toHaveProperty("reasoning_effort", "low");
        }
        const binary = await createStreamCapture(
          {
            model: { ...base, compat: { supportsReasoningEffort: false } },
            thinkingLevel: "max",
          },
          direct,
        );
        const switched = binary(undefined, { onPayload: raise });
        expect(switched).not.toHaveProperty("reasoning_effort");
        expect(switched).toHaveProperty("thinking.type", "enabled");
        const alias = await createStreamCapture(
          {
            model: { ...base, compat: { reasoningEffortMap: { high: " oFF " } } },
            thinkingLevel: "high",
          },
          direct,
        );
        const aliased = alias(undefined, { onPayload: raise });
        const toggled = alias(undefined, {
          onPayload: (body) => {
            Object.assign(body as object, {
              thinking: { type: id === "glm-5.2" ? "enabled" : "disabled" },
            });
          },
        });
        for (const result of [aliased, toggled]) {
          if (id === "glm-5.2") {
            expect(result).not.toHaveProperty("reasoning_effort");
            expect(result).toHaveProperty("thinking.type", "disabled");
          } else {
            expect(result).toHaveProperty("reasoning_effort", "low");
            expect(result).not.toHaveProperty("thinking");
          }
        }
      }
    },
  );

  it("keeps GLM-5.4 simple and managed requests aligned at the selected level", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const catalog = await provider.staticCatalog?.run({
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: undefined }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    assert(catalog && "provider" in catalog);
    const row = catalog.provider.models.find(({ id }) => id === "glm-5.4");
    assert(row);
    expect(row).toEqual(buildZaiCatalogModels().find(({ id }) => id === row.id));
    expect(row).toMatchObject({
      input: ["text", "image"],
      compat: {
        thinkingLevels: ["off", "low", "high", "max"],
        supportedReasoningEfforts: ["medium", "high", "max"],
      },
    });
    const defaultLevel = row.compat?.defaultThinkingLevel;
    assert(defaultLevel === "max");
    const model: Model<"openai-completions"> = {
      ...row,
      provider: "zai",
      api: "openai-completions",
      baseUrl: ZAI_CODING_GLOBAL_BASE_URL,
      input: ["text", "image"],
    };
    const simple = await createStreamCapture({ model }, true);
    const unprepared = await createStreamCapture({ model });
    expect(unprepared().reasoning_effort).toBe("high");
    for (const [requested, effort] of [
      [undefined, "max"],
      ["low", "medium"],
      ["off", undefined],
      ["high", "high"],
    ] as const) {
      const level = requested ?? defaultLevel;
      const managed = await createStreamCapture({ model, thinkingLevel: level });
      const payload = managed(undefined, { reasoning: level });
      expect(payload).toStrictEqual(simple(undefined, requested ? { reasoning: requested } : {}));
      expect(payload).toMatchObject({ model: "glm-5.4", tool_stream: true });
      if (effort) {
        expect(payload.reasoning_effort).toBe(effort);
        expect(payload).not.toHaveProperty("thinking");
      } else {
        expect(payload).not.toHaveProperty("reasoning_effort");
        expect(payload.thinking).toEqual({ type: "disabled" });
      }
    }
    expect(simple().reasoning_effort).toBe("max");
    for (const direct of [false, true]) {
      const capture = await createStreamCapture({ model: { ...model, reasoning: false } }, direct);
      const payload = capture(undefined, { reasoning: "max" });
      expect(payload).not.toHaveProperty("reasoning_effort");
      expect(payload).not.toHaveProperty("thinking");
    }
  });

  it("does not infer GLM-5.4 effort from its ID without a catalog row", async () => {
    for (const modelId of ["glm-5.4", "glm-5.4-preview", "glm-5.2"]) {
      const capture = await createStreamCapture({ modelId }, true);
      const payload = capture();
      expect(payload.thinking).toEqual({ type: "disabled" });
      expect(payload).not.toHaveProperty("reasoning_effort");
    }
    const sibling = await createStreamCapture({ modelId: "glm-5.3" }, true);
    expect(sibling().reasoning_effort).toBe("max");
  });

  it("builds GLM-5.4 reasoning payloads from the catalog row", async () => {
    const row = buildZaiCatalogModels().find((model) => model.id === "glm-5.4");
    assert(row, "Expected GLM-5.4 in the Z.AI catalog");
    const capture = await createStreamCapture(
      {
        model: {
          ...row,
          provider: "zai",
          api: "openai-completions",
          baseUrl: ZAI_CODING_GLOBAL_BASE_URL,
          input: row.input.filter((input) => input === "text" || input === "image"),
        },
      },
      true,
    );
    const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
    const levels = [undefined, "off", "low", "minimal", "medium", "high", "xhigh", "max"] as const;
    const payloads = Object.fromEntries(
      levels.map((reasoning) => [reasoning ?? "default", capture(context, { reasoning })]),
    );
    const reasoningFields = Object.fromEntries(
      Object.entries(payloads).map(([level, payload]) => [
        level,
        Object.fromEntries(
          Object.entries(payload).filter(([key]) =>
            ["thinking", "enable_thinking", "reasoning_effort"].includes(key),
          ),
        ),
      ]),
    );
    expect(reasoningFields, JSON.stringify(payloads)).toStrictEqual({
      default: { reasoning_effort: "max" },
      off: { thinking: { type: "disabled" } },
      low: { reasoning_effort: "medium" },
      minimal: { reasoning_effort: "medium" },
      medium: { reasoning_effort: "medium" },
      high: { reasoning_effort: "high" },
      xhigh: { reasoning_effort: "max" },
      max: { reasoning_effort: "max" },
    });
  });

  it.each([
    [undefined, undefined, "max", "enabled"],
    ["high", undefined, "high", "enabled"],
    ["off", undefined, "off", "disabled"],
    ["off", "low", "low", "enabled"],
  ] as const)(
    "sends direct GLM-5.4 thinking (context %s, request %s)",
    async (contextLevel, reasoning, forwarded, type) => {
      const provider = await registerSingleProviderPlugin(plugin);
      const row = buildZaiCatalogModels().find(({ id }) => id === "glm-5.4");
      assert(row);
      const model: Model<"openai-completions"> = {
        ...row,
        provider: "zai",
        api: "openai-completions",
        baseUrl: ZAI_CODING_GLOBAL_BASE_URL,
        input: ["text"],
      };
      const streamFn = vi.fn<StreamFn>(streamSimple);
      const wrap = provider.wrapSimpleCompletionStreamFn?.({
        provider: "zai",
        modelId: model.id,
        model,
        thinkingLevel: contextLevel,
        streamFn,
      });
      assert(wrap);
      const captured = new Error("request payload captured before network I/O");
      const onPayload = vi.fn(() => {
        throw captured;
      });
      const stream = await wrap(
        model,
        { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
        {
          apiKey: "sk-test", // pragma: allowlist secret
          reasoning,
          onPayload,
        },
      );
      expect((await stream.result()).errorMessage).toContain(captured.message);
      expect(streamFn.mock.calls[0]?.[2]?.reasoning).toBe(forwarded);
      expect(onPayload).toHaveBeenCalledWith(
        expect.objectContaining({
          thinking: { type, ...(type === "enabled" ? { clear_thinking: false } : {}) },
        }),
        model,
      );
      expect(onPayload).not.toHaveBeenCalledWith(
        expect.objectContaining({ reasoning_effort: expect.anything() }),
        model,
      );
    },
  );

  it("does not enable preserved thinking by default", async () => {
    const withoutPreserve = (await createStreamCapture({ thinkingLevel: "low" }))();
    expect(withoutPreserve).not.toHaveProperty("thinking");
  });

  it.each(["preserveThinking", "preserve_thinking"])("preserves replay with %s", async (key) => {
    const capture = await createStreamCapture({
      extraParams: { [key]: true },
      thinkingLevel: "low",
    });
    const payload = capture({
      messages: [
        { role: "user", content: "hi", timestamp: 1 },
        makeAgentAssistantMessage({
          api: "openai-completions",
          provider: "zai",
          model: "glm-5.1",
          content: [
            {
              type: "thinking",
              thinking: "prior reasoning",
              thinkingSignature: "reasoning_content",
            },
            { type: "text", text: "visible reply" },
          ],
        }),
        { role: "user", content: "continue", timestamp: 3 },
      ],
    });
    expect(payload.tool_stream).toBe(true);
    expect(payload.thinking).toEqual({ type: "enabled", clear_thinking: false });
    expect((payload.messages as Array<Record<string, unknown>>)[1]).toMatchObject({
      role: "assistant",
      content: "visible reply",
      reasoning_content: "prior reasoning",
    });
  });

  it.each([
    [{ code: "1261", errorMessage: "输入超长" }, true],
    [{ code: "1261", status: 401, errorMessage: "Invalid API key" }, false],
    [{ status: 401, errorMessage: "Invalid API key (prompt too long)" }, false],
    [{ code: "unknown_parameter", errorMessage: "Unknown parameter: prompt too long" }, false],
    [{ code: "12610", errorMessage: "Request rejected" }, false],
  ] as const)(
    "matches only Z.AI 1261 as the new overflow signal: %j",
    async (context, expected) => {
      const provider = await registerSingleProviderPlugin(plugin);
      expect(provider.matchesContextOverflowError?.({ provider: "zai", ...context })).toBe(
        expected,
      );
    },
  );

  it("includes GLM-5.3-FlashX and current pay-as-you-go pricing in the manifest catalog", () => {
    const byId = new Map(buildZaiCatalogModels().map((model) => [model.id, model]));
    expect(byId.get("glm-5.3")?.cost).toEqual({
      input: 1.4,
      output: 4.4,
      cacheRead: 0.26,
      cacheWrite: 0,
    });
    expect(byId.get("glm-5.3-flashx")).toMatchObject({
      name: "GLM-5.3-FlashX",
      input: ["text", "image"],
      contextWindow: 1_048_576,
      maxTokens: 131_072,
      cost: { input: 0.37, output: 1.25, cacheRead: 0.075, cacheWrite: 0 },
    });
    expect(byId.get("glm-5.3-flashx-legal")).toMatchObject({
      name: "GLM-5.3-FlashX-Legal",
      input: ["text", "image"],
      contextWindow: 1_048_576,
      maxTokens: 131_072,
      cost: { input: 0.37, output: 1.25, cacheRead: 0.075, cacheWrite: 0 },
    });
  });

  it("defaults tool_stream extra params but preserves explicit values", async () => {
    const provider = await registerSingleProviderPlugin(plugin);
    const prepare = (extraParams: Record<string, unknown>) =>
      provider.prepareExtraParams?.({
        provider: "zai",
        modelId: "glm-4.7",
        extraParams,
      } as never);
    expect(prepare({})).toEqual({ tool_stream: true });
    expect(prepare({ tool_stream: false })).toEqual({ tool_stream: false });
  });
});
