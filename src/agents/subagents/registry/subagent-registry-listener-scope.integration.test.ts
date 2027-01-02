// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { useSubagentRegistryFixture } from "./subagent-registry-live.test-support.js";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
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
import { sessionChanges } from "../../../sessions/session-row-changes.js";
import { AsyncWorkScope } from "../../../shared/async-work-scope.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { AGENT_RUN_TERMINAL_RETRY_GRACE_MS as graceMs } from "../../agent-run-terminal-outcome.js";
import { prepareAgentRunTerminalReply } from "../../agent-run-terminal-reply.js";
import * as runTerminal from "../../embedded-agent-runner/run-entry-terminal.js";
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

async function registerChild(runId: string, requesterSessionKey: string, mode?: string) {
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
    cleanup: mode === "delete" ? "delete" : "keep",
    ...(mode && { collect: true, swarmRequesterSessionKey: requesterSessionKey }),
    expectsCompletionMessage: false,
  });
  await fixture.settle();
  return { childSessionKey, sessionId };
}

it.each(["delete", "structured", "default", "retry", "upstream", "timeout", "silent", "plugin"])(
  "reports only actual model fallback to agents_wait: %s",
  async (scenario) => {
    await useRealListener();
    const runId = "collector-run",
      agentSessionKey = "agent:main:main";
    const { childSessionKey, sessionId } = await registerChild(runId, agentSessionKey, scenario);
    const identity = { runId, sessionId, turnId: runId };
    const requested = { provider: "openrouter", model: "model-a" };
    const structured = scenario === "structured" || scenario === "silent";
    const changed = structured || ["delete", "timeout", "plugin"].includes(scenario);
    const model = changed ? "model-b" : "model-a";
    const responseModel = scenario === "default" ? model : "wire";
    const effective = { ...requested, model, responseModel };
    const status = scenario === "timeout" ? "timeout" : "ok";
    const text = structured || status === "timeout" ? "" : "checked";
    const providerStarted = scenario === "plugin" ? false : undefined;
    const route = { requested, effective, successfulToolNames: [], rerouted: false };
    const terminalDisposition = text ? ("visible" as const) : ("not-visible" as const);
    const terminalReceipt = { ...identity, ...route, terminalDisposition };
    const agentMeta = { sessionId, ...effective, terminalReceipt };
    const rawText = scenario === "silent" ? "NO_REPLY" : text;
    const { terminalReply } = prepareAgentRunTerminalReply({ rawText });
    const terminal = runTerminal.buildRunEntryTerminal({
      ...terminalReceipt,
      result: runTerminal.mergeRunEntryExecutionTrace({
        result: { meta: { durationMs: 1, agentMeta, terminalReply, providerStarted } },
        config: {},
        terminalStatus: status,
        ...effective,
        requestedProvider: requested.provider,
        requestedModel: requested.model,
        fallbackAttempts:
          changed || scenario === "retry" ? [{ ...requested, error: "unavailable" }] : [],
      }),
      outcome: { status, reason: status === "ok" ? "completed" : "timed_out" },
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
    });
    expect(terminal.metadata.terminalReceipt?.rerouted).toBe(scenario !== "default");
    if (structured) {
      const output = { invalidAttempts: 0, structured: { ok: true } };
      await recordSwarmStructuredOutput({ runId, childSessionKey }, output);
    }
    const dispatch = vi.mocked(fixture.gatewayRuntime.dispatchSessionMethod);
    if (scenario === "delete") {
      getGatewayContextResolver(fixture.gatewayRuntime)!()!.localEmbedded = true;
      dispatch.mockImplementationOnce(async (_, params) => {
        assert(isRecord(params) && typeof params.key === "string");
        await applySessionEntryLifecycleMutation({
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          removals: [{ sessionKey: params.key }],
        });
      });
    }
    const schedule = setTimeout;
    using timer = status === "timeout" ? vi.spyOn(globalThis, "setTimeout") : undefined;
    timer?.mockImplementation((fn, ms, ...args) => schedule(fn, ms === graceMs ? 0 : ms, ...args));
    emitEnd(runId, childSessionKey, { status, ...terminal.metadata });
    await fixture.settle();
    if (scenario === "delete") {
      expect(dispatch.mock.calls[0]).toMatchObject({
        0: "sessions.delete",
        1: { key: childSessionKey },
      });
      expect(loadSessionEntry({ agentId: "main", sessionKey: childSessionKey })).toBeUndefined();
      await useRealListener();
    }
    const tool = createAgentsWaitTool({ agentSessionKey, agentId: "main" });
    const reply = await tool.execute("wait", { ids: [runId] });
    const item = { result: text, status: status === "ok" ? "done" : "timeout" };
    expect(reply.details).toMatchObject({ completed: [item] });
    if (structured) {
      expect(reply.details).toHaveProperty("completed.0.structured", { ok: true });
    }
    if (scenario === "delete" || structured) {
      expect(reply.details).toHaveProperty("completed.0.modelFallback", true);
      for (const name of Object.values(effective).concat(requested.model)) {
        expect(JSON.stringify(reply)).not.toContain(name);
      }
    } else {
      expect(reply.details).not.toHaveProperty("completed.0.modelFallback");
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

it("admits no requester settlement for a late change without a yielded child", async () => {
  await useRealListener();
  const requesterSessionKey = "agent:main:main";
  await registerChild("listener-no-yielded-child", requesterSessionKey);
  const request = new AsyncWorkScope();
  const admission = tryBeginGatewayRootWorkAdmission("original-request");
  assert(admission, "Expected an admitted parent");
  const publishLate = await admission
    .run(async () =>
      request.run(() =>
        AsyncLocalStorage.bind(() =>
          sessionChanges.emit({ sessionKey: requesterSessionKey, scope: "runtime" }),
        ),
      ),
    )
    .finally(admission.release);
  await request.drain();
  const warn = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});

  publishLate();
  await fixture.settle();

  expect(warn).not.toHaveBeenCalled();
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
