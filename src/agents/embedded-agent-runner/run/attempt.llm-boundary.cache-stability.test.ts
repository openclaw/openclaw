import path from "node:path";
import { streamOpenAICompletions, streamOpenAIResponses } from "@openclaw/ai/internal/openai";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  captureAnthropicRequest,
  registerParityHostLifecycle,
} from "../../../../packages/ai/src/provider-transport-parity.test-support.js";
import { createOpenAIResponsesTransportStreamFn } from "../../../../packages/ai/src/transports/openai-responses-client.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { cleanupTempDirs } from "../../../../test/helpers/temp-dir.js";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import { loadTranscriptEvents } from "../../../config/sessions/session-accessor.js";
import { buildTimestampPrefix } from "../../../gateway/server-methods/agent-timestamp.js";
import type { Model, UserMessage } from "../../../llm/types.js";
import type { UserTurnInput } from "../../../sessions/user-turn-input.types.js";
import {
  buildLateMediaAttachedProjection,
  createUserTurnTranscriptRecorder,
  mergePreparedUserTurnMessageForRuntime,
} from "../../../sessions/user-turn-transcript.js";
import { persistUserTurnTranscript } from "../../../sessions/user-turn-transcript.test-support.js";
import { captureEnv, setTestEnvValue } from "../../../test-utils/env.js";
import { useSessionStoreTempDirs } from "../../../test-utils/session-state-cleanup.js";
import { buildBundleMcpToolsFromCatalog } from "../../agent-bundle-mcp-materialize.js";
import { createMcpProbeFixture } from "../../agent-bundle-mcp-probe.test-support.js";
import { createSessionMcpRuntime } from "../../agent-bundle-mcp-runtime.js";
import { waitForRuntimeState } from "../../agent-bundle-mcp-stdio.test-support.js";
import {
  applyCodeModeCatalog,
  buildCodeModeCatalogPrompt,
  createCodeModeTools,
} from "../../code-mode.js";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
  OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  relocateCurrentRuntimeContextCarrierToTail,
} from "../../internal-runtime-context.js";
import { Agent, type AgentMessage } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { convertToLlm } from "../../sessions/messages.js";
import { sessionManagerReadInitialContext } from "../../sessions/session-manager-current-turn.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { clearToolSearchCatalog, createToolSearchCatalogRef } from "../../tool-search-catalog.js";
import { buildToolSchemaDirectoryPrompt } from "../../tool-search-directory.js";
import { applyToolSearchCatalog, createToolSearchTools } from "../../tool-search.js";
import type { TranscriptPolicy } from "../../transcript-policy.types.js";
import { wrapStreamFnWithProviderPromptState } from "../provider-prompt-state.js";
import { sanitizeSessionHistory, validateReplayTurns } from "../replay-history.js";
import {
  clearEmbeddedSessionPromptStates,
  persistSessionSystemPrompt,
  retainEmbeddedSessionPromptState,
  prepareSessionSystemPrompt,
} from "../session-prompt-state.js";
import {
  installRuntimeContextMessageForPrompt,
  installModelPromptProjection,
  normalizeMessagesForLlmBoundary,
} from "./attempt-llm-boundary.js";
import { createUserTranscriptContextRegistry } from "./attempt-user-transcript-context-registry.js";
import {
  attachSteeringRuntimeContext,
  buildRuntimeContextCustomMessage,
  buildSystemUpdateMessage,
} from "./runtime-context-prompt.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-99495-boundary-");
const TS = 1717570800000;
const options = { timezone: "UTC" };
const user = (text: string, timestamp = TS): UserMessage => ({
  role: "user",
  content: [{ type: "text", text }],
  timestamp,
});
const answer = makeAgentAssistantMessage({
  content: [{ type: "text", text: "I understand." }],
  timestamp: TS + 1,
});
const model = {
  id: "gpt-5.5",
  name: "GPT-5.5",
  api: "openai-completions",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
} satisfies Model<"openai-completions">;
const carrier = (content: string, timestamp = TS): AgentMessage => ({
  role: "custom",
  customType: OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  content,
  display: false,
  details: { source: "openclaw-runtime-context", runtimeContextCarrier: true },
  timestamp,
});
function toolRound(round: number, api: "openai-completions" | "openai-responses"): AgentMessage[] {
  const id = `call_${round}`;
  return [
    {
      ...answer,
      api,
      provider: model.provider,
      model: model.id,
      stopReason: "toolUse",
      content: [{ type: "toolCall", id, name: "read", arguments: {} }],
      timestamp: TS + round,
    },
    {
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text: `result ${round}` }],
      isError: false,
      timestamp: TS + round,
    },
  ];
}
async function capture(
  api: "openai-completions" | "openai-responses",
  messages: AgentMessage[],
  boundaryOptions: NonNullable<Parameters<typeof normalizeMessagesForLlmBoundary>[1]> = options,
) {
  let captured: Record<string, unknown> | undefined;
  const context = {
    systemPrompt: "Stable system prompt",
    messages: convertToLlm(
      relocateCurrentRuntimeContextCarrierToTail(
        normalizeMessagesForLlmBoundary(messages, boundaryOptions),
      ),
    ),
  };
  const streamOptions = {
    apiKey: ["fixture", "transport", "value"].join("-"),
    cacheRetention: "none" as const,
    onPayload(payload: unknown) {
      captured = payload as Record<string, unknown>;
      throw new Error("stop after payload capture");
    },
  };
  const stream =
    api === "openai-completions"
      ? streamOpenAICompletions({ ...model, api }, context, streamOptions)
      : streamOpenAIResponses({ ...model, api }, context, streamOptions);
  expect((await stream.result()).stopReason).toBe("error");
  return expectDefined(captured, "captured provider payload");
}

describe("prompt-cache boundary regressions", () => {
  let env: ReturnType<typeof captureEnv>;
  beforeEach(() => {
    env = captureEnv(["OPENCLAW_PROMPT_CACHE_ASSERT"]);
    setTestEnvValue("OPENCLAW_PROMPT_CACHE_ASSERT", "1");
  });
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    env.restore();
  });

  for (const api of ["openai-responses", "openai-completions"] as const) {
    it(`${api} appends the changed MCP directory after a list_changed notification`, async ({
      signal,
    }) => {
      const tempDirs: string[] = [];
      const fixture = await createMcpProbeFixture(tempDirs);
      const sessionId = `mcp-list-changed-${api}`;
      const runtime = createSessionMcpRuntime({
        ...fixture.params,
        sessionId,
        cfg: fixture.config(),
        includeServerNames: new Set(["changed"]),
      });
      const manager = SessionManager.inMemory();
      const config = { tools: { toolSearch: { mode: "tools" as const } } };
      const series = {};
      const prefixState = { getToolSeries: () => series };
      const requests: Record<string, unknown>[] = [];
      try {
        for (let turn = 0; turn < 2; turn++) {
          if (turn === 1) {
            await runtime.callTool("changed", "probe", { changeTools: true });
            await waitForRuntimeState(
              () => runtime.peekCatalog() === null,
              "MCP tools/list_changed invalidation",
              signal,
            );
            await runtime.getCatalog();
            await waitForRuntimeState(
              () =>
                runtime.peekCatalog()?.tools.some((tool) => tool.toolName === "updated_probe") ===
                true,
              "refreshed MCP tool list",
              signal,
            );
          }
          const catalog = await runtime.getCatalog();
          expect(catalog.tools.map((tool) => tool.toolName)).toContain(
            turn === 0 ? "probe" : "updated_probe",
          );
          const catalogRef = createToolSearchCatalogRef();
          catalogRef.sessionPinnedToolNames = new Set();
          const context = { config, catalogRef };
          const surface = applyToolSearchCatalog({
            ...context,
            tools: [
              ...createToolSearchTools(context),
              ...buildBundleMcpToolsFromCatalog({ catalog }),
            ],
          });
          const directory = buildToolSchemaDirectoryPrompt(context);
          expect(directory).toContain(turn === 0 ? "changed__probe" : "changed__updated_probe");
          using lease = retainEmbeddedSessionPromptState(sessionId);
          const projection = prepareSessionSystemPrompt({
            state: lease.state,
            routeKey: api,
            systemPrompt: `## Deferred Tools\n${directory}`,
            entries: manager.getBranch(),
          });
          manager.appendMessage(user(`Turn ${turn}`, TS + turn * 60_000));
          if (projection.update) {
            manager.appendMessage(projection.update);
          }
          const requestContext = {
            systemPrompt: projection.systemPrompt,
            tools: surface.tools,
            messages: convertToLlm(
              normalizeMessagesForLlmBoundary(manager.buildSessionContext().messages, {
                inHistorySystemUpdates: api === "openai-responses",
                includeTimestamp: false,
              }),
            ),
          };
          let payload: Record<string, unknown> | undefined;
          const streamOptions = {
            apiKey: "fixture-transport-value",
            cacheRetention: "none" as const,
            onPayload(value: unknown) {
              payload = value as Record<string, unknown>;
              throw new Error("stop after payload capture");
            },
          };
          const stream =
            api === "openai-responses"
              ? await createOpenAIResponsesTransportStreamFn()(
                  { ...model, api, reasoning: true },
                  requestContext,
                  streamOptions,
                )
              : streamOpenAICompletions({ ...model, api }, requestContext, streamOptions);
          expect((await stream.result()).stopReason).toBe("error");
          requests.push(expectDefined(payload, "captured MCP request"));
          const recordPayload = wrapStreamFnWithProviderPromptState({
            state: prefixState,
            effectiveContextTokenBudget: model.contextWindow,
            streamFn: async (requestModel, _context, requestOptions) => {
              await requestOptions?.onPayload?.(payload, requestModel);
              return stream;
            },
          });
          await recordPayload({ ...model, api }, requestContext);
          projection.commit();
          await persistSessionSystemPrompt(lease.state, (customType, data) =>
            manager.appendCustomEntry(customType, data),
          );
          manager.appendMessage({ ...answer, api });
        }
        const [first, second] = requests;
        expect(first).toBeDefined();
        expect(second).toBeDefined();
        const promptKey = api === "openai-responses" ? "instructions" : "messages";
        const historyKey = api === "openai-responses" ? "input" : "messages";
        if (api === "openai-responses") {
          expect(second![promptKey]).toEqual(first![promptKey]);
        }
        expect(second!.tools).toEqual(first!.tools);
        expect(JSON.stringify(second!.tools)).toBe(JSON.stringify(first!.tools));
        const before = first![historyKey] as unknown[];
        const after = second![historyKey] as unknown[];
        expect(after.slice(0, before.length)).toEqual(before);
        expect(JSON.stringify(after.slice(before.length))).toContain("changed__updated_probe");
      } finally {
        await runtime.dispose();
        clearEmbeddedSessionPromptStates([sessionId]);
        cleanupTempDirs(tempDirs);
      }
    });
  }

  describe("in-history prompt updates", () => {
    registerParityHostLifecycle();

    it.each(["anthropic-messages", "openai-responses"] as const)(
      "%s preserves the request prefix across fresh attempts and refreshed prompt sections",
      async (api) => {
        const sessionId = `prompt-update-${api}`;
        const manager = SessionManager.inMemory();
        const requests: Record<string, unknown>[] = [];
        const stableSections = [
          "Skills",
          "Tooling",
          "Memory Recall",
          "Runtime Context",
          "Model Aliases",
          "Other",
        ];
        const dynamicSections = ["Conversation Context", "Subagent Context"];
        try {
          for (let turn = 0; turn < 3; turn++) {
            const catalogRef = createToolSearchCatalogRef();
            const toolContext = { config: { tools: { codeMode: true } }, catalogRef };
            const surface = applyCodeModeCatalog({
              ...toolContext,
              tools: [...createCodeModeTools(toolContext), createStubTool(`fixture_${turn}`)],
            });
            using lease = retainEmbeddedSessionPromptState(sessionId);
            const projection = prepareSessionSystemPrompt({
              state: lease.state,
              routeKey: api,
              systemPrompt:
                stableSections.map((section) => `## ${section}\n${section} ${turn}`).join("\n") +
                SYSTEM_PROMPT_CACHE_BOUNDARY +
                dynamicSections.map((section) => `## ${section}\n${section} ${turn}`).join("\n") +
                `\n## Code Mode Tools\n${buildCodeModeCatalogPrompt(toolContext, catalogRef.current!.entries)}`,
              entries: manager.getBranch(),
            });
            manager.appendMessage(user(`Turn ${turn}`, TS + turn * 60000));
            if (projection.update) {
              manager.appendMessage(projection.update);
            }
            const context = {
              systemPrompt: projection.systemPrompt,
              tools: surface.tools,
              messages: convertToLlm(
                normalizeMessagesForLlmBoundary(manager.buildSessionContext().messages, {
                  inHistorySystemUpdates: true,
                  includeTimestamp: false,
                }),
              ),
            };
            if (api === "anthropic-messages") {
              const request = await captureAnthropicRequest("transport", {
                model: { id: "claude-opus-5" },
                cacheRetention: "none",
                context,
              });
              requests.push(request.payload);
            } else {
              const result = await createOpenAIResponsesTransportStreamFn()(
                { ...model, api, reasoning: true },
                context,
                {
                  apiKey: "fixture-transport-value",
                  onPayload(payload) {
                    requests.push(payload as Record<string, unknown>);
                    throw new Error("stop after payload capture");
                  },
                },
              );
              expect((await result.result()).stopReason).toBe("error");
            }
            clearToolSearchCatalog({ catalogRef });
            projection.commit();
            await persistSessionSystemPrompt(lease.state, (customType, data) =>
              manager.appendCustomEntry(customType, data),
            );
            manager.appendMessage({
              ...answer,
              api,
              provider: api === "anthropic-messages" ? "anthropic" : "openai",
              model: api === "anthropic-messages" ? "claude-opus-5" : model.id,
            });
          }
          const first = expectDefined(requests[0], "first request");
          const promptKey = api === "anthropic-messages" ? "system" : "instructions";
          const historyKey = api === "anthropic-messages" ? "messages" : "input";
          expect(first[promptKey]).toBeDefined();
          for (let turn = 1; turn < requests.length; turn++) {
            const previous = requests[turn - 1]!;
            const next = requests[turn]!;
            expect(next[promptKey]).toEqual(first[promptKey]);
            expect(JSON.stringify(next.tools)).toBe(JSON.stringify(first.tools));
            const before = previous[historyKey];
            const after = next[historyKey];
            if (!Array.isArray(before) || !Array.isArray(after)) {
              throw new Error("Expected request message arrays");
            }
            expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
            expect(after.at(-1)).toMatchObject({
              role: api === "anthropic-messages" ? "system" : "developer",
            });
            for (const section of [...stableSections, ...dynamicSections]) {
              expect(JSON.stringify(after.at(-1))).toContain(`${section} ${turn}`);
            }
            expect(JSON.stringify(after.at(-1))).toContain(`fixture_${turn}`);
          }
        } finally {
          clearEmbeddedSessionPromptStates([sessionId]);
        }
      },
    );
  });

  it("rejects unknown session projection versions before submitting history", () => {
    expect(() => normalizeMessagesForLlmBoundary([], { sessionVersion: 99 })).toThrow(
      "Unsupported session prompt projection version",
    );
  });

  describe("cross-run failure and queued-input replay", () => {
    registerParityHostLifecycle();

    it.each([
      { api: "openai-responses", stopReason: "error", contentKind: "partial" },
      { api: "openai-responses", stopReason: "error", contentKind: "completed-tool" },
      { api: "openai-responses", stopReason: "error", contentKind: "unfinished-tool-only" },
      { api: "anthropic-messages", stopReason: "error", contentKind: "completed-tool" },
    ] as const)(
      "$api preserves $contentKind $stopReason history through cold replay",
      async ({ api, stopReason, contentKind }) => {
        const staged = user("Staged follow-up", TS + 2);
        const operator = {
          ...buildSystemUpdateMessage("Current operator facts", "runtime-context", true),
          timestamp: TS + 3,
        };
        const failed = {
          ...answer,
          api,
          provider: api === "anthropic-messages" ? "anthropic" : "openai",
          model: api === "anthropic-messages" ? "claude-opus-5" : model.id,
          stopReason,
          content: [
            ...(contentKind === "unfinished-tool-only"
              ? []
              : [
                  {
                    type: "text" as const,
                    text: "Incomplete answer",
                  },
                ]),
            ...(contentKind === "completed-tool" || contentKind === "unfinished-tool-only"
              ? [
                  {
                    type: "toolCall" as const,
                    id: "call_fixture",
                    name: "read",
                    arguments: {},
                  },
                ]
              : []),
          ],
          errorMessage: "private provider diagnostic",
          __openclaw: { runId: "first-run", itemId: "first-item" },
        };
        const messages = [
          user("First question"),
          failed,
          ...(contentKind === "completed-tool"
            ? [
                {
                  role: "toolResult" as const,
                  toolCallId: "call_fixture",
                  toolName: "read",
                  content: [{ type: "text" as const, text: "Read result" }],
                  isError: false,
                  timestamp: TS + 1,
                },
              ]
            : []),
          {
            ...answer,
            api,
            provider: failed.provider,
            model: failed.model,
            content: [{ type: "text" as const, text: "Recovered reply." }],
            __openclaw: { runId: "recovered-run", itemId: "recovered-item" },
          },
          staged,
          operator,
        ];
        const boundaryOptions = {
          ...options,
          sessionVersion: 4,
          inHistorySystemUpdates: true,
          appendOnlyRuntimeContext: true,
        };
        const captureRequest = async (history: AgentMessage[]) => {
          const context = {
            systemPrompt: "Stable system prompt",
            messages: convertToLlm(normalizeMessagesForLlmBoundary(history, boundaryOptions)),
          };
          if (api === "openai-responses") {
            let payload: Record<string, unknown> | undefined;
            const stream = await createOpenAIResponsesTransportStreamFn()(
              { ...model, api, reasoning: true },
              context,
              {
                apiKey: "fixture-transport-value",
                onPayload(value) {
                  payload = value as Record<string, unknown>;
                  throw new Error("stop after payload capture");
                },
              },
            );
            expect((await stream.result()).stopReason).toBe("error");
            return expectDefined(payload, "captured native Responses payload");
          }
          return (
            await captureAnthropicRequest("transport", {
              model: { id: "claude-opus-5" },
              cacheRetention: "none",
              context,
            })
          ).payload;
        };
        const firstBoundary = convertToLlm(
          normalizeMessagesForLlmBoundary(messages, boundaryOptions),
        );
        const first = await captureRequest(messages);
        const manager = SessionManager.inMemory();
        for (const message of messages) {
          manager.appendMessage(message);
        }
        manager.appendMessage(answer);
        manager.appendMessage(user("Next run", TS + 60000));
        const policy: TranscriptPolicy = {
          sanitizeMode: "images-only",
          sanitizeToolCallIds: false,
          preserveNativeAnthropicToolUseIds: api === "anthropic-messages",
          repairToolUseResultPairing: true,
          preserveSignatures: api === "anthropic-messages",
          appendOnlyRuntimeContext: true,
          inHistorySystemUpdates: true,
          dropThinkingBlocks: false,
          applyGoogleTurnOrdering: false,
          validateGeminiTurns: false,
          validateAnthropicTurns: api === "anthropic-messages",
          allowSyntheticToolResults: true,
        };
        const restored = await manager[sessionManagerReadInitialContext]();
        expect(restored.messages.every(Object.isFrozen)).toBe(true);
        const restoredAssistant = restored.messages.find((message) => message.role === "assistant");
        expect(
          Object.isFrozen(expectDefined(restoredAssistant, "restored assistant").content),
        ).toBe(true);
        const sanitized = await sanitizeSessionHistory({
          messages: restored.messages,
          modelApi: api,
          policy,
          sessionManager: manager,
          sessionId: `failed-replay-${api}`,
        });
        const replayed = await validateReplayTurns({ messages: sanitized, modelApi: api, policy });
        // Observation uses this sequence before provider encoding, so it must be
        // stable even when the transport omits an empty failed assistant.
        expect(
          convertToLlm(normalizeMessagesForLlmBoundary(replayed, boundaryOptions)).slice(
            0,
            firstBoundary.length,
          ),
        ).toEqual(firstBoundary);
        const second = await captureRequest(replayed);
        const field = api === "anthropic-messages" ? "messages" : "input";
        const before = first[field] as unknown[];
        const after = second[field] as unknown[];
        expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
        expect(before).toContainEqual(
          expect.objectContaining({
            role: api === "anthropic-messages" ? "system" : "developer",
            content: [
              {
                type: api === "anthropic-messages" ? "text" : "input_text",
                text: "Current operator facts",
              },
            ],
          }),
        );
        expect(JSON.stringify(before)).toContain("Staged follow-up");
        for (const value of [
          "private provider diagnostic",
          "first-run",
          "first-item",
          "recovered-run",
          "recovered-item",
        ]) {
          expect(JSON.stringify(first)).not.toContain(value);
          expect(JSON.stringify(second)).not.toContain(value);
        }
        expect(failed.errorMessage).toBe("private provider diagnostic");
      },
    );
  });

  it("escapes literal delimiter mentions by session version without rewriting transcript bytes", () => {
    const text = `Quote ${INTERNAL_RUNTIME_CONTEXT_BEGIN} and ${INTERNAL_RUNTIME_CONTEXT_END} literally.`;
    const input: AgentMessage[] = [{ role: "user", content: text, timestamp: TS }];
    for (const sessionVersion of [3, 4]) {
      const boundaryOptions = {
        sessionVersion,
        appendOnlyRuntimeContext: true,
        includeTimestamp: false,
      };
      const expected =
        sessionVersion === 4
          ? "Quote [[OPENCLAW_INTERNAL_CONTEXT_BEGIN]] and [[OPENCLAW_INTERNAL_CONTEXT_END]] literally."
          : text;
      const current = normalizeMessagesForLlmBoundary(input, boundaryOptions);
      const history = normalizeMessagesForLlmBoundary(
        [...input, user("next", TS + 60000)],
        boundaryOptions,
      );
      expect(current[0]).toMatchObject({ role: "user", content: expected });
      expect(history[0]).toMatchObject({ role: "user", content: expected });
      expect(normalizeMessagesForLlmBoundary(current, boundaryOptions)).toEqual(current);
    }
    expect(input).toEqual([{ role: "user", content: text, timestamp: TS }]);
  });

  it("keeps every sent fingerprint stable and appends one late-media turn", async () => {
    const dir = sessionDirs.make();
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      cwd: dir,
      sessionEntry: undefined,
      sessionId: "session-99495",
      sessionKey: "agent:main:cache-99495",
      storePath: path.join(dir, "sessions.json"),
    };
    const input = { text: "describe this", timestamp: TS, idempotencyKey: "cache-99495:user" };
    const { promise: started, resolve: markStarted } = createDeferred();
    const { promise: media, resolve: resolveMedia } = createDeferred<UserTurnInput>();
    const recorder = createUserTurnTranscriptRecorder({
      input,
      target,
      resolveInput: async () => {
        markStarted();
        return await media;
      },
    });
    const persistence = recorder.persistFallback();
    await started;
    await persistUserTurnTranscript({ ...target, input });
    recorder.markRuntimePersisted(recorder.message);
    const runtimeMessage = mergePreparedUserTurnMessageForRuntime({
      runtimeMessage: user(input.text),
      preparedMessage: recorder.message,
    });
    const sent = normalizeMessagesForLlmBoundary([runtimeMessage], options);
    recorder.markSentToProvider?.();
    const mediaPath = path.join(dir, "image.png");
    resolveMedia({ ...input, media: [{ path: mediaPath, contentType: "image/png" }] });
    await persistence;
    const persisted = (await loadTranscriptEvents(target))
      .map((entry) => entry as { message?: AgentMessage })
      .flatMap((entry) => (entry.message ? [entry.message] : []));
    const next = normalizeMessagesForLlmBoundary(persisted, options);
    const late = expectDefined(persisted.at(-1), "persisted late-media turn");
    expect(next).toHaveLength(sent.length + 1);
    expect(next.slice(0, sent.length)).toEqual(sent);
    expect(late).toMatchObject({ content: "", __openclaw: { lateMedia: true } });
    expect(next.at(-1)).toMatchObject({
      content: `${buildTimestampPrefix(new Date(TS), options)}[media attached: ${mediaPath}]`,
    });
    const projection = buildLateMediaAttachedProjection(late);
    expect(projection.text).toBe(`[media attached: ${mediaPath}]`);
    expect(projection.media).toEqual([
      expect.objectContaining({ path: mediaPath, contentType: "image/png", kind: "image" }),
    ]);
  });

  it("preserves the full-history provider prefix through a completed tool loop on the next user turn", async () => {
    const active = [
      carrier("sender=Bob"),
      user("Check the deployment."),
      ...toolRound(1, "openai-completions"),
    ];
    const previous = await capture("openai-completions", active);
    const next = await capture("openai-completions", [
      ...active,
      answer,
      carrier("new metadata", TS + 60000),
      user("next request", TS + 60000),
    ]);
    const previousMessages = previous.messages as unknown[];
    const nextMessages = next.messages as unknown[];
    expect(nextMessages.slice(0, previousMessages.length - 1)).toEqual(
      previousMessages.slice(0, -1),
    );
    expect(JSON.stringify(previousMessages.at(-1))).toContain("sender=Bob");
    expect(JSON.stringify(nextMessages)).not.toContain("sender=Bob");
  });

  it("keeps batched steering context with its owning user through Responses conversion", async () => {
    const firstSteering = user("first steering user", TS + 60000);
    attachSteeringRuntimeContext(firstSteering, {
      text: "first steering context",
      fragments: [{ kind: "conversation-data", text: "first steering context" }],
    });
    const secondSteering = user("second steering user", TS + 120000);
    attachSteeringRuntimeContext(secondSteering, {
      text: "second steering context",
      fragments: [{ kind: "conversation-data", text: "second steering context" }],
    });

    const request = await capture("openai-responses", [
      carrier("original context"),
      user("original question"),
      { ...answer, api: "openai-responses", provider: model.provider, model: model.id },
      firstSteering,
      secondSteering,
    ]);
    const input = JSON.stringify(request.input);
    const orderedText = [
      "original question",
      "I understand.",
      "first steering user",
      "first steering context",
      "second steering user",
      "second steering context",
    ];
    let previousIndex = -1;
    for (const text of orderedText) {
      const index = input.indexOf(text);
      expect(index, text).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
  });

  it("keeps persisted group sender bytes identical from the active array form to historical replay", () => {
    const runtimeMessage = user("The launch is Friday");
    const transcriptMessage = {
      ...runtimeMessage,
      content: "The launch is Friday",
      __openclaw: { senderId: "alice-id", senderName: "Alice", senderUsername: "alice" },
    };
    const boundaryOptions = {
      ...options,
      userTranscriptContexts: [{ runtimeMessage, transcriptMessage }],
    };
    const current = normalizeMessagesForLlmBoundary([runtimeMessage], boundaryOptions);
    const historical = normalizeMessagesForLlmBoundary(
      [transcriptMessage, answer, user("Who said that?", TS + 60000)],
      options,
    );
    const currentContent = current[0]?.role === "user" ? current[0].content : undefined;
    const historicalContent = historical[0]?.role === "user" ? historical[0].content : undefined;
    expect(currentContent).toEqual(historicalContent);
    expect(current[0]).toMatchObject({ content: expect.stringContaining('"name":"Alice"') });
    expect(normalizeMessagesForLlmBoundary(current, boundaryOptions)).toEqual(current);
  });
});

function createSession() {
  return {
    get messages() {
      return this.agent.state.messages;
    },
    agent: {
      state: { messages: [] as AgentMessage[] },
      continue: async () => undefined,
      transformContext: async (messages: AgentMessage[]) => messages,
    },
  };
}
const originalUser = (): UserMessage => ({ role: "user", content: "original", timestamp: 1 });
const steeringUser = (): UserMessage => ({ role: "user", content: "steering", timestamp: 1 });
const installPrompt = (session: Parameters<typeof installModelPromptProjection>[0]["session"]) =>
  installModelPromptProjection({
    session,
    transcriptPrompt: "original",
    prependContext: "before",
    shouldCapturePrompt: () => true,
  });
const runtimeContext = () =>
  expectDefined(buildRuntimeContextCustomMessage("original context"), "runtime context fixture");

describe("active prompt steering context", () => {
  it("restores the unkeyed source user after an existing context hook projects it", async () => {
    const original = originalUser();
    const steering = steeringUser();
    const session = createSession();
    session.agent.transformContext = async (messages) =>
      messages.map((message) =>
        message.role === "user" ? { ...message, content: "projected" } : message,
      );
    const originalTransform = session.agent.transformContext;
    const cleanupPrompt = installPrompt(session);
    const message = runtimeContext();
    const cleanup = installRuntimeContextMessageForPrompt({ session, message });
    session.agent.state.messages.push(original);
    normalizeMessagesForLlmBoundary(await session.agent.transformContext(session.messages));
    session.agent.state.messages = [original, steering];
    await session.agent.continue();
    const retry = session.messages;
    cleanup();
    cleanupPrompt();
    expect(retry).toEqual([message, original, steering]);
    expect(session.agent.transformContext).toBe(originalTransform);
    expect(session.messages).toEqual([original, steering]);
  });

  it("keeps steering context through tool use and retires it after a settled answer", () => {
    const first = steeringUser();
    attachSteeringRuntimeContext(first, { text: "first quoted context" });
    const second = { ...steeringUser(), timestamp: 2 };
    attachSteeringRuntimeContext(second, { text: "second quoted context" });
    const toolUse = createAssistant(testModel, []);
    toolUse.stopReason = "toolUse";

    expect(JSON.stringify(normalizeMessagesForLlmBoundary([first, toolUse]))).toContain(
      "first quoted context",
    );
    for (const stopReason of ["error", "aborted"] as const) {
      const failed = createAssistant(testModel, []);
      failed.stopReason = stopReason;
      const retry = JSON.stringify(normalizeMessagesForLlmBoundary([first, second, failed]));
      expect(retry).toContain("first quoted context");
      expect(retry).toContain("second quoted context");
    }

    const settled = createAssistant(testModel, [{ type: "text", text: "done" }]);
    const third = { ...steeringUser(), timestamp: 3 };
    attachSteeringRuntimeContext(third, { text: "third quoted context" });
    const next = JSON.stringify(normalizeMessagesForLlmBoundary([first, second, settled, third]));
    expect(next).not.toContain("first quoted context");
    expect(next).not.toContain("second quoted context");
    expect(next).toContain("third quoted context");
  });

  it("keeps keyless context on the original prompt through pre-prompt rebuilding and initial steering", async () => {
    const manager = SessionManager.inMemory();
    const kept = manager.appendMessage({ role: "user", content: "older request", timestamp: 1 });
    const requests: string[] = [];
    const agent = new Agent({
      initialState: { model: testModel, messages: manager.buildSessionContext().messages },
      convertToLlm: (messages) => convertToLlm(normalizeMessagesForLlmBoundary(messages)),
      streamFn: (activeModel, context) => {
        requests.push(JSON.stringify(context.messages));
        return createAssistantResultStream(
          createAssistant(activeModel, [{ type: "text", text: "done" }]),
        );
      },
    });
    const session = {
      agent,
      get messages() {
        return agent.state.messages;
      },
    };
    const originalPrompt = agent.prompt.bind(agent);
    agent.prompt = originalPrompt;
    const cleanupPrompt = installPrompt(session);
    const message = runtimeContext();
    const cleanupCarrier = installRuntimeContextMessageForPrompt({ session, message });
    const retainedPrompt = agent.prompt.bind(agent);
    manager.appendCompaction("Older history summarized.", kept, 100);
    agent.state.messages = manager.buildSessionContext().messages;
    agent.steer({ role: "user", content: "steering", timestamp: 2 });
    await agent.prompt({ role: "user", content: "original", timestamp: 2 });
    const activeMessages = agent.state.messages;
    cleanupCarrier();
    cleanupPrompt();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("before\\n\\noriginal");
    expect(requests[0]).not.toContain("before\\n\\nsteering");
    expect(activeMessages).toContain(message);
    expect(agent).toHaveProperty("prompt", originalPrompt);
    await retainedPrompt("later");
    expect(agent.state.messages).not.toContain(message);
  });

  it.each(["keyless", "rewritten key"])(
    "restores the original %s transcript user after actual compaction",
    async (mode) => {
      const original = originalUser();
      const manager = SessionManager.inMemory();
      const contexts = createUserTranscriptContextRegistry();
      const session = createSession();
      const message = runtimeContext();
      const cleanupPrompt = installPrompt(session);
      const cleanup = installRuntimeContextMessageForPrompt({
        session,
        message,
        ...(mode === "rewritten key" ? { persistedUserIdempotencyKey: "before-hook-key" } : {}),
      });
      session.agent.state.messages.push(original);
      await session.agent.transformContext(session.messages);
      const capturedPrompt = session.messages.at(-1);
      if (capturedPrompt?.role !== "user") {
        throw new Error("Expected the captured source user prompt");
      }
      const persisted = manager.appendMessageWithTranscriptAnchor({
        ...capturedPrompt,
        ...(mode === "keyless" ? {} : { idempotencyKey: "canonical-key" }),
      });
      contexts.record(original, persisted.message);
      normalizeMessagesForLlmBoundary(await session.agent.transformContext(session.messages), {
        userTranscriptContexts: contexts.list(),
      });
      const steering = manager.appendMessageWithTranscriptAnchor(steeringUser());
      manager.appendCompaction("Earlier context was summarized.", persisted.entryId, 100);
      session.agent.state.messages = manager.buildSessionContext().messages;
      await session.agent.continue();
      const retry = session.messages;
      const projected = normalizeMessagesForLlmBoundary(
        await session.agent.transformContext(retry),
      );
      cleanup();
      cleanupPrompt();
      expect(persisted.message).not.toBe(original);
      expect(retry.slice(-3)).toEqual([message, persisted.message, steering.message]);
      expect(projected.at(-2)).toMatchObject({ content: "before\n\noriginal" });
      expect(projected.at(-1)).toBe(steering.message);
      expect(session.messages).not.toContain(message);
    },
  );

  it("does not adopt same-time steering after compaction removes the owned prompt", async () => {
    const original = originalUser();
    const session = createSession();
    const cleanupPrompt = installPrompt(session);
    const cleanupCarrier = installRuntimeContextMessageForPrompt({
      session,
      message: runtimeContext(),
    });
    session.agent.state.messages.push(original);
    await session.agent.transformContext(session.messages);
    const manager = SessionManager.inMemory();
    manager.appendMessage(original);
    const kept = manager.appendMessageWithTranscriptAnchor(steeringUser());
    manager.appendCompaction("Original request was summarized.", kept.entryId, 100);
    session.agent.state.messages = manager.buildSessionContext().messages;
    await session.agent.continue();
    const projected = await session.agent.transformContext(session.messages);
    cleanupCarrier();
    cleanupPrompt();
    expect(projected.at(-1)).toBe(kept.message);
  });

  it("preserves user metadata through steering and runtime-context cleanup", () => {
    const session = createSession();
    const message = runtimeContext();
    const cleanup = installRuntimeContextMessageForPrompt({ session, message });
    const promptText =
      'Conversation info: ⟦openclaw:ctx⟧\n```json\n{"channel":"discord"}\n```\n\nOriginal ask';
    session.agent.state.messages.push({
      role: "user",
      content: promptText,
      timestamp: 1717574460000,
    });
    const boundaryOptions = {
      timezone: "UTC",
      currentUserTimestampOverride: { timestamp: 1717570800000, text: promptText },
    };
    const project = () =>
      relocateCurrentRuntimeContextCarrierToTail(
        normalizeMessagesForLlmBoundary(session.messages, boundaryOptions),
      );
    const prefix = project();
    session.agent.state.messages.push(makeUserMessage("new requirement", 1717570860000));
    const steered = project();
    cleanup();
    expect(steered.slice(0, prefix.length)).toEqual(prefix);
    expect(steered.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringContaining("new requirement"),
    });
    expect(session.messages).not.toContain(message);
    expect(project()[0]).toMatchObject({
      content: expect.stringContaining("Conversation info:"),
    });
    session.agent.state.messages.unshift(message);
    expect(project()).not.toContain(message);
  });
});
