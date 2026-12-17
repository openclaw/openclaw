import {
  inheritAudioInputStream,
  modelRequestBodyState,
  resolveAudioInputApi,
} from "@openclaw/ai/internal/model-request-body";
import {
  createOpenAICompletionsTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "@openclaw/ai/transports";
import type { StreamFn } from "@openclaw/llm-core";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import "../llm/ai-transport-host.js";
import { projectChatErrorDetail } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { createAgentLifecycleTerminalBackstop } from "../auto-reply/reply/agent-lifecycle-terminal.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-helpers.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { readRunFailureCause } from "../shared/run-failure-notice.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import {
  withDictationAudio,
  withDictationRequest,
  prepareDictationRoute,
  supportsDictationAudio,
  assertDictationSelection,
} from "./dictation-audio.js";
import { withDictationReceiver } from "./dictation-receiver.test-support.js";
import { wrapStreamFnWithModelRequestGate } from "./embedded-agent-runner/model-request-hook.js";
import {
  clearProviderPromptState,
  getProviderPromptState,
  readSessionForkContext,
  wrapStreamFnWithProviderPromptState,
} from "./embedded-agent-runner/provider-prompt-state.js";
import { submitEmbeddedAttemptPrompt } from "./embedded-agent-runner/run/attempt-prompt-submit.js";
import {
  createBaseInput,
  createSession,
} from "./embedded-agent-runner/run/attempt-prompt-submit.test-support.js";
import { recoverAfterTransportDrop } from "./embedded-agent-runner/run/attempt-recovery.test-support.js";
import { createEmbeddedRunContextRecoveryState } from "./embedded-agent-runner/run/context-recovery-state.js";
import { RequestBoundaryCompactedSignal } from "./embedded-agent-runner/run/request-boundary-signal.js";
import { createEmbeddedRunSessionPromptState } from "./embedded-agent-runner/run/session-prompt-state.js";
import { closeProviderTransportDispatcherPool } from "./provider-transport-dispatcher-pool.js";
import { Agent } from "./runtime/index.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const turn = {
  runId: "run",
  sessionKey: "agent:main:example",
  provider: "fixture",
  model: "custom-audio",
  wavBase64: "UklGRgAAd2F2ZQ==",
};
const google = async () =>
  (
    await loadBundledPluginFacade<{ createGoogleGenerativeAiTransportStreamFn: () => StreamFn }>({
      pluginId: "google",
      artifactBasename: "api.js",
    })
  ).createGoogleGenerativeAiTransportStreamFn();
const routes = [
  {
    api: "openai-responses",
    create: createOpenAIResponsesTransportStreamFn,
    response: {
      type: "response.completed",
      response: {
        id: "resp_test",
        status: "completed",
        output: [
          {
            id: "msg_test",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "ok", annotations: [] }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  },
  {
    api: "openai-completions",
    create: createOpenAICompletionsTransportStreamFn,
    response: {
      id: "chatcmpl_test",
      object: "chat.completion.chunk",
      created: 1,
      model: turn.model,
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    },
  },
  {
    api: "google-generative-ai",
    create: google,
    response: {
      candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
    },
  },
] as const;
function fixture(api: (typeof routes)[number]["api"], baseUrl: string) {
  const model = makeProviderModelFixture({ api, id: turn.model, provider: turn.provider, baseUrl });
  const row: ModelDefinitionConfig = {
    id: model.id,
    name: model.name,
    reasoning: false,
    input: ["text", "audio"],
    cost: model.cost,
    contextWindow: 16000,
    maxTokens: 4096,
  };
  const cfg: OpenClawConfig = {
    models: {
      providers: {
        fixture: {
          baseUrl,
          api,
          models: [row],
        },
      },
    },
  };
  return { model, cfg, row, run: { ...turn, model, config: cfg } };
}
afterEach(closeProviderTransportDispatcherPool);
it.for(routes)(
  "sends the clip exactly once over $api without changing recorded prompt state",
  async ({ api, create, response }, { onTestFinished }) => {
    onTestFinished(() => clearProviderPromptState(turn.runId));
    const requests: string[] = [];
    await withDictationReceiver(
      (body, res) => {
        requests.push(body);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify(response)}\n\n${api === "openai-completions" ? "data: [DONE]\n\n" : ""}`,
        );
      },
      async (origin) => {
        const { model, run } = fixture(api, origin + "/v1");
        const streamFn = await create();
        const state = getProviderPromptState(turn.runId);
        const stream = wrapStreamFnWithProviderPromptState({
          streamFn,
          state,
          transformPayload: async (payload) => payload,
          effectiveContextTokenBudget: 16000,
        });
        const { activeSession } = createSession();
        activeSession.agent.streamFn = stream;
        const sizes: number[] = [];
        const send = () => {
          const options = { apiKey: "fixture" };
          modelRequestBodyState(options).onBytes = (size) => {
            sizes.push(size);
          };
          return activeSession.agent.streamFn(
            model,
            { messages: [{ role: "user", content: "same transcript", timestamp: 1 }] },
            options,
          );
        };
        await withDictationAudio(turn, async (delivery) => {
          await prepareDictationRoute(
            run,
            "main",
            resolveAudioInputApi(streamFn, model),
            undefined,
          );
          expect(delivery.confirmed).toBe(false);
          const input = createBaseInput();
          await submitEmbeddedAttemptPrompt({
            ...input,
            activeSession,
            attempt: { ...input.attempt, runId: turn.runId, sessionKey: turn.sessionKey },
            transcriptPrompt: "same transcript",
            promptActiveSession: async (_prompt, options) => {
              options?.preflightResult?.(true);
              const result = await (await send()).result();
              expect(result.errorMessage).toBeUndefined();
              expect(delivery.confirmed).toBe(true);
              const fork = readSessionForkContext({ model, runId: turn.runId });
              const replay = JSON.stringify(fork.preparedRequest?.body);
              expect(replay).toContain("same transcript");
              expect(replay).not.toContain(turn.wavBase64);
              await (await send()).result();
            },
          });
          expect(delivery.confirmed).toBe(true);
          expect(JSON.stringify(state)).not.toContain(turn.wavBase64);
          const failure = await recoverAfterTransportDrop({
            run: turn,
            noTools: true,
            replaySafe: true,
          });
          expect(failure.recovery.action).toBe("proceed");
          expect(await failure.recover()).toEqual({ action: "proceed" });
          expect(failure.continueFromCurrentTranscript).not.toHaveBeenCalled();
          expect(() => withDictationRequest(turn, model, "same transcript", send)).toThrow(
            /again as text/,
          );
          expect(() => assertDictationSelection(turn, "other", model.id, "openclaw")).toThrow(
            /again as text/,
          );
        });
        await (await withDictationRequest(turn, model, "same transcript", send)).result();
        expect(requests).toHaveLength(3);
        expect(sizes).toEqual(requests.map((body) => Buffer.byteLength(body)));
        expect(requests[0]).toContain("same transcript");
        expect(requests[0]?.split(turn.wavBase64)).toHaveLength(2);
        expect(requests[0]).toContain(
          api === "google-generative-ai" ? '"mimeType":"audio/wav"' : '"type":"input_audio"',
        );
        expect(requests[1]).not.toContain(turn.wavBase64);
        expect(requests[2]).not.toContain(turn.wavBase64);
      },
    );
  },
);
it("compacts before dictation and after a settled tool, then answers without replaying either", async () => {
  const requests: string[] = [];
  await withDictationReceiver(
    (body, res) => {
      requests.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const response =
        requests.length === 1
          ? {
              ...routes[1].response,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "read", arguments: "{}" },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            }
          : routes[1].response;
      res.end(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`);
    },
    async (origin) => {
      const { model, run } = fixture("openai-completions", origin + "/v1");
      const streamFn = routes[1].create();
      const execute = vi.fn(async () => ({
        content: [{ type: "text" as const, text: "tool answer" }],
        details: {},
      }));
      const agent = new Agent({
        initialState: {
          model,
          tools: [
            {
              name: "read",
              label: "read",
              description: "read",
              parameters: Type.Object({}),
              execute,
            },
          ],
        },
        getApiKey: () => "fixture",
        streamFn: wrapStreamFnWithProviderPromptState({
          streamFn,
          state: {},
          effectiveContextTokenBudget: 16000,
        }),
      });
      const activeSession = {
        ...createSession().activeSession,
        agent,
        get messages() {
          return agent.state.messages;
        },
      };
      const input = createBaseInput();
      const message = {
        role: "user" as const,
        content: input.transcriptPrompt,
        timestamp: 1,
        idempotencyKey: turn.runId,
        __openclaw: { modelPromptProjection: { version: 1, text: input.transcriptPrompt } },
      };
      agent.state.messages = [{ role: "user", content: "old history", timestamp: 0 }, message];
      const recorder = createUserTurnTranscriptRecorder({ message, target: () => undefined });
      recorder.markRuntimePersisted(message);
      const attempt = {
        ...input.attempt,
        runId: turn.runId,
        sessionKey: turn.sessionKey,
        userTurnTranscriptRecorder: recorder,
      };
      await using session = await createEmbeddedRunSessionPromptState({
        runParams: {
          ...attempt,
          sessionPersistence: "detached",
          sessionFile: "/tmp/dictation-boundary",
          workspaceDir: "/tmp/dictation-boundary",
          prompt: message.content,
          timeoutMs: 60000,
          suppressNextUserMessagePersistence: true,
        },
        sessionAgentId: "main",
        resolvedSessionKey: turn.sessionKey,
        lifecycleGeneration: turn.runId,
        onInterrupt: () => {},
      });
      await withDictationAudio(turn, async (delivery) => {
        const error = new RequestBoundaryCompactedSignal();
        const submit = async () => {
          const resumed = {
            replayCurrentTranscript: session.activePrompt.replayCurrentTranscript,
            skipPreparedUserTurnMessage: session.activePrompt.internal,
          };
          await prepareDictationRoute(
            { ...run, ...resumed },
            "main",
            resolveAudioInputApi(streamFn, model),
            undefined,
          );
          await submitEmbeddedAttemptPrompt({
            ...input,
            activeSession,
            attempt: { ...attempt, ...resumed },
            compactBeforeRequest: async () => {
              if (!resumed.replayCurrentTranscript) {
                throw error;
              }
              if (agent.state.messages.at(-1)?.role === "toolResult" && !compacted) {
                agent.state.messages = agent.state.messages.slice(1);
                compacted = true;
                throw error;
              }
            },
            promptActiveSession: async (_prompt, options) => {
              options?.preflightResult?.(true);
              await agent.continue();
            },
          });
        };
        let compacted = false;
        const contextRecoveryState = createEmbeddedRunContextRecoveryState();
        const recover = async () => {
          expect(agent.state.messages.at(-1)).toMatchObject({
            role: "assistant",
            errorMessage: error.message,
          });
          agent.state.messages = agent.state.messages.slice(0, -1);
          const result = await recoverAfterTransportDrop({
            run: turn,
            contextRecoveryState,
            replaySafe: true,
            boundaryMaintenance: { error, messages: [...agent.state.messages] },
            continueFromCurrentTranscript: session.continueFromCurrentTranscript,
          });
          expect(result.recovery.action).toBe("retry");
        };
        await submit();
        expect(requests).toHaveLength(0);
        expect(delivery.confirmed).toBe(false);
        await recover();
        await submit();
        expect(delivery.confirmed).toBe(true);
        expect(execute).toHaveBeenCalledOnce();
        expect(requests).toHaveLength(1);
        expect(compacted).toBe(true);
        await recover();
        expect(agent.state.messages.at(-1)).toMatchObject({
          role: "toolResult",
          toolCallId: "call_1",
        });
        await submit();
        expect(agent.state.messages.at(-1)).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
        });
        expect(execute).toHaveBeenCalledOnce();
        expect(requests).toHaveLength(2);
        expect(requests[0]?.split(turn.wavBase64)).toHaveLength(2);
        expect(requests[0]).toContain("old history");
        expect(requests[1]).not.toContain("old history");
        expect(requests[1]).toContain("tool answer");
        expect(requests[1]).not.toContain(turn.wavBase64);
        await expect(
          prepareDictationRoute(run, "main", resolveAudioInputApi(streamFn, model), undefined),
        ).rejects.toThrow(/again as text/);
      });
    },
  );
});
it("reports the cause when the Google request exceeds its limit before or after adding audio", async () => {
  const received: number[] = [];
  await withDictationReceiver(
    (body, res) => {
      received.push(Buffer.byteLength(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(routes[2].response)}\n\n`);
    },
    async (origin) => {
      const { model, run } = fixture("google-generative-ai", origin + "/v1");
      const streamFn = await google();
      const send = async (padding: number, initialPadding = 0) => {
        const transcript = "café";
        const stream = wrapStreamFnWithProviderPromptState({
          streamFn,
          state: {},
          transformPayload: async () => ({
            contents: [{ role: "user", parts: [{ text: transcript + "a".repeat(padding) }] }],
          }),
          effectiveContextTokenBudget: 16000,
        });
        return withDictationAudio(turn, async (delivery) => {
          await prepareDictationRoute(
            run,
            "main",
            resolveAudioInputApi(streamFn, model),
            undefined,
          );
          const result = await withDictationRequest(turn, model, transcript, async () =>
            (
              await stream(
                model,
                {
                  messages: [
                    {
                      role: "user",
                      content: transcript + "a".repeat(initialPadding),
                      timestamp: 1,
                    },
                  ],
                },
                { apiKey: "fixture" },
              )
            ).result(),
          );
          const failure = result.errorMessage;
          let failureKind: unknown;
          if (failure) {
            createAgentLifecycleTerminalBackstop({
              runId: turn.runId,
              sessionKey: turn.sessionKey,
              getLifecycleGeneration: () => "generation",
              resolveTerminationFields: () => ({}),
              onTerminalEvent: ({ data }) => {
                failureKind = projectChatErrorDetail(
                  data.errorObservation,
                )?.providerRuntimeFailureKind;
                expect(readRunFailureCause(data.errorObservation)).toMatchObject({
                  provider: turn.provider,
                  providerRuntimeFailureKind: failureKind,
                });
              },
            }).emit("error", new Error(failure));
          }
          return { confirmed: delivery.confirmed, failureKind, error: failure };
        });
      };
      const success = { confirmed: true, error: undefined };
      expect(await send(0)).toEqual(success);
      const padding = 20_000_000 - received[0]!;
      const oversizedContext = {
        confirmed: false,
        failureKind: "dictation_context_too_large",
        error: expect.stringContaining("Google request body must be smaller than 20000000 bytes"),
      };
      expect(await send(0, 20_000_000)).toEqual(oversizedContext);
      expect(await send(20_000_000)).toEqual(oversizedContext);
      expect(received).toHaveLength(1);
      expect(await send(padding)).toEqual({
        confirmed: false,
        failureKind: "dictation_too_large",
        error: expect.stringContaining("Google request body must be smaller than 20000000 bytes"),
      });
      expect(received).toHaveLength(1);
      expect(await send(padding - 1)).toEqual(success);
      expect(received.slice(1)).toEqual([19_999_999]);
    },
  );
});
it.each([
  { host: "api.openai.com", reasoning: true, supportsTools: true, supported: false },
  { host: "eu.api.openai.com", reasoning: true, supportsTools: undefined, supported: false },
  { host: "api.openai.com", reasoning: true, supportsTools: false, supported: true },
  { host: "api.openai.com", reasoning: false, supportsTools: true, supported: true },
  { host: "fixture.example", reasoning: true, supportsTools: true, supported: true },
])(
  "checks Completions audio before delegation on $host (reasoning=$reasoning, tools=$supportsTools)",
  async ({ host, reasoning, supportsTools, supported }) => {
    const { cfg, row } = fixture("openai-completions", `https://${host}/v1`);
    row.reasoning = reasoning;
    row.compat = { supportsTools };
    expect(await supportsDictationAudio({ cfg, agentId: "main", ...turn })).toStrictEqual(
      supported ? {} : false,
    );
  },
);
it("keeps the effective Completions route through wrappers as tools change", () => {
  const { model } = fixture("openai-completions", "https://api.openai.com/v1");
  model.reasoning = true;
  const stream = createOpenAICompletionsTransportStreamFn();
  const wrapped = inheritAudioInputStream((...args) => stream(...args), stream);
  expect(resolveAudioInputApi(wrapped, model, false)).toBe("openai-completions");
  expect(resolveAudioInputApi(wrapped, model, true)).toBe("openai-responses");
  model.compat = { supportsTools: false };
  expect(resolveAudioInputApi(wrapped, model, true)).toBe("openai-completions");
});
it("reports the inclusive request limit only for an eligible delegated Google transport", async () => {
  const { cfg, row } = fixture("google-generative-ai", "https://fixture.example/v1beta");
  const params = { cfg, agentId: "main", ...turn };
  expect(await supportsDictationAudio(params)).toStrictEqual({ maxRequestBytes: 19_999_999 });
  row.input = ["text"];
  expect(await supportsDictationAudio(params)).toBe(false);
});
it("uses current endpoint input for both preflight and dispatch on an unchanged route", async () => {
  const { resolveRuntimeHooks } = await import("./embedded-agent-runner/model.provider-hooks.js");
  const hooks = resolveRuntimeHooks({ skipAgentDiscovery: true });
  const { cfg, row, model, run } = fixture("openai-completions", "https://fixture.example/v1");
  const params = { cfg, agentId: "main", ...turn };
  const endpointCapabilities = { api: model.api, baseUrl: model.baseUrl, input: ["text"] };
  const resolved = { ...model, endpointCapabilities };
  const prefer = vi.spyOn(hooks, "shouldPreferProviderRuntimeResolvedModel").mockReturnValue(true);
  const prepare = vi.spyOn(hooks, "prepareProviderDynamicModel").mockResolvedValue(resolved);
  try {
    const dispatch = () =>
      withDictationAudio(turn, () =>
        prepareDictationRoute({ ...run, model: resolved }, "main", "openai-completions", undefined),
      );
    expect(await supportsDictationAudio(params)).toBe(false);
    await expect(dispatch()).rejects.toThrow(/again as text/);
    prepare.mockResolvedValueOnce(undefined);
    expect(await supportsDictationAudio(params)).toBe(false);
    await expect(
      withDictationAudio(turn, () =>
        prepareDictationRoute(run, "main", "openai-completions", undefined),
      ),
    ).rejects.toThrow(/again as text/);
    row.input = ["text"];
    endpointCapabilities.input = ["text", "audio"];
    expect(await supportsDictationAudio(params)).toStrictEqual({});
    await expect(dispatch()).resolves.toBeUndefined();
    endpointCapabilities.baseUrl = "https://sibling.example/v1";
    expect(await supportsDictationAudio(params)).toBe(false);
    await expect(dispatch()).rejects.toThrow(/again as text/);
  } finally {
    prepare.mockRestore();
    prefer.mockRestore();
  }
});
it("checks explicit thinking, advertised modalities and string-only routes", async () => {
  const { cfg, row } = fixture("openai-completions", "https://fixture.example/v1");
  const params = { cfg, agentId: "main", ...turn };
  expect(await supportsDictationAudio({ ...params, thinking: "persistent" })).toBe(false);
  expect(await supportsDictationAudio({ ...params, thinking: "high" })).toStrictEqual({});
  row.compat = { requiresStringContent: true };
  expect(await supportsDictationAudio(params)).toBe(false);
  row.compat = undefined;
  row.input = ["text"];
  expect(await supportsDictationAudio(params)).toBe(false);
});
it("keeps a screened chat text only even when the policy starts after preflight", async ({
  onTestFinished,
}) => {
  const audio: boolean[] = [];
  await withDictationReceiver(
    (body, res) => {
      audio.push(body.includes(turn.wavBase64));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(routes[1].response)}\n\ndata: [DONE]\n\n`);
    },
    async (origin) => {
      const { model, cfg, run } = fixture("openai-completions", origin + "/v1");
      const params = { cfg, agentId: "main", ...turn };
      const transport = createOpenAICompletionsTransportStreamFn();
      expect(await supportsDictationAudio(params)).toStrictEqual({});
      await withDictationAudio(turn, async (delivery) => {
        await prepareDictationRoute(run, "main", resolveAudioInputApi(transport, model), undefined);
        const inspect = vi.fn(async () => undefined);
        onTestFinished(resetGlobalHookRunner);
        initializeGlobalHookRunner(
          createMockPluginRegistry([{ hookName: "before_model_request", handler: inspect }]),
        );
        const stream = wrapStreamFnWithModelRequestGate(
          transport,
          { sessionKey: turn.sessionKey },
          "turn",
        );
        const send = async () =>
          (
            await stream(
              model,
              { messages: [{ role: "user", content: "transcript", timestamp: 1 }] },
              { apiKey: "fixture" },
            )
          ).result();
        expect.soft(await supportsDictationAudio(params)).toBe(false);
        const blocked = await withDictationRequest(turn, model, "transcript", send);
        expect(blocked.stopReason).toBe("error");
        expect(delivery.confirmed).toBe(false);
        expect(audio).toEqual([]);
        inspect.mockClear();
        expect((await send()).errorMessage).toBeUndefined();
        expect(inspect).toHaveBeenCalledOnce();
        expect(audio).toEqual([false]);
      });
    },
  );
});

it.each(["rejected", "interrupted", "rewritten"])(
  "keeps delivery unconfirmed and prevents replay when %s",
  async (scenario) => {
    let hits = 0;
    await withDictationReceiver(
      (body, res) => {
        hits++;
        if (scenario === "interrupted") {
          res.destroy();
          return;
        }
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: body } }));
      },
      async (origin) => {
        const { model, run } = fixture("openai-completions", origin + "/v1");
        const streamFn = createOpenAICompletionsTransportStreamFn();
        const stream = wrapStreamFnWithProviderPromptState({
          streamFn,
          state: {},
          effectiveContextTokenBudget: 16000,
        });
        await withDictationAudio(turn, async (delivery) => {
          await prepareDictationRoute(
            run,
            "main",
            resolveAudioInputApi(streamFn, model),
            undefined,
          );
          const result = await (
            await withDictationRequest(turn, model, "transcript", () =>
              stream(
                model,
                {
                  messages: [
                    {
                      role: "user",
                      content: scenario === "rewritten" ? "a different message" : "transcript",
                      timestamp: 1,
                    },
                  ],
                },
                { apiKey: "fixture" },
              ),
            )
          ).result();
          expect(result.stopReason).toBe("error");
          expect(result.errorMessage).not.toContain(turn.wavBase64);
          expect(delivery.confirmed).toBe(false);
          expect(delivery.sizeFailure).toBeUndefined();
          const failure = await recoverAfterTransportDrop({
            run: turn,
            noTools: true,
            assistant: result,
          });
          expect(failure.recovery.action).toBe("proceed");
          expect(await failure.recover()).toEqual({ action: "proceed" });
          expect(failure.continueFromCurrentTranscript).not.toHaveBeenCalled();
          expect(hits).toBe(scenario === "rewritten" ? 0 : 1);
        });
      },
    );
  },
);
it("refuses changed, unavailable and custom routes before starting the stream", async () => {
  const { model, run, row } = fixture("openai-responses", "https://fixture.example/v1");
  await withDictationAudio(turn, async (delivery) => {
    expect(
      withDictationRequest(
        { ...turn, sessionKey: "agent:main:other" },
        model,
        "transcript",
        () => "other",
      ),
    ).toBe("other");
    expect(() => assertDictationSelection(turn, turn.provider, turn.model, "cli")).toThrow(
      /again as text/,
    );
    const custom = Object.assign(
      () => {
        throw new Error("unexpected stream call");
      },
      { audioInputApi: model.api },
    );
    await expect(
      prepareDictationRoute(run, "main", resolveAudioInputApi(custom, model), undefined),
    ).rejects.toThrow(/again as text/);
    await expect(
      prepareDictationRoute(run, "main", "openai-responses", "websocket"),
    ).rejects.toThrow(/again as text/);
    row.input = ["text"];
    await expect(prepareDictationRoute(run, "main", "openai-responses", undefined)).rejects.toThrow(
      /again as text/,
    );
    expect(() => withDictationRequest(turn, model, "transcript", () => "unreachable")).toThrow(
      /again as text/,
    );
    expect(delivery.confirmed).toBe(false);
  });
});
