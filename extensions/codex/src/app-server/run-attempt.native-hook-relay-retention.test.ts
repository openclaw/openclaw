import path from "node:path";
import { setImmediate as nextTask } from "node:timers/promises";
import {
  invokeNativeHookRelay,
  nativeHookRelayTesting,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import * as relayRuntime from "openclaw/plugin-sdk/native-hook-relay-runtime";
import {
  createAdmittedHostCapabilityTestFixture,
  createMockPluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { nativeHookRelayUnregisterQueue } from "./native-hook-relay-state.js";
import { createCodexNativeHookRelay } from "./native-hook-relay.js";
import {
  buildCodexNativeToolNames,
  resolveCodexNativeModelInputTools,
} from "./native-model-input-tools.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import {
  createClient,
  createRuntime,
  createNativeModelSourceFixture,
  childTurnCompletedNotification,
  collabItem,
  directSpawnItem,
  itemNotification as parentItemNotification,
  notifyChildStarted,
  threadRead,
} from "./native-subagent-monitor.test-support.js";
import * as approvals from "./plugin-approval-roundtrip.js";
import type { CodexServerNotification, JsonObject } from "./protocol.js";
import { itemNotification, turnCompleted } from "./protocol.test-helpers.js";
import {
  createParams,
  createCodexRuntimePlanFixture,
  createStartedThreadHarness,
  extractRelayIdFromThreadRequest,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import { readCodexMirroredSessionHistoryMessages } from "./session-history.js";
import { attachSqliteSessionTarget } from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks();

function invokeRelay(
  relayId: string,
  rawPayload: JsonObject,
  signal?: AbortSignal,
  generation?: string,
) {
  return invokeNativeHookRelay(
    { provider: "codex", relayId, event: "pre_tool_use", rawPayload, generation },
    signal,
  );
}

function childTool(agentId: string, command?: string): JsonObject {
  return { agent_id: agentId, tool_name: "Bash", tool_input: command ? { command } : {} };
}

const relaySuccess = { stdout: "", stderr: "", exitCode: 0 };
function credentialRemovalsAfterDelivery(requests: ReadonlyArray<{ method: string }>) {
  const methods = requests.map(({ method }) => method);
  return methods.slice(methods.lastIndexOf("fs/writeFile") + 1).filter((m) => m === "fs/remove")
    .length;
}
const registration = (relayId: string) =>
  nativeHookRelayTesting.getNativeHookRelayRegistrationForTests(relayId);

function installToolHook(handler: (...args: unknown[]) => Promise<unknown>) {
  initializeGlobalHookRunner(createMockPluginRegistry([{ hookName: "before_tool_call", handler }]));
}

function yieldRequest(harness: ReturnType<typeof createStartedThreadHarness>, callId: string) {
  return harness.handleServerRequest({
    id: `request-${callId}`,
    method: "item/tool/call",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      callId,
      namespace: null,
      tool: "sessions_yield",
      arguments: { message: "Waiting for child" },
    },
  });
}

async function yieldParams(childThreadId: string) {
  const params = createParams(
    path.join(tempDir, `${childThreadId}-session.jsonl`),
    path.join(tempDir, `${childThreadId}-workspace`),
  );
  await attachSqliteSessionTarget(
    params,
    path.join(tempDir, `${childThreadId}-sessions.json`),
    `${childThreadId}-session`,
  );
  params.disableTools = false;
  params.runtimePlan = createCodexRuntimePlanFixture();
  setCodexTestModelSupportsTools(params, true);
  const fixture = await createAdmittedHostCapabilityTestFixture(params, {
    nativeModelPolicySupport: "exact",
  });
  params.hostCapabilities = fixture.hostCapabilities;
  return { params, fixture };
}

function createRelay(
  runId: string,
  hostCapabilities: Parameters<typeof createCodexNativeHookRelay>[0]["hostCapabilities"],
  signal: AbortSignal,
  admission: Pick<
    Parameters<typeof createCodexNativeHookRelay>[0],
    "nativeModelAdmission" | "remoteCallback"
  > = {},
) {
  const relay = createCodexNativeHookRelay({
    options: { enabled: true },
    events: ["pre_tool_use"],
    agentId: undefined,
    sessionId: runId,
    sessionKey: undefined,
    config: {},
    runId,
    attemptTimeoutMs: 30_000,
    startupTimeoutMs: 1_000,
    turnStartTimeoutMs: 1_000,
    signal,
    hostCapabilities,
    onPreToolUseFailure: () => {},
    nativeToolNames: buildCodexNativeToolNames(),
    ...admission,
  });
  if (!relay) {
    throw new Error("Expected native hook relay");
  }
  return relay;
}

function inputRejected(callId: string, output: string): CodexServerNotification {
  return {
    method: "rawResponseItem/completed",
    params: {
      threadId: "parent-thread",
      turnId: "parent-a",
      item: { type: "function_call_output", call_id: callId, output },
    },
  };
}

function childStarted(id: string): CodexServerNotification {
  return {
    method: "thread/started",
    params: {
      thread: {
        id,
        parentThreadId: "thread-1",
        source: { subAgent: { thread_spawn: { parent_thread_id: "thread-1", depth: 1 } } },
      },
    },
  };
}

describe("runCodexAppServerAttempt native hook relay retention", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  });

  it("reports remote cleanup failure once without rejecting relay drain", async () => {
    const host = await createAdmittedHostCapabilityTestFixture({ runId: "remote-cleanup" });
    const client = createClient();
    const request = vi.spyOn(client.client, "request").mockResolvedValue({});
    const onCleanupFailure = vi.fn();
    const relay = createRelay(
      "remote-cleanup",
      host.hostCapabilities,
      new AbortController().signal,
      {
        remoteCallback: {
          config: {
            url: "https://gateway.example/node/__openclaw__/native-hook",
            credentialDirectory: "/private/hooks",
          },
          client: client.client,
          timeoutMs: 1_000,
          onCleanupFailure,
        },
      },
    );
    try {
      await relay.prepareInvocation();
      request.mockRejectedValueOnce(new Error("filesystem unavailable"));
      relay.unregister();
      await expect(relay.drain()).resolves.toBeUndefined();
      await nativeHookRelayUnregisterQueue.flush();
      expect(onCleanupFailure).toHaveBeenCalledOnce();
      expect(onCleanupFailure.mock.calls[0]?.[0].message).toBe(
        "Could not remove the retired native hook relay credential from Codex",
      );
    } finally {
      relay.unregister();
      await relay.drain();
      client.close();
      host.closeHost();
      host.closeAdmission();
    }
  });

  it("refuses foreign V1 steering before write and fences an accepted same-turn source mismatch", async () => {
    const client = createClient();
    const qualification = {
      assertCurrent: () => {},
      hasProvider: (provider: string) => provider === "test-provider",
    };
    for (const threadId of ["parent-thread", "child-thread", "reserved-root"]) {
      const response = threadRead({ childThreadId: threadId, threadStatus: "active" });
      response.thread.modelProvider = "test-provider";
      client.setThreadRead(threadId, response);
    }
    const a = { sourceIdentity: {}, assertCurrent: vi.fn(), release: vi.fn() };
    const b = createNativeModelSourceFixture(["model-b"]);
    const first = await codexNativeSubagentMonitorRuntime.register({
      client: client.client,
      parentThreadId: "parent-thread",
      runtime: createRuntime(),
      modelSource: a,
      configurationQualification: qualification,
    });
    first.bindTurn("parent-a");
    await notifyChildStarted(client);
    await client.startTurn("child-a");
    await client.spawn("child-thread", "parent-a", "v1");
    const second = await codexNativeSubagentMonitorRuntime.register({
      client: client.client,
      parentThreadId: "parent-thread",
      modelSource: b,
      configurationQualification: qualification,
    });
    second.bindTurn("parent-b");
    const reserved = await codexNativeSubagentMonitorRuntime.register({
      client: client.client,
      parentThreadId: "reserved-root",
      modelSource: { sourceIdentity: {}, assertCurrent: vi.fn(), release: vi.fn() },
    });
    const host = await createAdmittedHostCapabilityTestFixture({ runId: "active-input" });
    const lateAdmissionSettled = createDeferred<void>();
    const register = relayRuntime.registerNativeHookRelayForBundledRuntime;
    const observeAdmission = vi
      .spyOn(relayRuntime, "registerNativeHookRelayForBundledRuntime")
      .mockImplementation((params) => {
        const admission = params.executionAdmission;
        return register(
          admission
            ? {
                ...params,
                executionAdmission: {
                  ...admission,
                  admit: async (invocation, assertSource, preparation) => {
                    try {
                      return await admission.admit(invocation, assertSource, preparation);
                    } finally {
                      if (invocation.toolUseId === "abandoned-input") {
                        lateAdmissionSettled.resolve();
                      }
                    }
                  },
                },
              }
            : params,
        );
      });
    const relay = createRelay("active-input", host.hostCapabilities, new AbortController().signal, {
      nativeModelAdmission: {
        client: () => client.client,
        threadId: () => "parent-thread",
        readQualification: () => qualification,
        tools: resolveCodexNativeModelInputTools({}),
      },
    });
    const invoke = (
      turnId: string,
      callId: string,
      target = "child-thread",
      toolName = "multi_agent_v1send_input",
      signal?: AbortSignal,
    ) => {
      relay.bindForegroundTurn("parent-thread", turnId);
      return invokeRelay(
        relay.relayId,
        {
          session_id: "parent-thread",
          turn_id: turnId,
          tool_use_id: callId,
          tool_name: toolName,
          tool_input: { target, message: "Continue" },
        },
        signal,
      );
    };
    const followup = (turnId: string, callId: string, signal?: AbortSignal) =>
      invoke(turnId, callId, "child-thread", "collaborationfollowup_task", signal);
    const request = {
      client: client.client,
      threadId: "child-thread",
      turnId: "child-a",
      parentThreadId: "parent-thread",
      parentTurnId: "parent-a",
      rootTurnId: "parent-a",
    };
    const capture = await codexNativeSubagentMonitorRuntime.captureModelSource(request);
    if (!capture) {
      throw new Error("Expected child execution custody");
    }
    try {
      const saved = "00000000-0000-4000-8000-000000000042";
      const metadata = threadRead({
        childThreadId: saved,
        parentThreadId: "old-parent",
        threadStatus: "notLoaded",
      });
      metadata.thread.modelProvider = "test-provider";
      client.setThreadRead(saved, metadata);
      await client.item(collabItem("resumeAgent", [saved]), "parent-b");
      const refusal = await invoke("parent-b", "resumed-worker", saved);
      expect(refusal.exitCode).toBe(0);
      expect(JSON.parse(refusal.stdout).hookSpecificOutput).toEqual({
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Cannot verify this worker belongs to the current parent. Check the original task before assigning new work.",
      });

      await expect(invoke("parent-b", "denied-steer")).rejects.toThrow(
        "same admitted model source",
      );
      await expect(invoke("parent-b", "ambiguous-root", "parent-thread")).rejects.toThrow(
        "unambiguous receiver turn",
      );
      await expect(invoke("parent-b", "unbound-root", "reserved-root")).rejects.toThrow(
        "outside the sender's admitted tree",
      );
      expect(() => capture.assertCurrent()).not.toThrow();
      await expect(followup("parent-b", "foreign-active-followup")).rejects.toThrow(
        "same admitted model source",
      );
      await expect(followup("parent-a", "same-active-followup")).resolves.toEqual(relaySuccess);
      await client.notify(inputRejected("same-active-followup", "Input declined"));

      await invoke("parent-a", "initial-same-source-steer");
      await client.sendInputOutput({
        turnId: "parent-a",
        callId: "initial-same-source-steer",
        submissionId: "initial-opaque-steer",
      });

      for (let index = 0; index < 31; index++) {
        await invoke("parent-a", `pending-${index}`);
      }
      await expect(invoke("parent-a", "over-capacity")).rejects.toThrow(
        "native input admission capacity reached",
      );
      for (let index = 0; index < 31; index++) {
        await client.notify(inputRejected(`pending-${index}`, "Input rejected"));
      }
      await expect(invoke("parent-a", "same-source-steer")).resolves.toEqual(relaySuccess);
      await client.sendInputOutput({
        turnId: "parent-a",
        callId: "same-source-steer",
        submissionId: "opaque-same-turn-receipt",
      });
      expect(() => capture.assertCurrent()).not.toThrow();

      await client.item(
        collabItem("sendInput", ["child-thread"], { id: "accepted-steer" }),
        "parent-b",
      );
      await expect(codexNativeSubagentMonitorRuntime.captureModelSource(request)).rejects.toThrow(
        "same admitted model source",
      );
      await client.sendInputOutput({
        turnId: "parent-b",
        callId: "accepted-steer",
        submissionId: "opaque-foreign-receipt",
      });
      expect(() => capture.assertCurrent()).toThrow("execution was cancelled");
      await expect(codexNativeSubagentMonitorRuntime.captureModelSource(request)).rejects.toThrow(
        "execution was cancelled",
      );
      await client.completeTurn({ turnId: "child-a", status: "interrupted" });
      const coldTarget = threadRead({ threadStatus: "notLoaded" });
      coldTarget.thread.modelProvider = "unqualified-provider";
      client.setThreadRead("child-thread", coldTarget);
      await expect(followup("parent-b", "denied-cold-followup")).rejects.toThrow(
        "does not admit this model",
      );
      const warmTarget = threadRead({ threadStatus: "idle" });
      warmTarget.thread.modelProvider = "test-provider";
      client.setThreadRead("child-thread", warmTarget);

      const entered = createDeferred<void>();
      const lateRead = createDeferred<ReturnType<typeof threadRead>>();
      client.setThreadReadFactory("child-thread", () => {
        entered.resolve();
        return lateRead.promise;
      });
      const requester = new AbortController();
      const abandoned = followup("parent-a", "abandoned-input", requester.signal);
      await Promise.race([
        entered.promise,
        abandoned.then(() => {
          throw new Error("Native input returned before its metadata read");
        }),
      ]);
      requester.abort(new Error("native hook requester closed"));
      await expect(abandoned).rejects.toMatchObject({
        name: "AbortError",
        cause: requester.signal.reason,
      });
      await client.notify(inputRejected("abandoned-input", "Requester closed"));
      lateRead.resolve(warmTarget);
      await lateAdmissionSettled.promise;
      client.setThreadRead("child-thread", warmTarget);
      await followup("parent-b", "followup-after-a");
      await expect(followup("parent-a", "incompatible-pending")).rejects.toThrow(
        "same admitted model source",
      );
      await client.item(
        {
          type: "subAgentActivity",
          kind: "interacted",
          id: "followup-after-a",
          agentThreadId: "child-thread",
          agentPath: "/root/child-thread",
        },
        "parent-b",
      );
      await client.startTurn("child-b");
      const next = await codexNativeSubagentMonitorRuntime.captureModelSource({
        ...request,
        turnId: "child-b",
        parentTurnId: "parent-b",
        rootTurnId: "parent-b",
      });
      expect(next?.source).toBe(b);
      next?.release();
    } finally {
      observeAdmission.mockRestore();
      capture.release();
      relay.unregister();
      await relay.drain();
      await first.unregister();
      await second.unregister();
      await reserved.unregister();
      client.close();
      host.closeHost();
      host.closeAdmission();
    }
    expect(a.release).toHaveBeenCalledOnce();
    expect(b.release).toHaveBeenCalledOnce();
  });

  it("releases abandoned admission capacity while preserving duplicate waiters and retained children", async () => {
    const host = await createAdmittedHostCapabilityTestFixture({
      runId: "admission-cancellation",
    });
    const source = new AbortController();
    const admissionWaits = new Map<string, Promise<unknown>[]>();
    const register = relayRuntime.registerNativeHookRelayForBundledRuntime;
    vi.spyOn(relayRuntime, "registerNativeHookRelayForBundledRuntime").mockImplementation(
      (params) => {
        const retention = params.retention;
        if (!retention?.awaitForegroundAdmission) {
          throw new Error("fixture admission missing");
        }
        const admit = retention.awaitForegroundAdmission;
        return register({
          ...params,
          retention: {
            ...retention,
            awaitForegroundAdmission: (child, signal) => {
              const waiting = admit(child, signal);
              void waiting.catch(() => undefined);
              admissionWaits.set(child, [...(admissionWaits.get(child) ?? []), waiting]);
              return waiting;
            },
          },
        });
      },
    );
    const relay = createRelay("admission-cancellation", host.hostCapabilities, source.signal);
    const pending: Promise<unknown>[] = [];
    const invoke = (child: string, signal?: AbortSignal) => {
      const invocation = invokeRelay(
        relay.relayId,
        childTool(child, "echo fixture"),
        signal,
        relay.generation,
      );
      void invocation.catch(() => undefined);
      pending.push(invocation);
      return invocation;
    };
    let releaseChild: (() => void) | undefined;
    try {
      await relay.ready;
      const firstAbort = new AbortController();
      const duplicateAbort = new AbortController();
      const first = invoke("pending-0", firstAbort.signal);
      const duplicate = invoke("pending-0", duplicateAbort.signal);
      for (let i = 1; i < 32; i++) {
        void invoke(`pending-${i}`);
      }
      await expect(invoke("over-capacity")).rejects.toThrow("capacity reached");
      expect(admissionWaits.get("pending-0")).toHaveLength(2);
      firstAbort.abort("callback cancelled");
      await expect(first).rejects.toThrow(/abort/i);
      await expect(admissionWaits.get("pending-0")![0]).rejects.toBeInstanceOf(Error);
      await expect(invoke("still-over-capacity")).rejects.toThrow("capacity reached");
      duplicateAbort.abort();
      await expect(duplicate).rejects.toThrow(/abort/i);
      await Promise.allSettled(admissionWaits.get("pending-0")!);
      const replacement = invoke("replacement-child");
      await expect(invoke("capacity-control")).rejects.toThrow("capacity reached");
      releaseChild = relay.claimDirectChild("replacement-child");
      await expect(replacement).resolves.toEqual(relaySuccess);
      relay.authorizeRetentionAfterSuccessfulYield();
      relay.unregister();
      await expect(invoke("replacement-child")).resolves.toEqual(relaySuccess);
      for (let i = 0; i < 31; i++) {
        relay.rejectPendingDirectChild(`pending-${i}`, "Codex child turn completed");
      }
      releaseChild();
      releaseChild = undefined;
      expect(registration(relay.relayId)).toBeDefined();
      await expect(invoke("replacement-child")).rejects.toThrow("retained invocation not allowed");
      await expect(invoke("pending-31")).rejects.toThrow("retained invocation not allowed");

      releaseChild = relay.claimDirectChild("pending-31");
      await expect(invoke("pending-31")).resolves.toEqual(relaySuccess);
      releaseChild();
      releaseChild = undefined;
      await expect(invoke("replacement-child")).rejects.toThrow(/not found|inactive/);
      expect(registration(relay.relayId)).toBeUndefined();
    } finally {
      releaseChild?.();
      relay.unregister();
      source.abort();
      await Promise.allSettled(pending);
      await relay.drain();
      await nativeHookRelayUnregisterQueue.flush();
      host.closeHost();
      host.closeAdmission();
    }
  });

  it.each([
    ["v1", false, true, "completed"],
    ["v2", true, false, "completed"],
    ["v1", true, false, "failed"],
  ] as const)(
    "fences a live %s child through sessions_yield (bound: %s, scope: %s, parent: %s)",
    async (version, bindBeforeClaim, hasDeliveryScope, terminal) => {
      const childThreadId = `child-${version}`;
      const childClaim = directSpawnItem(version, "thread-1", childThreadId);
      const deferredTurnStart = createDeferred<undefined>();
      const turnStarted = createDeferred<void>();
      const harness = createStartedThreadHarness(async (method) => {
        if (method === "turn/start") {
          turnStarted.resolve();
          return await deferredTurnStart.promise;
        }
        return undefined;
      });
      const { params, fixture } = await yieldParams(childThreadId);
      params.onAgentEvent = vi.fn();
      if (hasDeliveryScope) {
        params.agentHarnessCompletionScope = fixture.agentHarnessCompletionScope;
      }

      const beforeToolCall = vi.fn(async (event: unknown) =>
        (event as { params?: { command?: string } }).params?.command === "deny-child"
          ? { block: true, blockReason: "child policy denied" }
          : undefined,
      );
      installToolHook(beforeToolCall);

      const remote = version === "v1" && terminal === "completed";
      const run = runCodexAppServerAttempt(params, {
        nativeHookRelay: { enabled: true, events: ["pre_tool_use"] },
        ...(remote
          ? {
              pluginConfig: {
                appServer: {
                  nativeHookRelay: {
                    url: "https://gateway.example/node/__openclaw__/native-hook",
                    credentialDirectory: "/home/node/.native-hooks",
                  },
                },
              },
            }
          : {}),
      });
      let relayId: string | undefined;
      try {
        await Promise.race([
          turnStarted.promise,
          run.then((result) => {
            throw new Error(
              `Attempt ended before turn/start: ${String(readAttemptTerminal(result).promptError)}`,
            );
          }),
        ]);
        if (bindBeforeClaim) {
          deferredTurnStart.resolve(undefined);
          await nextTask();
        }
        const startRequest = harness.requests.find((request) => request.method === "thread/start");
        relayId = extractRelayIdFromThreadRequest(startRequest?.params);
        if (remote) {
          expect(JSON.stringify(startRequest?.params)).toContain("--remote-credential");
          expect(JSON.stringify(startRequest?.params)).not.toContain("--state-db");
          const methods = harness.requests.map(({ method }) => method);
          expect(methods.indexOf("fs/writeFile")).toBeLessThan(methods.indexOf("thread/start"));
        }
        const preDiscoveryPayload = {
          hook_event_name: "PreToolUse",
          agent_id: childThreadId,
          cwd: params.workspaceDir,
          tool_name: "Bash",
          tool_use_id: `${childThreadId}-pre-discovery`,
          tool_input: { command: "allow-child" },
        };
        let firstPendingSettled = false;
        const firstPending = invokeRelay(relayId, preDiscoveryPayload).finally(() => {
          firstPendingSettled = true;
        });
        const duplicatePending = invokeRelay(relayId, {
          ...preDiscoveryPayload,
          tool_use_id: `${childThreadId}-pre-discovery-2`,
        });
        await Promise.resolve();
        expect(firstPendingSettled).toBe(false);
        expect(beforeToolCall).not.toHaveBeenCalled();
        const terminalChildThreadId = `${childThreadId}-terminal-before-claim`;
        const terminalPending = invokeRelay(relayId, {
          ...preDiscoveryPayload,
          agent_id: terminalChildThreadId,
        });
        await harness.notify(childStarted(terminalChildThreadId));
        await harness.notify(
          childTurnCompletedNotification({
            threadId: terminalChildThreadId,
            turnId: `${terminalChildThreadId}-turn`,
            status: "completed",
          }),
        );
        await expect(terminalPending).rejects.toThrow("Codex child turn completed");
        await harness.notify(childStarted(childThreadId));
        const childTurnId = `${childThreadId}-turn`;
        await harness.notify({
          method: "turn/started",
          params: { threadId: childThreadId, turn: { id: childTurnId } },
        });
        await harness.notify(parentItemNotification(childClaim, "wrong-turn", "thread-1"));
        if (version === "v1") {
          await harness.notify(
            itemNotification("item/completed", { ...childClaim, status: "failed" }),
          );
        }
        await Promise.resolve();
        expect(firstPendingSettled).toBe(false);
        expect(beforeToolCall).not.toHaveBeenCalled();
        await harness.notify(itemNotification("item/completed", childClaim));
        if (!bindBeforeClaim) {
          deferredTurnStart.resolve(undefined);
        }
        await expect(Promise.all([firstPending, duplicatePending])).resolves.toEqual([
          relaySuccess,
          relaySuccess,
        ]);
        expect(beforeToolCall).toHaveBeenCalledTimes(2);

        await harness.notify({
          method: "rawResponse/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            responseId: "response-before-yield",
            usage: {
              inputTokens: 150,
              cachedInputTokens: 100,
              cacheWriteInputTokens: 0,
              outputTokens: 7,
              reasoningOutputTokens: 0,
              totalTokens: 157,
            },
          },
        });
        const yieldResponse = await yieldRequest(harness, `yield-${childThreadId}`);
        expect(yieldResponse).toMatchObject({ success: true, contentItems: expect.any(Array) });
        if (terminal === "failed") {
          await harness.notify(
            turnCompleted({
              id: "turn-1",
              status: "failed",
              error: { message: "parent failed after yielding" },
            }),
          );
          const result = await run;
          expect(readAttemptTerminal(result).promptError).toContain("parent failed after yielding");
          const history = await readCodexMirroredSessionHistoryMessages(params);
          expect(history?.filter((message) => message.role === "custom")).toEqual([]);
          expect(registration(relayId)).toBeUndefined();
          await expect(invokeRelay(relayId, preDiscoveryPayload)).rejects.toThrow(
            /not found|inactive/,
          );
          return;
        }

        await nextTask();
        await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
        const result = await run;
        expect(readAttemptTerminal(result)).toMatchObject({ aborted: false, promptError: null });
        expect(result.runtimeContinuationStarted).toBe(hasDeliveryScope ? true : undefined);
        const continuationHistory = await readCodexMirroredSessionHistoryMessages(params);
        expect(
          continuationHistory?.filter(
            (message) => message.role === "assistant" && message.usage.totalTokens > 0,
          ),
        ).toEqual([
          expect.objectContaining({
            usage: expect.objectContaining({
              input: 50,
              output: 7,
              cacheRead: 100,
              totalTokens: 157,
            }),
            __openclaw: expect.objectContaining({ mirrorIdentity: "turn-1:assistant" }),
          }),
        ]);
        expect(result.assistantTexts).toEqual([]);
        expect(continuationHistory?.filter((message) => message.role === "custom")).toEqual([
          expect.objectContaining({
            customType: "openclaw.sessions_yield",
            content:
              "Waiting for child\n\n[Context: The previous turn ended intentionally via sessions_yield while waiting for a follow-up event. This was an agent-requested pause, not a user interruption. If Codex recorded a <turn_aborted> marker for this yield, its user-interruption wording describes OpenClaw's turn/interrupt mechanism, not a user request to stop or cancel the task. Continue the pending task when the expected follow-up arrives.]",
            display: false,
            details: { source: "sessions_yield", message: "Waiting for child" },
          }),
        ]);
        const terminalLifecycleEvents = (params.onAgentEvent as ReturnType<typeof vi.fn>).mock.calls
          .map(([event]) => event as { stream?: string; data?: Record<string, unknown> })
          .filter(
            (event) =>
              event.stream === "lifecycle" &&
              (event.data?.phase === "end" || event.data?.phase === "error"),
          );
        expect(terminalLifecycleEvents).toHaveLength(1);
        expect(terminalLifecycleEvents[0]?.data).toMatchObject({
          phase: "end",
          yielded: true,
          livenessState: "paused",
          stopReason: "end_turn",
        });
        expect(registration(relayId)).toBeDefined();
        if (remote) {
          expect(credentialRemovalsAfterDelivery(harness.requests)).toBe(0);
        }
        fixture.closeHost();
        fixture.closeAdmission();
        await expect(
          invokeRelay(relayId, childTool(childThreadId, "allow-child")),
        ).resolves.toMatchObject({ exitCode: 0 });
        const denied = await invokeRelay(relayId, childTool(childThreadId, "deny-child"));
        expect(JSON.parse(denied.stdout)).toMatchObject({
          hookSpecificOutput: {
            permissionDecision: "deny",
            permissionDecisionReason: "child policy denied",
          },
        });
        expect(beforeToolCall).toHaveBeenCalledTimes(5);
        const request = vi
          .spyOn(approvals, "requestPluginApproval")
          .mockResolvedValue({ id: "child" });
        const wait = vi.spyOn(approvals, "waitForPluginApprovalDecision").mockResolvedValue({
          decision: "allow-always",
          terminalReason: undefined,
        });
        const approve = (turnId: string, itemId = "print", availableDecisions?: string[]) =>
          harness.handleServerRequest({
            id: itemId,
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: childThreadId,
              turnId,
              itemId,
              command: "printf hello",
              cwd: params.workspaceDir,
              ...(availableDecisions ? { availableDecisions } : {}),
            },
          });
        await expect(approve("wrong-turn")).resolves.toBeUndefined();
        await expect(approve(childTurnId)).resolves.toEqual({ decision: "accept" });
        expect(request.mock.calls[0]?.[0].allowedDecisions).toEqual(["allow-once", "deny"]);
        await expect(approve(childTurnId, "repeat", ["acceptForSession"])).resolves.toEqual({
          decision: "decline",
        });
        for (const kind of ["fileChange", "permissions"]) {
          await expect(
            harness.handleServerRequest({
              id: kind,
              method: `item/${kind}/requestApproval`,
              params: {
                threadId: childThreadId,
                turnId: childTurnId,
                itemId: kind,
                startedAtMs: 1,
                ...(kind === "permissions"
                  ? { cwd: params.workspaceDir, permissions: { network: { enabled: true } } }
                  : { grantRoot: params.workspaceDir }),
              },
            }),
          ).resolves.toBeUndefined();
        }
        expect(request).toHaveBeenCalledOnce();
        expect(registration(relayId)).toBeDefined();
        for (const agentId of ["unknown-child", `${childThreadId}/nested`]) {
          await expect(invokeRelay(relayId, childTool(agentId))).rejects.toThrow(
            /not found|inactive|retained invocation/,
          );
        }

        wait.mockImplementationOnce(async () => {
          await harness.notify(
            childTurnCompletedNotification({
              threadId: childThreadId,
              turnId: childTurnId,
              status: "completed",
            }),
          );
          return { decision: "allow-once", terminalReason: undefined };
        });
        await expect(approve(childTurnId, "late")).resolves.toBeUndefined();
        await expect(approve(childTurnId)).resolves.toBeUndefined();
        await nativeHookRelayUnregisterQueue.flush();
        if (remote) {
          expect(credentialRemovalsAfterDelivery(harness.requests)).toBe(1);
        }
        expect(registration(relayId)).toBeUndefined();
        await expect(invokeRelay(relayId, childTool(childThreadId, "allow-child"))).rejects.toThrow(
          /not found|inactive/,
        );
      } finally {
        deferredTurnStart.resolve(undefined);
        fixture.closeHost();
        fixture.closeAdmission();
      }
    },
  );
});
