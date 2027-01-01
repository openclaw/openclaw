import path from "node:path";
import { streamOpenAIResponses } from "@openclaw/ai/internal/openai";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { transformMessages } from "../../packages/ai/src/transcript-transform.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { loadCliSessionPromptContext } from "../agents/cli-runner/session-history.js";
import { sanitizeSessionHistory } from "../agents/embedded-agent-runner/replay-history.js";
import { normalizeMessagesForLlmBoundary } from "../agents/embedded-agent-runner/run/attempt-llm-boundary.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import type { Agent } from "../agents/runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "../agents/sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { forkCliSessionBindings } from "../config/sessions/cli-session-binding.js";
import {
  forkSessionFromParentTranscript,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import {
  readTranscriptEventId,
  readTranscriptEventMessage,
} from "../config/sessions/session-accessor.sqlite-read.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { reportGitHubPublicationTranscript } from "../gateway/github-publication-transcript.js";
import {
  armGatewaySuspendHandoff,
  getGatewaySuspendStatus,
  resetGatewaySuspendCoordinatorForLifecycleRestart,
  prepareGatewaySuspend,
  resumeGatewaySuspend,
} from "../infra/gateway-suspend-coordinator.js";
import type { Message } from "../llm/types.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { commitBackgroundResultToSession } from "./background-session-result.js";
import { withSessionTurn } from "./session-controller.admission.js";
import { getSessionMutationCount, runSessionMutation } from "./session-controller.lifecycle.js";
import { attachSessionTranscriptRunId, onSessionTranscriptUpdate } from "./transcript-events.js";

registerAgentSessionLoopTestLifecycle();

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const root of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(root);
      closeOpenClawAgentDatabasesForTest(root);
    }
    cleanup();
  }),
);

async function createTarget() {
  const dir = tempDirs.make("openclaw-background-result-");
  const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
  const sessionKey = "agent:main:webchat:direct:owner";
  const sessionId = "source-session";
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath },
    { sessionId, lifecycleRevision: "source-revision", updatedAt: 1 },
  );
  const scope = { agentId: "main", sessionKey, sessionId, storePath };
  const config = { session: { store: storePath } };
  const generation = { sessionId, lifecycleRevision: "source-revision" };
  const replace = (overrides: Partial<SessionEntry>) =>
    replaceSessionEntry(scope, { ...generation, updatedAt: 2, ...overrides });
  const commit = (overrides: Partial<Parameters<typeof commitBackgroundResultToSession>[0]> = {}) =>
    commitBackgroundResultToSession({
      agentId: "main",
      sessionKey,
      text: "Automation finished while the chat was active.",
      idempotencyKey: "cron-current-completion:cron:job-1:1000",
      provenance: { kind: "cron", jobId: "job-1", runId: "cron:job-1:1000" },
      config,
      ...overrides,
    });
  return { config, generation, scope, commit, replace, ...scope };
}

const lookupCall = { role: "assistant", content: [{ type: "toolCall", id: "lookup-call" }] };
const lookupResult = { role: "toolResult", toolCallId: "lookup-call", isError: false };
const automationResult = { role: "assistant", model: "automation-result" };
const BACKGROUND_RESULT_LABEL = "[OpenClaw background result]";

function dispatchThroughLlmBoundary(agent: Agent) {
  const convert = agent.convertToLlm.bind(agent);
  agent.convertToLlm = (messages) =>
    convert(normalizeMessagesForLlmBoundary(messages, { includeTimestamp: false }));
}

it("deduplicates background output without breaking live or replayed tool results", async ({
  signal,
}) => {
  const target = await createTarget();
  const manager = await SessionManager.openAsync(target.scope);
  const entered = createDeferred();
  const finishTool = createDeferred();
  const requests: Message[][] = [];
  streamMocks.streamSimple.mockImplementation((model, context) => {
    requests.push(structuredClone(context.messages));
    return createAssistantResultStream(
      requests.length === 1
        ? createAssistant(
            model,
            [{ type: "toolCall", id: "lookup-call", name: "lookup", arguments: {} }],
            "toolUse",
          )
        : createAssistant(model, "Lookup completed"),
    );
  });
  const { session } = await createTestSession({
    sessionManager: manager,
    customTools: [
      {
        name: "lookup",
        label: "Lookup",
        description: "Synthetic lookup",
        parameters: Type.Object({}),
        execute: async () => {
          entered.resolve();
          await finishTool.promise;
          return { content: [{ type: "text", text: "Actual lookup result" }], details: {} };
        },
      },
    ],
  });
  dispatchThroughLlmBoundary(session.agent);
  const updates: unknown[] = [];
  const turn = withSessionTurn(target, () => session.prompt("Run lookup"));
  try {
    await withinTest(entered.promise, signal);
    const unsubscribe = onSessionTranscriptUpdate((update) => updates.push(update));
    try {
      const [first, retry] = await withinTest(
        Promise.all([target.commit(), target.commit()]),
        signal,
      );
      expect(first).toEqual({ ok: true });
      expect(retry).toEqual(first);
      await expect(target.commit({ text: "Conflicting completion" })).rejects.toThrow(
        "conflicts with the admitted message",
      );
      expect(updates).toHaveLength(1);
    } finally {
      unsubscribe();
    }
    expect(getSessionMutationCount()).toBe(0);
    finishTool.resolve();
    await withinTest(turn, signal);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject([
      { role: "user" },
      lookupCall,
      lookupResult,
      { role: "user", content: expect.stringContaining(BACKGROUND_RESULT_LABEL) },
    ]);
    const reopened = await SessionManager.openAsync(target.scope);
    const stored = reopened.buildSessionContext().messages;
    expect(stored).toMatchObject([
      { role: "user" },
      lookupCall,
      lookupResult,
      automationResult,
      { role: "assistant" },
    ]);
    expect(stored[3]).toEqual(
      expect.objectContaining({
        api: "openclaw-transcript",
        idempotencyKey: "cron-current-completion:cron:job-1:1000",
        model: "automation-result",
        openclawAutomation: { kind: "cron", jobId: "job-1", runId: "cron:job-1:1000" },
        provider: "openclaw",
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Automation finished while the chat was active." }],
        usage: expect.objectContaining({ input: 0, output: 0, totalTokens: 0 }),
      }),
    );
    const events = await loadTranscriptEvents(target.scope);
    expect(events.at(-1)).toMatchObject({
      parentId: readTranscriptEventId(events.at(-2)),
      message: { role: "assistant", content: [{ type: "text", text: "Lookup completed" }] },
    });
    const replay = await sanitizeSessionHistory({
      messages: stored,
      sessionManager: reopened,
      sessionId: target.sessionId,
      provider: testModel.provider,
      modelId: testModel.id,
      modelApi: testModel.api,
      config: { plugins: { enabled: false } },
    });
    const providerMessages = replay.filter(
      (message): message is Message =>
        message.role === "user" || message.role === "assistant" || message.role === "toolResult",
    );
    const transformed = transformMessages(providerMessages, testModel);
    expect(transformed).toMatchObject([
      { role: "user" },
      { role: "assistant", content: [{ type: "toolCall", id: expect.any(String) }] },
      {
        role: "toolResult",
        toolCallId: expect.any(String),
        content: [{ type: "text", text: "Actual lookup result" }],
        isError: false,
      },
      {
        role: "user",
        content: [{ type: "text", text: expect.stringContaining(BACKGROUND_RESULT_LABEL) }],
      },
      { role: "assistant" },
    ]);
    const call = transformed[1];
    const result = transformed[2];
    if (call?.role !== "assistant" || result?.role !== "toolResult") {
      throw new Error("Expected paired tool call and result");
    }
    expect(call.content).toMatchObject([{ type: "toolCall", id: result.toolCallId }]);
    expect(manager.buildSessionContext().messages).toEqual(stored);
  } finally {
    finishTool.resolve();
    await turn;
  }
});

it("places a GitHub publication receipt that lands during a tool call after the tool result", async () => {
  const target = await createTarget();
  setRuntimeConfigSnapshot(target.config);
  const manager = await SessionManager.openAsync(target.scope);
  const requests: Message[][] = [];
  streamMocks.streamSimple.mockImplementation((model, context) => {
    requests.push(structuredClone(context.messages));
    return createAssistantResultStream(
      requests.length === 1
        ? createAssistant(
            model,
            [{ type: "toolCall", id: "lookup-call", name: "lookup", arguments: {} }],
            "toolUse",
          )
        : createAssistant(model, "Lookup completed"),
    );
  });
  const { session } = await createTestSession({
    sessionManager: manager,
    customTools: [
      {
        name: "lookup",
        label: "Lookup",
        description: "Synthetic lookup",
        parameters: Type.Object({}),
        execute: async () => {
          await reportGitHubPublicationTranscript(
            () => import("../gateway/session-utils.js"),
            {
              markReportedAsync: async () => {},
              readReportLifecycleAsync: async () => target.generation.lifecycleRevision,
            },
            {
              agentId: "main",
              sessionKey: target.sessionKey,
              sessionId: target.sessionId,
              result: {
                requestId: "publication-during-tool",
                status: "published",
                repository: "example/repository",
                branch: "publication",
                url: "https://github.com/example/repository/pull/1",
                headCommit: "a".repeat(40),
              },
            },
          );
          return {
            content: [{ type: "text" as const, text: "Actual lookup result" }],
            details: {},
          };
        },
      },
    ],
  });
  await withSessionTurn(target, () => session.prompt("Run lookup"));
  const receipt = { role: "assistant", responseId: "github-publication:publication-during-tool" };
  expect(requests[1]).toMatchObject([{ role: "user" }, lookupCall, lookupResult, receipt]);
  const replay = (await SessionManager.openAsync(target.scope)).buildSessionContext().messages;
  expect(JSON.stringify(replay.slice(0, requests[1]!.length))).toBe(JSON.stringify(requests[1]));
});

it("hands results from a CLI turn to resumes and forks, with or without a built-in turn between", async ({
  onTestFinished,
}) => {
  const target = await createTarget();
  setRuntimeConfigSnapshot(target.config);
  const manager = await SessionManager.openAsync(target.scope);
  const entryId =
    (await manager.appendMessageAsync({ role: "user", content: "Go", timestamp: 1 })) ?? null;
  const admission = prepareSystemAgentRunAdmission({}, "cli-next", "main", "result-test");
  onTestFinished(() => admission.close());
  const admittedRunContext = await admission.admit("embedded");
  const load = (params: Partial<Parameters<typeof loadCliSessionPromptContext>[0]>) =>
    loadCliSessionPromptContext({
      ...target.scope,
      sessionTarget: target.scope,
      admittedRunContext,
      runId: "cli-next",
      provider: "claude-cli",
      ...params,
    });
  const transcriptCursor = { localSessionId: target.sessionId, entryId, runId: "cli-busy" };
  const resume = (cursor = transcriptCursor) =>
    load({
      nativeSessionId: "native",
      cliSessionBinding: { sessionId: "native", transcriptCursor: cursor },
    });

  await withSessionTurn(target, async () => {
    await target.commit({ text: "Same result", idempotencyKey: "first" });
    await target.commit({ text: "Same result", idempotencyKey: "second" });
    await reportGitHubPublicationTranscript(
      () => import("../gateway/session-utils.js"),
      {
        markReportedAsync: async () => {},
        readReportLifecycleAsync: async () => target.generation.lifecycleRevision,
      },
      {
        agentId: "main",
        sessionKey: target.sessionKey,
        sessionId: target.sessionId,
        runId: transcriptCursor.runId,
        result: {
          requestId: "publication-during-cli",
          status: "failed",
          code: "github_rejected",
          message: "Publication failed.",
          nextAction: "Try again.",
        },
      },
    );
  });
  const reopened = await SessionManager.openAsync(target.scope);
  await reopened.appendMessageAsync(
    attachSessionTranscriptRunId(
      {
        ...createAssistant({ ...testModel, provider: "claude-cli" }, "Done"),
        __openclaw: {
          importedFrom: "claude-cli",
          cliSessionId: "native",
          externalId: "completed-checkpoint",
        },
      },
      transcriptCursor.runId,
    ),
  );

  const count = (value: unknown) =>
    ["Same result", "Publication failed"].map(
      (text) => JSON.stringify(value ?? "").split(text).length - 1,
    );
  const replay = async () =>
    (
      await load({
        allowRawTranscriptReseed: true,
        rawTranscriptReseedReason: "missing-transcript",
      })
    ).reseedMessages;
  let forks = 0;
  const expectHandedOver = async () => {
    const parentEntry = {
      sessionId: target.sessionId,
      updatedAt: 1,
      cliSessionBindings: {
        "claude-cli": {
          sessionId: "native",
          resumeCheckpointId: "completed-checkpoint",
          transcriptCursor,
        },
      },
    };
    const sessionKey = `${target.sessionKey}-fork-${++forks}`;
    const fork = await forkSessionFromParentTranscript({
      ...target.scope,
      parentEntry,
      parentSessionKey: target.sessionKey,
      sessionKey,
    });
    expect(fork.status).toBe("created");
    if (fork.status !== "created") {
      throw new Error("Expected a transcript fork");
    }
    const scope = { ...target.scope, sessionKey, sessionId: fork.transcript.sessionId };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const forked = await load({
      ...scope,
      sessionTarget: scope,
      nativeSessionId: "native",
      cliSessionBinding: forkCliSessionBindings(parentEntry, () => true, scope.sessionId)?.[
        "claude-cli"
      ],
    });
    expect(count(forked.resumeContext)).toEqual([2, 1]);
    expect(forked.resumeContext).not.toContain('"content":"Go"');
    expect(forked.resumeContext).not.toContain('"content":"Done"');
    const continued = await load({
      ...scope,
      sessionTarget: scope,
      nativeSessionId: "fork-native",
      cliSessionBinding: { sessionId: "fork-native", transcriptCursor: forked.transcriptCursor },
    });
    expect(count(continued.resumeContext)).toEqual([0, 0]);
    const next = await resume();
    expect(count(next.resumeContext)).toEqual([2, 1]);
    expect(count((await resume(next.transcriptCursor)).resumeContext)).toEqual([0, 0]);
    const durable = await replay();
    expect(count(durable)).toEqual([2, 1]);
    return next.transcriptCursor!;
  };
  const afterHandover = await expectHandedOver();

  streamMocks.streamSimple.mockImplementation((model) =>
    createAssistantResultStream(createAssistant(model, "Built in")),
  );
  const { session } = await createTestSession({
    sessionManager: await SessionManager.openAsync(target.scope),
  });
  await withSessionTurn(target, () => session.prompt("Check in"));
  expect(await loadTranscriptEvents(target.scope)).toContainEqual(
    expect.objectContaining({ customType: "openclaw.background-result-placement" }),
  );
  await expectHandedOver();

  await withSessionTurn(target, () => target.commit({ text: "Late", idempotencyKey: "late" }));
  expect(JSON.stringify(await replay())).toContain("Late");
  const next = await resume(afterHandover);
  expect(count(next.resumeContext)).toEqual([0, 0]);
  expect(next.resumeContext).toContain("Late");
});

it.each(["tool", "stream"])(
  "keeps a live background result append-only during %s",
  async (arrival) => {
    const target = await createTarget();
    const manager = await SessionManager.openAsync(target.scope);
    const requests: Message[][] = [];
    let acceptedEvents: unknown[] = [];
    const streaming = createDeferred();
    const held = holdAssistantResponse(() =>
      createAssistant(
        testModel,
        [
          {
            type: "thinking",
            thinking: "",
            thinkingSignature: JSON.stringify({
              type: "reasoning",
              id: "rs_synthetic",
              summary: [],
              encrypted_content: "synthetic-signed-output",
            }),
          },
          { type: "toolCall", id: "call_lookup_1", name: "lookup", arguments: {} },
        ],
        "toolUse",
      ),
    );
    streamMocks.streamSimple.mockImplementation((model, context) => {
      requests.push(structuredClone(context.messages));
      if (arrival === "stream" && requests.length === 1) {
        streaming.resolve();
        return held.response;
      }
      return createAssistantResultStream(
        requests.length <= 2
          ? createAssistant(
              model,
              [
                {
                  type: "toolCall",
                  id: `call_lookup_${requests.length}`,
                  name: "lookup",
                  arguments: {},
                },
              ],
              "toolUse",
            )
          : createAssistant(model, "Lookup completed"),
      );
    });
    let lookups = 0;
    const customTools = [
      {
        name: "lookup",
        label: "Lookup",
        description: "Synthetic lookup",
        parameters: Type.Object({}),
        execute: async () => {
          if (++lookups === 1 && arrival === "tool") {
            expect(await target.commit()).toEqual({ ok: true });
            acceptedEvents = await loadTranscriptEvents(target.scope);
          }
          return {
            content: [{ type: "text" as const, text: "Actual lookup result" }],
            details: {},
          };
        },
      },
    ];
    const { session } = await createTestSession({ sessionManager: manager, customTools });
    dispatchThroughLlmBoundary(session.agent);
    const turn = withSessionTurn(target, () => session.prompt("Run two lookups"));
    if (arrival === "stream") {
      try {
        await streaming.promise;
        expect(await target.commit()).toEqual({ ok: true });
        acceptedEvents = await loadTranscriptEvents(target.scope);
      } finally {
        held.release();
      }
    }
    await turn;
    expect(requests).toHaveLength(3);
    const completedEvents = await loadTranscriptEvents(target.scope);
    expect(JSON.stringify(completedEvents.slice(0, acceptedEvents.length))).toBe(
      JSON.stringify(acceptedEvents),
    );

    const reopened = await SessionManager.openAsync(target.scope);
    const { session: next } = await createTestSession({ sessionManager: reopened, customTools });
    dispatchThroughLlmBoundary(next.agent);
    next.agent.state.messages = await sanitizeSessionHistory({
      messages: next.messages,
      sessionManager: reopened,
      sessionId: target.sessionId,
      provider: testModel.provider,
      modelId: testModel.id,
      modelApi: testModel.api,
      config: { plugins: { enabled: false } },
    });
    await withSessionTurn(target, () => next.prompt("Continue after the background result"));
    expect(requests).toHaveLength(4);

    const captureInput = async (messages: Message[]) => {
      let input: unknown[] | undefined;
      const stream = streamOpenAIResponses(
        { ...testModel, api: "openai-responses" },
        { systemPrompt: "Stable synthetic prompt", messages },
        {
          apiKey: "synthetic-unused-key",
          onPayload(payload) {
            input = (payload as { input: unknown[] }).input;
            throw new Error("stop after request capture");
          },
        },
      );
      expect((await stream.result()).stopReason).toBe("error");
      expect(input).toBeDefined();
      return input!;
    };
    const previous = await captureInput(requests[2]!);
    const current = await captureInput(requests[3]!);
    const callOffset = arrival === "stream" ? 3 : 2;
    expect(previous.slice(callOffset, callOffset + 2)).toMatchObject([
      { type: "function_call", call_id: "call_lookup_1", name: "lookup" },
      { type: "function_call_output", call_id: "call_lookup_1" },
    ]);
    expect(current.slice(0, 4)).toEqual(previous.slice(0, 4));
    expect(JSON.stringify(current.slice(0, previous.length))).toBe(JSON.stringify(previous));
    expect(
      JSON.stringify(
        await captureInput(
          normalizeMessagesForLlmBoundary(reopened.buildSessionContext().messages, {
            includeTimestamp: false,
          })
            .filter(
              (message): message is Message =>
                message.role === "user" ||
                message.role === "assistant" ||
                message.role === "toolResult",
            )
            .slice(0, requests[3]!.length),
        ),
      ),
    ).toBe(JSON.stringify(current));
  },
);

it.each(["live", "full", "bounded", "model", "bounded-model"] as const)(
  "places an interrupted result before the next request (reopen: %s)",
  async (reopen) => {
    const target = await createTarget();
    let manager = await SessionManager.openAsync(target.scope);
    const requests: Message[][] = [];
    streamMocks.streamSimple.mockImplementation((model, context) => {
      requests.push(structuredClone(context.messages));
      return createAssistantResultStream(createAssistant(model, "Interrupted output", "aborted"));
    });
    let { session } = await createTestSession({ sessionManager: manager });
    const stop = session.agent.subscribe(async (event) => {
      if (event.type === "turn_end") {
        expect(await target.commit()).toEqual({ ok: true });
      }
    });
    await withSessionTurn(target, () => session.prompt("Start"));
    stop();
    const accepted = await loadTranscriptEvents(target.scope);
    expect(accepted).not.toContainEqual(
      expect.objectContaining({ customType: "openclaw.background-result-placement" }),
    );
    if (reopen !== "live") {
      session.dispose();
      if (reopen === "bounded") {
        await manager.appendMessageAsync({ role: "user", content: "Older input", timestamp: 1 });
        await manager.appendMessageAsync({ role: "user", content: "Newest input", timestamp: 2 });
      }
      manager =
        reopen === "full"
          ? await SessionManager.openAsync(target.scope)
          : reopen === "bounded"
            ? await SessionManager.openBoundedAsync(target.scope, {
                maxBytes: 16384,
                maxEvents: 1,
              })
            : await SessionManager.openModelContextAsync(
                target.scope,
                reopen === "bounded-model"
                  ? { limits: { maxBytes: 16384, maxEvents: 100 } }
                  : undefined,
              );
      if (reopen === "bounded") {
        expect(manager.getEntries().filter((entry) => entry.type === "message")).toHaveLength(2);
        expect(manager.buildSessionContext().messages).toEqual([
          { role: "user", content: "Newest input", timestamp: 2 },
        ]);
      }
      ({ session } = await createTestSession({ sessionManager: manager }));
    }
    streamMocks.streamSimple.mockImplementation((model, context) => {
      requests.push(structuredClone(context.messages));
      return createAssistantResultStream(createAssistant(model, "Recovered"));
    });
    await withSessionTurn(target, () => session.agent.continue());
    expect(requests).toHaveLength(2);
    expect(requests[1]?.at(-1)).toMatchObject(automationResult);
    expect(
      requests[1]?.filter(
        (message) => message.role === "assistant" && message.model === "automation-result",
      ),
    ).toHaveLength(1);
    const completed = await loadTranscriptEvents(target.scope);
    expect(JSON.stringify(completed.slice(0, accepted.length))).toBe(JSON.stringify(accepted));
    expect(manager.buildSessionContext().messages).toEqual(session.messages);
    session.dispose();
  },
);

it("cancels a background result queued behind a mutation without retaining custody", async () => {
  const target = await createTarget();
  const enteredGate = createEnteredGate();
  const prior = runSessionMutation({
    scope: target.storePath,
    identities: [target.sessionKey, target.sessionId],
    run: enteredGate.wait,
  });
  await enteredGate.entered;
  const controller = new AbortController();
  const prepareDisplayContent = vi.fn(async () => undefined);
  const completion = target.commit({ signal: controller.signal, prepareDisplayContent });
  try {
    controller.abort();
    await expect(completion).rejects.toMatchObject({ name: "AbortError" });
    expect(prepareDisplayContent).not.toHaveBeenCalled();
    enteredGate.release();
    await prior;
    expect(getSessionMutationCount()).toBe(0);
    expect(await loadTranscriptEvents(target.scope)).toEqual([]);
  } finally {
    enteredGate.release();
    await Promise.allSettled([completion, prior]);
  }
});

it("releases background-result write custody during suspension while the turn runs", async ({
  signal,
}) => {
  const target = await createTarget();
  const startedGate = createEnteredGate();
  const committed = createDeferred();
  const finishCommit = createDeferred();
  const turn = withSessionTurn(target, startedGate.wait);
  await startedGate.entered;
  const completion = target.commit({
    onMessageCommitted: (_message, acceptCompletion) => {
      acceptCompletion(async () => {
        committed.resolve();
        await finishCommit.promise;
      });
    },
  });
  let suspensionId: string | undefined;
  try {
    await withinTest(committed.promise, signal);
    const suspension = prepareGatewaySuspend({
      requestId: "background-result-drain",
      drain: true,
      terminalPolicy: "terminate",
      inspect: { getTerminalPersistence: () => 0 },
      pauseScheduling: () => {},
      resumeScheduling: () => {},
    });
    expect(suspension.status).toBe("draining");
    if (suspension.status !== "draining") {
      throw new Error("Expected a draining suspension");
    }
    suspensionId = suspension.suspensionId;
    expect(getGatewaySuspendStatus(suspensionId)).toMatchObject({
      status: "draining",
      writeCustody: [{ phase: "session-mutation", count: 1 }],
    });
    finishCommit.resolve();
    await withinTest(completion, signal);
    expect(getGatewaySuspendStatus(suspensionId)).toMatchObject({
      status: "ready",
      writeCustody: [],
    });
    expect(getSessionMutationCount()).toBe(0);
    expect(await loadTranscriptEvents(target.scope)).toHaveLength(2);
    const commitStop = vi.fn(() => markGatewayRestartDraining());
    expect(
      armGatewaySuspendHandoff({
        suspensionId,
        owner: { isCurrent: () => true, commitStop },
        commit: true,
      }),
    ).toMatchObject({ ok: true, value: { status: "committed" } });
    expect(commitStop).toHaveBeenCalledOnce();
  } finally {
    finishCommit.resolve();
    startedGate.release();
    await Promise.allSettled([completion, turn]);
    if (suspensionId) {
      resumeGatewaySuspend(suspensionId);
    }
    resetGatewaySuspendCoordinatorForLifecycleRestart();
    resetGatewayWorkAdmission();
  }
});

it.each([false, true])(
  "settles accepted display content with provider review paused=%s",
  async (paused) => {
    const target = await createTarget();
    if (paused) {
      const database = openOpenClawAgentDatabase(
        toDatabaseOptions(resolveSqliteScope(target.scope)),
      );
      writeSessionEntry(
        database,
        target.sessionKey,
        {
          ...target.generation,
          updatedAt: 1,
          providerReview: {
            id: "review",
            sessionId: target.sessionId,
            runId: "refused-run",
            provider: "openai",
            model: "gpt-5.6-sol",
            runtimeId: "openclaw",
            api: "openai-responses",
          },
        },
        { providerReviewMutation: true },
      );
    }
    const content = [
      { type: "text", text: "Example report" },
      {
        type: "image",
        url: "/api/chat/media/outgoing/source-session/attachment-1/full",
        alt: "report.png",
      },
    ];
    const commit = await target.commit({
      text: "Example report\nreport.png",
      prepareDisplayContent: async () => content,
    });
    expect(commit).toMatchObject({ ok: true });

    const events = await loadTranscriptEvents(target.scope);
    const message = events
      .map(readTranscriptEventMessage)
      .find((entry) => entry?.idempotencyKey === "cron-current-completion:cron:job-1:1000");
    expect({ content: message?.content, display: message?.openclawDisplayContent }).toEqual({
      content: [{ type: "text", text: "Example report\nreport.png" }],
      display: content,
    });
  },
);

it("does not commit when cancelled during display preparation", async () => {
  const target = await createTarget();
  const controller = new AbortController();
  await expect(
    target.commit({
      prepareDisplayContent: async () => {
        controller.abort();
        return [{ type: "text", text: "Cancelled report" }];
      },
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await loadTranscriptEvents(target.scope)).toEqual([]);
});

it("refuses an archived conversation", async () => {
  const target = await createTarget();
  await target.replace({ archivedAt: 2 });

  await expect(target.commit()).resolves.toMatchObject({
    ok: false,
    reason: expect.stringContaining("archived"),
  });

  await expect(loadTranscriptEvents(target.scope)).resolves.toEqual([]);
});

it("follows a message edit to the conversation's current transcript", async () => {
  const target = await createTarget();
  await target.replace({ sessionId: "edited-session" });

  await expect(target.commit()).resolves.toMatchObject({ ok: true });

  expect(await loadTranscriptEvents(target.scope)).toEqual([]);
  expect(
    (await loadTranscriptEvents({ ...target.scope, sessionId: "edited-session" })).map(
      (event) => (event as { message?: { model?: string } }).message?.model,
    ),
  ).toContain(automationResult.model);
});

it("follows the conversation key through a reset", async () => {
  const target = await createTarget();
  await target.replace({ lifecycleRevision: "reset-revision" });

  await expect(
    target.commit({
      idempotencyKey: "cron-current-completion:cron:job-key:5000",
      provenance: { kind: "cron", jobId: "job-key", runId: "cron:job-key:5000" },
    }),
  ).resolves.toMatchObject({ ok: true });
});

it("writes a display-only row while the producing turn holds the session", async () => {
  const target = await createTarget();
  await withSessionTurn(target, async () => {
    await expect(target.commit({ displayOnly: true })).resolves.toEqual({ ok: true });
    await expect(
      target.commit({
        text: "A foreign result while the turn runs.",
        idempotencyKey: "cron-current-completion:cron:job-2:2000",
        provenance: { kind: "cron", jobId: "job-2", runId: "cron:job-2:2000" },
      }),
    ).resolves.toEqual({ ok: true });
  });
  const rows = (await loadTranscriptEvents(target.scope)).flatMap((event) => {
    const message = readTranscriptEventMessage(event) as Record<string, unknown> | undefined;
    if (!message) {
      return [];
    }
    return {
      key: message?.idempotencyKey,
      excludeFromContext: message?.excludeFromContext,
      placement: message?.openclawModelPlacement,
    };
  });
  expect(rows).toEqual([
    {
      key: "cron-current-completion:cron:job-1:1000",
      excludeFromContext: true,
      placement: undefined,
    },
    {
      key: "cron-current-completion:cron:job-2:2000",
      excludeFromContext: true,
      placement: "pending",
    },
  ]);
});
