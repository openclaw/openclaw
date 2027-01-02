import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { SimpleStreamOptions } from "@openclaw/llm-core";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import type { Api, AssistantMessage, Model } from "openclaw/plugin-sdk/llm";
import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createAiTransportHost, runWithAiTransportHost } from "../../../../packages/ai/src/host.js";
import { createAnthropicMessagesTransportStreamFn } from "../../../../packages/ai/src/transports/anthropic-transport-stream.js";
import { recordModelResponseRequestBodyContinuity } from "../../../../packages/ai/src/transports/model-request-body.js";
import {
  captureApiRejection,
  readRejectedMessagesEffort,
} from "../../../../packages/ai/src/utils/provider-failure.js";
import type { ThinkLevel } from "../../../auto-reply/thinking.shared.js";
import { resetDiagnosticEventsForTest } from "../../../infra/diagnostic-events.js";
import { createDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import {
  getModelTransportContext,
  withModelTransportContext,
} from "../../../llm/model-transport-context.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import {
  pickFallbackThinkingLevel,
  resolveThinkingRetry,
} from "../../embedded-agent-helpers/thinking.js";
import { FailoverError } from "../../failover-error.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import {
  beginThinkingAttempt,
  clearProviderPromptState,
  getProviderPromptState,
  readSessionForkContext,
  wrapStreamFnWithProviderPromptState,
} from "../provider-prompt-state.js";
import { handleEmbeddedAssistantFailure } from "./assistant-failure.js";
import { makeAssistantFailureInput } from "./assistant-failure.test-support.js";
import { withPreparedEmbeddedAttemptTransport } from "./attempt-stream-settle.test-support.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "./attempt.model-diagnostic-events.js";

function wrap(
  streamFn: StreamFn,
  context: Partial<Parameters<typeof wrapStreamFnWithDiagnosticModelCallEvents>[1]> = {},
) {
  return wrapStreamFnWithDiagnosticModelCallEvents(streamFn, {
    runId: "run-1",
    provider: "openai",
    model: "fixture-model",
    trace: createDiagnosticTraceContext(),
    nextCallId: () => "call-1",
    ...context,
  });
}

afterEach(() => resetDiagnosticEventsForTest());

describe("model stream transport context", () => {
  it.each([
    ["openai-completions", 2000, 2000, undefined],
    ["openai-responses", 2000, 2000, undefined],
    ["anthropic-messages", 2000, 2000, undefined],
    ["google-generative-ai", 2000, 2000, undefined],
    ["google-interactions", 2000, 2000, undefined],
    ["openai-chatgpt-responses", 2000, undefined, undefined],
    ["google-vertex", 2000, undefined, undefined],
    ["openai-responses", undefined, undefined, undefined],
    ["openai-responses", 2000, 3000, 3000],
  ] as const)(
    "projects the header setting for %s without changing SDK options",
    async (api, headersTimeoutMs, expected, callerTimeoutMs) => {
      let seen: ReturnType<typeof getModelTransportContext>;
      let forwarded: unknown;
      const options = {
        maxTokens: 100,
        ...(callerTimeoutMs === undefined ? {} : { timeoutMs: callerTimeoutMs }),
      };
      const response = await wrap(
        (_model, _context, streamOptions) => {
          seen = getModelTransportContext();
          forwarded = streamOptions;
          return {
            async *[Symbol.asyncIterator]() {},
            result: async () => makeAssistantMessageFixture(),
          };
        },
        { api, headersTimeoutMs },
      )(
        makeProviderModelFixture<Api>({
          id: "fixture-model",
          provider: "openai",
          api,
          baseUrl: "https://example.invalid",
        }),
        { messages: [] },
        options,
      );
      await response.result();
      expect(seen?.headersTimeoutMs).toBe(expected);
      expect(seen?.timeoutMs).toBe(callerTimeoutMs);
      expect(forwarded).toMatchObject(options);
      if (callerTimeoutMs === undefined) {
        expect(forwarded).not.toHaveProperty("timeoutMs");
      }
    },
  );

  it.each([
    {
      name: "skips an equivalent offer through the bundled Anthropic prefill wrapper",
      direct: true,
      effort: "minimal",
      offer: "low",
      expected: undefined,
    },
    {
      name: "retries an eligible alias that encodes a distinct direct offer",
      direct: true,
      effort: "high",
      offer: "low",
      onlyMinimal: true,
      expected: "minimal",
    },
    {
      name: "skips an offered Off alias that encodes the same rejected effort",
      direct: true,
      effort: "minimal",
      offer: "off, low",
      offAlias: true,
      expected: undefined,
    },
    {
      name: "ranks a distinct mandatory effort after rejecting the offered minimum",
      direct: true,
      effort: "minimal",
      offer: "low, medium",
      mappedLow: true,
      expected: "low",
    },
    {
      name: "keeps an already tried logical alias unavailable for a mandatory retry",
      direct: true,
      effort: "minimal",
      offer: "low, medium",
      mappedLow: true,
      triedLow: true,
      expected: undefined,
    },
    {
      name: "keeps logical retry order after a body-preserving redirect",
      direct: false,
      effort: "minimal",
      offer: "low",
      expected: "low",
    },
    {
      name: "keeps logical retry order when the wrapped payload hook can mutate",
      direct: true,
      effort: "minimal",
      offer: "low",
      mutable: true,
      expected: "low",
    },
    {
      name: "keeps a direct between-tools request on the logical retry path",
      direct: true,
      effort: "off",
      offer: "low",
      expected: "low",
    },
    {
      name: "keeps the mandatory retry without an explicit offer",
      direct: true,
      effort: "high",
      expected: "minimal",
    },
  ] as const)("$name", async (testCase) => {
    const model = makeProviderModelFixture<"anthropic-messages">({
      id: "claude-sonnet-5-5",
      provider: "mappedLow" in testCase ? "fixture-messages" : "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://messages.example.test",
      reasoning: true,
      params: { claudeCapabilities: { disabledThinking: true } },
      ...("offAlias" in testCase ? { thinkingLevelMap: { off: "low" } } : {}),
      ...("mappedLow" in testCase ? { thinkingLevelMap: { low: "medium" } } : {}),
    });
    const requests: Request[] = [];
    const message =
      ("offAlias" in testCase ? "Invalid value." : "Reasoning is required.") +
      ("offer" in testCase ? " Supported values are: " + testCase.offer + "." : "");
    const host = createAiTransportHost({
      buildModelFetch: () => async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        const response = Response.json(
          {
            type: "error",
            error: { type: "invalid_request_error", param: "reasoning.effort", message },
          },
          { status: 400 },
        );
        recordModelResponseRequestBodyContinuity(
          response,
          testCase.direct ? request.url : new URL("/complete", request.url).href,
          testCase.direct,
        );
        return response;
      },
    });
    const options: SimpleStreamOptions = {
      apiKey: "fixture-key",
      reasoning: testCase.effort,
      onPayload:
        "mutable" in testCase
          ? (payload) => Object.assign(payload as object, { max_tokens: 1024 })
          : undefined,
    };
    const transport = createAnthropicMessagesTransportStreamFn();
    const { wrapAnthropicProviderStream } = await loadBundledPluginFacade<{
      wrapAnthropicProviderStream: (params: ProviderWrapStreamFnContext) => StreamFn;
    }>({ pluginId: "anthropic", artifactBasename: "api.ts" });
    const selected =
      "mappedLow" in testCase
        ? transport
        : wrapAnthropicProviderStream({
            config: {},
            provider: model.provider,
            modelId: model.id,
            sourceApi: model.api,
            streamFn: transport,
          });
    const stream = wrap(selected, {
      provider: model.provider,
      model: model.id,
      api: model.api,
    });
    const context = { messages: [{ role: "user" as const, content: "fixture", timestamp: 1 }] };
    const send = (reasoning: SimpleStreamOptions["reasoning"]) =>
      runWithAiTransportHost(host, async () =>
        (await stream(model, context, { ...options, reasoning })).result(),
      );
    const result = await send(testCase.effort);
    expect(result.stopReason).toBe("error");
    expect(requests).toHaveLength(1);
    const [firstRequest] = requests;
    assert(firstRequest);
    const first = await firstRequest.json();
    expect(first).toMatchObject({
      ...(testCase.effort === "off"
        ? { thinking: { type: "between_tools" } }
        : {
            thinking: { type: "adaptive" },
            output_config: { effort: testCase.effort === "minimal" ? "low" : testCase.effort },
          }),
      ...("mutable" in testCase ? { max_tokens: 1024 } : {}),
    });
    const rejection = captureApiRejection(result.errorMessage, result);
    const eligible = "onlyMinimal" in testCase ? ["minimal"] : ["low", "minimal"];
    if ("offAlias" in testCase) {
      eligible.push("off");
    }
    const attempted: ThinkLevel[] = [testCase.effort];
    if ("triedLow" in testCase) {
      attempted.push("low");
    }
    const retry = {
      ...rejection,
      responseApi: result.api,
      model,
      attempted: new Set(attempted),
      canRetry: (level: ThinkLevel) => eligible.includes(level),
    };
    expect(resolveThinkingRetry(retry)?.level).toBe(
      "onlyMinimal" in testCase || "triedLow" in testCase
        ? undefined
        : "offAlias" in testCase
          ? "off"
          : "offer" in testCase
            ? "low"
            : "minimal",
    );
    const next = pickFallbackThinkingLevel(retry);
    expect(next).toBe(testCase.expected);
    if ("onlyMinimal" in testCase || ("mappedLow" in testCase && !("triedLow" in testCase))) {
      assert(next === ("onlyMinimal" in testCase ? "minimal" : "low"));
      await send(next);
      expect(requests).toHaveLength(2);
      const [, retryRequest] = requests;
      assert(retryRequest);
      expect(await retryRequest.json()).toMatchObject({
        output_config: { effort: "mappedLow" in testCase ? "medium" : "low" },
      });
    }
    expect([...retry.attempted]).toEqual(attempted);
  });

  it.each(["hosted search", "prepared fork"] as const)(
    "keeps the actual foreground runner to one POST for %s",
    async (mode) => {
      const fork = mode === "prepared fork";
      const reasoning = fork ? "low" : "minimal";
      const model = makeProviderModelFixture<"anthropic-messages">({
        id: "claude-sonnet-5-5",
        provider: "anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        reasoning: true,
        params: { claudeCapabilities: { disabledThinking: true } },
      });
      const { wrapAnthropicProviderStream } = await loadBundledPluginFacade<{
        wrapAnthropicProviderStream: (params: ProviderWrapStreamFnContext) => StreamFn;
      }>({ pluginId: "anthropic", artifactBasename: "api.ts" });
      const stream = wrapAnthropicProviderStream({
        config: {},
        provider: model.provider,
        modelId: model.id,
        sourceApi: model.api,
        nativeWebSearchAllowedByToolPolicy: !fork,
        streamFn: createAnthropicMessagesTransportStreamFn(),
      });
      const sends: Request[] = [];
      const host = createAiTransportHost({
        buildModelFetch: () => async (input, init) => {
          const sent = new Request(input, init);
          sends.push(sent);
          const response = Response.json(
            {
              type: "error",
              error: {
                type: "invalid_request_error",
                param: "reasoning.effort",
                message: "Invalid value. Supported values are: low.",
              },
            },
            { status: 400 },
          );
          recordModelResponseRequestBodyContinuity(response, sent.url, true);
          return response;
        },
      });
      const runId = fork ? "messages-effort-prepared-fork" : "messages-effort-hosted-search";
      const parentRunId = runId + "-parent";
      const context = {
        messages: [{ role: "user" as const, content: "Prepared parent turn", timestamp: 1 }],
      };
      const exercise = async (
        activeModel: Model,
        send: (effort: SimpleStreamOptions["reasoning"]) => Promise<AssistantMessage>,
      ) => {
        const attempted = new Set<ThinkLevel>([reasoning]);
        beginThinkingAttempt(runId, attempted, reasoning);
        const result = await send(reasoning);
        expect(result.stopReason).toBe("error");
        const [first] = sends;
        assert(first);
        expect(first.method).toBe("POST");
        const wire = await first.json();
        expect(wire).toMatchObject({
          thinking: { type: "adaptive" },
          output_config: { effort: fork ? "high" : "low" },
          ...(fork ? {} : { tools: [{ type: "web_search_20250305", name: "web_search" }] }),
        });
        const failure = makeAssistantFailureInput(result, { fallbackConfigured: false });
        failure.runInput.runParams.runId = runId;
        failure.runtime.thinkLevel = reasoning;
        failure.runtime.attemptedThinking = attempted;
        failure.normalizedAttempt.attemptAssistant = result;
        failure.normalizedAttempt.currentAttemptAssistant = result;
        failure.runtime.effectiveModel = activeModel;
        failure.runtime.canRetryThinkingLevel = (level) => level === "minimal" || level === "low";
        const decision = await handleEmbeddedAssistantFailure(failure).catch((error: unknown) => {
          if (error instanceof FailoverError && error.status === 400) {
            return undefined;
          }
          throw error;
        });
        if (decision?.action === "retry") {
          assert(decision.thinkLevel === "low" || decision.thinkLevel === "minimal");
          beginThinkingAttempt(runId, attempted, decision.thinkLevel);
          await send(decision.thinkLevel);
        }
        expect(sends).toHaveLength(1);
        expect(decision?.action).not.toBe("retry");
        expect(readRejectedMessagesEffort(captureApiRejection(result.errorMessage, result))).toBe(
          fork ? undefined : "low",
        );
      };
      try {
        let prepared: ReturnType<typeof readSessionForkContext>["preparedRequest"];
        if (fork) {
          const parent = wrapStreamFnWithProviderPromptState({
            streamFn: stream,
            state: getProviderPromptState(parentRunId),
            effectiveContextTokenBudget: 32_768,
          });
          await runWithAiTransportHost(host, async () =>
            (await parent(model, context, { apiKey: "fixture-key", reasoning: "high" })).result(),
          );
          expect(sends).toHaveLength(1);
          sends.length = 0;
          prepared = readSessionForkContext({
            runId: parentRunId,
            modelId: model.id,
            model,
          }).preparedRequest;
          assert(prepared);
        }
        await withPreparedEmbeddedAttemptTransport(
          {
            label: runId,
            model,
            runtimeHandle: {
              provider: model.provider,
              plugin: {
                id: model.provider,
                label: "Anthropic fixture",
                auth: [],
                createStreamFn: () => createAnthropicMessagesTransportStreamFn(),
                wrapStreamFn: (ctx) =>
                  wrapAnthropicProviderStream({
                    ...ctx,
                    nativeWebSearchAllowedByToolPolicy: !fork,
                  }),
              },
            },
            ...(prepared && {
              attemptOverrides: {
                toolExecutionAllow: [],
                sessionForkRequest: {
                  ownOutputLimit: false,
                  preparedRequestApi: prepared.model.api,
                  preparedRequest: prepared.body,
                },
              },
            }),
            providerPromptState: {
              state: getProviderPromptState(runId),
              effectiveContextTokenBudget: 32_768,
            },
          },
          async ({ model: activeModel, session }) => {
            const preparedStream = session.agent.streamFn;
            assert(preparedStream);
            await exercise(activeModel, (effort) =>
              runWithAiTransportHost(host, async () =>
                (await preparedStream(activeModel, context, { reasoning: effort })).result(),
              ),
            );
          },
        );
      } finally {
        clearProviderPromptState(runId);
        clearProviderPromptState(parentRunId);
      }
    },
  );

  it.each([undefined, 0, 2])(
    "marks an explicit retry budget of %s for the transport",
    async (providerRetryMaxRetries) => {
      let managed = false;
      const stream = wrap(
        (_model, _context, options) => {
          managed = options?.openclawProviderRetryManaged === true;
          return {
            async *[Symbol.asyncIterator]() {},
            result: async () => makeAssistantMessageFixture(),
          };
        },
        { providerRetryMaxRetries },
      );
      await (
        await stream(
          makeProviderModelFixture({
            api: "google-interactions",
            provider: "google",
            id: "fixture-model",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          }),
          { messages: [] },
        )
      ).result();
      expect(managed).toBe(providerRetryMaxRetries !== undefined);
    },
  );

  it.each(["return", "throw"] as const)(
    "keeps interleaved iterator context across awaits and %s without changing the caller",
    async (close) => {
      const callerContext = new AsyncLocalStorage<{ requestId: string }>();
      const seen: string[] = [];
      const record = (phase: string) =>
        seen.push(
          `${phase}:${getModelTransportContext()?.requestId}:${callerContext.getStore()?.requestId}`,
        );
      const sourceReturn = vi.fn(async () => {
        record("return");
        await nextTurn();
        record("returned");
        return { done: true as const, value: undefined };
      });
      const sourceThrow = vi.fn();
      const iterators = await Promise.all(
        ["first", "second"].map(async (callId) => {
          const response = await wrap(
            () => ({
              [Symbol.asyncIterator]: () => ({
                async next() {
                  record("next");
                  await nextTurn();
                  record("awaited");
                  return {
                    done: false as const,
                    value: { type: "text_delta" as const, contentIndex: 0, delta: "x" },
                  };
                },
                return: sourceReturn,
                throw: sourceThrow,
              }),
              result: async () => makeAssistantMessageFixture(),
            }),
            { nextCallId: () => callId, onFinished: () => record("finished") },
          )(
            makeProviderModelFixture({
              id: "fixture-model",
              provider: "openai",
              api: "openai-responses",
              baseUrl: "https://example.invalid",
            }),
            { messages: [] },
          );
          return response[Symbol.asyncIterator]();
        }),
      );
      const expected: string[] = [];
      for (let chunk = 0; chunk < 3; chunk++) {
        for (const [index, iterator] of iterators.entries()) {
          const caller = { requestId: `caller-${chunk}-${index}` };
          await callerContext.run(caller, () =>
            withModelTransportContext(caller, async () => {
              const reading = iterator.next();
              expect(getModelTransportContext()).toBe(caller);
              await reading;
              expect(getModelTransportContext()).toBe(caller);
            }),
          );
          const callId = index === 0 ? "first" : "second";
          expected.push(
            `next:${callId}:${caller.requestId}`,
            `awaited:${callId}:${caller.requestId}`,
          );
        }
      }
      for (const [index, iterator] of iterators.entries()) {
        const caller = { requestId: "closing-caller" };
        const callId = index === 0 ? "first" : "second";
        await callerContext.run(caller, () =>
          withModelTransportContext(caller, async () => {
            if (close === "return") {
              await iterator.return!();
              expected.push(
                `return:${callId}:${caller.requestId}`,
                `returned:${callId}:${caller.requestId}`,
              );
            } else {
              const error = new Error("consumer stopped");
              await expect(iterator.throw!(error)).rejects.toBe(error);
            }
            expect(getModelTransportContext()).toBe(caller);
          }),
        );
        expected.push(`finished:${callId}:${caller.requestId}`);
      }
      expect(seen).toEqual(expected);
      expect(sourceReturn).toHaveBeenCalledTimes(close === "return" ? 2 : 0);
      expect(sourceThrow).not.toHaveBeenCalled();
      expect(getModelTransportContext()).toBeUndefined();
      expect(callerContext.getStore()).toBeUndefined();
    },
  );
});
