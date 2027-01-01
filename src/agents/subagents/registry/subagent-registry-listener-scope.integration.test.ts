// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { useSubagentRegistryFixture } from "./subagent-registry-live.test-support.js";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import {
  applySessionEntryLifecycleMutation,
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import {
  emitAgentEventIfCurrent,
  onAgentEvent,
  rotateAgentEventLifecycleGeneration,
} from "../../../infra/agent-events.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import {
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../../../process/gateway-work-admission.js";
import { AsyncWorkScope } from "../../../shared/async-work-scope.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { createAgentsWaitTool } from "../../tools/agents-wait-tool.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import {
  claimSubagentYield,
  recordSwarmStructuredOutput,
  registerSubagentRun,
  resetSubagentRegistryForTests,
} from "./subagent-registry.test-helpers.js";

const fixture = useSubagentRegistryFixture();
const stored = (runId: string) => loadSubagentRegistryFromSqlite().get(runId);
afterEach(() => resetGatewayWorkAdmission());

async function useRealListener() {
  await resetSubagentRegistryForTests({ persist: false });
  const events = await vi.importActual<typeof import("../../../infra/agent-events.js")>(
    "../../../infra/agent-events.js",
  );
  vi.mocked(onAgentEvent).mockImplementation(events.onAgentEvent);
  await fixture.activateGatewayRuntime();
}

async function registerChild(
  runId: string,
  requesterSessionKey: string,
  collector?: { cleanup: "keep" | "delete"; outputSchema?: Record<string, unknown> },
) {
  const childSessionKey = `agent:main:subagent:${runId}`;
  const sessionId = `${runId}-session`;
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey: childSessionKey },
    {
      sessionId,
      lifecycleRevision: "original",
      updatedAt: Date.now(),
      lifecycleRunId: runId,
      activeWriterRunId: runId,
    },
  );
  await registerSubagentRun({
    runId,
    childSessionKey,
    childAgentId: "main",
    sessionEntry: { sessionId, lifecycleRevision: "original" },
    requesterSessionKey,
    requesterAgentId: "main",
    requesterDisplayKey: "requester",
    task: "scope-close probe",
    cleanup: collector?.cleanup ?? "keep",
    ...(collector && {
      collect: true,
      swarmRequesterSessionKey: requesterSessionKey,
      model: "first/requested",
      outputSchema: collector.outputSchema,
    }),
    expectsCompletionMessage: false,
  });
  await fixture.settle();
  return { childSessionKey, sessionId };
}

const ordinaryModel = "vendor/chat.v2:free-2026-12-25";
it.each([
  ["keep"],
  ["delete"],
  ["structured"],
  ["unknown"],
  ["gateway"],
  ["secret", "sk-fake-test-only-1234567890", "sk-fak…7890"],
  ["long", "m".repeat(200), "m".repeat(128 - "second/".length)],
  ["split", "ONLY123456789", undefined, "Bearer FAKE12345"],
  ["split with later slash", "ONLY123456789:vendor/chat", undefined, "Bearer FAKE12345"],
])(
  "reports the answering model to agents_wait: %s",
  async (
    scenario,
    responseModel = ordinaryModel,
    expectedModel = ordinaryModel,
    provider = "second",
  ) => {
    const runId = "collector-model";
    const agentSessionKey = "agent:main:main";
    const structured = scenario === "structured";
    const terminalReceipt = {
      runId,
      sessionId: `${runId}-session`,
      turnId: runId,
      requested: { provider: "first", model: "requested" },
      effective: { provider, model: "configured", responseModel },
      successfulToolNames: structured ? ["structured_output"] : [],
      rerouted: true,
      terminalDisposition: structured ? "not-visible" : "visible",
    };
    const terminal = {
      terminalReply: structured
        ? { disposition: "empty" }
        : { disposition: "visible", text: "checked" },
      terminalReceipt: scenario === "unknown" ? undefined : terminalReceipt,
    };
    if (scenario === "gateway") {
      vi.mocked(fixture.gatewayRuntime.waitForAgent).mockResolvedValueOnce({
        status: "ok",
        ...terminal,
      });
    } else {
      await useRealListener();
    }
    const { childSessionKey } = await registerChild(runId, agentSessionKey, {
      cleanup: scenario === "delete" ? "delete" : "keep",
      outputSchema: structured ? { type: "object" } : undefined,
    });
    if (structured) {
      await recordSwarmStructuredOutput(
        { runId, childSessionKey },
        { invalidAttempts: 0, structured: { ok: true } },
      );
    }
    if (scenario === "delete") {
      getGatewayContextResolver(fixture.gatewayRuntime)!()!.localEmbedded = true;
      vi.mocked(fixture.gatewayRuntime.dispatchSessionMethod).mockImplementationOnce(
        async (method, params, options) => {
          expect(method).toBe("sessions.delete");
          expect(params).toMatchObject({ key: childSessionKey });
          options?.onDispatch?.();
          await applySessionEntryLifecycleMutation({
            agentId: "main",
            storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            removals: [{ sessionKey: childSessionKey }],
            skipMaintenance: true,
          });
        },
      );
    }
    if (scenario !== "gateway") {
      emitEnd(runId, childSessionKey, terminal);
      await fixture.settle();
    }
    if (scenario === "delete") {
      expect(loadSessionEntry({ agentId: "main", sessionKey: childSessionKey })).toBeUndefined();
      await resetSubagentRegistryForTests({ persist: false });
      await fixture.activateGatewayRuntime();
    }
    const wait = createAgentsWaitTool({ agentSessionKey, agentId: "main" });
    const { details } = await wait.execute("wait", { ids: [runId] });
    expect(details).toMatchObject({
      completed: [
        { status: "done", ...(structured ? { structured: { ok: true } } : { result: "checked" }) },
      ],
    });
    if (scenario === "unknown" || scenario.startsWith("split")) {
      expect(details).not.toHaveProperty("completed.0.executedModel");
    } else {
      expect(details).toHaveProperty("completed.0.executedModel", {
        provider: "second",
        model: expectedModel,
      });
    }
  },
);

function emitEnd(runId: string, sessionKey: string, data = {}) {
  return emitAgentEventIfCurrent({
    runId,
    sessionKey,
    stream: "lifecycle",
    data: { phase: "end", endedAt: Date.now(), ...data },
  });
}

it.each(["absent", "released"] as const)(
  "persists the event after emitter close when the Gateway parent is %s",
  async (parent) => {
    await useRealListener();
    const runId = `listener-terminal-${parent}`;
    const { childSessionKey } = await registerChild(runId, "agent:main:main");
    const emitter = new AsyncWorkScope();
    const emit = () => emitter.run(() => emitEnd(runId, childSessionKey));
    let invoke = emit;
    if (parent === "released") {
      const admission = tryBeginGatewayRootWorkAdmission("original-request");
      assert(admission, "Expected an admitted parent");
      invoke = await admission
        .run(async () => AsyncLocalStorage.bind(emit))
        .finally(admission.release);
    }
    const suspension = tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension).not.toBeNull();
    try {
      expect(invoke()).toBe(true);
    } finally {
      emitter.beginClose();
      expect(suspension?.rollback()).toBe(true);
      await emitter.drain();
      await fixture.settle();
    }
    expect(stored(runId)?.execution.status).toBe("terminal");
  },
);

it("reports a closed database only for a registered lifecycle event", async () => {
  await useRealListener();
  const runId = "listener-database-close";
  const { childSessionKey } = await registerChild(runId, "agent:main:main");
  const before = stored(runId);
  expect(before?.execution.status).toBe("running");
  const warn = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
  const closing = closeOpenClawStateDatabaseAsync();
  try {
    expect(() => captureOpenClawStateWorkerContext()).toThrow("read admission is closed");
    expect(emitEnd("unregistered", childSessionKey)).toBe(true);
    expect(emitEnd(runId, childSessionKey)).toBe(true);
  } finally {
    await closing;
    await fixture.settle();
  }
  expect(warn).toHaveBeenCalledExactlyOnceWith("lifecycle event handler failed", {
    runId,
    err: expect.objectContaining({ message: expect.stringContaining("read admission is closed") }),
  });
  expect(stored(runId)).toEqual(before);
});

it.each(["lifecycle", "run owner"] as const)(
  "rejects a queued terminal event after its %s changes",
  async (changed) => {
    await useRealListener();
    const runId = `listener-replaced-${changed.replaceAll(" ", "-")}`;
    const { childSessionKey } = await registerChild(runId, "agent:main:main");
    const original = subagentRuns.get(runId)!;
    const suspension = tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension).not.toBeNull();
    const emitter = new AsyncWorkScope();
    expect(emitter.run(() => emitEnd(runId, childSessionKey))).toBe(true);
    emitter.beginClose();
    try {
      if (changed === "lifecycle") {
        rotateAgentEventLifecycleGeneration();
      } else {
        await mutateSubagentRuns([runId], (rows) => {
          const current = rows.get(runId)!;
          return {
            value: undefined,
            postimages: new Map([
              [
                runId,
                {
                  ...current,
                  createdAt: current.createdAt + 1,
                  generation: (current.generation ?? 0) + 1,
                },
              ],
            ]),
          };
        });
      }
    } finally {
      suspension?.rollback();
    }
    await emitter.drain();
    await fixture.settle();
    expect(stored(runId)?.execution.status).toBe("running");
    if (changed === "run owner") {
      expect(stored(runId)?.generation).toBe((original.generation ?? 0) + 1);
    }
  },
);

it("drains the terminal emitter before suspended admission reopens", async () => {
  await useRealListener();
  const runId = "listener-terminal-drain";
  const { childSessionKey } = await registerChild(runId, "agent:main:main");
  const suspension = tryBeginGatewaySuspendAdmission(() => {});
  expect(suspension).not.toBeNull();
  const emitter = new AsyncWorkScope();
  emitter.run(() => emitEnd(runId, childSessionKey));
  emitter.beginClose();
  const drain = emitter.drain();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let drainedBeforeOpen: boolean;
  try {
    drainedBeforeOpen = await Promise.race([
      drain.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    suspension?.rollback();
  }
  await drain;
  await fixture.settle();
  expect(drainedBeforeOpen).toBe(true);
  expect(stored(runId)?.execution.status).toBe("terminal");
});

it("settles an unreachable child when pausing it notifies its requester", async () => {
  await useRealListener();
  const runId = "listener-requester-scope";
  const requesterSessionKey = "agent:main:missing-requester";
  const { childSessionKey } = await registerChild(runId, requesterSessionKey);
  await claimSubagentYield({
    runId,
    sessionKey: childSessionKey,
    agentId: "main",
    waitForMessage: true,
    hasPendingWork: () => false,
  });
  await mutateSubagentRuns([runId], (rows) => {
    const entry = { ...rows.get(runId)! };
    markSubagentRunPausedAfterYield({ entry, endedAt: Date.now() });
    return { value: undefined, postimages: new Map([[runId, entry]]) };
  });
  expect(subagentRuns.get(runId)?.pauseReason).toBe("sessions_yield");
  await fixture.settle();
  expect(stored(runId)?.pauseReason).toBeUndefined();
  expect(stored(runId)?.execution.outcome).toMatchObject({
    status: "error",
    error: expect.stringMatching(/requester/i),
  });
});
