import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { reasoningTagTextPolicy } from "@openclaw/ai/internal/openai";
import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { findSourceImportBackedges } from "../../test/helpers/source-import-closure.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { hasInternalDiagnosticEventListeners } from "../infra/diagnostic-event-listener-presence.js";
import { flushDiagnosticsTimeline } from "../infra/diagnostics-timeline.js";
import { bindModelCompletionOwner, bindModelLlmRuntime } from "../llm/model-runtime-binding.js";
import {
  getModelTransportContext,
  withModelTransportContext,
} from "../llm/model-transport-context.js";
import { getProviderRateLimitState } from "../llm/provider-rate-limit.js";
import type { Model } from "../llm/types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../plugins/hook-types.js";
import { addTestHook, createMockPluginRegistry } from "../plugins/hooks.test-helpers.js";
import { attachProviderAuthAuthority } from "../plugins/provider-auth-authority.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withEnvAsync } from "../test-utils/env.js";
import { classifyAssistantFailoverReason } from "./embedded-agent-helpers/assistant-message-failures.js";
import {
  formatAssistantErrorText,
  formatUserFacingAssistantErrorText,
} from "./embedded-agent-helpers/error-text.js";
import { MODEL_REQUEST_POLICY_DENIED_TEXT } from "./harness/errors.js";
import {
  completionChunk,
  completionContext,
  completionModel,
  startCompletionServer,
} from "./simple-completion.test-support.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  prepareModel: vi.fn((params: { model: unknown }) => params.model),
}));

vi.mock("../llm/stream.js", () => ({ completeSimple: mocks.complete }));
// mock-isolation: Provider bootstrap is outside the synthetic execution boundary.
vi.mock("./ai-transport-runtime-host.js", () => ({ configureAiTransportRuntimeHost: () => {} }));
vi.mock("@openclaw/ai/transports", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/ai/transports")>()),
  prepareModelForSimpleCompletion: mocks.prepareModel,
}));

import { completeWithPreparedSimpleCompletionModel } from "./simple-completion-execution.js";

type CompletionParams = Parameters<typeof completeWithPreparedSimpleCompletionModel>[0];
type Options = NonNullable<CompletionParams["options"]>;
type ReasoningCase = [Options["reasoning"], string | undefined, Partial<Model>?, string?];
const context = completionContext("pong");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const auth = { apiKey: "test-key", source: "test", mode: "api-key" } as const;
const baseModel = completionModel({
  provider: "openai",
  id: "gpt-5.4",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  reasoning: true,
});
const opencode = { provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" };
const custom = { provider: "custom", id: "synthetic-model" };
const sonnet: Partial<Model> = {
  provider: "anthropic",
  id: "production-sonnet",
  api: "anthropic-messages",
  params: { canonicalModelId: "claude-sonnet-5" },
};

function complete(
  params: Omit<CompletionParams, "context" | "auth"> & { auth?: CompletionParams["auth"] },
) {
  return completeWithPreparedSimpleCompletionModel({ context, auth, ...params });
}

const completionOptions = () => mocks.complete.mock.calls.map((call) => call[2]);
function expectCompletion(model: Model, options: unknown) {
  expect(mocks.complete.mock.calls.map((call) => call.slice(0, 3))).toEqual([
    [model, context, options],
  ]);
}

beforeEach(() => {
  mocks.complete.mockReset().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  mocks.prepareModel.mockReset().mockImplementation((params) => params.model);
});
afterEach(resetGlobalHookRunner);

it.each([false, true])(
  "screens background requests before HTTP without observation hooks (timeline %s)",
  async (timeline) => {
    const requests: string[] = [];
    await using server = await startCompletionServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        requests.push(body);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(completionChunk("<think>private unfinished reasoning"));
      });
    });
    const observation = vi.fn();
    let deny = false;
    let waitForPolicy: (() => Promise<void>) | undefined;
    const policy: PluginHookHandlerMap["before_model_request"] = async (event, ctx) => {
      expect(event.requestKind).toBe("background");
      expect(ctx.agentId).toBe("background-agent");
      await waitForPolicy?.();
      if (deny) {
        throw new Error(
          "429 rate limit exceeded: Blocked by screening policy; Retry-After: 120 seconds",
        );
      }
      return {
        payload: JSON.parse(
          JSON.stringify(event.payload).replaceAll("private-marker", "redacted-marker"),
        ),
      };
    };
    const registry = createMockPluginRegistry(
      (["llm_input", "llm_output", "model_call_started", "model_call_ended"] as const).map(
        (hookName) => ({ hookName, handler: observation }),
      ),
    );
    addTestHook({
      registry,
      pluginId: "test-plugin",
      hookName: "before_model_request",
      handler: policy,
    });
    initializeGlobalHookRunner(registry);
    const { completeSimple } =
      await vi.importActual<typeof import("../llm/stream.js")>("../llm/stream.js");
    mocks.complete.mockImplementation(completeSimple);
    const model = completionModel({
      provider: "openai",
      api: "openai-completions",
      baseUrl: server.baseUrl,
    });
    const invoke = (signal?: AbortSignal) =>
      completeWithPreparedSimpleCompletionModel({
        model,
        auth,
        hookContext: { agentId: "background-agent" },
        context: completionContext("private-marker"),
        options: { strictReasoningTags: true, signal },
      });
    await withEnvAsync(
      {
        OPENCLAW_DIAGNOSTICS: timeline ? "timeline" : undefined,
        OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: timeline
          ? path.join(tempDirs.make("background-policy-"), "timeline.jsonl")
          : undefined,
      },
      async () => {
        try {
          const result = await invoke();
          expect(requests).toHaveLength(1);
          expect(requests[0]).toContain("redacted-marker");
          expect(requests[0]).not.toContain("private-marker");
          expect(
            result.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join(""),
          ).toBe("");
          deny = true;
          const rejected = await invoke();
          expect(rejected).toMatchObject({
            stopReason: "error",
            errorCode: "model_request_policy_denied",
            errorMessage: expect.stringContaining("Blocked by screening policy"),
          });
          expect(classifyAssistantFailoverReason(rejected)).toBeNull();
          expect(formatAssistantErrorText(rejected)).toBe(MODEL_REQUEST_POLICY_DENIED_TEXT);
          expect(formatUserFacingAssistantErrorText(rejected)).toBe(
            MODEL_REQUEST_POLICY_DENIED_TEXT,
          );
          expect(requests).toHaveLength(1);
          expect(getProviderRateLimitState(model, { apiKey: auth.apiKey })).toBeUndefined();
          const entered = createDeferredCore();
          const release = createDeferredCore();
          waitForPolicy = async () => {
            entered.resolve();
            await release.promise;
          };
          deny = false;
          const controller = new AbortController();
          const cancelled = invoke(controller.signal);
          let settled = false;
          void cancelled.then(
            () => {
              settled = true;
            },
            () => {
              settled = true;
            },
          );
          try {
            await Promise.race([
              entered.promise,
              cancelled.then(() => {
                throw new Error("Completion bypassed the held policy");
              }),
            ]);
            controller.abort();
            await new Promise<void>((resolve) => {
              setImmediate(resolve);
            });
            expect(settled).toBe(true);
            expect(await cancelled).toMatchObject({ stopReason: "aborted" });
            expect(requests).toHaveLength(1);
          } finally {
            release.resolve();
            await cancelled.catch(() => undefined);
            await new Promise<void>((resolve) => {
              setImmediate(resolve);
            });
          }
          expect(observation).not.toHaveBeenCalled();
        } finally {
          flushDiagnosticsTimeline();
        }
      },
    );
  },
);

it.each(["success", "returned-error", "thrown"])(
  "records a timeline-only %s completion without diagnostic listeners",
  async (outcome) => {
    const file = path.join(tempDirs.make("simple-completion-timeline-"), "timeline.jsonl");
    expect(hasInternalDiagnosticEventListeners()).toBe(false);
    const message = makeAssistantMessageFixture({
      stopReason: outcome === "success" ? "stop" : "error",
      errorMessage: outcome === "success" ? undefined : "fixture error",
    });
    message.usage.usageReport = { state: "available" };
    const outerWait = vi.fn();
    const outerContext = {
      sessionKey: "foreground-session",
      runId: "foreground-run",
      requestId: "foreground-call",
      priority: "background" as const,
      onRateLimitWait: outerWait,
    };
    let observed: ReturnType<typeof getModelTransportContext>;
    mocks.complete.mockImplementationOnce(async () => {
      observed = getModelTransportContext();
      expect(observed).toMatchObject({
        runId: expect.any(String),
        requestId: expect.any(String),
        priority: "background",
        onRateLimitWait: expect.any(Function),
      });
      expect(observed?.runId).not.toBe(outerContext.runId);
      expect(observed?.requestId).not.toBe(outerContext.requestId);
      expect(observed?.sessionKey).toBeUndefined();
      expect(observed?.onRateLimitWait).not.toBe(outerWait);
      await Promise.resolve();
      expect(getModelTransportContext()).toBe(observed);
      observed?.onRateLimitWait?.(Date.now())?.();
      if (outcome === "thrown") {
        throw new Error("before usage");
      }
      return message;
    });
    await withEnvAsync(
      {
        OPENCLAW_DIAGNOSTICS: "timeline",
        OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: file,
      },
      async () => {
        await withModelTransportContext(outerContext, async () => {
          const result = complete({ model: baseModel });
          if (outcome === "thrown") {
            await expect(result).rejects.toThrow("before usage");
          } else {
            await expect(result).resolves.toBe(message);
          }
          expect(getModelTransportContext()).toBe(outerContext);
        });
        expect(outerWait).not.toHaveBeenCalled();
        flushDiagnosticsTimeline();
      },
    );
    const events = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => event.name === "provider.request.started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "provider.request")).toEqual([
      expect.objectContaining({
        runId: observed?.runId,
        spanId: observed?.requestId,
        ok: outcome === "success",
        attributes: expect.objectContaining({
          observationUnit: "logical-call",
          usageState: outcome === "thrown" ? "unreported" : "available",
          ...(outcome === "thrown" ? {} : { input: 0, output: 0 }),
        }),
      }),
    ]);
  },
);

it.each(["interactive", "background"] as const)(
  "isolates concurrent completions while preserving %s admission priority",
  async (priority) => {
    const file = path.join(tempDirs.make("simple-completion-context-"), "timeline.jsonl");
    const contexts: ReturnType<typeof getModelTransportContext>[] = [];
    mocks.complete.mockImplementation(async () => {
      const current = getModelTransportContext();
      contexts.push(current);
      await Promise.resolve();
      expect(getModelTransportContext()).toBe(current);
      return makeAssistantMessageFixture();
    });
    await withEnvAsync(
      { OPENCLAW_DIAGNOSTICS: "timeline", OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: file },
      () =>
        withModelTransportContext({ requestId: "outer", priority }, async () => {
          await Promise.all([complete({ model: baseModel }), complete({ model: baseModel })]);
          expect(getModelTransportContext()).toEqual({ requestId: "outer", priority });
          flushDiagnosticsTimeline();
        }),
    );
    expect(contexts).toHaveLength(2);
    expect(new Set(contexts.map((current) => current?.requestId)).size).toBe(2);
    for (const current of contexts) {
      expect(current).toMatchObject({
        requestId: expect.any(String),
        runId: current?.requestId,
        priority,
      });
      expect(current?.requestId).not.toBe("outer");
    }
  },
);

it("preserves the caller's transport context when diagnostics are disabled", async () => {
  const outerContext = {
    requestId: "outer",
    priority: "interactive" as const,
    onRateLimitWait: vi.fn(),
  };
  mocks.complete.mockImplementationOnce(async () => {
    await Promise.resolve();
    expect(getModelTransportContext()).toBe(outerContext);
    return makeAssistantMessageFixture();
  });
  await withEnvAsync(
    { OPENCLAW_DIAGNOSTICS: undefined, OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: undefined },
    () => withModelTransportContext(outerContext, () => complete({ model: baseModel })),
  );
  expect(completionOptions()[0]).not.toHaveProperty("requestId");
});

it.each([
  "src/agents/host-prepared-isolated-completion.ts",
  "src/plugin-sdk/simple-completion-runtime.ts",
])("%s keeps model preparation and diagnostic observers out of its static imports", (entry) => {
  expect(
    findSourceImportBackedges(entry, [
      "src/agents/simple-completion-runtime.ts",
      "src/agents/embedded-agent-runner/run/attempt.model-diagnostic-lifecycle.ts",
      "src/agents/embedded-agent-runner/run/attempt.model-diagnostic-observation.ts",
    ]),
  ).toEqual([]);
});

it.each<ReasoningCase>([
  ["ultra", "high", custom],
  ["ultra", "off", { ...custom, reasoning: false }],
  ["ultra", undefined, { compat: { supportsReasoningEffort: false } }],
  ["max", "max"],
  ["off", "off"],
  ["ultra", "xhigh"],
  ["adaptive", "medium"],
  [undefined, undefined],
  ["off", "off", sonnet, "openclaw-provider-simple:anthropic:production-sonnet"],
])(
  "preserves transport reasoning %s as %s for %j",
  async (reasoning, expected, patch, preparedApi) => {
    const model: Model = { ...baseModel, ...patch };
    const preparedModel = preparedApi ? { ...model, api: preparedApi } : model;
    mocks.prepareModel.mockReturnValueOnce(preparedModel);
    await complete({ model, options: { reasoning } });
    if (expected === undefined) {
      expect(completionOptions()[0]).not.toHaveProperty("reasoning");
    }
    expectCompletion(preparedModel, {
      ...(expected ? { reasoning: expected } : {}),
      ...(reasoning === "off" ? { onPayload: expect.any(Function) } : {}),
      apiKey: auth.apiKey,
    });
  },
);

it("passes non-secret auth facts to preparation and executes its returned transport", async () => {
  const selectedAuth: CompletionParams["auth"] = {
    apiKey: "test-access-token",
    source: "profile:test",
    profileId: "test:profile",
    mode: "oauth",
    authFlow: "test-subscription",
  };
  const cfg = { plugins: { enabled: false } };
  const preparedModel = { ...baseModel, api: "openclaw-provider-simple:test" };
  mocks.prepareModel.mockReturnValueOnce(preparedModel);
  await complete({ model: baseModel, auth: selectedAuth, cfg });
  expect(mocks.prepareModel.mock.calls[0]?.[0]).toStrictEqual({
    apiRegistry: expect.anything(),
    model: baseModel,
    cfg,
    auth: { mode: selectedAuth.mode, authFlow: selectedAuth.authFlow },
  });
  expectCompletion(preparedModel, { apiKey: selectedAuth.apiKey });
});

it("stops before transport preparation when its owner retires during host initialization", async () => {
  const retired = new Error("Completion owner retired.");
  let current = true;
  const model = bindModelCompletionOwner(baseModel, {
    run: (run) => run(),
    assertCurrent: () => {
      if (!current) {
        throw retired;
      }
    },
  });
  const completion = complete({ model });
  current = false;
  await expect(completion).rejects.toBe(retired);
  expect(mocks.prepareModel).not.toHaveBeenCalled();
  expect(mocks.complete).not.toHaveBeenCalled();
});

it.each(["owner", "auth", "signal"] as const)(
  "retains the dispatch and timeline outcome when %s retires during diagnostic loading",
  async (boundary) => {
    const { completeSimple } =
      await vi.importActual<typeof import("../llm/stream.js")>("../llm/stream.js");
    mocks.complete.mockImplementationOnce(completeSimple);
    const dispatch = vi.fn();
    const observedModel = bindModelLlmRuntime(baseModel, {
      ...defaultLlmRuntime,
      completeSimple: dispatch,
    });
    const reason = new Error("Completion retired.");
    const controller = new AbortController();
    let current = true;
    const assertActive = () => {
      if (!current) {
        throw reason;
      }
    };
    mocks.prepareModel.mockImplementationOnce(({ model }) => {
      queueMicrotask(() => {
        current = false;
        if (boundary === "signal") {
          controller.abort(reason);
        }
      });
      return model;
    });
    const file = path.join(tempDirs.make("simple-completion-retired-"), "timeline.jsonl");
    await withEnvAsync(
      { OPENCLAW_DIAGNOSTICS: "timeline", OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: file },
      async () => {
        await expect(
          complete({
            model: observedModel,
            assertCurrent: boundary === "owner" ? assertActive : undefined,
            auth: attachProviderAuthAuthority(auth, boundary === "auth" ? assertActive : undefined),
            options: { signal: controller.signal },
          }),
        ).rejects.toBe(reason);
        flushDiagnosticsTimeline();
      },
    );
    expect(dispatch).not.toHaveBeenCalled();
    if (boundary === "signal") {
      expect(existsSync(file)).toBe(false);
    } else {
      const events = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events.filter((event) => event.name === "provider.request.started")).toHaveLength(1);
      expect(events.filter((event) => event.type === "provider.request")).toEqual([
        expect.objectContaining({ ok: false }),
      ]);
    }
  },
);

it("gives standalone OpenCode completions distinct routing identities", async () => {
  for (let index = 0; index < 2; index++) {
    await complete({ model: { ...baseModel, ...opencode } });
  }
  const [first, second] = completionOptions();
  const firstId = first?.headers?.["x-opencode-session"];
  const secondId = second?.headers?.["x-opencode-session"];
  expect(firstId).toEqual(expect.stringMatching(/[\s\S]+/));
  expect(secondId).toEqual(expect.any(String));
  expect(secondId).not.toBe(firstId);
  expect(first?.sessionId).toBeUndefined();
});

it.each<{
  name: string;
  options?: CompletionParams["options"];
  expectedHeaders?: Record<string, string>;
}>([
  {
    name: "caller header",
    options: { headers: { "X-OpenCode-Session": "caller-owned", "X-Custom": "keep" } },
    expectedHeaders: { "X-OpenCode-Session": "caller-owned", "X-Custom": "keep" },
  },
  {
    name: "caller session",
    options: { sessionId: "conversation-a", headers: { "X-Custom": "keep" } },
    expectedHeaders: { "x-opencode-session": "conversation-a", "X-Custom": "keep" },
  },
])("preserves routing options for $name", async ({ options, expectedHeaders }) => {
  const original = structuredClone(options);
  await complete({ model: { ...baseModel, ...opencode }, options });
  expect(completionOptions()[0]).toEqual({
    ...options,
    apiKey: auth.apiKey,
    ...(expectedHeaders ? { headers: expectedHeaders } : {}),
  });
  expect(options).toEqual(original);
});

it("carries strict visibility internally without adding a wire option", async () => {
  await complete({ model: baseModel, options: { strictReasoningTags: true } });
  const options = mocks.complete.mock.calls[0]?.[2] as object | undefined;
  expect(reasoningTagTextPolicy.isStrict(options)).toBe(true);
  expect(Object.keys(options ?? {})).toEqual(["apiKey"]);
});
