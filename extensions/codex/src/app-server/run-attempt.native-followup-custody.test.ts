import assert from "node:assert/strict";
import path from "node:path";
import {
  invokeNativeHookRelay,
  nativeHookRelayTesting,
  onAgentEvent,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import { loadNodeExecAvailability } from "openclaw/plugin-sdk/node-selection-runtime";
import {
  createAdmittedHostCapabilityTestFixture,
  createMockPluginRegistry,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { isCodexAppServerLiveThreadClaimed } from "./client-runtime.js";
import { nativeHookRelayUnregisterQueue } from "./native-hook-relay-state.js";
import { defaultNativeSubagentMonitorRuntime } from "./native-subagent-monitor-runtime.js";
import { collabItem, observeCompletionAttempts } from "./native-subagent-monitor.test-support.js";
import type { CodexServerNotification, JsonObject } from "./protocol.js";
import {
  createTestParams,
  createCodexRuntimePlanFixture,
  createStartedThreadHarness,
  extractGenerationFromThreadRequest,
  extractRelayIdFromThreadRequest,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
  turnStartResult,
} from "./run-attempt-test-harness.js";
import {
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks();
vi.mock("openclaw/plugin-sdk/node-selection-runtime", { spy: true });
beforeEach(() => {
  vi.mocked(loadNodeExecAvailability).mockResolvedValue({
    cacheKey: "[]",
    isAvailable: () => false,
  });
  initializeGlobalHookRunner(
    createMockPluginRegistry([{ hookName: "before_tool_call", handler: async () => undefined }]),
  );
});
const attemptOptions = { nativeHookRelay: { enabled: true, events: ["pre_tool_use"] } } as const;
const observeDelivery = () =>
  vi
    .spyOn(defaultNativeSubagentMonitorRuntime, "deliverAgentHarnessCompletion")
    .mockResolvedValue({ delivered: true, path: "direct" });

function childNotifications(
  harness: ReturnType<typeof createStartedThreadHarness>,
  parentTurn = () => "turn-1",
) {
  const notify = (method: string, params: JsonObject) =>
    harness.notify({ method, params } as CodexServerNotification);
  const parentItem = (item: JsonObject, method = "item/completed") =>
    notify(method, { threadId: "thread-1", turnId: parentTurn(), item });
  const collab = (
    id: string,
    tool: string,
    threadId: string,
    extra: JsonObject = {},
    sender = "thread-1",
    turnId = parentTurn(),
    method = "item/completed",
  ) =>
    notify(method, {
      threadId: sender,
      turnId,
      item: collabItem(tool, [threadId], { id, senderThreadId: sender, ...extra }),
    });
  const spawn = async (threadId: string, turnId: string) => {
    await notify("thread/started", {
      thread: {
        id: threadId,
        parentThreadId: "thread-1",
        source: { subAgent: { thread_spawn: { parent_thread_id: "thread-1", depth: 1 } } },
      },
    });
    await collab(`spawn-${threadId}`, "spawnAgent", threadId);
    await turn(threadId, turnId);
  };
  const turn = (threadId: string, id: string, result?: string, itemId = `result-${id}`) =>
    notify(result === undefined ? "turn/started" : "turn/completed", {
      threadId,
      turn: {
        id,
        status: result === undefined ? "inProgress" : "completed",
        error: null,
        items:
          result === undefined
            ? []
            : [{ type: "agentMessage", id: itemId, phase: "final_answer", text: result }],
      },
    });
  const yieldTurn = (callId = `yield-${parentTurn()}`) =>
    harness.handleServerRequest({
      id: callId,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: parentTurn(),
        callId,
        namespace: null,
        tool: "sessions_yield",
        arguments: { message: "Waiting for children" },
      },
    });
  return { parentItem, collab, spawn, turn, yieldTurn };
}

async function admitHost(params: ReturnType<typeof createTestParams>, sessionId: string) {
  await attachSqliteSessionTarget(params, path.join(tempDir, "sessions.json"), sessionId);
  params.runtimePlan = createCodexRuntimePlanFixture();
  setCodexTestModelSupportsTools(params, true);
  const host = await createAdmittedHostCapabilityTestFixture(params, {
    nativeModelPolicySupport: "exact",
  });
  assert(host.agentHarnessCompletionScope, "Expected an admitted completion scope");
  params.hostCapabilities = host.hostCapabilities;
  params.agentHarnessCompletionScope = host.agentHarnessCompletionScope;
  const close = () => {
    try {
      host.closeHost();
    } finally {
      host.closeAdmission();
    }
  };
  return { ...host, close };
}

it.each([
  "delayed-success",
  "opaque-steer",
  "wait-before-admission",
  "yield-receipt",
  "nested-yield",
  "code-mode-hook",
] as const)("preserves accepted follow-up through sessions_yield (%s)", async (scenario) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const middleware = vi.fn(async () => undefined);
  const afterToolCall = vi.fn();
  if (scenario === "code-mode-hook") {
    const registry = createMockPluginRegistry([
      { hookName: "before_tool_call", handler: async () => undefined },
      { hookName: "after_tool_call", handler: afterToolCall },
    ]);
    registry.agentToolResultMiddlewares.push({
      pluginId: "receipt-observer",
      pluginName: "Receipt observer",
      rawHandler: middleware,
      handler: middleware,
      runtimes: ["codex"],
      source: "test",
    });
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);
  }
  const childThreadId =
    scenario === "code-mode-hook" ? "cc88492c-48b5-4d17-b66f-84c92c95dca4" : `custody-${scenario}`;
  const waiterThreadId = `${childThreadId}-waiter`;
  const turnB = `${childThreadId}-turn-b`;
  const runB = `codex-thread:${childThreadId}:turn:${turnB}`;
  const resultEvents = new Map<string, unknown[]>();
  const accepted = scenario !== "opaque-steer";
  const executionEvents: Array<Parameters<Parameters<typeof onAgentEvent>[0]>[0]> = [];
  const unsubscribe = onAgentEvent((event) => {
    if (event.stream === "assistant") {
      const results = resultEvents.get(event.runId) ?? [];
      results.push(event.data.text);
      resultEvents.set(event.runId, results);
    }
    if (event.runId === `codex-thread:${waiterThreadId}` && event.stream === "execution") {
      executionEvents.push(event);
    }
  });
  let waitAfterAdmission: unknown;
  let claimedAfterStart: boolean | undefined;
  const harness = createStartedThreadHarness();
  const isClaimed = () => isCodexAppServerLiveThreadClaimed(harness.client, childThreadId);
  const lifetime = new AbortController();
  const params = createTestParams();
  params.abortSignal = lifetime.signal;
  const host = await admitHost(params, "custody-session");
  const delivery = observeDelivery();
  const completion = observeCompletionAttempts();
  const { parentItem, collab, spawn, turn, yieldTurn } = childNotifications(harness);
  const resultItem = (threadId: string, turnId: string, text: string) =>
    harness.notify({
      method: "item/completed",
      params: { threadId, turnId, item: { id: `final-${turnId}`, type: "agentMessage", text } },
    });
  const run = runCodexAppServerAttempt(
    params,
    scenario === "code-mode-hook"
      ? { nativeHookRelay: { enabled: true, events: ["pre_tool_use", "post_tool_use"] } }
      : attemptOptions,
  );
  try {
    await run.waitForTurnAccepted();
    const threadRequest = harness.requests.find(
      (request) => request.method === "thread/start",
    )?.params;
    const relayId = extractRelayIdFromThreadRequest(threadRequest);
    await spawn(childThreadId, "turn-a");
    if (scenario === "code-mode-hook") {
      await resultItem(childThreadId, "turn-a", "A result");
    }
    await turn(childThreadId, "turn-a", "A result");
    await collab("wait-a", "wait", childThreadId, {
      agentsStates: { [childThreadId]: { status: "completed", message: "A result" } },
    });
    await completion.settle();
    if (scenario === "code-mode-hook") {
      expect(resultEvents.get(`codex-thread:${childThreadId}`)).toEqual(["A result"]);
    }
    await spawn(waiterThreadId, "waiter-turn");
    if (scenario === "wait-before-admission") {
      await turn(childThreadId, turnB);
      await collab(
        "wait-b",
        "wait",
        childThreadId,
        { status: "inProgress" },
        waiterThreadId,
        "waiter-turn",
        "item/started",
      );
    }
    if (scenario !== "code-mode-hook") {
      await collab("submit-b", "sendInput", childThreadId);
    }
    await parentItem(
      {
        type: scenario === "code-mode-hook" ? "custom_tool_call_output" : "function_call_output",
        call_id: scenario === "code-mode-hook" ? "outer-code-mode-call" : "submit-b",
        output: JSON.stringify({ submission_id: accepted ? turnB : `opaque-${turnB}` }),
      },
      "rawResponseItem/completed",
    );
    if (scenario === "code-mode-hook") {
      expect(delivery.mock.calls.filter(([call]) => call.childSessionKey === runB)).toEqual([]);
      const receipt = {
        hook_event_name: "PostToolUse",
        session_id: "thread-1",
        turn_id: "turn-1",
        tool_name: "multi_agent_v1send_input",
        tool_use_id: "submit-b",
        tool_input: { target: childThreadId.replaceAll("-", "").toUpperCase() },
        tool_response: JSON.stringify({ submission_id: turnB }),
      };
      const invokeReceipt = (rawPayload: JsonObject) =>
        invokeNativeHookRelay({
          provider: "codex",
          relayId,
          generation: extractGenerationFromThreadRequest(threadRequest),
          requireGeneration: true,
          event: "post_tool_use",
          rawPayload,
        });
      await expect(invokeReceipt({ ...receipt, turn_id: "retired-root-turn" })).rejects.toThrow(
        "native hook relay bridge stale registration",
      );
      expect(middleware).not.toHaveBeenCalled();
      expect(afterToolCall).not.toHaveBeenCalled();
      await expect(
        invokeReceipt({
          ...receipt,
          agent_id: waiterThreadId,
          turn_id: "waiter-turn",
          tool_use_id: "child-submit",
          tool_response: JSON.stringify({ submission_id: "child-submission" }),
        }),
      ).resolves.toEqual({ stdout: "", stderr: "", exitCode: 0 });
      expect(middleware).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ toolCallId: "child-submit", turnId: "waiter-turn" }),
        expect.any(Object),
      );
      expect(afterToolCall).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ toolCallId: "child-submit" }),
        expect.any(Object),
      );
      expect(delivery.mock.calls.filter(([call]) => call.childSessionKey === runB)).toEqual([]);
      await invokeReceipt(receipt);
      await collab("submit-b", "sendInput", childThreadId);
    }
    if (scenario === "wait-before-admission") {
      waitAfterAdmission = structuredClone(executionEvents.at(-1)?.data);
    }
    const nestedYield = scenario === "nested-yield";
    if (nestedYield) {
      const raw = (item: JsonObject) => parentItem(item, "rawResponseItem/completed");
      const output = "Script running with cell ID 7\nWall time 1.0 seconds\nOutput:\n";
      await raw({
        type: "custom_tool_call",
        name: "exec",
        call_id: "older-cell",
        input: "await work()",
      });
      await raw({ type: "custom_tool_call_output", call_id: "older-cell", output });
      await raw({
        type: "function_call",
        name: "wait",
        call_id: "wait-older",
        arguments: JSON.stringify({ cell_id: "7" }),
      });
      await raw({ type: "function_call_output", call_id: "wait-older", output });
      await raw({
        type: "custom_tool_call",
        name: "exec",
        call_id: "yield-cell",
        input: 'text(await tools.sessions_yield({message: "Waiting for children"}))',
      });
      await harness.notify({
        method: "rawResponse/completed",
        params: { threadId: "thread-1", turnId: "turn-1", responseId: "yield-response" },
      });
    }
    const yieldId = nestedYield ? "exec-11111111-2222-4333-8444-555555555555" : "yield-parent";
    expect(await yieldTurn(yieldId)).toMatchObject({ success: true });
    if (scenario === "yield-receipt") {
      await turn(childThreadId, turnB);
      claimedAfterStart = isClaimed();
      await parentItem(
        {
          type: "agent_message",
          author: childThreadId,
          recipient: "/root",
          content: [
            {
              type: "input_text",
              text: `Message Type: FINAL_ANSWER\nTask name: /root\nSender: ${childThreadId}\nPayload:\nB result`,
            },
          ],
        },
        "rawResponseItem/completed",
      );
      await turn(childThreadId, turnB, "B result");
    }
    if (nestedYield) {
      await harness.waitForMethod("turn/interrupt");
    } else {
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    }
    const result = await run;
    expect(readAttemptTerminal(result)).toMatchObject({ aborted: false, promptError: null });
    if (nestedYield) {
      expect(result.yieldDetected).toBe(true);
      const receipts = (await readTranscriptMessagesByIdentity(params)).filter(
        (message) =>
          message.role === "toolResult" &&
          typeof message.toolCallId === "string" &&
          ["older-cell", "wait-older", yieldId, "yield-cell"].includes(message.toolCallId),
      );
      expect(receipts).toEqual([
        ...["older-cell", "wait-older"].map((toolCallId) =>
          expect.objectContaining({
            toolCallId,
            content: [expect.objectContaining({ text: expect.stringContaining("Script running") })],
          }),
        ),
        expect.objectContaining({ toolCallId: yieldId, isError: false }),
        expect.objectContaining({
          toolCallId: "yield-cell",
          details: { status: "interrupted", reason: "sessions_yield" },
          __openclaw: expect.objectContaining({
            toolOutput: expect.objectContaining({ outcome: "unknown" }),
          }),
        }),
      ]);
    }
    await nativeHookRelayUnregisterQueue.flush();
    host.close();
    if (scenario !== "wait-before-admission" && scenario !== "yield-receipt") {
      await turn(childThreadId, turnB);
    }
    if (scenario !== "yield-receipt") {
      claimedAfterStart = isClaimed();
    }
    if (accepted) {
      if (scenario === "code-mode-hook") {
        await resultItem(childThreadId, turnB, "B result");
      }
      await turn(childThreadId, turnB, "B result");
      await turn(childThreadId, turnB, "B result");
    } else {
      await expect(
        invokeNativeHookRelay(
          {
            provider: "codex",
            relayId,
            event: "pre_tool_use",
            rawPayload: {
              agent_id: childThreadId,
              tool_name: "Bash",
              tool_input: { command: "unaccepted-followup" },
            },
          },
          AbortSignal.timeout(1_000),
        ),
      ).rejects.toThrow(/retained|inactive|not found|admission/);
    }
    await turn(waiterThreadId, "waiter-turn", "Waiter result");
    await nativeHookRelayUnregisterQueue.flush();
    await completion.settle();
    const followups = delivery.mock.calls.filter(([call]) => call.childSessionKey === runB);
    expect
      .soft(followups)
      .toEqual(
        accepted ? [[expect.objectContaining({ childSessionKey: runB, result: "B result" })]] : [],
      );
    expect.soft(claimedAfterStart).toBe(accepted);
    if (scenario === "code-mode-hook") {
      expect(resultEvents.get(`codex-thread:${childThreadId}`)).toEqual(["A result"]);
      expect(resultEvents.get(runB)).toEqual(["B result"]);
    }
    if (scenario === "wait-before-admission") {
      expect.soft(waitAfterAdmission).toMatchObject({
        state: "waiting",
        wait: { kind: "children", dependencies: [{ runId: runB }], pendingCount: 1 },
      });
    }
    expect.soft(isClaimed()).toBe(false);
    expect
      .soft(Boolean(nativeHookRelayTesting.getNativeHookRelayRegistrationForTests(relayId)))
      .toBe(false);
  } finally {
    unsubscribe();
    lifetime.abort("test_cleanup");
    try {
      harness.close();
      await Promise.allSettled([run]);
      await completion.settle();
      await nativeHookRelayUnregisterQueue.flush();
    } finally {
      completion.restore();
      host.close();
    }
  }
});

it("reports an earlier turn's unsettled native child to a later turn's sessions_yield", async () => {
  const delivery = observeDelivery();
  const turns: string[] = [];
  const harness = createStartedThreadHarness(async (method) => {
    if (method === "thread/resume") {
      return threadStartResult();
    }
    if (method === "turn/start") {
      turns.push(`turn-${turns.length + 1}`);
      return turnStartResult(turns.at(-1));
    }
    return undefined;
  });
  const child = childNotifications(harness, () => turns.at(-1)!);
  const childTurn = (threadId: string, result?: string) =>
    child.turn(threadId, `${threadId}-turn`, result, `${threadId}-result`);
  const hosts: Array<Awaited<ReturnType<typeof admitHost>>> = [];
  const startTurn = async (runId: string) => {
    const params = createTestParams();
    params.runId = runId;
    const host = await admitHost(params, "yield-session");
    hosts.push(host);
    const run = runCodexAppServerAttempt(params, attemptOptions);
    await run.waitForTurnAccepted();
    return { run };
  };
  const completeTurn = async ({ run }: Awaited<ReturnType<typeof startTurn>>) => {
    await harness.completeTurn({ threadId: "thread-1", turnId: turns.at(-1)! });
    expect(readAttemptTerminal(await run)).toMatchObject({ aborted: false, promptError: null });
    await nativeHookRelayUnregisterQueue.flush();
  };
  const yieldTurn = async () => {
    const response = (await child.yieldTurn()) as { contentItems: Array<{ text: string }> };
    return JSON.parse(response.contentItems[0]!.text) as Record<string, unknown>;
  };

  try {
    const first = await startTurn("run-1");
    await child.spawn("child-settled", "child-settled-turn");
    await childTurn("child-settled", "Settled result");
    await child.spawn("child-running", "child-running-turn");
    expect(await yieldTurn()).toMatchObject({ status: "yielded" });
    await completeTurn(first);
    expect(delivery).not.toHaveBeenCalled();

    const second = await startTurn("run-2");
    expect(await yieldTurn()).toMatchObject({
      status: "already_pending",
      pendingChildren: [
        { runId: "codex-thread:child-settled", state: "completing", wakeArmed: false },
        {
          runId: "codex-thread:child-running",
          childSessionKey: "codex-thread:child-running",
          state: "running",
          wakeArmed: false,
        },
      ],
    });
    await completeTurn(second);
  } finally {
    harness.close();
    for (const host of hosts) {
      host.close();
    }
  }
});

it("propagates yieldExecWakeArmed on a Codex attempt yielding for a background exec", async () => {
  const turns: string[] = [];
  const harness = createStartedThreadHarness(async (method) => {
    if (method === "thread/resume") {
      return threadStartResult();
    }
    if (method === "turn/start") {
      turns.push(`turn-${turns.length + 1}`);
      return turnStartResult(turns.at(-1));
    }
    return undefined;
  });
  const hosts: Array<Awaited<ReturnType<typeof admitHost>>> = [];
  const callTool = async (callId: string, tool: string, args: JsonObject) => {
    const response = (await harness.handleServerRequest({
      id: callId,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: turns.at(-1)!,
        callId,
        namespace: null,
        tool,
        arguments: args,
      },
    })) as { success: boolean; contentItems: Array<{ text: string }> };
    return {
      success: response.success,
      text: response.contentItems[0]?.text ?? "",
    };
  };
  let backgroundSessionId: string | undefined;

  try {
    const execWakeParams = createTestParams();
    execWakeParams.runId = "run-codex-yield-exec-wake";
    execWakeParams.toolsAllow = ["exec", "process", "sessions_yield"];
    execWakeParams.execOverrides = {
      host: "gateway",
      security: "full",
      ask: "off",
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
    };
    const execWakeHost = await admitHost(execWakeParams, "yield-exec-wake-session");
    hosts.push(execWakeHost);
    const execWakeRun = runCodexAppServerAttempt(execWakeParams, attemptOptions);
    await execWakeRun.waitForTurnAccepted();
    const bgExec = await callTool("exec-bg-1", "exec", {
      command: "node -e 'setTimeout(() => {}, 30000)'",
      background: true,
    });
    expect(bgExec.success, bgExec.text).toBe(true);
    backgroundSessionId = bgExec.text.match(/session ([^\s,)]+)/)?.[1];
    expect(backgroundSessionId, bgExec.text).toBeTruthy();
    const execYield = await callTool("yield-exec-wake", "sessions_yield", {
      message: "Waiting for background exec",
      acknowledgment: "Running in background",
    });
    expect(execYield.success, execYield.text).toBe(true);
    expect(JSON.parse(execYield.text)).toMatchObject({ status: "yielded" });
    if (backgroundSessionId) {
      await callTool("process-kill-1", "process", {
        action: "kill",
        sessionId: backgroundSessionId,
      });
      backgroundSessionId = undefined;
    }
    await harness.completeTurn({ threadId: "thread-1", turnId: turns.at(-1)! });
    const execWakeResult = await execWakeRun;
    expect(execWakeResult.yieldDetected).toBe(true);
    expect(execWakeResult.yieldAcknowledgment).toBe("Running in background");
    expect(execWakeResult.yieldExecWakeArmed).toBe(true);
    await nativeHookRelayUnregisterQueue.flush();
  } finally {
    if (backgroundSessionId && turns.length > 0) {
      await callTool("process-kill-cleanup", "process", {
        action: "kill",
        sessionId: backgroundSessionId,
      }).catch(() => {});
    }
    harness.close();
    for (const host of hosts) {
      host.close();
    }
  }
});
