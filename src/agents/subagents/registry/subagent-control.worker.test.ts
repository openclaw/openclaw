// oxfmt-ignore
import { runSubagentStateWorkerOperation, useSubagentControlFixture } from "./subagent-control.test-support.js";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
  type Mock,
} from "vitest";
import * as sync from "../../../../test/helpers/promise.js";
import * as sqlite from "../../../../test/helpers/sqlite-parent-observer.js";
import * as sessionEvents from "../../../auto-reply/reply/session-event-handoff.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../../config/config.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import * as sessions from "../../../config/sessions/session-accessor.js";
import { withOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { registerChatAbortController } from "../../../gateway/chat-abort.js";
import { armAbortedPartialFallback } from "../../../gateway/server-methods/chat-aborted-partial.js";
import { createAbortTestRunState } from "../../../gateway/server-methods/chat.abort.test-helpers.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { resetSystemEventsForTest } from "../../../infra/system-events.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import * as pluginHooks from "../../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../../plugins/hooks.test-helpers.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import { readPendingOwed } from "../../../sessions/owed.js";
import { withSessionTurn } from "../../../sessions/session-controller.admission.js";
import * as lifecycle from "../../../sessions/session-controller.lifecycle.js";
import * as wakeLoop from "../../../sessions/wake.js";
import { trackAsyncWork } from "../../../shared/async-work-scope.js";
import { resolveOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { observeMainThreadSql } from "../../../test-utils/main-thread-sql-spies.test-support.js";
import * as embedded from "../../embedded-agent-runner/runs.js";
import {
  clearTestEmbeddedRun as detachRun,
  registerTestEmbeddedRun as attachRun,
  createEmbeddedRunHandle,
} from "../../embedded-agent-runner/runs.test-support.js";
import { createOpenClawToolsAsync } from "../../openclaw-tools.js";
import { loadAgentRuntimePluginRegistryHandle } from "../../runtime-plugins.js";
import * as records from "../../subagent-test-fixtures.test-helpers.js";
import { abortControlledSubagents } from "../cancel-descendants.js";
import { resolveStoredSubagentCapabilities } from "../spawn/subagent-capabilities.js";
import { withPreparedSessionCapabilityRead } from "../spawn/subagent-session-store.js";
import { holdQueuedSwarmRun, releaseSwarmRun, reserveSwarmRun } from "../swarm/swarm-scheduler.js";
import * as dropResults from "./subagent-control-drop-results.js";
import { killSessionSubagentRuns, killSubagentRunAdmin } from "./subagent-control-kill.js";
import { joinSubagentProgressDraft } from "./subagent-live-progress.js";
import { adoptSubagentProgressDraft } from "./subagent-progress-draft.js";
import {
  childKey,
  requesterKey,
  useSubagentProgressCohort,
} from "./subagent-progress-draft.test-support.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import * as persistence from "./subagent-registry-persistence.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import * as registryState from "./subagent-registry-state.js";
import { adoptPausedSubagentRunForFollowUp, registerSubagentRun } from "./subagent-registry.js";
import { rowToSubagentRunRecord } from "./subagent-registry.store.codec.js";
import { testing as registryTesting } from "./subagent-registry.test-helpers.js";

const fixture = useSubagentControlFixture();
beforeEach(() => captureRuntimeConfigAsyncReader()());

async function stopVisibleChildren(turns: string[], beforeWrite: (runIds: string[]) => void) {
  const runs = turns.map((requesterTurnRunId, index) =>
    records.createSubagentRunRecord({
      runId: `visible-${index}`,
      childSessionKey: `agent:main:dashboard:child-${index}`,
      childSessionIdentity: { sessionId: `child-${index}`, lifecycleRevision: "original" },
      childAgentId: "main",
      requesterAgentId: "main",
      requesterTurnRunId,
      requesterTurnYielded: true,
      expectsCompletionMessage: true,
    }),
  );
  const rows = new Map(runs.map((run) => [run.runId, run]));
  await persistence.mutateSubagentRuns([...rows.keys()], () => ({
    value: undefined,
    postimages: rows,
  }));
  let inFlight = 0;
  let peak = 0;
  fixture.worker.mockImplementation((context, operation, options) =>
    runSubagentStateWorkerOperation(
      context,
      (scope) =>
        operation({
          execute: (command, commandOptions) => {
            let tracked = false;
            if (records.isSubagentRegistryWriteCommand(command)) {
              beforeWrite(command.input.values.map((row) => row.run_id));
              peak = Math.max(peak, ++inFlight);
              tracked = true;
            }
            const pending = scope.execute(command, commandOptions);
            return tracked
              ? pending.finally(() => {
                  inFlight--;
                })
              : pending;
          },
        }),
      options,
    ),
  );
  const result = await abortControlledSubagents({
    cfg: getRuntimeConfig(),
    sessionKey: "agent:main:main",
    agentId: "main",
    sessionId: "parent",
    stopSource: "client-session",
  });
  return { runs, result, peak, saved: loadSubagentRegistryFromSqlite() };
}

it("bounds retirement writes and reports one stopped turn across visible children", async () => {
  const sizes: number[] = [];
  const { runs, result, peak, saved } = await stopVisibleChildren(
    Array.from({ length: 512 }, () => "parked"),
    (ids) => sizes.push(ids.length),
  );
  expect(result).toMatchObject({ status: "ok", killed: 0, continuationRetired: true });
  expect(sizes).toEqual(Array.from({ length: 32 }, () => 16));
  expect(peak).toBe(1);
  expect(result?.cancelledRequesters).toEqual([
    expect.objectContaining({ requesterTurnRunId: "parked" }),
  ]);
  for (const { runId } of runs) {
    expect(saved.get(runId)).toMatchObject({
      execution: { status: "running" },
      expectsCompletionMessage: false,
    });
  }
});

it("retires the healthy sibling when a visible child is superseded before batch commit", async () => {
  const writes: string[][] = [];
  const { result, saved } = await stopVisibleChildren(["stale", "healthy"], (ids) => {
    writes.push(ids.toSorted());
    if (writes.length === 1) {
      const stale = subagentRuns.get("visible-0")!;
      subagentRuns.set("successor", { ...stale, runId: "successor", generation: 2 });
    }
  });
  expect(writes[0]).toEqual(["visible-0", "visible-1"]);
  expect(result).toMatchObject({
    status: "error",
    failed: 1,
    error: expect.stringContaining("ownership changed"),
    continuationRetired: true,
    cancelledRequesters: [expect.objectContaining({ requesterTurnRunId: "healthy" })],
  });
  expect(writes.slice(1)).toEqual([["visible-1"]]);
  expect(saved.get("visible-0")).toMatchObject({
    expectsCompletionMessage: true,
    completion: { required: true },
  });
  expect(saved.get("visible-1")).toMatchObject({
    execution: { status: "running" },
    expectsCompletionMessage: false,
    completion: { required: false },
    delivery: { status: "not_required" },
  });
});

function seedSession(sessionKey: string, entry: Partial<SessionEntry>, agentId = "main") {
  sessions.replaceSessionEntrySync(
    { agentId, sessionKey },
    { sessionId: `${sessionKey.split(":").at(-1)}-session`, updatedAt: Date.now(), ...entry },
  );
}

type WriteHook = (row: ReturnType<typeof rowToSubagentRunRecord>) => void | Promise<void>;
type Hooks = { before?: WriteHook; after?: (row: Parameters<WriteHook>[0]) => void };
function observeWrites(runId: string, hooks: Hooks) {
  fixture.worker.mockImplementation((context, operation, options) =>
    runSubagentStateWorkerOperation(
      context,
      (scope) =>
        operation({
          execute: async (command, commandOptions) => {
            const value = records.isSubagentRegistryWriteCommand(command)
              ? command.input.values.find((candidate) => candidate.run_id === runId)
              : undefined;
            const row = value ? rowToSubagentRunRecord(value) : null;
            const gate = hooks.before?.(row);
            if (gate) {
              await gate;
            }
            const receipt = await scope.execute(command, commandOptions);
            hooks.after?.(row);
            return receipt;
          },
        }),
      options,
    ),
  );
}
function registration(runId: string, sessionKey: string, task = "original") {
  return records.createSubagentRunParams({
    runId,
    childSessionKey: sessionKey,
    sessionEntry: sessions.loadExactSessionEntryReadOnly({ agentId: "main", sessionKey })?.entry,
    requesterAgentId: "main",
    task,
    expectsCompletionMessage: false,
  });
}
async function subagentsTool(config = getRuntimeConfig(), agentSessionKey = "agent:main:main") {
  const tools = await createOpenClawToolsAsync({
    config,
    agentSessionKey,
    workspaceDir: fixture.stateDir,
    disableMessageTool: true,
  });
  const tool = tools.find((candidate) => candidate.name === "subagents");
  assert(tool, "Missing registered subagents tool");
  return tool;
}

async function admitNativeRun(runId: string, sessionKey: string, detachOnAbort = true) {
  const sessionId = `${runId}-session`;
  const admitted = sync.createDeferred();
  const release = sync.createDeferred();
  const abort = vi.fn(() => {
    if (detachOnAbort) {
      embedded.detachActiveEmbeddedRun(sessionId, handle, sessionKey);
    }
  });
  const handle = createEmbeddedRunHandle({ runId, abort });
  const originalAbort = handle.abort;
  handle.abort = (...args) => {
    try {
      originalAbort(...args);
    } finally {
      release.resolve();
    }
  };
  const settlement = withSessionTurn(
    { sessionKey, sessionId, agentId: "main" },
    async (operation) => {
      assert(operation, "Native fixture did not receive controller turn admission");
      embedded.attachActiveEmbeddedRun(sessionId, handle, sessionKey, undefined, "main", operation);
      admitted.resolve();
      await release.promise;
    },
  );
  await Promise.race([admitted.promise, settlement]);
  const finish = async () => {
    embedded.detachActiveEmbeddedRun(sessionId, handle, sessionKey);
    release.resolve();
    await settlement;
  };
  return { id: runId, abort, finish };
}

it("keeps the child's streamed partial when its parent cancels it through subagents", async () => {
  const runId = "child-partial";
  const sessionKey = `agent:main:subagent:${runId}`;
  const sessionId = `${runId}-session`;
  const parent = { agentId: "main", sessionKey: "agent:main:main", sessionId: "parent-session" };
  seedSession(parent.sessionKey, { sessionId: parent.sessionId });
  seedSession(sessionKey, { sessionId, lifecycleRevision: "original" });
  await registerSubagentRun(registration(runId, sessionKey));
  const storePath = resolveSessionStorePathCore(getRuntimeConfig().session?.store, {
    agentId: "main",
  });
  const target = lifecycle.captureSessionTarget({
    storeScope: storePath,
    sessionKey,
    agentId: "main",
    incarnation: sessionId,
  });
  const registered = registerChatAbortController({
    target,
    runId,
    sessionKey,
    sessionId,
    agentId: "main",
    timeoutMs: 30_000,
  });
  assert(registered.registered);
  const ready = sync.createDeferred();
  const producer = sync.createDeferred<unknown>();
  const text = "Work completed before cancellation";
  const warn = vi.fn();
  const execution = withSessionTurn(
    { target, sessionKey, sessionId, agentId: "main", controllerInput: registered.entry.input },
    async (operation, signal) => {
      assert(operation);
      registered.markExecutionStarted();
      armAbortedPartialFallback({
        context: {
          chatRunState: createAbortTestRunState([[runId, { buffer: text }]]),
          trackExecution: trackAsyncWork,
          logGateway: { ...createSubsystemLogger("test/abort-partial"), warn },
          broadcast: vi.fn(),
          nodeSendToSession: vi.fn(),
          agentRunSeq: new Map(),
          getRuntimeConfig,
        },
        runId,
        entry: registered.entry,
        producer: { abortSignal: operation.abortSignal, completed: producer.promise },
      });
      ready.resolve();
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      producer.resolve(undefined);
    },
  );
  await Promise.race([ready.promise, execution]);
  const beforeParent = await sessions.loadTranscriptEvents(parent);
  try {
    const tool = await subagentsTool();
    const result = await withOwnedSessionTranscriptWrites(
      {
        sessionTarget: { ...parent, storePath },
        assertCommitAllowed: () => {},
        withTranscriptWrite: trackAsyncWork,
      },
      () => tool.execute("stop", { action: "cancel", runId }),
    );
    expect(result.details).toMatchObject({ found: true, killed: true });
    await execution;
    await expect(registered.entry.adapter.abortedPartialSave).resolves.toBeUndefined();
    expect(await sessions.loadTranscriptEvents({ agentId: "main", sessionKey, sessionId })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.objectContaining({
            openclawDisplayContent: [{ type: "text", text }],
            openclawAbort: { aborted: true, origin: "rpc", runId },
          }),
        }),
      ]),
    );
    expect(await sessions.loadTranscriptEvents(parent)).toEqual(beforeParent);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    registered.controller.abort();
    producer.resolve(undefined);
    await execution;
    await registered.entry.adapter.abortedPartialSave;
    registered.cleanup();
  }
});

it.each(["caller admission", "session generation", "session rotation"] as const)(
  "after an acknowledged native claim, %s retirement keeps the admitted Stop's outcome",
  async (retirement) => {
    const runId = "retired-after-claim-ack";
    const sessionKey = `agent:main:subagent:${runId}`;
    const sessionId = `${runId}-session`;
    seedSession(sessionKey, { lifecycleRevision: "original" });
    await registerSubagentRun(registration(runId, sessionKey, "Stop admitted work"));
    const caller = new AbortController();
    const nativeRun = await admitNativeRun(runId, sessionKey, false);
    let retiredAfterAck = false;
    observeWrites(runId, {
      after: (row) => {
        if (row?.killIntent && !retiredAfterAck) {
          retiredAfterAck = true;
          if (retirement === "caller admission") {
            caller.abort(new Error("Caller retired after commit"));
          } else {
            seedSession(sessionKey, {
              sessionId: retirement === "session rotation" ? "replacement-session" : sessionId,
              lifecycleRevision: "replacement",
            });
          }
        }
      },
    });
    const tool = await subagentsTool();
    const sql = retirement === "caller admission" ? observeMainThreadSql() : undefined;
    sql?.calibrate();
    let counts: number[] | undefined;
    try {
      const cancellation = tool.execute("stop", { action: "cancel", runId }, caller.signal);
      expect((await cancellation).details).toMatchObject({ found: true, killed: true });
      expect((await cancellation).details).not.toHaveProperty("error");
      await fixture.settle();
    } finally {
      counts = sql?.calls.map((probe) => probe.mock.calls.length);
      sql?.restore();
      await nativeRun.finish();
    }
    expect(retiredAfterAck).toBe(true);
    const persisted = loadSubagentRegistryFromSqlite().get(runId);
    expect(nativeRun.abort).toHaveBeenCalled();
    expect(persisted?.killIntent).toBeUndefined();
    expect(persisted?.execution.endedAt).toEqual(expect.any(Number));
    if (counts) {
      expect(counts).toEqual(counts.map(() => 0));
    } else {
      const entry = sessions.loadExactSessionEntryReadOnly({ agentId: "main", sessionKey })?.entry;
      expect(entry).toMatchObject({
        sessionId: retirement === "session rotation" ? "replacement-session" : sessionId,
        lifecycleRevision: "replacement",
      });
      expect(entry?.abortedLastRun).not.toBe(true);
    }
  },
);

it.each(["same-ID replacement", "cold hydration"] as const)(
  "preserves registered Stop selection across %s",
  async (kind) =>
    withEnvAsync({ OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" }, async () => {
      const runId = "replace-during-control-preparation";
      const sessionKey = `agent:main:subagent:${runId}`;
      seedSession(sessionKey, { lifecycleRevision: "same-session" });
      const params = registration(runId, sessionKey);
      await registerSubagentRun(params);
      const original = subagentRuns.get(runId)!;
      if (kind === "cold hydration") {
        subagentRuns.clear();
      }
      const tool = await subagentsTool();
      registryState.clearSubagentRunsReadCacheForTest();
      const entered = sync.createDeferred();
      const release = sync.createDeferred();
      const prepareReadCache = registryState.prepareSubagentSessionListReadCache;
      vi.spyOn(registryState, "prepareSubagentSessionListReadCache").mockImplementationOnce(
        async () => {
          entered.resolve();
          await release.promise;
          await prepareReadCache();
        },
      );
      const pending = tool
        .execute("stop", { action: "cancel", runId })
        .catch((error: unknown) => error);
      let nativeRun: Awaited<ReturnType<typeof admitNativeRun>> | undefined;
      try {
        await sync.awaitGateBeforeSettlement(entered.promise, pending, "Stop skipped preparation");
        if (kind === "same-ID replacement") {
          await registerSubagentRun({ ...params, task: "successor" });
        } else {
          expect(
            await persistence.restoreSubagentRunsFromDisk({ runs: subagentRuns }),
          ).toBeGreaterThan(0);
        }
        const successor = subagentRuns.get(runId)!;
        expect(successor).not.toBe(original);
        if (kind === "same-ID replacement") {
          expect(successor.generation).toBeGreaterThan(original.generation!);
        } else {
          expect(successor.generation).toBe(original.generation);
        }
        nativeRun = await admitNativeRun(runId, sessionKey);
        release.resolve();
        const outcome = await pending;
        await fixture.settle();
        if (kind === "same-ID replacement") {
          expect(nativeRun.abort).not.toHaveBeenCalled();
          expect(outcome).toBeInstanceOf(Error);
          expect(subagentRuns.get(runId)?.execution.endedAt).toBeUndefined();
        } else {
          expect(outcome).toMatchObject({ details: { found: true, killed: true } });
          expect(nativeRun.abort).toHaveBeenCalledOnce();
          expect(loadSubagentRegistryFromSqlite().get(runId)?.endedReason).toBe("subagent-killed");
        }
      } finally {
        release.resolve();
        await pending;
        await nativeRun?.finish();
      }
    }),
);

it.each([
  "active",
  "unattached",
  "queued",
  "queued without child store",
  "completion",
  "subagent caller",
  "subagent caller with opaque id",
  "subagent caller with cross-agent key",
  "earlier success",
] as const)("settles registered runId Stop for an %s native child", async (kind) =>
  withEnvAsync({ OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" }, async () => {
    const runId = `native-run-stop-${kind.replaceAll(" ", "-")}`;
    const siblingId = `${runId}-untouched`;
    const missingStore = kind === "queued without child store";
    const queued = kind === "queued" || missingStore;
    const registryOnly = kind === "unattached";
    const missingPath = resolveOpenClawAgentSqlitePath({ agentId: "missing" });
    const key = (id: string) =>
      `agent:${missingStore && id === runId ? "missing" : "main"}:subagent:${id}`;
    const capacityOwner = `${runId}-capacity`;
    const subagentCaller = kind.startsWith("subagent caller");
    const opaqueParentId = kind === "subagent caller with opaque id";
    const keyedParent = kind === "subagent caller with cross-agent key";
    const earlierSuccess = kind === "earlier success";
    const terminalRace = kind === "completion" || earlierSuccess;
    const startedAt = Date.now();
    const clock = earlierSuccess ? vi.spyOn(Date, "now").mockReturnValue(startedAt) : undefined;
    onTestFinished(() => clock?.mockRestore());
    const endedHook = vi.fn(async () => {});
    const reply = { disposition: "visible", text: "Completed before Stop" };
    if (earlierSuccess) {
      const hook = { hookName: "subagent_ended", handler: endedHook };
      const registry = createMockPluginRegistry([hook]);
      vi.mocked(loadAgentRuntimePluginRegistryHandle).mockReturnValue(registry);
      pluginHooks.initializeGlobalHookRunner(registry);
      onTestFinished(pluginHooks.resetGlobalHookRunner);
      fixture.capture.mockResolvedValue(reply.text);
    }
    const requester = subagentCaller ? "agent:main:subagent:controller" : "agent:main:main";
    const config = structuredClone(getRuntimeConfig());
    if (subagentCaller) {
      const parentId = `agent:${opaqueParentId ? "other" : "main"}:subagent:parent-by-session-id`;
      const parentAgentId = keyedParent ? "other" : "main";
      const parentKey = `agent:${parentAgentId}:controller-parent`;
      config.agents ??= {};
      config.agents.defaults ??= {};
      config.agents.defaults.subagents = { ...config.agents.defaults.subagents, maxSpawnDepth: 2 };
      seedSession(requester, {
        sessionId: "controller-session",
        lifecycleRevision: "controller-original",
        spawnedBy: keyedParent ? parentKey : parentId,
      });
      const parent = { sessionId: keyedParent ? "parent-session" : parentId, spawnDepth: 0 };
      seedSession(parentKey, parent, parentAgentId);
      if (opaqueParentId) {
        const decoy = { sessionId: parentId, spawnDepth: 7 };
        seedSession("agent:other:controller-decoy", decoy, "other");
      }
      expect(
        await withPreparedSessionCapabilityRead(() =>
          resolveStoredSubagentCapabilities(requester, { cfg: config, agentId: "main" }),
        ),
      ).toMatchObject({ controlScope: "children" });
    }
    const entered = sync.createDeferred();
    const release = sync.createDeferred();
    let heldTerminal = false;
    let admission: lifecycle.SessionEffectRef | undefined;
    let runnerSettlement: Promise<void> | undefined;
    if (terminalRace) {
      observeWrites(runId, {
        before: (row) => {
          if (!heldTerminal && row?.execution.status === "terminal") {
            heldTerminal = true;
            entered.resolve();
            return release.promise;
          }
          return undefined;
        },
      });
    }
    if (queued) {
      const capacity = { runId, groupId: runId, maxConcurrent: 1, activeRunIds: [capacityOwner] };
      expect(reserveSwarmRun(capacity)).toBe(true);
    }
    for (const id of [runId, siblingId]) {
      if (missingStore && id === runId) {
        const retained = records.createSubagentRunRecord({
          runId: id,
          childSessionKey: key(id),
          childAgentId: "missing",
          childSessionIdentity: undefined,
          requesterSessionKey: requester,
          requesterAgentId: "main",
          execution: { status: "queued" },
          collect: true,
          expectsCompletionMessage: false,
        });
        await persistence.mutateSubagentRuns([id], () => ({
          value: undefined,
          postimages: new Map([[id, retained]]),
        }));
        continue;
      }
      const usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18 };
      seedSession(key(id), { lifecycleRevision: `${id}-revision`, ...usage });
      await registerSubagentRun({
        ...registration(id, key(id), id),
        requesterSessionKey: requester,
        collect: queued && id === runId,
        queued: queued && id === runId,
      });
    }
    if (missingStore) {
      expect(existsSync(missingPath)).toBe(false);
    }
    const handles: Awaited<ReturnType<typeof admitNativeRun>>[] = [];
    for (const id of [runId, siblingId].filter(
      (candidate) => !(queued || registryOnly) || candidate !== runId,
    )) {
      handles.push(await admitNativeRun(id, key(id)));
    }
    const tool = await subagentsTool(config, requester);
    const completedAt = earlierSuccess ? startedAt + 1 : Date.now();
    const completed = { status: "ok", endedAt: completedAt, terminalReply: reply };
    clock?.mockReturnValue(startedAt + 2);
    if (terminalRace) {
      admission = await lifecycle.beginSessionEffect({
        scope: resolveSessionStorePathCore(config.session?.store, { agentId: "main" }),
        identities: [key(runId), `${runId}-session`],
        run: { runId, sessionKey: key(runId), sessionId: `${runId}-session`, agentId: "main" },
        assertAllowed: () => {},
        onInterrupt: () => {
          handles.find(({ id }) => id === runId)!.abort();
          if (earlierSuccess) {
            expect(subagentRuns.get(runId)?.killIntent?.requestedAt).toBeGreaterThan(completedAt);
          }
          const terminal = earlierSuccess
            ? completed
            : { status: "error", aborted: true, endedAt: Date.now() };
          emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end", ...terminal } });
          runnerSettlement = fixture.settle().finally(() => admission?.release());
          return { runId };
        },
      });
    }
    await fixture.settle();
    registryState.clearSubagentRunsReadCacheForTest();
    const sql = sqlite.observeParentSqlite();
    let counts: ReturnType<typeof sqlite.emptySqliteCounts>;
    let unexpectedHold: ReturnType<typeof holdQueuedSwarmRun>;
    let cancellation: ReturnType<typeof tool.execute> | undefined;
    try {
      let settled = false;
      cancellation = tool
        .execute("registered-native-stop", { action: "cancel", runId })
        .then((result) => {
          settled = true;
          return result;
        });
      if (terminalRace) {
        await sync.awaitGateBeforeSettlement(
          entered.promise,
          cancellation,
          "Stop skipped terminal write",
        );
        expect(settled, "Stop joins the runner's held terminal publication").toBe(false);
        release.resolve();
      }
      const result = await cancellation;
      expect(result.details).toMatchObject({ found: true, killed: !earlierSuccess, runId });
      if (registryOnly) {
        expect(result.details).toMatchObject({
          cascadeKilled: 0,
          targetState: { state: "terminal", task: { status: "cancelled" } },
          reason: "no_controller_record",
          warning: expect.stringContaining("may still be running"),
        });
      } else {
        expect(result.details).not.toHaveProperty("warning");
      }
      if (earlierSuccess) {
        expect(result.details).toMatchObject({ targetState: { task: { status: "succeeded" } } });
      }
      await fixture.settle();
      await runnerSettlement;
    } finally {
      release.resolve();
      admission?.release();
      await Promise.allSettled([runnerSettlement, cancellation]);
      counts = { ...sql.counts };
      sql.restore();
      if (earlierSuccess) {
        pluginHooks.resetGlobalHookRunner();
      }
      await Promise.all(handles.map((nativeRun) => nativeRun.finish()));
      releaseSwarmRun(capacityOwner);
      if (missingStore) {
        const provisioned = existsSync(missingPath);
        expect.soft(provisioned, "Stop created the missing child store").toBe(false);
      }
    }
    try {
      const persisted = loadSubagentRegistryFromSqlite();
      const target = persisted.get(runId);
      if (missingStore) {
        expect(target?.childSessionIdentity).toBeUndefined();
        expect(target).toMatchObject({ execution: { suppressSessionEffects: true } });
      }
      expect(target).toMatchObject({
        execution: { status: "terminal" },
        endedReason: earlierSuccess ? "subagent-complete" : "subagent-killed",
      });
      expect(persisted.get(siblingId)?.execution.endedAt).toBeUndefined();
      const entry = !missingStore
        ? sessions.loadExactSessionEntryReadOnly({ agentId: "main", sessionKey: key(runId) })?.entry
        : undefined;
      if (!missingStore) {
        const status = earlierSuccess ? "done" : kind === "completion" ? "killed" : undefined;
        expect(entry).toMatchObject({
          ...(status ? { status } : { abortedLastRun: true }),
          endedAt: expect.any(Number),
        });
      }
      expect(handles.find(({ id }) => id === siblingId)?.abort).not.toHaveBeenCalled();
      if (queued) {
        unexpectedHold = holdQueuedSwarmRun(runId);
        expect(unexpectedHold).toBeUndefined();
        if (!missingStore) {
          expect(target?.collectorCompletion?.usage).toMatchObject({
            inputTokens: 11,
            outputTokens: 7,
          });
        }
      }
      if (!queued && !registryOnly) {
        expect(handles.find(({ id }) => id === runId)?.abort).toHaveBeenCalledOnce();
      }
      if (earlierSuccess) {
        expect(target).toMatchObject({
          execution: { outcome: { status: "ok" } },
          endedHookEmittedAt: expect.any(Number),
          completion: { resultText: reply.text },
        });
        expect(endedHook).toHaveBeenCalledOnce();
        expect(entry?.abortedLastRun).not.toBe(true);
      }
      expect(counts).toEqual(sqlite.emptySqliteCounts());
    } finally {
      await unexpectedHold?.release();
    }
  }),
);

describe("subagent progress drafts", () => {
  const yieldCohort = useSubagentProgressCohort(fixture);

  const CHILD_RESULT = "Private child result marker.";
  const stops = { killSessionSubagentRuns, abortControlledSubagents };

  afterEach(() => {
    resetSystemEventsForTest();
  });

  function emitEnd(runId: string, data: Record<string, unknown> = {}) {
    fixture.capture.mockResolvedValue(CHILD_RESULT);
    emitAgentEvent({
      runId,
      sessionKey: subagentRuns.get(runId)!.childSessionKey,
      stream: "lifecycle",
      data: {
        phase: "end",
        endedAt: Date.now(),
        terminalReply: { disposition: "visible", text: CHILD_RESULT },
        ...data,
      },
    });
  }

  async function endRun(...args: Parameters<typeof emitEnd>) {
    emitEnd(...args);
    await fixture.settle();
  }

  function answerWakes(draft: TestDraft, onWake?: (wakeRunId: string) => Promise<void>) {
    const wakes: Array<{ sourceTurnId?: string; retiredBefore: number }> = [];
    vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockImplementation((_text, options) => {
      const wakeRunId = `requester-wake-${wakes.length + 1}`;
      wakes.push({
        sourceTurnId: options.sourceTurnId,
        retiredBefore: draft.retire.mock.calls.length,
      });
      const first = wakes.length === 1;
      const read = async () => {
        await options.onAdopted?.();
        const helperRunIds = (options.subagentCompletions ?? []).map(({ runId }) => runId);
        const leave = joinSubagentProgressDraft(helperRunIds, wakeRunId);
        if (first) {
          await onWake?.(wakeRunId);
        }
        leave?.();
        return { status: "completed", executionStarted: true, delivered: true } as const;
      };
      return {
        id: wakeRunId,
        cancel: () => false,
        accepted: Promise.resolve({ ok: true }),
        settled: read(),
      };
    });
    return wakes;
  }

  const keepRequesterBusy = () =>
    vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockImplementation(() => ({
      id: "requester-busy",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({
        status: "failed",
        executionStarted: false,
        delivered: false,
        error: "the requester is busy",
      }),
    }));

  type TestDraft = { push: Mock; retire: Mock };
  const newDraft = (): TestDraft => ({ push: vi.fn(), retire: vi.fn() });

  async function adoptCohort(children = ["a", "b"], origin?: Parameters<typeof yieldCohort>[2]) {
    const spawns = await yieldCohort("parent-turn", children, origin);
    const draft = newDraft();
    expect(adoptSubagentProgressDraft(spawns, draft)).toBe(true);
    return draft;
  }

  const stopParams = () => ({ cfg: getRuntimeConfig(), sessionKey: requesterKey, agentId: "main" });
  const storePath = () =>
    resolveSessionStorePathCore(getRuntimeConfig().session?.store, { agentId: "main" });

  function expectCard(draft: TestDraft, retireCount = 1) {
    expect(draft.retire).toHaveBeenCalledTimes(retireCount);
    expect(JSON.stringify(draft.push.mock.calls)).not.toContain(CHILD_RESULT);
  }

  it("settles the progress card once after the requester read every result", async () => {
    const draft = await adoptCohort(["a", "b"]);
    const wakes = answerWakes(draft);

    await endRun("a");
    expect(wakes).toEqual([{ sourceTurnId: "subagent:a", retiredBefore: 0 }]);
    expect(draft.retire).not.toHaveBeenCalled();

    await endRun("b");
    expect(wakes).toEqual([
      { sourceTurnId: "subagent:a", retiredBefore: 0 },
      { sourceTurnId: "subagent:b", retiredBefore: 0 },
    ]);
    expectCard(draft);
    const persisted = loadSubagentRegistryFromSqlite();
    for (const runId of ["a", "b"]) {
      expect(persisted.get(runId)).toMatchObject({
        delivery: { status: "delivered" },
        completion: { resultText: CHILD_RESULT },
      });
    }
    expect(draft.push).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: "b", kind: "subagent", status: "completed" }),
    );
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(Date.now() + 120_000);
    await registryTesting.sweepOnceForTests();
    await fixture.settle();
    expect(wakes).toHaveLength(2);
    expectCard(draft);
  });

  it("rejects a delivered cohort without any prior card", async () => {
    const spawns = await yieldCohort("parent-turn", ["a", "b"]);
    answerWakes(newDraft());
    await endRun("a");
    await endRun("b");
    expect(subagentRuns.get("b")?.delivery?.status).toBe("delivered");
    const stale = newDraft();
    expect(adoptSubagentProgressDraft(spawns, stale)).toBe(false);
    expect(stale.push).not.toHaveBeenCalled();
  });

  it.each([
    ["killSessionSubagentRuns", "running", "committed"],
    ["abortControlledSubagents", "completed", "committed"],
    ["killSessionSubagentRuns", "running", "rejected"],
    ["abortControlledSubagents", "completed", "rejected"],
  ] as const)(
    "retires the card only when %s commits stop of a completed and a %s child (%s)",
    async (stop, sibling, write) => {
      const draft = await adoptCohort();
      const waits = keepRequesterBusy();
      emitEnd("a");
      if (sibling === "completed") {
        emitEnd("b");
      }
      for (const id of sibling === "completed" ? ["a", "b"] : ["a"]) {
        await vi.waitFor(
          async () =>
            expect(
              await readPendingOwed({
                id: `subagent:${id}`,
                to: chatRef({
                  agentId: "main",
                  storePath: storePath(),
                  sessionKey: requesterKey,
                }),
                kind: "exec",
                text: "",
              }),
            ).toBeDefined(),
          { timeout: 10_000 },
        );
      }
      await vi.waitFor(() => expect(waits).toHaveBeenCalled(), { timeout: 10_000 });
      expect(subagentRuns.get("a")?.delivery?.status).toBe("pending");
      if (write === "rejected") {
        fixture.rejectRegistryWrites(
          (row) => Boolean(row.killIntent) || row.suppressCompletionDelivery === true,
          "stop write rejected",
        );
      }

      const result = await stops[stop](stopParams());

      expect(result?.status).toBe(write === "rejected" ? "error" : "ok");
      await vi.waitFor(() => expectCard(draft, write === "rejected" ? 0 : 1));
      if (write === "rejected") {
        fixture.worker.mockImplementation(runSubagentStateWorkerOperation);
        answerWakes(draft);
      }
      await fixture.settle();
    },
  );

  const STOP_ORDERS = ["the wait for the parent ends", "Stop saves"] as const;
  function forceStopOrder(first: (typeof STOP_ORDERS)[number]) {
    const waitEnded = sync.createDeferred();
    const saved = sync.createDeferred();
    const wakeForOwed = wakeLoop.wakeForOwed;
    vi.spyOn(wakeLoop, "wakeForOwed").mockImplementation((owed) => {
      const receipt = wakeForOwed(owed);
      void receipt.settled.then(() => waitEnded.resolve());
      return first === "Stop saves"
        ? { ...receipt, settled: saved.promise.then(() => receipt.settled) }
        : receipt;
    });
    const drop = dropResults.dropUndeliveredSubagentResults;
    vi.spyOn(dropResults, "dropUndeliveredSubagentResults").mockImplementation(async (params) => {
      if (first === "the wait for the parent ends") {
        await waitEnded.promise;
        await sleep(500);
      }
      try {
        return await drop(params);
      } finally {
        saved.resolve();
      }
    });
  }

  it("does not save a result that Stop took back unread as delivered", async () => {
    await adoptCohort(["a"]);
    const turns = keepRequesterBusy();
    forceStopOrder("the wait for the parent ends");
    emitEnd("a");
    await vi.waitFor(() => expect(turns).toHaveBeenCalled(), { timeout: 10_000 });

    expect(await abortControlledSubagents(stopParams())).toMatchObject({
      status: "ok",
      unaddedResults: 1,
    });
    await fixture.settle();

    expect(turns).toHaveBeenCalledOnce();
    expect(loadSubagentRegistryFromSqlite().get("a")?.delivery?.status).toBe("not_required");
  });

  it.each(["before", "after"])(
    "never saves an unread result as delivered when Stop could not save and the wait ends %s it",
    async (order) => {
      const draft = await adoptCohort(["a"]);
      const turns = keepRequesterBusy();
      if (order === "before") {
        forceStopOrder("the wait for the parent ends");
      }
      const wake = vi.spyOn(wakeLoop, "wakeForOwed");
      emitEnd("a");
      await vi.waitFor(() => expect(turns).toHaveBeenCalled(), { timeout: 10_000 });
      fixture.rejectRegistryWrites(
        (row) => Boolean(row.killIntent) || row.suppressCompletionDelivery === true,
        "stop write rejected",
      );

      expect(await abortControlledSubagents(stopParams())).toMatchObject({ status: "error" });
      await wake.mock.results[0]!.value.settled;
      await sleep(500);
      expect(loadSubagentRegistryFromSqlite().get("a")?.delivery?.status).toBe("pending");
      expectCard(draft, 0);

      fixture.worker.mockImplementation(runSubagentStateWorkerOperation);
      expect(await abortControlledSubagents(stopParams())).toMatchObject({
        status: "ok",
        unaddedResults: 1,
      });
      await fixture.settle();
      expect(loadSubagentRegistryFromSqlite().get("a")?.delivery?.status).toBe("not_required");
      expectCard(draft);
    },
  );

  async function prepareDeletableHelper() {
    const scope = {
      agentId: "main",
      storePath: storePath(),
      sessionKey: childKey("a"),
      sessionId: "a-session",
    };
    const deleted: unknown[] = [];
    fixture.gateway.mockImplementation(async (request) => {
      if (request.method !== "sessions.delete") {
        return await new Promise<never>(() => {});
      }
      deleted.push(request.params);
      await sessions.deleteSessionEntryLifecycle({
        agentId: scope.agentId,
        storePath: scope.storePath,
        target: { canonicalKey: scope.sessionKey, storeKeys: [scope.sessionKey] },
        archiveTranscript: false,
        deleteTranscriptWithoutArchive: true,
      });
      return { ok: true };
    });
    await yieldCohort("parent-turn", ["a"], undefined, undefined, "delete");
    await sessions.appendTranscriptMessage(scope, {
      message: { role: "assistant", content: CHILD_RESULT, stopReason: "stop" },
    });
    return {
      deleted,
      chat: () => sessions.loadSessionEntry(scope),
      answer: async () => JSON.stringify(await sessions.loadTranscriptEvents(scope)),
    };
  }

  it.each(STOP_ORDERS)(
    "keeps the chat of a helper whose unread result Stop took back when %s first",
    async (first) => {
      const helper = await prepareDeletableHelper();
      const turns = keepRequesterBusy();
      forceStopOrder(first);
      emitEnd("a");
      await vi.waitFor(() => expect(turns).toHaveBeenCalled(), { timeout: 10_000 });

      const stopped = await abortControlledSubagents(stopParams());
      await fixture.settle();

      expect(helper.deleted).toEqual([]);
      expect(helper.chat()).toMatchObject({ sessionId: "a-session" });
      expect(await helper.answer()).toContain(CHILD_RESULT);
      expect(stopped).toMatchObject({ status: "ok", unaddedResults: 1 });
      expect(loadSubagentRegistryFromSqlite().get("a")).toMatchObject({
        delivery: { status: "not_required", discardedAt: expect.any(Number) },
        cleanupCompletedAt: expect.any(Number),
      });
    },
  );

  it("deletes the chat of a helper once its result was read", async () => {
    const helper = await prepareDeletableHelper();
    expect(await helper.answer()).toContain(CHILD_RESULT);
    const wakes = answerWakes(newDraft());

    await endRun("a");
    await vi.waitFor(() => expect(subagentRuns.has("a")).toBe(false), { timeout: 30_000 });

    expect(wakes).toHaveLength(1);
    expect(helper.deleted).toEqual([expect.objectContaining({ key: childKey("a") })]);
    expect(helper.chat()).toBeUndefined();
    expect(await helper.answer()).not.toContain(CHILD_RESULT);
  });

  it("saves a result as delivered when the turn that read it was cancelled", async () => {
    await adoptCohort(["a"]);
    vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockImplementation((_text, options) => ({
      id: "requester-cancelled",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true }),
      settled: (async () => {
        await options.onAdopted?.();
        return { status: "cancelled", executionStarted: true, delivered: false } as const;
      })(),
    }));

    await endRun("a");

    expect(loadSubagentRegistryFromSqlite().get("a")).toMatchObject({
      delivery: { status: "delivered" },
      cleanupCompletedAt: expect.any(Number),
    });
  });

  it("shows a child stopped while its sibling runs as stopped, not failed", async () => {
    const draft = await adoptCohort();
    answerWakes(draft);
    const native = await admitNativeRun("a", childKey("a"));
    try {
      const result = await killSubagentRunAdmin({
        cfg: getRuntimeConfig(),
        sessionKey: childKey("a"),
        agentId: "main",
        expectedRunId: "a",
      });
      expect(result).toMatchObject({ found: true, killed: true });
      await fixture.settle();
    } finally {
      await native.finish();
    }
    const childItems = draft.push.mock.calls
      .map(([item]) => item)
      .filter((item) => item.itemId === "a" && item.kind === "subagent");
    expect(childItems.at(-1)).toMatchObject({ phase: "end", status: "stopped" });
    expect(childItems.map((item) => item.status)).not.toContain("failed");
  });

  it("keeps the card until an uninterruptible child finishes", async () => {
    const draft = await adoptCohort(["a"]);
    const handle = createEmbeddedRunHandle({ runId: "a", isAbortable: false });
    attachRun("a-session", handle, childKey("a"), undefined, "main", undefined, undefined, {
      storeScope: storePath(),
    });
    try {
      await killSessionSubagentRuns(stopParams());
      await fixture.settle();

      const child = subagentRuns.get("a");
      expect(child).toMatchObject({ killIntent: undefined, execution: { status: "running" } });
      expect(child?.requesterTurnYielded).toBe(true);
      expect(draft.retire).not.toHaveBeenCalled();
    } finally {
      detachRun("a-session", handle, childKey("a"));
    }
    answerWakes(draft);
    await endRun("a");
    expect(draft.retire).toHaveBeenCalledOnce();
  });

  it("follows replacement execution until it settles", async () => {
    const draft = await adoptCohort();
    const wakes = answerWakes(draft);

    await endRun("a", { yielded: true, terminalReply: undefined });
    expect(
      await adoptPausedSubagentRunForFollowUp({
        childSessionKey: childKey("a"),
        runId: "a-resumed",
        task: "Continue delegated a",
      }),
    ).toBe(true);
    await fixture.settle();
    expect(subagentRuns.get("a-resumed")?.taskRunId).toBe("a");
    expect(draft.retire).not.toHaveBeenCalled();

    for (const [runId, name] of [
      ["a", "replaced_exec"],
      ["a-resumed", "exec"],
    ] as const) {
      emitAgentEvent({ runId, stream: "item", data: { kind: "tool", name, status: "running" } });
    }
    expect(draft.push).toHaveBeenCalledWith({
      itemId: "a:tool",
      kind: "tool",
      name: "exec",
      phase: "update",
      status: "running",
    });
    expect(JSON.stringify(draft.push.mock.calls)).not.toContain("replaced_exec");

    await endRun("a-resumed");
    await endRun("b");
    expect(wakes).toEqual([
      { sourceTurnId: "subagent:a-resumed", retiredBefore: 0 },
      { sourceTurnId: "subagent:b", retiredBefore: 0 },
    ]);
    expectCard(draft);
  });

  it("keeps the card through requester re-yield", async () => {
    const draft = await adoptCohort();
    const wakes = answerWakes(draft, async (wakeRunId) => {
      await yieldCohort(wakeRunId, ["c", "d"]);
    });

    await endRun("a");
    await endRun("b");
    expect(wakes).toHaveLength(2);
    expect(draft.retire).not.toHaveBeenCalled();
    for (const itemId of ["c", "d"]) {
      expect(draft.push).toHaveBeenCalledWith(
        expect.objectContaining({ itemId, kind: "subagent", status: "running" }),
      );
    }

    await endRun("c");
    await endRun("d");
    expect(wakes).toHaveLength(4);
    expect(wakes.every((wake) => wake.retiredBefore === 0)).toBe(true);
    expect(new Set(wakes.map((wake) => wake.sourceTurnId)).size).toBe(4);
    expectCard(draft);
  });
});
