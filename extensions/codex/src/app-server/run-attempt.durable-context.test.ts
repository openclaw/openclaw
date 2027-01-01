import path from "node:path";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { loadUserTurnTranscriptRecorderFactoryForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { expect, it, vi } from "vitest";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { nativeHookRelayUnregisterQueue } from "./native-hook-relay-state.js";
import {
  assistantMessage,
  bindProductionHarnessHostCapabilitiesForTest,
  createCodexRuntimePlanFixture,
  createParams,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
  turnStartResult,
} from "./run-attempt-test-harness.js";
import {
  readCodexAppServerBinding,
  writeCodexAppServerBinding,
} from "./session-binding.test-helpers.js";
import * as settledTurnContext from "./settled-turn-context.js";
import {
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks();

async function createDurableParams(name: string) {
  const params = createParams(path.join(tempDir, `${name}.jsonl`), path.join(tempDir, "workspace"));
  await attachSqliteSessionTarget(params, path.join(tempDir, `${name}.sqlite`), "session-1");
  const target = {
    agentId: "main",
    sessionId: params.sessionId,
    sessionKey: params.sessionKey!,
    storePath: params.sessionTarget!.storePath!,
  };
  return { params, target };
}

function createDurableHarness(
  threadId: string,
  persisted: boolean,
  startedThread: (count: number) => string,
  listTurns = () => ({ data: [] as unknown[] }),
) {
  let threads = 0;
  let turns = 0;
  const harness = createStartedThreadHarness(
    async (method) => {
      if (method === "thread/start") {
        return threadStartResult(startedThread(++threads));
      }
      if (method === "thread/resume") {
        return threadStartResult(threadId);
      }
      if (method === "turn/start") {
        return turnStartResult(`turn-${++turns}`);
      }
      if (method === "thread/turns/list") {
        return listTurns();
      }
      if (method === "mcpServerStatus/list") {
        return { data: [], nextCursor: null };
      }
      return undefined;
    },
    { persistedThreads: persisted ? [threadId] : [] },
  );
  return { harness, turns: () => turns, threads: () => threads };
}

it.each([false, true])(
  "carries a temporary completion into the resumed owner once (host admitted: %s)",
  async (hostAdmitted) => {
    const { params, target } = await createDurableParams("completion-continuity");
    const ownerThread = "thread-owner";
    const completionThread = "thread-owner-completion";
    const { harness, threads } = createDurableHarness(ownerThread, false, (count) =>
      count === 1 ? ownerThread : completionThread,
    );
    let closeHost = () => {};
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const finish = async (threadId: string, turn: number, text: string) => {
      const turnId = `turn-${turn}`;
      await harness.notify({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: { type: "agentMessage", id: `answer-${turn}`, phase: "final_answer", text },
        },
      });
      await harness.completeTurn({ threadId, turnId });
    };
    try {
      params.prompt = "OWNER_READY";
      const owner = runCodexAppServerAttempt(params);
      await owner.waitForTurnAccepted();
      await finish(ownerThread, 1, "OWNER_ACKNOWLEDGED");
      expect((await owner).terminal).toEqual({ kind: "ok" });
      await nativeHookRelayUnregisterQueue.flush();
      const binding = await readCodexAppServerBinding(params.sessionFile);
      expect(binding).toMatchObject({ threadId: ownerThread });

      vi.setSystemTime(Date.now() + 1_000);
      params.runId = "completion-run";
      params.prompt = "Child completed with unique result PONG-QUARTZ-731.";
      params.pluginHarnessToolPolicyRestricted = true;
      params.pluginHarnessToolPolicyScope = "turn";
      if (hostAdmitted) {
        const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
        params.userTurnTranscriptRecorder = createRecorder({
          input: {
            text: params.prompt,
            provenance: {
              kind: "inter_session",
              sourceChannel: "internal",
              sourceTool: "agent_harness_task",
            },
            display: false,
            idempotencyKey: "announce:child:user",
          },
          target: { ...target, sessionEntry: undefined },
        });
        await params.userTurnTranscriptRecorder.persistApproved();
        closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
      }
      const completion = runCodexAppServerAttempt(params);
      await completion.waitForTurnAccepted();
      expect(
        harness.requests.findLast((item) => item.method === "turn/start")?.params,
      ).toMatchObject({
        threadId: completionThread,
      });
      await finish(completionThread, 2, "CHILD_RESULT_RECORDED");
      expect((await completion).terminal).toEqual({ kind: "ok" });
      await nativeHookRelayUnregisterQueue.flush();
      expect(await readCodexAppServerBinding(params.sessionFile)).toEqual(binding);
      const transcript = await readTranscriptMessagesByIdentity(params);
      expect(transcript).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            __openclaw: expect.objectContaining({ mirrorOrigin: "codex-app-server" }),
          }),
          expect.objectContaining({
            role: "assistant",
            idempotencyKey: expect.stringContaining(completionThread),
          }),
        ]),
      );
      closeHost();

      for (const turn of [3, 4]) {
        vi.setSystemTime(Date.now() + 1_000);
        const nextParams = createParams(params.sessionFile, params.workspaceDir, {
          runId: `owner-run-${turn}`,
          prompt:
            turn === 3 ? "What was the child's unique result?" : "Continue without repeating it.",
        });
        nextParams.sessionTarget = params.sessionTarget;
        const next = runCodexAppServerAttempt(nextParams);
        await next.waitForTurnAccepted();
        const request = harness.requests.findLast((item) => item.method === "turn/start");
        expect(request?.params).toMatchObject({ threadId: ownerThread });
        const input = JSON.stringify(request?.params);
        await finish(ownerThread, turn, "OWNER_CONTINUED");
        expect((await next).terminal).toEqual({ kind: "ok" });
        await nativeHookRelayUnregisterQueue.flush();
        if (turn === 3) {
          expect(input).toContain("PONG-QUARTZ-731");
          expect(input).toContain("CHILD_RESULT_RECORDED");
          expect(input).toContain("OpenClaw assembled context for this turn:");
        } else {
          expect(input).not.toContain("PONG-QUARTZ-731");
          expect(input).not.toContain("CHILD_RESULT_RECORDED");
        }
        expect(input).not.toContain("OWNER_READY");
        expect(input).not.toContain("OWNER_ACKNOWLEDGED");
      }
      expect(threads()).toBe(2);
    } finally {
      closeHost();
      harness.close();
      vi.useRealTimers();
    }
  },
);

it("hands off durable notes once on resume without replaying transient context", async () => {
  const { params, target } = await createDurableParams("notes");
  const cutoff = Date.now() - 1_000;
  await writeCodexAppServerBinding(params.sessionFile, {
    threadId: "thread-existing",
    cwd: params.workspaceDir,
    model: params.modelId,
    modelProvider: "openai",
    dynamicToolsFingerprint: "[]",
    historyCoveredThrough: new Date(cutoff).toISOString(),
    webSearchThreadConfigFingerprint: JSON.stringify({
      "features.standalone_web_search": false,
      web_search: "disabled",
    }),
  });
  const manager = SessionManager.open(target);
  const note = {
    role: "custom" as const,
    customType: "openclaw.system-note",
    content: "Imported durable result: inbox cleared",
    display: false,
    timestamp: Date.now(),
    idempotencyKey: "doctor:heartbeat-outcome:synthetic",
  };
  manager.appendMessage(note);
  for (const override of [
    { idempotencyKey: "excluded", content: "EXCLUDED_NOTE", excludeFromContext: true },
    {
      idempotencyKey: "transient",
      content: "TRANSIENT_NOTE",
      customType: "openclaw.runtime-context",
      details: { source: "openclaw-runtime-context", runtimeContextCarrier: true },
    },
    { idempotencyKey: "covered", content: "ALREADY_COVERED_NOTE", timestamp: cutoff },
    { idempotencyKey: "codex-app-server:thread-existing:synthetic", content: "NATIVE_MIRROR_NOTE" },
  ]) {
    manager.appendMessage({ ...note, ...override });
  }
  const threadId = "thread-existing";
  const { harness, turns } = createDurableHarness(threadId, true, () => "thread-1");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  await harness.completeTurn({ threadId, turnId: "turn-1" });
  await run;
  await nativeHookRelayUnregisterQueue.flush();
  const request = harness.requests.find((item) => item.method === "turn/start");
  const input = JSON.stringify(request?.params);
  expect(input).toContain("Imported durable result: inbox cleared");
  expect(input).toContain("[custom]");
  expect(input).not.toContain("TRANSIENT_NOTE");
  expect(input).not.toContain("EXCLUDED_NOTE");
  expect(input).not.toContain("ALREADY_COVERED_NOTE");
  expect(input).not.toContain("NATIVE_MIRROR_NOTE");
  const binding = await readCodexAppServerBinding(params.sessionFile);
  expect(Date.parse(binding!.historyCoveredThrough!)).toBeGreaterThanOrEqual(note.timestamp);

  const nextParams = createParams(params.sessionFile, params.workspaceDir, {
    runId: "run-2",
    prompt: "Continue.",
  });
  nextParams.sessionTarget = params.sessionTarget;
  const next = runCodexAppServerAttempt(nextParams);
  await next.waitForTurnAccepted();
  expect(turns()).toBe(2);
  await harness.completeTurn({ threadId, turnId: "turn-2" });
  await next;
  await nativeHookRelayUnregisterQueue.flush();
  const nextRequest = harness.requests.findLast((item) => item.method === "turn/start");
  expect(JSON.stringify(nextRequest?.params)).not.toContain("Imported durable result");
});

it.each(["listed", "half listed", "unlisted", "unavailable", "completed"] as const)(
  "sends missed messages again unless Codex already has them (%s)",
  async (outcome) => {
    const { params, target } = await createDurableParams(`missed-${outcome.replace(" ", "-")}`);
    const threadId = "thread-existing";
    const now = Date.now();
    await writeCodexAppServerBinding(params.sessionFile, {
      threadId,
      cwd: params.workspaceDir,
      model: params.modelId,
      modelProvider: "openai",
      dynamicToolsFingerprint: "[]",
      historyCoveredThrough: new Date(outcome === "completed" ? now : now - 10_000).toISOString(),
      webSearchThreadConfigFingerprint: JSON.stringify({
        "features.standalone_web_search": false,
        web_search: "disabled",
      }),
    });
    const texts = ["ACCEPTED", "STEERED", "SAME_TEXT", "SAME_TEXT", "NEVER_ACCEPTED"];
    for (const [index, content] of texts.entries()) {
      const message = {
        role: "user" as const,
        content,
        timestamp: now - 9_000 + index,
        idempotencyKey: index === 0 ? "key-0\nkey-4" : `key-${index}`,
      };
      SessionManager.open(target).appendMessage(message);
    }
    const turn = (...clientIds: Array<string | null>) => ({
      id: "turn-before",
      items: clientIds.map((clientId, index) => ({
        type: "userMessage",
        id: `${index}`,
        clientId,
      })),
    });
    let lists = 0;
    const { harness } = createDurableHarness(
      threadId,
      true,
      () => "thread-1",
      () => {
        lists += 1;
        if (outcome === "unavailable" || (outcome === "half listed" && lists === 2)) {
          throw new Error("history unavailable");
        }
        return {
          data: [
            outcome === "listed" || outcome === "half listed"
              ? turn('"key-0\\nkey-4"', 'openclaw:turn-before:steer:1\n"key-1"\n"key-2"')
              : turn(null),
          ],
        };
      },
    );
    const nextParams = createParams(params.sessionFile, params.workspaceDir, {
      runId: "next-run",
      prompt: "Next question.",
    });
    nextParams.sessionTarget = params.sessionTarget;
    const next = runCodexAppServerAttempt(nextParams);
    await next.waitForTurnAccepted();
    const request = harness.requests.find((item) => item.method === "turn/start");
    expect(request?.params).toMatchObject({ threadId });
    const input = JSON.stringify(request?.params);
    const sent = Object.fromEntries(
      [...new Set(texts)].map((text) => [text, input.split(`\\n${text}\\n`).length - 1]),
    );
    expect({ sent, asked: lists > 0 }).toEqual({
      sent:
        outcome === "listed" || outcome === "half listed"
          ? { ACCEPTED: 0, STEERED: 0, SAME_TEXT: 1, NEVER_ACCEPTED: 1 }
          : outcome === "completed"
            ? { ACCEPTED: 0, STEERED: 0, SAME_TEXT: 0, NEVER_ACCEPTED: 0 }
            : { ACCEPTED: 1, STEERED: 1, SAME_TEXT: 2, NEVER_ACCEPTED: 1 },
      asked: outcome !== "completed",
    });
    await harness.completeTurn({ threadId, turnId: "turn-1" });
    await next;
    await nativeHookRelayUnregisterQueue.flush();
  },
);

it("prepares missed history once and adds nothing when Codex already has all of it", async () => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now });
  const texts = ["MISSED_ONE", "MISSED_TWO"];
  const send = async (name: string, coveredThrough: number, listed: string[]) => {
    const { params, target } = await createDurableParams(name);
    const threadId = "thread-existing";
    await writeCodexAppServerBinding(params.sessionFile, {
      threadId,
      cwd: params.workspaceDir,
      model: params.modelId,
      modelProvider: "openai",
      dynamicToolsFingerprint: "[]",
      historyCoveredThrough: new Date(coveredThrough).toISOString(),
      webSearchThreadConfigFingerprint: JSON.stringify({
        "features.standalone_web_search": false,
        web_search: "disabled",
      }),
    });
    for (const [index, content] of texts.entries()) {
      SessionManager.open(target).appendMessage({
        role: "user" as const,
        content,
        timestamp: now - 9_000 + index,
        idempotencyKey: content,
      } as Parameters<SessionManager["appendMessage"]>[0]);
    }
    const { harness } = createDurableHarness(
      threadId,
      true,
      () => "thread-1",
      () => ({
        data: [
          {
            id: "turn-before",
            items: listed.map((key) => ({
              type: "userMessage",
              id: key,
              clientId: JSON.stringify(key),
            })),
          },
        ],
      }),
    );
    const prepared: unknown[] = [];
    params.prompt = "  Next question.\n";
    params.hostCapabilities = {
      ...params.hostCapabilities,
      prepareContextMedia: async ({ message }) => {
        prepared.push("content" in message ? message.content : undefined);
        return { images: [] };
      },
    };
    const attempt = runCodexAppServerAttempt(params);
    await attempt.waitForTurnAccepted();
    const request = harness.requests.find((item) => item.method === "turn/start");
    if (!request) {
      throw new Error("turn/start was not sent");
    }
    await harness.completeTurn({ threadId, turnId: "turn-1" });
    await attempt;
    await nativeHookRelayUnregisterQueue.flush();
    harness.close();
    return { input: (request.params as { input?: unknown }).input, prepared };
  };
  try {
    const nothingMissed = await send("nothing-missed", now, []);
    const allListed = await send("all-listed", now - 10_000, texts);
    const noneListed = await send("none-listed", now - 10_000, []);
    expect.soft(allListed.input).toEqual(nothingMissed.input);
    for (const { prepared } of [allListed, noneListed]) {
      expect.soft(prepared).toHaveLength(texts.length);
      expect.soft(new Set(prepared)).toEqual(new Set(texts));
    }
    for (const text of texts) {
      expect(JSON.stringify(noneListed.input)).toContain(text);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("does not resend an interrupted message that got its id when it was saved", async () => {
  const { params, target } = await createDurableParams("unkeyed-message");
  const threadId = "thread-existing";
  const binding = {
    threadId,
    cwd: params.workspaceDir,
    model: params.modelId,
    modelProvider: "openai",
    dynamicToolsFingerprint: "[]",
    historyCoveredThrough: new Date(Date.now() - 10_000).toISOString(),
    webSearchThreadConfigFingerprint: JSON.stringify({
      "features.standalone_web_search": false,
      web_search: "disabled",
    }),
  };
  await writeCodexAppServerBinding(params.sessionFile, binding);
  const clientIds: unknown[] = [];
  const { harness } = createDurableHarness(
    threadId,
    true,
    () => "thread-1",
    () => ({
      data: [
        {
          id: "turn-1",
          items: clientIds.map((clientId) => ({ type: "userMessage", id: "0", clientId })),
        },
      ],
    }),
  );
  const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
  const recorder = createRecorder({
    input: { text: "UNKEYED_MESSAGE" },
    target: { ...target, sessionEntry: undefined },
  });
  await recorder.persistApproved();
  const start = (runId: string, prompt: string, userTurnTranscriptRecorder?: typeof recorder) => {
    const attempt = createParams(params.sessionFile, params.workspaceDir, { runId, prompt });
    attempt.sessionTarget = params.sessionTarget;
    attempt.userTurnTranscriptRecorder = userTurnTranscriptRecorder;
    return runCodexAppServerAttempt(attempt);
  };
  const first = start("first-run", "UNKEYED_MESSAGE", recorder);
  await first.waitForTurnAccepted();
  const turnStarts = () => harness.requests.filter((item) => item.method === "turn/start");
  clientIds.push(
    (turnStarts()[0]!.params as { clientUserMessageId?: unknown }).clientUserMessageId,
  );
  await harness.notify({
    method: "turn/completed",
    params: {
      threadId,
      turnId: "turn-1",
      turn: { id: "turn-1", status: "interrupted", items: [] },
    },
  });
  await first.catch(() => undefined);
  await nativeHookRelayUnregisterQueue.flush();
  const next = start("next-run", "Next question.");
  await next.waitForTurnAccepted();
  expect(clientIds).toEqual([expect.any(String)]);
  expect(JSON.stringify(turnStarts()[1]!.params)).not.toContain("UNKEYED_MESSAGE");
  await harness.completeTurn({ threadId, turnId: "turn-2" });
  await next;
  await nativeHookRelayUnregisterQueue.flush();
});

it("does not replay covered history on the same thread after local message-tool completion", async () => {
  const { params, target } = await createDurableParams("local-source-reply");
  const { sessionFile } = params;
  const messageTool = createRuntimeDynamicTool("message");
  messageTool.parameters = {
    type: "object",
    properties: { action: { type: "string" }, message: { type: "string" } },
    additionalProperties: true,
  };
  messageTool.execute = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "Sent." }],
    details: { messageId: "telegram-123" },
  }));

  setCodexTestToolFactory(params, () => [messageTool]);
  params.runtimePlan = createCodexRuntimePlanFixture();
  params.sourceReplyDeliveryMode = "message_tool_only";
  setCodexTestModelSupportsTools(params, true);
  const threadId = "thread-local-source-1";
  const { harness, turns, threads } = createDurableHarness(
    threadId,
    false,
    (count) => `thread-local-source-${count}`,
  );
  const append = async (
    message: Parameters<typeof appendSessionTranscriptMessageByIdentity>[0]["message"],
  ) => {
    await expect(
      appendSessionTranscriptMessageByIdentity({ ...target, message }),
    ).resolves.toMatchObject({ appended: true });
  };
  let closeHostCapabilities = await bindProductionHarnessHostCapabilitiesForTest(params);
  try {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const first = runCodexAppServerAttempt(params);
    await first.waitForTurnAccepted();
    await harness.completeTurn({ threadId, turnId: "turn-1" });
    expect((await first).terminal).toEqual({ kind: "ok" });
    await nativeHookRelayUnregisterQueue.flush();
    const originalBinding = await readCodexAppServerBinding(sessionFile);
    expect(originalBinding).toMatchObject({ threadId });
    const originalCutoff = Date.parse(originalBinding!.historyCoveredThrough!);
    expect(Number.isFinite(originalCutoff)).toBe(true);
    closeHostCapabilities();

    vi.setSystemTime(Date.now() + 1_000);
    await append({ role: "user", content: "old user: cobalt", timestamp: Date.now() });
    await append(assistantMessage("old assistant: cobalt", Date.now()));
    vi.setSystemTime(Date.now() + 1_000);
    params.runId = "run-2";
    params.prompt = "Send the inventory summary.";
    closeHostCapabilities = await bindProductionHarnessHostCapabilitiesForTest(params);
    const capture = vi.spyOn(settledTurnContext, "captureCodexSettledTurnFinalizationContext");
    const onSettledTurn = vi.fn(async () => {});
    params.onSettledTurn = onSettledTurn;
    const terminal = runCodexAppServerAttempt(params);
    await terminal.waitForTurnAccepted();
    expect(turns()).toBe(2);
    const terminalRequest = harness.requests.findLast((item) => item.method === "turn/start");
    expect(terminalRequest?.params).toMatchObject({ threadId });
    expect(JSON.stringify(terminalRequest?.params)).toContain("old user: cobalt");
    expect(JSON.stringify(terminalRequest?.params)).toContain("old assistant: cobalt");
    const response = await harness.handleServerRequest({
      id: "local-source-reply",
      method: "item/tool/call",
      params: {
        threadId,
        turnId: "turn-2",
        callId: "local-source-reply",
        namespace: null,
        tool: "message",
        arguments: { action: "send", message: "visible reply" },
      },
    });
    expect(response).toMatchObject({
      success: true,
      contentItems: [{ type: "inputText", text: "Sent." }],
    });
    expect(messageTool.execute).toHaveBeenCalledOnce();
    expect(harness.requests.some(({ method }) => method === "turn/interrupt")).toBe(false);
    await harness.completeTurn({ threadId, turnId: "turn-2" });
    expect((await terminal).terminal).toEqual({ kind: "ok" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.requests.some(({ method }) => method === "turn/interrupt")).toBe(false);
    expect(capture).not.toHaveBeenCalled();
    expect(onSettledTurn).toHaveBeenCalledOnce();
    await nativeHookRelayUnregisterQueue.flush();
    const binding = await readCodexAppServerBinding(sessionFile);
    const coveredThrough = Date.parse(binding?.historyCoveredThrough ?? "");
    expect(binding).toMatchObject({ threadId });
    expect(Number.isFinite(coveredThrough)).toBe(true);
    expect(coveredThrough).toBeGreaterThan(originalCutoff);
    closeHostCapabilities();

    vi.setSystemTime(Date.now() + 1_000);
    await append({ role: "user", content: "new user: amber", timestamp: Date.now() });
    vi.setSystemTime(Date.now() + 1_000);
    params.runId = "run-3";
    params.prompt = "Use the corrected inventory.";
    closeHostCapabilities = await bindProductionHarnessHostCapabilitiesForTest(params);
    const next = runCodexAppServerAttempt(params);
    await next.waitForTurnAccepted();
    expect(turns()).toBe(3);
    await harness.completeTurn({ threadId, turnId: "turn-3" });
    expect((await next).terminal).toEqual({ kind: "ok" });
    await nativeHookRelayUnregisterQueue.flush();
    const nextRequest = harness.requests.findLast((item) => item.method === "turn/start");
    expect(nextRequest?.params).toMatchObject({ threadId });
    const nextInput = JSON.stringify(nextRequest?.params);
    expect(nextInput).toContain("new user: amber");
    expect(nextInput).toContain("Use the corrected inventory.");
    expect(nextInput).not.toContain("old user: cobalt");
    expect(nextInput).not.toContain("old assistant: cobalt");
    expect(threads()).toBe(1);
  } finally {
    closeHostCapabilities();
    harness.close();
    vi.useRealTimers();
  }
});
