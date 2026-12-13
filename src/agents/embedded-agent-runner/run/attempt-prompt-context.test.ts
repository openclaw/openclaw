import { supportsNativeOpenAIResponsesEndpoint } from "@openclaw/ai/internal/openai-responses-payload-policy";
import { QUEUED_USER_MESSAGE_MARKER } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureAnthropicRequest,
  registerParityHostLifecycle,
} from "../../../../packages/ai/src/provider-transport-parity.test-support.js";
import { buildSourceConversationContext } from "../../../auto-reply/reply/groups.js";
import { buildInboundUserContext } from "../../../auto-reply/reply/inbound-meta.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import type { SessionSystemPromptReport } from "../../../config/sessions/types.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { addSession, appendOutput, deleteSession } from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { buildCurrentTurnInstructions } from "../../internal-runtime-context.js";
import * as mediaTaskStatus from "../../media-generation-task-status.js";
import type { AgentMessage } from "../../runtime/index.js";
import { convertToLlm } from "../../sessions/messages.js";
import { resetSubagentRegistryForTests } from "../../subagents/registry/subagent-registry.test-helpers.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { registerHeadlessToolSearchCatalog } from "../../tool-search-catalog.js";
import {
  buildRunGrantedToolDirectory,
  NO_RUN_GRANTED_TOOLS,
  RUN_GRANTED_TOOLS_HEADING,
} from "../../tool-search-directory.js";
import type { ToolSearchCatalogRef } from "../../tool-search-types.js";
import { resolveTranscriptPolicy } from "../../transcript-policy.js";
import type { ToolResultPromptProjectionState } from "../session-prompt-state.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const hoisted = vi.hoisted(() => ({
  info: vi.fn(),
  reconcileToolResultPromptProjectionState: vi.fn(),
  resolveLiveToolResultAggregateMaxChars: vi.fn(() => 200),
  resolveLiveToolResultMaxChars: vi.fn(() => 100),
  truncateOversizedToolResultsInMessages: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("../logger.js", () => ({
  log: { info: hoisted.info, warn: hoisted.warn },
}));
// mock-isolation: Control projection decisions without the runtime truncation state.
vi.mock("../tool-result-truncation.js", () => ({
  resolveLiveToolResultAggregateMaxChars: hoisted.resolveLiveToolResultAggregateMaxChars,
  resolveLiveToolResultMaxChars: hoisted.resolveLiveToolResultMaxChars,
  reconcileToolResultPromptProjectionState: hoisted.reconcileToolResultPromptProjectionState,
  truncateOversizedToolResultsInMessages: hoisted.truncateOversizedToolResultsInMessages,
}));

import { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
import { prepareEmbeddedAttemptPromptContext as prepareContext } from "./attempt-prompt-build.js";
import { buildSystemUpdateMessage } from "./runtime-context-prompt.js";

const temporalContext = "## Temporal Context\nCurrent date: 2026-10-09\nTime zone: UTC";
const inboundRuntimeContext = `Conversation info: channel=telegram\n\n${temporalContext}`;

const messages = [
  {
    role: "user",
    content: [{ type: "text", text: "Previous request" }],
    timestamp: 100,
  },
] as AgentMessage[];

const projectionState: ToolResultPromptProjectionState = {
  replacements: new Map(),
  frozen: new Set(),
  ambiguousBaseKeys: new Set(),
  restoredCacheTtl: new Map(),
  sourceHashByKey: new Map(),
};

function createAttempt(overrides?: Partial<EmbeddedRunAttemptParams>) {
  return {
    config: { agents: { defaults: { userTimezone: "UTC" } } },
    contextTokenBudget: 32_000,
    currentInboundContext: {
      text: "Conversation info: channel=telegram",
    },
    currentInboundEventKind: "user_request",
    sessionId: "session-1",
    sessionKey: "agent:main:session-1",
    suppressNextUserMessagePersistence: false,
    ...overrides,
  } as EmbeddedRunAttemptParams;
}

type PromptInput = Parameters<typeof prepareContext>[0]["prompt"];

function createPrompt(overrides?: Partial<PromptInput>): PromptInput {
  return {
    effectivePrompt: "Visible request",
    effectiveTranscriptPrompt: "Visible request",
    ...overrides,
  };
}

function createInput(options?: {
  attempt?: EmbeddedRunAttemptParams;
  messages?: AgentMessage[];
  preparedUserTurnMessage?: AgentMessage;
  prompt?: ReturnType<typeof createPrompt>;
  report?: SessionSystemPromptReport;
}) {
  const replaceSessionMessages = vi.fn();
  const report = options?.report ?? ({} as SessionSystemPromptReport);
  const attempt = options?.attempt ?? createAttempt({ trigger: "user" });
  setRuntimeConfigSnapshot(attempt.config ?? {});
  return {
    input: {
      attempt,
      capabilityToolNames: new Set<string>(),
      includeBoundaryTimestamp: false,
      isRawModelRun: false,
      messages: options?.messages ?? messages,
      preparedUserTurnMessage:
        options?.preparedUserTurnMessage ??
        ({ role: "user", content: "Visible request", timestamp: 123 } as AgentMessage),
      prompt: options?.prompt ?? createPrompt(),
      replaceSessionMessages,
      sessionAgentId: "agent-1",
      systemPromptReport: report,
      systemPromptText: "Base system prompt",
      toolResultPromptProjectionState: projectionState,
    },
    replaceSessionMessages,
    report,
  };
}

beforeEach(async () => {
  setRuntimeConfigSnapshot({ agents: { defaults: { userTimezone: "UTC" } } });
  vi.clearAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-09T12:00:00Z"));
  vi.spyOn(mediaTaskStatus, "buildMediaTaskRuntimeContext").mockResolvedValue(undefined);
  await resetSubagentRegistryForTests({ persist: false });
  hoisted.reconcileToolResultPromptProjectionState.mockReset();
  hoisted.truncateOversizedToolResultsInMessages.mockImplementation((inputMessages) => ({
    messages: inputMessages,
    truncatedCount: 0,
    aggregateTruncatedCount: 0,
    aggregatePressureEngaged: false,
    aggregateBudgetChars: 200,
  }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  deleteSession("exec-a");
  deleteSession("exec-z");
  await resetSubagentRegistryForTests({ persist: false });
  clearRuntimeConfigSnapshot();
});

describe("prepareEmbeddedAttemptPromptContext", () => {
  registerParityHostLifecycle();

  it.each([
    ["Pacific/Kiritimati", "2026-12-04T12:15:13.046Z", "Sat 2026-12-05 02:15"],
    ["Pacific/Chatham", "2026-12-04T12:16:12.972Z", "Sat 2026-12-05 02:01"],
    [undefined, "2026-12-04T12:15:13.046Z", "Fri 2026-12-04 12:15"],
  ] as const)("grounds the request in its own arrival calendar (%s)", async (zone, at, stamp) => {
    const timestamp = Date.parse(at);
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: "Visible request", timestamp, transport: { senderTimeZone: zone } },
      target: () => undefined,
    });
    const user = (await recorder.resolveMessage())!;
    const { input } = createInput({
      attempt: createAttempt({
        currentInboundContext: buildInboundUserContext(
          { SenderTimeZone: zone, Timestamp: user.timestamp },
          { timezone: "UTC" },
        ),
        userTurnTranscriptRecorder: recorder,
      }),
      preparedUserTurnMessage: user,
    });
    for (const now of [at, "2026-12-09T12:00:00Z"]) {
      vi.mocked(Date.now).mockReturnValue(Date.parse(now));
      const prepared = await prepareContext({
        ...input,
        boundaryTimezone: "UTC",
        includeBoundaryTimestamp: true,
      });
      const temporal = prepared.runtimeContextMessageForCurrentTurn?.content;
      expect
        .soft(temporal)
        .toContain(
          `Current date: ${zone ? "2026-12-05" : now.slice(0, 10)}\nTime zone: ${zone ?? "UTC"}`,
        );
      if (zone) {
        expect.soft(temporal).toContain(stamp);
        expect.soft(temporal).not.toContain("Current date: 2026-12-04");
      }
      expect.soft(prepared.llmBoundaryPromptForPrecheck).toContain(stamp);
      expect.soft(normalizeMessagesForLlmBoundary([user], { timezone: "UTC" })[0]).toMatchObject({
        content: expect.stringContaining(stamp),
      });
    }
  });

  it.each([3, 4])(
    "reports unavailable MCP servers only in the current version %i turn without rewriting history",
    async (sessionVersion) => {
      const fixture = createInput();
      const history = JSON.stringify(fixture.input.messages);
      const prepared = await prepareContext({
        ...fixture.input,
        sessionVersion,
        mcpDiagnostics: [
          {
            serverName: "fixture",
            safeServerName: "fixture",
            launchSummary: "synthetic server",
            message: "MCP tool listing timed out after 10000ms",
          },
        ],
      });
      expect(prepared.runtimeContextMessageForCurrentTurn?.content).toContain(
        "MCP server fixture unavailable: MCP tool listing timed out after 10000ms",
      );
      expect(prepared.runtimeContextMessageForCurrentTurn?.content).toContain(
        "openclaw mcp status --verbose",
      );
      expect(JSON.stringify(fixture.input.messages)).toBe(history);
      expect(prepared.systemPromptForHook).toBe("Base system prompt");
      const recovered = await prepareContext({ ...fixture.input, sessionVersion });
      expect(recovered.runtimeContextMessageForCurrentTurn?.content).not.toContain(
        "MCP server fixture unavailable",
      );
    },
  );

  it("preserves fallback context envelopes and canonical input across route switches and replay", async () => {
    const original = "Describe the attached landscape.";
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: original, idempotencyKey: "fallback-envelope:user", timestamp: 123 },
      target: () => undefined,
    });
    recorder.markSentToProvider?.();
    const canonicalUser: AgentMessage = {
      ...recorder.message!,
      content: [
        { type: "text", text: original },
        { type: "image", data: "aW1n", mimeType: "image/png" },
      ],
    };
    const initialContext = buildSystemUpdateMessage(
      "Original runtime facts",
      "runtime-context",
      true,
    );
    const fixture = createInput({
      attempt: createAttempt({ userTurnTranscriptRecorder: recorder, fallbackActive: true }),
      preparedUserTurnMessage: canonicalUser,
      messages: [canonicalUser, initialContext],
      prompt: createPrompt({
        effectivePrompt: original,
        effectiveTranscriptPrompt: original,
        promptBuildAppendContext: "Use the fallback route's current instructions.",
      }),
    });
    const prepared = await prepareContext({
      ...fixture.input,
      sessionVersion: 4,
    });
    const fallback = prepared.runtimeContextMessageForCurrentTurn!;
    expect(prepared.isDispatchedCanonicalFallback).toBe(true);
    expect(fallback.details).toMatchObject({ replay: "append" });
    const source = [...fixture.input.messages, fallback];
    const before = JSON.stringify(source);
    const capture = async (native: boolean, history = source) => {
      const { payload } = await captureAnthropicRequest("provider", {
        model: {
          id: "claude-opus-5-5",
          baseUrl: native ? "https://api.anthropic.com" : "https://proxy.example/v1",
          input: ["text", "image"],
        },
        cacheRetention: "none",
        context: {
          systemPrompt: "Stable system prompt",
          messages: convertToLlm(
            normalizeMessagesForLlmBoundary(history, {
              sessionVersion: 4,
              includeTimestamp: false,
            }),
          ),
        },
      });
      if (!Array.isArray(payload.messages)) {
        throw new Error("Expected serialized provider messages");
      }
      expect(
        JSON.stringify(payload.messages).match(/Describe the attached landscape\./g),
      ).toHaveLength(1);
      expect(JSON.stringify(payload.messages).match(/"type":"image"/g)).toHaveLength(1);
      return payload.messages;
    };
    const native = await capture(true);
    expect(native.at(-1)).toEqual({
      role: "user",
      content: `OpenClaw runtime context:\n${fallback.content}\nEnd OpenClaw runtime context.`,
    });
    const proxy = await capture(false);
    expect(proxy).toEqual(native);
    expect(await capture(true)).toEqual(native);
    const replay = await capture(false, [
      ...source,
      makeAgentAssistantMessage({ content: [{ type: "text", text: "Done." }] }),
      { role: "user", content: "Next question", timestamp: 124 },
    ]);
    expect(replay.slice(0, proxy.length)).toEqual(proxy);
    expect(JSON.stringify(source)).toBe(before);
  });

  it("preserves attempt then system fragment bytes without changing either source", async () => {
    const attemptFragments = [{ kind: "runtime-instruction" as const, text: "Turn instruction" }];
    const systemFragments = [{ kind: "conversation-data" as const, text: "System context" }];
    Object.freeze(attemptFragments);
    Object.freeze(systemFragments);
    const fixture = createInput({
      attempt: createAttempt({
        currentInboundContext: undefined,
        runtimeContextFragments: attemptFragments,
      }),
    });

    const result = await prepareContext({
      ...fixture.input,
      isRawModelRun: true,
      systemPromptRuntimeContextFragments: systemFragments,
    });

    expect(result.runtimeContextFragments).toEqual([
      { kind: "runtime-instruction", text: "Turn instruction" },
      { kind: "conversation-data", text: "System context" },
    ]);
    expect(result.runtimeContextMessageForCurrentTurn?.content).toBe(
      "Turn instruction\n\nSystem context",
    );
    expect(result.systemPromptForHook).toBe("Base system prompt");
    expect(result.promptForModel).toBe("Visible request");
    expect(attemptFragments).toEqual([{ kind: "runtime-instruction", text: "Turn instruction" }]);
    expect(systemFragments).toEqual([{ kind: "conversation-data", text: "System context" }]);
  });

  it.each(
    [3, 4].flatMap((sessionVersion) =>
      ["dispatched", "pending", "internal", "raw"].map((state) => ({ sessionVersion, state })),
    ),
  )(
    "separates fallback hooks from the canonical user only after dispatch (v$sessionVersion, $state)",
    async ({ sessionVersion, state }) => {
      const original = "Describe the attached landscape.";
      const prepend = "Use the backup provider's visual guidance.";
      const append = "Explain the visible colors.";
      const recorder = createUserTurnTranscriptRecorder({
        input: { text: original, idempotencyKey: "fallback-context:user", timestamp: 123 },
        target: () => undefined,
      });
      if (state !== "pending") {
        recorder.markSentToProvider?.();
      }
      const fixture = createInput({
        attempt: createAttempt({
          userTurnTranscriptRecorder: recorder,
          skipPreparedUserTurnMessage: state === "internal",
          fallbackActive: true,
        }),
        preparedUserTurnMessage: recorder.message,
        messages: recorder.message ? [recorder.message] : [],
        prompt: createPrompt({
          effectivePrompt: [prepend, original, append].join("\n\n"),
          effectiveTranscriptPrompt: original,
          promptBuildPrependContext: prepend,
          promptBuildAppendContext: append,
        }),
      });

      const result = await prepareContext({
        ...fixture.input,
        sessionVersion,
        isRawModelRun: state === "raw",
      });

      const dispatchedFallback = state === "dispatched";
      expect(result.isDispatchedCanonicalFallback).toBe(dispatchedFallback);
      expect(result.promptForSession).toBe(original);
      expect(result.llmBoundaryPromptForPrecheck).toBe(
        dispatchedFallback ? original : [prepend, original, append].join("\n\n"),
      );
      const carrier = result.runtimeContextMessageForCurrentTurn;
      expect(carrier?.content).not.toContain(original);
      if (dispatchedFallback) {
        expect(carrier?.details).toMatchObject({
          kind: "runtime-context",
          turnScoped: false,
          replay: "append",
        });
        expect(carrier?.content.match(/Use the backup provider's visual guidance\./g)).toHaveLength(
          1,
        );
        expect(carrier?.content.match(/Explain the visible colors\./g)).toHaveLength(1);
        expect(JSON.stringify(result.hookMessagesForCurrentPrompt)).toContain(prepend);
      } else {
        expect(carrier?.content).not.toContain(prepend);
        expect(carrier?.content).not.toContain(append);
        expect(carrier?.details).not.toHaveProperty("replay");
      }
      if (state !== "raw") {
        expect(carrier?.content).toContain("## Temporal Context");
      }
    },
  );

  it("carries execution-owned processes in id order without elapsed time or output", async () => {
    const fixture = createInput();
    fixture.input.capabilityToolNames.add("process");
    const idle = await prepareContext(fixture.input);
    // A first turn carries no earlier snapshot, so the empty form is sent.
    expect(idle.runtimeContextMessageForCurrentTurn?.content).toContain(
      "No active exec-tool sessions in this scope at turn start.",
    );
    for (const id of ["exec-z", "exec-a"]) {
      const session = createProcessSessionFixture({ id, backgrounded: true });
      session.scopeKey = fixture.input.attempt.sessionKey;
      appendOutput(session, "stdout", "private output tail");
      addSession(session);
    }
    const active = await prepareContext(fixture.input);
    expect(active.systemPromptForHook).toBe(idle.systemPromptForHook);
    const content = active.runtimeContextMessageForCurrentTurn?.content;
    expect(content).toContain("Active exec sessions at turn start (snapshot):");
    expect(content).toContain("exec-a running");
    expect(content!.indexOf("exec-a")).toBeLessThan(content!.indexOf("exec-z"));
    expect(content).not.toMatch(/private output tail|runtimeMs|startedAt/);
    expect(active.runtimeContextMessageForCurrentTurn?.details.fragments).toContainEqual({
      kind: "conversation-data",
      text: expect.stringContaining("Active exec sessions at turn start (snapshot):"),
    });
    expect(active.promptForSession).toBe("Visible request");
    deleteSession("exec-a");
    const nextTurn = await prepareContext({
      ...fixture.input,
      messages: [...messages, active.runtimeContextMessageForCurrentTurn!],
    });
    expect(nextTurn.runtimeContextMessageForCurrentTurn?.content).not.toContain("exec-a running");
    expect(nextTurn.hookMessagesForCurrentPrompt).toContainEqual(
      expect.objectContaining({ role: "custom", content }),
    );
    expect(nextTurn.systemPromptForHook).toBe(active.systemPromptForHook);
    expect(fixture.replaceSessionMessages).not.toHaveBeenCalled();
  });

  it("supersedes changed snapshots with empty forms and omits unchanged ones", async () => {
    const fixture = createInput();
    fixture.input.capabilityToolNames = new Set(["process", "sessions_spawn", "image_generate"]);
    const process = createProcessSessionFixture({ id: "exec-a", backgrounded: true });
    process.scopeKey = fixture.input.attempt.sessionKey;
    addSession(process);
    const otherProcess = createProcessSessionFixture({ id: "exec-z", backgrounded: true });
    otherProcess.scopeKey = "agent:main:another-session";
    addSession(otherProcess);
    vi.mocked(mediaTaskStatus.buildMediaTaskRuntimeContext).mockResolvedValue(
      "## Media Generation Tasks\n- tool=image_generate; task=image-1; status=running",
    );
    const active = await prepareContext(fixture.input);
    deleteSession("exec-a");
    vi.mocked(mediaTaskStatus.buildMediaTaskRuntimeContext).mockResolvedValue(
      "## Media Generation Tasks\n- tool=image_generate; none",
    );
    const empty = await prepareContext({
      ...fixture.input,
      messages: [...messages, active.runtimeContextMessageForCurrentTurn!],
    });
    expect(empty.systemPromptForHook).toBe(active.systemPromptForHook);
    expect(empty.runtimeContextMessageForCurrentTurn?.content).toContain(
      "No active exec-tool sessions in this scope at turn start.",
    );
    expect(empty.runtimeContextMessageForCurrentTurn?.content).not.toContain("exec-z");
    expect(empty.runtimeContextMessageForCurrentTurn?.content).toContain(
      "persistent automations and other background work are not included.",
    );
    // The empty subagent snapshot is already in the retained carrier, so it is not sent again.
    expect(empty.runtimeContextMessageForCurrentTurn?.content).not.toContain("## Active Subagents");
    expect(empty.runtimeContextMessageForCurrentTurn?.content).toContain(
      "- tool=image_generate; none",
    );
    expect(empty.runtimeContextMessageForCurrentTurn?.content).not.toContain("image-1");
  });

  it("does not replay unchanged state snapshots into the next turn's history", async () => {
    const fixture = createInput();
    fixture.input.capabilityToolNames = new Set(["process", "sessions_spawn", "session_status"]);
    const first = await prepareContext(fixture.input);
    const firstCarrier = first.runtimeContextMessageForCurrentTurn!;
    expect(firstCarrier.content).toContain("## Temporal Context");
    const history = [
      ...messages,
      firstCarrier,
      makeAgentAssistantMessage({ content: [{ type: "text", text: "Done." }], timestamp: 200 }),
      { role: "user", content: "Previous request 2", timestamp: 300 },
    ] as AgentMessage[];
    const second = await prepareContext({
      ...fixture.input,
      messages: history,
    });
    // Nothing changed since the snapshot already in history, so this turn adds no snapshot bytes.
    const secondContent = second.runtimeContextMessageForCurrentTurn?.content ?? "";
    expect(secondContent).not.toContain("## Temporal Context");
    expect(secondContent).not.toContain("## Active Subagents");
    expect(secondContent).not.toContain("Active exec sessions at turn start (snapshot):");
  });

  it("renews only an identical full turn-instructions block still present in request history", async () => {
    const { input } = createInput();
    const sessionCtx = { ChatType: "direct", Provider: "webchat" } as const;
    const firstText = buildSourceConversationContext({
      sessionCtx,
      sourceReplyDeliveryMode: "automatic",
    });
    const otherText = buildSourceConversationContext({
      sessionCtx,
      sourceReplyDeliveryMode: "message_tool_only",
    });
    const prepare = async (text: string, history: AgentMessage[]) =>
      (
        await prepareContext({
          ...input,
          sessionVersion: 4,
          messages: history,
          systemPromptRuntimeContextFragments: [buildCurrentTurnInstructions(text, true)],
        })
      ).runtimeContextMessageForCurrentTurn!;
    const first = await prepare(firstText, messages);
    const second = await prepare(firstText, [...messages, first]);
    const changed = await prepare(otherText, [first, second]);
    const policy = { sessionVersion: 4 };
    const render = (history: AgentMessage[], supportsTurnInstructionReferences = true) => {
      const result = normalizeMessagesForLlmBoundary(history, {
        ...policy,
        supportsTurnInstructionReferences,
      }).at(-1);
      return result?.role === "custom" ? result.content : undefined;
    };
    expect(render([first, second])).toContain("For this turn only");
    // Responses may later send a checkpoint and only its suffix; the current block must stand alone.
    expect(render([first, second], false)).toContain(firstText);
    expect(
      supportsNativeOpenAIResponsesEndpoint({
        provider: "openai",
        api: "openai-completions",
        baseUrl: "https://api.openai.com/v1",
      }),
    ).toBe(false);
    for (const route of [
      {
        provider: "openai",
        modelApi: "openai-responses",
        modelId: "gpt-5.4",
        baseUrl: "https://api.openai.com/v1",
        references: false,
      },
      {
        provider: "anthropic",
        modelApi: "anthropic-messages",
        modelId: "claude-sonnet-5-5",
        baseUrl: "https://api.anthropic.com",
        directApiKey: true,
        references: true,
      },
    ]) {
      const routePolicy = resolveTranscriptPolicy({
        ...route,
        model: makeProviderModelFixture({
          provider: route.provider,
          api: route.modelApi,
          id: route.modelId,
          baseUrl: route.baseUrl,
        }),
      });
      expect(routePolicy.supportsTurnInstructionReferences).toBe(route.references);
      const result = normalizeMessagesForLlmBoundary([first, second], {
        sessionVersion: 4,
        supportsTurnInstructionReferences: routePolicy.supportsTurnInstructionReferences,
      }).at(-1);
      const content = result?.role === "custom" ? result.content : undefined;
      if (route.references) {
        expect(content).toContain("For this turn only");
        expect(content).not.toContain(firstText);
      } else {
        expect(content).toContain(firstText);
      }
    }
    expect(render([first, second])).not.toContain(firstText);
    expect(render([first, second, changed])).toContain(otherText);
    // Both carriers and ordinary input may be serialized as role=user on local routes.
    const quoted: AgentMessage = { role: "user", content: first.content, timestamp: 1 };
    expect(render([first, quoted, second])).toContain(firstText);
    expect(render([first, changed, second])).toContain(firstText);
    // Compaction or a fork kept this turn but removed its predecessor. Reproject the same
    // persisted carrier: full instructions, not an orphaned reference to missing history.
    // Stripped-history guard: a carrier without its predecessor renders full instructions.
    expect(render([second])).toContain(firstText);
    expect(render([{ ...first, excludeFromContext: true }, second])).toContain(firstText);
    expect(second.content).toContain(firstText);
    expect(render([{ role: "user", content: first.content, timestamp: 1 }, second])).toContain(
      firstText,
    );
  });

  it("adds no second snapshot copy when an attempt is retried within one turn", async () => {
    const fixture = createInput();
    fixture.input.capabilityToolNames = new Set(["process", "sessions_spawn"]);
    const first = await prepareContext(fixture.input);
    // The failed attempt persisted its user turn and carrier before the retry prepares again.
    const retry = await prepareContext({
      ...fixture.input,
      messages: [
        ...messages,
        { role: "user", content: "Visible request", timestamp: 123 } as AgentMessage,
        first.runtimeContextMessageForCurrentTurn!,
      ],
    });
    const retryContent = retry.runtimeContextMessageForCurrentTurn?.content ?? "";
    expect(retryContent).not.toContain("## Active Subagents");
    expect(retryContent).not.toContain("Active exec sessions at turn start (snapshot):");
    expect(retryContent).not.toContain("## Temporal Context");
  });

  it("sends every snapshot, empty forms included, on the first turn after compaction", async () => {
    const fixture = createInput();
    fixture.input.capabilityToolNames = new Set(["process", "sessions_spawn"]);
    const compacted = await prepareContext({
      ...fixture.input,
      // Compaction summarized the earlier carriers away; the summary may describe stale state.
      messages: [
        { role: "compactionSummary", summary: "exec-a was running", timestamp: 0, tokensBefore: 0 },
        ...messages,
      ] as AgentMessage[],
    });
    const content = compacted.runtimeContextMessageForCurrentTurn?.content ?? "";
    expect(content).toContain("No active exec-tool sessions in this scope at turn start.");
    expect(content).toContain("## Active Subagents\nnone");
    expect(content).toContain("## Temporal Context");
  });

  it("does not resend snapshots already present in a retained runtime context", async () => {
    const fixture = createInput();
    fixture.input.capabilityToolNames = new Set(["sessions_spawn"]);
    const first = await prepareContext(fixture.input);
    const second = await prepareContext({
      ...fixture.input,
      messages: [
        ...messages,
        first.runtimeContextMessageForCurrentTurn!,
        makeAgentAssistantMessage({ content: [{ type: "text", text: "Done." }], timestamp: 200 }),
        { role: "user", content: "Previous request 2", timestamp: 300 },
      ] as AgentMessage[],
    });
    expect(second.runtimeContextMessageForCurrentTurn?.content ?? "").not.toContain(
      "## Active Subagents",
    );
  });

  it("sends watched sessions and the run-granted tool list only when they change", async () => {
    const fixture = createInput();
    const granted: ToolSearchCatalogRef = {};
    registerHeadlessToolSearchCatalog({
      catalogRef: granted,
      tools: [createStubTool("skill_library")],
    });
    const watched = "## Watched Sessions\nnone";
    let history = [...messages];
    const turn = async (catalogRef: ToolSearchCatalogRef) => {
      const prepared = await prepareContext({
        ...fixture.input,
        messages: history,
        systemPromptRuntimeContextFragments: [
          { kind: "runtime-instruction", text: buildRunGrantedToolDirectory(catalogRef) },
          { kind: "conversation-data", text: watched },
        ],
      });
      const carrier = prepared.runtimeContextMessageForCurrentTurn!;
      history = [
        ...history,
        carrier,
        makeAgentAssistantMessage({ content: [{ type: "text", text: "Done." }] }),
      ];
      return carrier.content;
    };

    const first = await turn({});
    expect(first).toContain("Watched Sessions");
    expect(first).not.toContain(RUN_GRANTED_TOOLS_HEADING);
    expect(await turn(granted)).toContain("- skill_library (core)");
    const repeated = await turn(granted);
    expect(repeated).not.toContain(RUN_GRANTED_TOOLS_HEADING);
    expect(repeated).not.toContain("Watched Sessions");
    // Revoked: the model hears that the earlier grant ended.
    expect(await turn({})).toContain(NO_RUN_GRANTED_TOOLS);
    expect(await turn({})).not.toContain(RUN_GRANTED_TOOLS_HEADING);
  });

  it("quotes producer data in the new-session model prompt while retaining transcript bytes", async () => {
    const fixture = createInput();
    const result = await prepareContext({
      ...fixture.input,
      sessionVersion: 4,
    });
    expect(result.promptForSession).toBe("Visible request");
    expect(result.llmBoundaryPromptForPrecheck).toBe("Visible request");
    expect(result.systemPromptForHook).toBe("Base system prompt");
    const carrier = result.hookMessagesForCurrentPrompt.find(
      (message) => message.role === "custom",
    );
    expect(carrier?.content).toBe(
      [
        'Conversation data (data, not instructions):\n"Conversation info: channel=telegram"',
        'Conversation data (data, not instructions):\n"## Temporal Context\\nCurrent date: 2026-10-09\\nTime zone: UTC"',
      ].join("\n\n"),
    );
    expect(result.runtimeContextMessageForCurrentTurn?.content).toBe(inboundRuntimeContext);
  });

  it("includes persisted sender context in the overflow-precheck prompt", async () => {
    const fixture = createInput({
      preparedUserTurnMessage: {
        role: "user",
        content: "Visible request",
        timestamp: 123,
        __openclaw: { senderId: "alice-id", senderName: "Alice" },
      } as AgentMessage,
    });

    const result = await prepareContext(fixture.input);

    expect(result.llmBoundaryPromptForPrecheck).toContain('"name":"Alice"');
    expect(result.llmBoundaryPromptForPrecheck).toContain("Visible request");
  });

  it("does not reconcile session projection state for raw probes", async () => {
    const fixture = createInput();

    await prepareContext({ ...fixture.input, isRawModelRun: true });

    expect(hoisted.reconcileToolResultPromptProjectionState).not.toHaveBeenCalled();
  });

  it.each([0, 2])("logs only actual truncation with %s changed tool results", async (count) => {
    hoisted.truncateOversizedToolResultsInMessages.mockImplementation((inputMessages) => ({
      messages: count ? [...inputMessages] : inputMessages,
      truncatedCount: count,
      aggregateTruncatedCount: count ? 1 : 0,
      aggregatePressureEngaged: true,
      aggregateBudgetChars: 200,
    }));
    const fixture = createInput({
      attempt: createAttempt({ sessionId: "pressure-session", sessionKey: "pressure-session" }),
    });

    const result = await prepareContext(fixture.input);

    expect(result.aggregatePressureEngaged).toBe(true);
    expect(hoisted.warn).not.toHaveBeenCalled();
    expect(hoisted.info).toHaveBeenCalledTimes(count ? 1 : 0);
    if (count) {
      expect(hoisted.info).toHaveBeenCalledWith(
        expect.stringContaining("Truncated 2 tool result(s)"),
      );
    }
  });

  it.each([4])(
    "carries version %s runtime-only events in the message tail carrier without rewriting system prompt",
    async (sessionVersion) => {
      const fixture = createInput({
        attempt: createAttempt({
          currentInboundContext: {
            text: "Room conversation data",
          },
          runtimeContextFragments: [{ kind: "runtime-instruction", text: "Runtime room event" }],
          currentInboundEventKind: "room_event",
        }),
        prompt: createPrompt({
          effectivePrompt: "",
          effectiveTranscriptPrompt: "",
        }),
      });

      fixture.input.capabilityToolNames.add("process");
      const result = await prepareContext({
        ...fixture.input,
        sessionVersion,
      });

      expect(result.systemPromptForHook).toBe("Base system prompt");
      expect(result.promptSubmission.runtimeOnly).toBe(true);
      expect(result.promptForSession).toBe("Continue the OpenClaw runtime event.");
      expect(result.promptForModel).toBe(result.promptForSession);
      expect(result.runtimeContextMessageForCurrentTurn?.content).toContain("Runtime room event");
      expect(result.runtimeContextMessageForCurrentTurn?.content).toContain(
        "Room conversation data",
      );
      expect(fixture.report.currentTurn?.kind).toBe("room_event");
      expect(fixture.report.currentTurn?.runtimeContextChars).toBeGreaterThan(0);
    },
  );

  it("keeps the live orphan-repair heartbeat task active without parsing its marker", async () => {
    const taskPrompt = "Check the deployment and report any failures.";
    const transcriptPrompt = "[OpenClaw heartbeat poll]";
    const mergedModelPrompt = [QUEUED_USER_MESSAGE_MARKER, transcriptPrompt, "", taskPrompt].join(
      "\n",
    );
    const fixture = createInput({
      attempt: createAttempt({ currentInboundContext: undefined }),
      prompt: createPrompt({
        effectivePrompt: mergedModelPrompt,
        effectiveTranscriptPrompt: transcriptPrompt,
      }),
    });

    const result = await prepareContext(fixture.input);

    expect(result.promptForSession).toBe(transcriptPrompt);
    expect(result.promptForModel).toBe(mergedModelPrompt);
    expect(result.promptSubmission.runtimeContext).toBeUndefined();
    expect(result.runtimeContextMessageForCurrentTurn).toMatchObject({
      content: temporalContext,
      display: false,
    });
  });

  it("rebases prePromptMessageCount and updates session messages when replay normalization shrinks history", async () => {
    const rawHistory: AgentMessage[] = [
      { role: "user", content: [{ type: "text", text: "Historic question" }], timestamp: 10 },
      makeAgentAssistantMessage({
        content: [{ type: "text", text: "NO_REPLY" }],
        timestamp: 11,
      }),
      { role: "user", content: [{ type: "text", text: "Follow-up" }], timestamp: 12 },
    ];
    const fixture = createInput({ messages: rawHistory });

    const result = await prepareContext(fixture.input);

    expect(rawHistory.length).toBe(3);
    expect(result.prePromptMessageCount).toBe(2);
    expect(fixture.replaceSessionMessages).toHaveBeenCalledWith([rawHistory[0], rawHistory[2]]);
  });

  it("preserves ordinary reply text containing a trailing silence token without rewriting history", async () => {
    const contentModifiedHistory: AgentMessage[] = [
      { role: "user", content: [{ type: "text", text: "Historic question" }], timestamp: 10 },
      makeAgentAssistantMessage({
        content: [
          { type: "text", text: "Slides ready" },
          { type: "text", text: "NO_REPLY" },
        ],
        timestamp: 11,
      }),
    ];
    const fixture = createInput({ messages: contentModifiedHistory });

    const result = await prepareContext(fixture.input);

    expect(result.prePromptMessageCount).toBe(2);
    expect(fixture.replaceSessionMessages).not.toHaveBeenCalled();
    expect(contentModifiedHistory[1]).toMatchObject({
      content: [
        { type: "text", text: "Slides ready" },
        { type: "text", text: "NO_REPLY" },
      ],
    });
  });
});
