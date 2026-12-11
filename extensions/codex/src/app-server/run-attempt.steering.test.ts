import path from "node:path";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import type { setActiveEmbeddedRun } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import {
  appendSessionTranscriptMessageByIdentity,
  readSessionTranscriptEvents,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { CODEX_TURN_START_TEXT_INPUT_MAX_CHARS } from "./context-engine-projection.js";
import { createDynamicToolCall } from "./dynamic-tools.test-support.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import type { JsonObject } from "./protocol.js";
import { itemNotification, turnCompleted } from "./protocol.test-helpers.js";
import {
  createCodexRuntimePlanFixture,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  fastWait,
  queueActiveRunMessageForTest,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  setCodexTestModelSupportsTools,
  tempDir,
} from "./run-attempt-test-harness.js";
import { activeRunRegistrationMocks } from "./run-attempt.steering.test-helpers.js";
import {
  createSteeringParams,
  createSteeringRecorder,
} from "./run-attempt.steering.test-support.js";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => {
  const { createSteeringRuntimeMock } = await import("./run-attempt.steering.test-helpers.js");
  return createSteeringRuntimeMock(
    await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>(),
  );
});

setupRunAttemptTestHooks();

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

type RegisteredRun = Parameters<typeof setActiveEmbeddedRun>[1];
function registeredRun(sessionId: string) {
  return activeRunRegistrationMocks.setActiveEmbeddedRun.mock.calls.findLast(
    (call) => call[0] === sessionId,
  )?.[1] as RegisteredRun | undefined;
}

async function waitForRegisteredRun(sessionId: string) {
  await vi.waitFor(() => expect(registeredRun(sessionId)).toBeDefined(), fastWait);
  return registeredRun(sessionId)!;
}

type SteeringHarness = ReturnType<typeof createStartedThreadHarness>;
const steeringRequests = (harness: SteeringHarness) =>
  harness.requests.filter(({ method }) => method === "turn/steer");
const serializedSteeringRequests = (harness: SteeringHarness) => {
  if (!("writes" in harness)) {
    throw new Error("Serialized steering proof requires the native client transport");
  }
  return harness.writes
    .map((line) => JSON.parse(line))
    .filter((frame) => frame.method === "turn/steer");
};
const complete = (harness: SteeringHarness) =>
  harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });

function assistantDelta(itemId: string, delta: string) {
  return {
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-1", itemId, delta },
  };
}

function expectSingleSteer(requests: Array<{ method: string; params?: unknown }>, text: string) {
  expect(requests.filter((entry) => entry.method === "turn/steer")).toEqual([
    {
      method: "turn/steer",
      params: {
        threadId: "thread-1",
        expectedTurnId: "turn-1",
        input: [{ type: "text", text, text_elements: [] }],
        clientUserMessageId: "openclaw:turn-1:steer:1",
      },
    },
  ]);
}

function steerClientId(request: { params?: unknown } | undefined) {
  const id = (request?.params as { clientUserMessageId?: string } | undefined)?.clientUserMessageId;
  if (!id) {
    throw new Error("turn/steer clientUserMessageId missing");
  }
  return id;
}

function assistantItem(
  method: "item/started" | "item/completed",
  id: string,
  text: string,
  phase = "final_answer",
) {
  return itemNotification(method, { type: "agentMessage", id, phase, text });
}

const consumedUser = (clientId: string, id = "steered-user-message") =>
  itemNotification("item/completed", { id, type: "userMessage", clientId });

it.each(["consumed", "unconfirmed"] as const)(
  "settles submitted steering before terminal tool interruption (%s)",
  async (outcome) => {
    const harness = createStartedThreadHarness(undefined, { persistedThreads: [] });
    const params = createSteeringParams();
    params.runtimePlan = createCodexRuntimePlanFixture();
    setCodexTestModelSupportsTools(params, true);
    const tool = createRuntimeDynamicTool("terminal_tool");
    tool.execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "Waiting for follow-up" }],
      details: { status: "yielded" },
    }));
    setCodexTestToolFactory(params, () => [tool]);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const run = runCodexAppServerAttempt(params);
    try {
      await run.waitForTurnAccepted();
      const handle = registeredRun(params.sessionId)!;
      const accepted = vi.fn();
      const settled = vi.fn();
      const delivery = handle.queueMessage("Keep this follow-up", {
        debounceMs: 0,
        waitForTranscriptCommit: true,
        onQueueAccepted: accepted,
        onQueueSettled: settled,
      });
      await harness.waitForMethod("turn/steer");
      await vi.advanceTimersByTimeAsync(0);
      expect(accepted).toHaveBeenCalledExactlyOnceWith(true);
      const clientId = steerClientId(
        harness.requests.find(({ method }) => method === "turn/steer"),
      );

      await expect(
        harness.handleServerRequest({
          id: "terminal-tool",
          method: "item/tool/call",
          params: createDynamicToolCall("terminal_tool", {}, "terminal-tool"),
        }),
      ).resolves.toMatchObject({ success: true });
      await yieldImmediate();
      expect(harness.requests.some(({ method }) => method === "turn/interrupt")).toBe(false);
      expect(settled).not.toHaveBeenCalled();

      if (outcome === "consumed") {
        await vi.advanceTimersByTimeAsync(10);
        await harness.notify(consumedUser(clientId));
        await expect(delivery).resolves.toBeUndefined();
      } else {
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(delivery).resolves.toMatchObject({ transcriptCommit: "unconfirmed" });
      }
      await harness.waitForMethod("turn/interrupt");
      await harness.notify(turnCompleted({ id: "turn-1", status: "interrupted" }));
      await run;
      expect(settled).toHaveBeenCalledOnce();
      expect(harness.requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(1);
      expect(harness.requests.filter(({ method }) => method === "turn/steer")).toHaveLength(1);
    } finally {
      harness.close();
      await run;
      vi.useRealTimers();
    }
  },
);

it.each(["host tool", "local projection"] as const)(
  "keeps native execution ownership during %s after a long turn",
  async (work) => {
    const started = createDeferred<void>();
    const finish = createDeferred<void>();
    const harness = createStartedThreadHarness();
    const params = createSteeringParams();
    params.timeoutMs = MAX_TIMER_TIMEOUT_MS;
    params.runtimePlan = createCodexRuntimePlanFixture();
    setCodexTestModelSupportsTools(params, true);
    const tool = createRuntimeDynamicTool("autoreview");
    tool.execute = vi.fn(async () => {
      started.resolve();
      await finish.promise;
      return { content: [{ type: "text" as const, text: "Review complete" }], details: {} };
    });
    setCodexTestToolFactory(params, () => [tool]);
    if (work === "local projection") {
      params.verboseLevel = "full";
      params.onToolResult = async () => {
        started.resolve();
        await finish.promise;
      };
    }
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const run = runCodexAppServerAttempt(params);
    let pending: Promise<unknown> | undefined;
    try {
      await run.waitForTurnAccepted();
      const handle = registeredRun(params.sessionId);
      await vi.waitFor(() => expect(handle?.ownsLiveness?.()).toBe(true), fastWait);
      await vi.advanceTimersByTimeAsync(40 * 60_000);
      pending =
        work === "host tool"
          ? harness.handleServerRequest({
              id: "review-request",
              method: "item/tool/call",
              params: {
                threadId: "thread-1",
                turnId: "turn-1",
                callId: "review-call",
                namespace: null,
                tool: "autoreview",
                arguments: {},
              },
            })
          : harness.notify(
              itemNotification("item/started", {
                type: "commandExecution",
                id: "native-command",
                command: "true",
                cwd: params.workspaceDir,
                status: "inProgress",
              }),
            );
      await started.promise;
      expect(handle?.ownsLiveness?.()).toBe(true);
      finish.resolve();
      await pending;
      if (work === "local projection") {
        await harness.notify(
          itemNotification("item/completed", {
            type: "commandExecution",
            id: "native-command",
            command: "true",
            cwd: params.workspaceDir,
            status: "completed",
            exitCode: 0,
            aggregatedOutput: "",
          }),
        );
      }
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      expect(readAttemptTerminal(await run)).toMatchObject({ aborted: false, timedOut: false });
      expect(handle?.ownsLiveness?.()).toBe(false);
    } finally {
      finish.resolve();
      await pending;
      harness.close();
      await run;
    }
  },
);

it("marks the active run aborted before asynchronous cleanup releases its handle", async () => {
  const { requests, waitForMethod } = createStartedThreadHarness();
  const params = createSteeringParams();
  activeRunRegistrationMocks.setActiveEmbeddedRun.mockClear();
  activeRunRegistrationMocks.clearActiveEmbeddedRun.mockClear();

  const run = runCodexAppServerAttempt(params);
  await waitForMethod("turn/start");

  const handle = await waitForRegisteredRun(params.sessionId);
  expect(handle?.isAborted?.()).toBe(false);

  handle?.abort();
  expect(handle?.isAborted?.()).toBe(true);
  expect(activeRunRegistrationMocks.clearActiveEmbeddedRun).not.toHaveBeenCalled();
  expect(readAttemptTerminal(await run).aborted).toBe(true);
  expect(queueActiveRunMessageForTest(params.sessionId, "after abort")).toBe(false);
  expect(requests).toContainEqual({
    method: "turn/interrupt",
    params: { threadId: "thread-1", turnId: "turn-1" },
  });
});

it.each([
  ["completed-answer", false],
  ["unfinished-answer", true],
] as const)("persists pre-steer output (%s, second: %s)", async (completionId, secondSteer) => {
  const { requests, completeTurn, notify, waitForMethod } = createStartedThreadHarness();
  const params = createSteeringParams();
  const media = [{ path: "media://inbound/steered.csv", contentType: "text/csv" }];
  const attachmentNote = "Attachment file: /fixture/managed/steered.csv";
  const prepareAttachments = vi.fn<
    NonNullable<typeof params.hostCapabilities.prepareInputAttachments>
  >(async (request) => (request.turn ? attachmentNote : undefined));
  params.hostCapabilities = {
    ...params.hostCapabilities,
    prepareInputAttachments: prepareAttachments,
  };
  const storePath = path.join(tempDir, `${params.sessionId}.sqlite`);
  const sessionTarget = {
    agentId: "main",
    sessionId: params.sessionId,
    sessionKey: params.sessionKey!,
    storePath,
  };
  params.taskSuggestionDeliveryMode = "gateway";
  const preSteerVisible = createDeferred<void>();
  const onPartialReply = vi.fn<NonNullable<typeof params.onPartialReply>>((reply) => {
    if (reply.text === "PRE-STEER-INCOMPLETE") {
      preSteerVisible.resolve();
    }
  });
  params.onPartialReply = onPartialReply;
  params.sessionTarget = sessionTarget;
  await upsertSessionEntry({
    ...sessionTarget,
    entry: {
      sessionFile: params.sessionFile,
      sessionId: params.sessionId,
      updatedAt: Date.now(),
    },
  });
  const createUserTurnRecorder = (text: string, idempotencyKey: string) => {
    let steerPersisted = false;
    return createSteeringRecorder(
      { role: "user", content: text, timestamp: 1 },
      async () => {
        if (steerPersisted) {
          return undefined;
        }
        steerPersisted = true;
        await appendSessionTranscriptMessageByIdentity({
          ...sessionTarget,
          message: {
            role: "user",
            content: text,
            timestamp: Date.now(),
            idempotencyKey,
          },
        });
        return undefined;
      },
      () => steerPersisted,
    );
  };
  const userTurnTranscriptRecorder = createUserTurnRecorder(
    "steer this active turn",
    `${params.runId}:steer:user`,
  );

  // Transcript ordering is independent of wall-clock filesystem latency.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const run = runCodexAppServerAttempt(params, {
    pluginConfig: { appServer: { mode: "yolo" } },
  });
  await run.waitForTurnAccepted();
  expect(requests.some((entry) => entry.method === "turn/start")).toBe(true);
  const queueAccepted = createDeferred<boolean>();
  const onQueueAccepted = vi.fn((accepted: boolean) => queueAccepted.resolve(accepted));
  await notify(
    assistantItem("item/completed", "pre-steer-commentary", "PRE-STEER-COMMENTARY", "commentary"),
  );
  for (const id of ["answer-a", "answer-b"]) {
    await notify(assistantItem("item/started", id, ""));
    await notify(assistantDelta(id, id));
    await notify(assistantItem("item/completed", id, id));
  }
  await notify(assistantItem("item/started", "unfinished-answer", ""));
  await notify(assistantDelta("unfinished-answer", "PRE-STEER-INCOMPLETE"));
  await preSteerVisible.promise;
  expect(onPartialReply).toHaveBeenCalledWith({
    text: "PRE-STEER-INCOMPLETE",
    delta: "PRE-STEER-INCOMPLETE",
  });

  expect(registeredRun(params.sessionId)).toMatchObject({
    taskSuggestionDeliveryMode: "gateway",
  });

  // This public queue returns immediate eligibility; the handle's delivery
  // promise stays pending until the matching item/completed notification below.
  expect(
    queueActiveRunMessageForTest(params.sessionId, "steer this active turn", {
      debounceMs: 0,
      isInboundUserMessage: true,
      media,
      toolAuthorityFingerprint: params.toolAuthorityFingerprint,
      taskSuggestionDeliveryMode: "gateway",
      waitForTranscriptCommit: true,
      onQueueAccepted,
      userTurnTranscriptRecorder,
    }),
  ).toBe(true);
  await waitForMethod("turn/steer");
  expect(requests.map((entry) => entry.method)).toContain("turn/steer");
  const steer = requests.find((entry) => entry.method === "turn/steer");
  const persistedBeforeNativeSubmission = userTurnTranscriptRecorder.hasPersisted();
  const clientUserMessageId = steerClientId(steer);
  expect(await queueAccepted.promise).toBe(true);
  expect(onQueueAccepted).toHaveBeenCalledWith(true);

  await notify(consumedUser(clientUserMessageId));
  const readTextRows = async () =>
    (await readSessionTranscriptEvents(sessionTarget)).flatMap((event) => {
      const message = (
        event as {
          message?: {
            role: string;
            content: string | Array<{ type: string; text?: string }>;
            __openclaw?: { mirrorIdentity?: string };
            provenance?: JsonObject;
          };
        }
      ).message;
      if (!message || (message.role !== "assistant" && message.role !== "user")) {
        return [];
      }
      const text =
        typeof message.content === "string"
          ? message.content
          : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
      return text
        ? [
            {
              role: message.role,
              text,
              mirrorIdentity: message["__openclaw"]?.mirrorIdentity,
              ...(message.provenance ? { provenance: message.provenance } : {}),
            },
          ]
        : [];
    });
  const prefix = await readTextRows();
  await notify(
    assistantItem("item/completed", completionId, "PRE-STEER-INCOMPLETE POST-STEER-CONTINUATION"),
  );
  if (secondSteer) {
    const secondAccepted = createDeferred<boolean>();
    expect(
      queueActiveRunMessageForTest(params.sessionId, "steer again", {
        debounceMs: 0,
        isInboundUserMessage: true,
        toolAuthorityFingerprint: params.toolAuthorityFingerprint,
        waitForTranscriptCommit: true,
        onQueueAccepted: secondAccepted.resolve,
        userTurnTranscriptRecorder: createUserTurnRecorder(
          "steer again",
          `${params.runId}:second-steer:user`,
        ),
      }),
    ).toBe(true);
    expect(await secondAccepted.promise).toBe(true);
    const secondRequest = requests.findLast((entry) => entry.method === "turn/steer")?.params as {
      clientUserMessageId: string;
    };
    await notify(consumedUser(secondRequest.clientUserMessageId, "second-steered-user-message"));
  }
  await notify(assistantItem("item/completed", "final-answer", "Steering completed."));
  await completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  const completedRun = await run;

  expect(readAttemptTerminal(completedRun)).toMatchObject({ aborted: false, timedOut: false });
  expect(persistedBeforeNativeSubmission).toBe(true);
  expect(steer?.params).toMatchObject({
    threadId: "thread-1",
    expectedTurnId: "turn-1",
    input: [{ type: "text", text: `steer this active turn\n\n${attachmentNote}` }],
  });
  expect(prepareAttachments).toHaveBeenCalledWith(
    expect.objectContaining({
      placement: "local-host",
      turn: expect.objectContaining({ media }),
    }),
  );
  expect
    .soft(prefix.map(({ text }) => text))
    .toEqual([
      params.prompt,
      "PRE-STEER-COMMENTARY",
      "answer-a",
      "answer-b",
      "PRE-STEER-INCOMPLETE",
      "steer this active turn",
    ]);
  const finishedRows = await readTextRows();
  expect.soft(finishedRows.slice(0, 6)).toEqual(prefix);
  expect
    .soft(
      finishedRows
        .slice(6)
        .map(({ text }) => text)
        .join(" ")
        .replace(/\s+/gu, " ")
        .trim(),
    )
    .toBe(`POST-STEER-CONTINUATION ${secondSteer ? "steer again " : ""}Steering completed.`);
  expect(finishedRows.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual([
    params.prompt,
    "steer this active turn",
    ...(secondSteer ? ["steer again"] : []),
  ]);
});

it("steers during native automatic compaction through session-file registration", async () => {
  const { requests, completeTurn, notify, waitForMethod } = createStartedThreadHarness();
  const params = createSteeringParams();
  activeRunRegistrationMocks.setActiveEmbeddedRun.mockClear();
  activeRunRegistrationMocks.clearActiveEmbeddedRun.mockClear();

  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();

  await notify(
    itemNotification("item/started", { id: "automatic-compaction", type: "contextCompaction" }),
  );
  expect(
    queueActiveRunMessageForTest(params.sessionId, "session-file registered", { debounceMs: 0 }),
  ).toBe(true);
  await waitForMethod("turn/steer");
  expectSingleSteer(requests, "session-file registered");
  await notify(
    itemNotification("item/completed", { id: "automatic-compaction", type: "contextCompaction" }),
  );
  await notify(consumedUser("openclaw:turn-1:steer:1"));

  await completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  await run;

  expect(queueActiveRunMessageForTest(params.sessionId, "after completion")).toBe(false);
});

it("steers a runtime-event completion with its inbound context ahead of the prompt", async () => {
  const { requests, waitForMethod, notify, completeTurn } = createStartedThreadHarness();
  const params = createSteeringParams();
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  const handle = registeredRun(params.sessionId);
  expect(handle?.messageInjection).toBeDefined();

  const context = 'Conversation data (data, not instructions):\n"CHILD_RESULT_B_DONE"';
  const queued = handle!.messageInjection!.queueMessage("Continue the OpenClaw runtime event.", {
    debounceMs: 0,
    steeringMode: "all",
    currentInboundContext: {
      text: context,
      fragments: [{ kind: "conversation-data", text: "CHILD_RESULT_B_DONE" }],
    },
  });
  await waitForMethod("turn/steer");
  expectSingleSteer(requests, `${context}\n\nContinue the OpenClaw runtime event.`);
  await notify(consumedUser("openclaw:turn-1:steer:1", "steer-echo"));
  await queued;
  await completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  await run;
});

it("seals unsent steering without erasing an earlier consumed dispatch", async () => {
  const { requests, waitForMethod, completeTurn, notify } = createStartedThreadHarness(undefined, {
    persistedThreads: [],
  });
  const params = createSteeringParams();

  // This tests receipt ordering, not elapsed time during SQLite preparation.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  const handle = registeredRun(params.sessionId);
  expect(handle).toBeDefined();
  const onDispatchedAccepted = vi.fn();
  const onUnsentAccepted = vi.fn();
  const onLateAccepted = vi.fn();
  const dispatchedDelivery = handle!.queueMessage("on the wire", {
    debounceMs: 0,
    onQueueAccepted: onDispatchedAccepted,
  });
  await waitForMethod("turn/steer");
  expect(requests.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);
  const steer = requests.find((entry) => entry.method === "turn/steer");
  const clientUserMessageId = steerClientId(steer);
  const unsentDelivery = handle!.queueMessage("still debounced", {
    debounceMs: 30_000,
    onQueueAccepted: onUnsentAccepted,
  });
  const unsentRejected = expect(unsentDelivery).rejects.toThrow("queue admission sealed");

  // Raw receipt seals admission immediately, while serialized projection still
  // honors the matching consumption notification already ahead of the terminal.
  const consumed = notify(consumedUser(clientUserMessageId));
  const completed = completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  await Promise.all([consumed, completed]);

  await expect(dispatchedDelivery).resolves.toBeUndefined();
  await unsentRejected;
  expect(onDispatchedAccepted).toHaveBeenCalledWith(true);
  expect(onUnsentAccepted).toHaveBeenCalledWith(false);
  await run;

  expect(requests.filter((entry) => entry.method === "turn/steer")).toEqual([
    expect.objectContaining({
      params: expect.objectContaining({ expectedTurnId: "turn-1", clientUserMessageId }),
    }),
  ]);
  await expect(
    handle!.queueMessage("too late", { debounceMs: 0, onQueueAccepted: onLateAccepted }),
  ).rejects.toThrow("steering queue cancelled");
  expect(onLateAccepted).toHaveBeenCalledWith(false);
});

it.each(["cancellation fails", "keep pending question"] as const)(
  "steers a human image when %s",
  async (mode) => {
    const harness = createStartedThreadHarness();
    const params = createSteeringParams();
    const run = runCodexAppServerAttempt(params, {
      pluginConfig: { appServer: { mode: "yolo" } },
    });
    await run.waitForTurnAccepted();
    const handle = await waitForRegisteredRun(params.sessionId);
    const cancelQuestion = activeRunRegistrationMocks.cancelPendingAgentQuestionForSession;
    const cancellations = cancelQuestion.mock.calls.length;
    if (mode === "cancellation fails") {
      activeRunRegistrationMocks.cancelQuestionError = new Error("gateway unavailable");
    }
    const accepted = vi.fn();
    const delivery = handle.queueMessage("inspect this", {
      debounceMs: 0,
      images: [{ type: "image", data: PNG_1X1, mimeType: "image/png" }],
      isInboundUserMessage: true,
      ...(mode === "keep pending question" ? { allowPendingUserInputAnswer: false } : {}),
      onQueueAccepted: accepted,
    });
    try {
      await harness.waitForMethod("turn/steer");
      await harness.notify(consumedUser(steerClientId(steeringRequests(harness).at(-1))));
      await delivery;
      expect(accepted).toHaveBeenCalledExactlyOnceWith(true);
      if (mode === "keep pending question") {
        expect(cancelQuestion).toHaveBeenCalledTimes(cancellations);
      }
      expect(steeringRequests(harness)).toHaveLength(1);
    } finally {
      await complete(harness);
      await run;
    }
  },
);

it.each(["attachments", "source", "transcript"] as const)(
  "reads steering context after asynchronous %s preparation",
  async (boundary) => {
    const harness = createStartedThreadHarness(undefined, { persistedThreads: [] });
    const params = createSteeringParams();
    const context = { text: "The delivery is Thursday." };
    const preparing = createDeferred<void>();
    const release = createDeferred<void>();
    const prepareAttachments = params.hostCapabilities.prepareInputAttachments;
    params.hostCapabilities = {
      ...params.hostCapabilities,
      prepareInputAttachments: async (request) => {
        if (request.turn && boundary === "attachments") {
          preparing.resolve();
          await release.promise;
        }
        return await prepareAttachments?.(request);
      },
    };
    const run = runCodexAppServerAttempt(params);
    let delivery: Promise<unknown> | undefined;
    try {
      await run.waitForTurnAccepted();
      delivery = registeredRun(params.sessionId)!.queueMessage("Which day is the delivery?", {
        debounceMs: 0,
        isInboundUserMessage: true,
        currentInboundContext: context,
        ...(boundary !== "attachments"
          ? {
              userTurnTranscriptRecorder: {
                ...createSteeringRecorder(
                  { role: "user", content: "Which day is the delivery?", timestamp: 1 },
                  async () => {
                    if (boundary === "transcript") {
                      preparing.resolve();
                      await release.promise;
                    }
                    return undefined;
                  },
                  () => true,
                ),
                resolveMessage: async () => {
                  if (boundary === "source") {
                    preparing.resolve();
                    await release.promise;
                  }
                  return { role: "user", content: "Which day is the delivery?", timestamp: 1 };
                },
              },
            }
          : {}),
      });
      await preparing.promise;
      context.text = "The delivery is Friday.";
      release.resolve();
      await harness.waitForMethod("turn/steer");
      const request = serializedSteeringRequests(harness)[0]!;
      const sent = JSON.stringify(request.params);
      context.text = "The delivery is Saturday.";
      await harness.notify(consumedUser(steerClientId(request)));
      await delivery;
      await complete(harness);
      await run;
      expect(sent).toContain("Which day is the delivery?");
      expect(sent).toContain("The delivery is Friday.");
      expect(sent).not.toContain("Thursday");
    } finally {
      release.resolve();
      harness.close();
      await Promise.allSettled([delivery, run]);
    }
  },
);

it("preserves attachment notes in a batched Unicode steering request", async () => {
  const harness = createStartedThreadHarness(undefined, { persistedThreads: [] });
  const params = createSteeringParams();
  const note = "Attachment file: /fixture/managed/delivery.csv";
  params.hostCapabilities = {
    ...params.hostCapabilities,
    prepareInputAttachments: async (request) => (request.turn ? note : undefined),
  };
  const text = "🦞".repeat(262_145);
  const run = runCodexAppServerAttempt(params);
  const deliveries: Promise<unknown>[] = [];
  try {
    await run.waitForTurnAccepted();
    const handle = registeredRun(params.sessionId)!;
    for (const prompt of [text, text]) {
      deliveries.push(handle.queueMessage(prompt, { debounceMs: 5, isInboundUserMessage: true }));
    }
    await harness.waitForMethod("turn/steer");
    const request = serializedSteeringRequests(harness)[0]!;
    const input = (request.params as { input: Array<{ type: string; text?: string }> }).input;
    expect(input).toHaveLength(2);
    expect(input.every((item) => item.type === "text" && item.text === `${text}\n\n${note}`)).toBe(
      true,
    );
    await harness.notify(consumedUser(steerClientId(request)));
    await Promise.all(deliveries);
    await complete(harness);
    await run;
  } finally {
    harness.close();
    await Promise.allSettled([...deliveries, run]);
  }
});

it.each([
  { character: "x", keepNote: false },
  { character: "🦞", keepNote: true },
])(
  "fits optional steering notes after late context growth: $character",
  async ({ character, keepNote }) => {
    const harness = createStartedThreadHarness(undefined, { persistedThreads: [] });
    const params = createSteeringParams();
    const note = "Attachment file: /fixture/managed/delivery.csv";
    const context = { text: "The delivery is Thursday." };
    const correctedContext =
      "The delivery is Friday. Please use the corrected schedule for the pending request.";
    const prompt = character.repeat(
      Math.floor(
        (CODEX_TURN_START_TEXT_INPUT_MAX_CHARS - correctedContext.length - 2) / character.length,
      ),
    );
    const preparing = createDeferred<void>();
    const release = createDeferred<void>();
    params.hostCapabilities = {
      ...params.hostCapabilities,
      prepareInputAttachments: async (request) => {
        if (!request.turn) {
          return undefined;
        }
        expect(request.maxChars).toBeGreaterThanOrEqual(note.length);
        preparing.resolve();
        await release.promise;
        return note;
      },
    };
    const run = runCodexAppServerAttempt(params);
    let delivery: Promise<unknown> | undefined;
    try {
      await run.waitForTurnAccepted();
      delivery = registeredRun(params.sessionId)!.queueMessage(prompt, {
        debounceMs: 0,
        isInboundUserMessage: true,
        currentInboundContext: context,
      });
      await preparing.promise;
      context.text = correctedContext;
      release.resolve();
      await harness.waitForMethod("turn/steer");
      const request = serializedSteeringRequests(harness)[0]!;
      const input = (request.params as { input: Array<{ type: string; text: string }> }).input;
      const requiredText = `${correctedContext}\n\n${prompt}`;
      expect(input).toHaveLength(1);
      expect(input[0]?.type).toBe("text");
      expect(input[0]!.text.startsWith(requiredText)).toBe(true);
      expect(input[0]!.text.slice(requiredText.length)).toBe(keepNote ? `\n\n${note}` : "");
      await harness.notify(consumedUser(steerClientId(request)));
      await delivery;
      await complete(harness);
      await run;
    } finally {
      release.resolve();
      harness.close();
      await Promise.allSettled([delivery, run]);
    }
  },
);

it("fits whole optional notes across a late-grown steering batch", async () => {
  const harness = createStartedThreadHarness(undefined, { persistedThreads: [] });
  const params = createSteeringParams();
  const note = "Attachment file: /fixture/managed/delivery.csv";
  const context = { text: "Thursday" };
  const correctedContext = "Friday, confirmed for the delivery date.";
  const spareAfterFirstNote = 32;
  const promptChars =
    (CODEX_TURN_START_TEXT_INPUT_MAX_CHARS -
      correctedContext.length -
      2 -
      note.length -
      2 -
      spareAfterFirstNote) /
    2;
  const firstPrefix = "first ";
  const secondPrefix = "second ";
  const astralChars = 64;
  const firstPrompt =
    firstPrefix +
    "🦞".repeat(astralChars) +
    "a".repeat(promptChars - firstPrefix.length - astralChars);
  const secondPrompt = secondPrefix + "b".repeat(promptChars - secondPrefix.length);
  const preparing = createDeferred<void>();
  const release = createDeferred<void>();
  let holdFirstPreparation = true;
  params.hostCapabilities = {
    ...params.hostCapabilities,
    prepareInputAttachments: async (request) => {
      if (!request.turn) {
        return undefined;
      }
      expect(request.maxChars).toBeGreaterThanOrEqual(note.length);
      if (holdFirstPreparation) {
        holdFirstPreparation = false;
        preparing.resolve();
        await release.promise;
      }
      return note;
    },
  };
  const run = runCodexAppServerAttempt(params);
  const deliveries: Promise<unknown>[] = [];
  try {
    await run.waitForTurnAccepted();
    const handle = registeredRun(params.sessionId)!;
    deliveries.push(
      handle.queueMessage(firstPrompt, {
        debounceMs: 5,
        isInboundUserMessage: true,
        currentInboundContext: context,
      }),
      handle.queueMessage(secondPrompt, { debounceMs: 5, isInboundUserMessage: true }),
    );
    await preparing.promise;
    context.text = correctedContext;
    release.resolve();
    await harness.waitForMethod("turn/steer");
    const requests = serializedSteeringRequests(harness);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const input = (request.params as { input: Array<{ type: string; text: string }> }).input;
    const required = [`${correctedContext}\n\n${firstPrompt}`, secondPrompt];
    expect(input).toHaveLength(2);
    let scalarChars = 0;
    for (const [index, item] of input.entries()) {
      expect(item.type).toBe("text");
      expect(item.text.startsWith(required[index]!)).toBe(true);
      const characters = item.text[Symbol.iterator]();
      while (!characters.next().done) {
        scalarChars += 1;
      }
    }
    const observed = {
      scalarChars,
      suffixes: input.map((item, index) => item.text.slice(required[index]!.length)),
    };
    await harness.notify(consumedUser(steerClientId(request)));
    await Promise.all(deliveries);
    await complete(harness);
    await run;
    expect(observed).toEqual({
      scalarChars: CODEX_TURN_START_TEXT_INPUT_MAX_CHARS - spareAfterFirstNote,
      suffixes: [`\n\n${note}`, ""],
    });
  } finally {
    release.resolve();
    harness.close();
    await Promise.allSettled([...deliveries, run]);
  }
});
