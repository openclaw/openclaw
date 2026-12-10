// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { runSubagentStateWorkerOperation, useSubagentControlFixture } from "./subagent-control.test-support.js";
import { expect, it, onTestFinished, vi } from "vitest";
import type { WorkerLiveEventParams } from "../../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import { captureSessionTranscriptTargetBinding } from "../../../config/sessions/transcript-target-binding.js";
import { reactivateCompletedSubagentSession } from "../../../gateway/session-subagent-reactivation.js";
import type { WorkerConnectionIdentity } from "../../../gateway/worker-environments/connection-identity.js";
import { createWorkerLiveEventReceiver } from "../../../gateway/worker-environments/live-events.js";
import { createWorkerSessionPlacementStore } from "../../../gateway/worker-environments/placement-store.js";
import { seedAttachedPlacementEnvironment } from "../../../gateway/worker-environments/placement-test-fixtures.js";
import { createWorkerSessionPlacementGate } from "../../../gateway/worker-environments/placement-worker-gate.js";
import { prepareWorkerTurnTranscriptSource } from "../../../gateway/worker-environments/worker-turn-transcript-target.js";
import {
  emitAgentEvent,
  getAgentEventLifecycleGeneration,
  onAgentEvent,
  rotateAgentEventLifecycleGeneration,
} from "../../../infra/agent-events.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  getAgentRunContextOwnership,
  getAgentRunContextOwnerStatus,
  registerAgentRunContext,
} from "../../../infra/agent-run-registry.js";
import * as operationAdmission from "../../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import * as hookRunnerGlobal from "../../../plugins/hook-runner-global.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { onSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import { openOpenClawStateDatabase } from "../../../state/openclaw-state-db.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { captureCliMcpStartup, readCliMcpReplay } from "../../cli-runner/completion-mcp-startup.js";
import { buildPreparedContext } from "../../cli-runner/prepared-context.test-support.js";
import { createEnteredGate } from "../../entered-gate.test-support.js";
import type { AgentWaitResult } from "../../run-wait.js";
import { buildSystemPromptReport } from "../../system-prompt-report.js";
import { prepareSubagentKillSession } from "./subagent-control-session.js";
import { createSubagentRegistryContextCleanup } from "./subagent-registry-context-cleanup.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import * as persistence from "./subagent-registry-persistence.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { listSubagentRunsForRequester } from "./subagent-registry-read.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import {
  adoptPausedSubagentRunForFollowUp,
  registerSubagentRun,
  replaceSubagentRunAfterSteerCore,
} from "./subagent-registry.js";
import { writeSubagentSessionEntry } from "./subagent-registry.persistence.test-support.js";
import { releaseSubagentRun } from "./subagent-registry.test-helpers.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";

const fixture = useSubagentControlFixture();

vi.mock("../../../state/openclaw-state-worker-store.js", { spy: true });
vi.mock("../../../plugins/hook-runner-global.js", { spy: true });

function writeSession(
  sessionKey: string,
  defaultSessionId: string,
  options: Partial<Parameters<typeof writeSubagentSessionEntry>[0]> = {},
) {
  return writeSubagentSessionEntry({
    stateDir: fixture.stateDir,
    agentId: "main",
    sessionKey,
    defaultSessionId,
    ...options,
  });
}

function replaceRun(
  previousRunId: string,
  nextRunId: string,
  options: Partial<Parameters<typeof replaceSubagentRunAfterSteerCore>[0]> = {},
) {
  return replaceSubagentRunAfterSteerCore({ previousRunId, nextRunId, ...options });
}

function register(
  runId: string,
  childSessionKey: string,
  sessionId: string,
  overrides: Partial<Parameters<typeof registerSubagentRun>[0]> = {},
) {
  return registerSubagentRun({
    runId,
    childSessionKey,
    childAgentId: "main",
    sessionEntry: { sessionId },
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: "original task",
    cleanup: "keep",
    ...overrides,
  });
}

function updateRun(
  runId: string,
  update: (row: NonNullable<ReturnType<typeof subagentRuns.get>>) => void,
) {
  return mutateSubagentRuns([runId], (rows) => {
    const current = rows.get(runId);
    if (!current) {
      throw new Error("Missing replacement fixture run");
    }
    const draft = { ...current };
    update(draft);
    return { value: undefined, postimages: new Map([[runId, draft]]) };
  });
}

it("keeps a resumed worker in its spawning turn's findings without including a later task", async () => {
  const parent = "agent:main:subagent:parent";
  const worker = "agent:main:subagent:worker";
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => clock.mockRestore());
  await register("parent", parent, "parent");
  now += 10;
  await register("spawn", worker, "worker", { requesterSessionKey: parent });
  await updateRun("spawn", (row) => {
    row.pauseReason = "sessions_yield";
    row.execution = { ...row.execution, status: "terminal", endedAt: now };
  });
  await updateRun("parent", (row) => {
    row.execution = { ...row.execution, status: "terminal", endedAt: now };
  });
  now += 10;
  await adoptPausedSubagentRunForFollowUp({
    childSessionKey: worker,
    runId: "resume",
    task: "finish",
  });
  await updateRun("resume", (row) => {
    row.execution = {
      ...row.execution,
      status: "terminal",
      endedAt: now,
      outcome: { status: "ok" },
    };
  });
  expect(await replaceRun("resume", "new-task", { preserveCompletedRun: true })).toBe(true);
  expect(
    listSubagentRunsForRequester(parent, { requesterRunId: "parent" }).map((row) => row.runId),
  ).toEqual(["resume"]);
});

it("keeps the parent's observed CLI tools for a resumed child but not a new task on its session", async () => {
  const childSessionKey = "agent:main:subagent:cli-child";
  const identity = { sessionId: "child", lifecycleRevision: "original" };
  await register("spawn", childSessionKey, identity.sessionId, {
    sessionEntry: identity,
    completionTarget: "parent",
  });
  const sessionKey = "agent:main:main";
  const provider = "qwen-cli";
  const ctx = buildPreparedContext({ sessionKey, provider });
  ctx.cliMcpCatalog = { schemaHash: "original-schema", toolsAllow: ["read"] };
  ctx.systemPromptReport = buildSystemPromptReport({
    sessionKey,
    sessionId: ctx.params.sessionId,
    provider,
    source: "run",
    generatedAt: 1,
    bootstrapMaxChars: 0,
    systemPrompt: "",
    skillsPrompt: "",
    injectedWorkspaceFiles: [],
    tools: [{ name: "read", parameters: { type: "object" } }],
  });
  captureCliMcpStartup(
    ctx,
    ["mcp__openclaw__read"],
    "native",
  )?.({
    runId: "spawn",
    childSessionKey,
  });
  const replay = () =>
    readCliMcpReplay(
      {
        kind: "subagent-completion",
        sourceSessionKey: childSessionKey,
        sourceSessionId: identity.sessionId,
        targetSessionKey: sessionKey,
        targetSessionId: ctx.params.sessionId,
        provider,
        model: "fixture",
      },
      {
        sessionId: ctx.params.sessionId,
        updatedAt: 1,
        systemPromptReport: ctx.systemPromptReport,
        cliSessionIds: { [provider]: "native" },
      },
      provider,
    )?.cliToolAvailability;
  const tools = { native: [], openClaw: ["read"] };
  expect(replay()).toEqual(tools);
  await updateRun("spawn", (row) => {
    row.pauseReason = "sessions_yield";
    row.execution = { ...row.execution, status: "terminal", endedAt: 1 };
  });
  expect(
    await adoptPausedSubagentRunForFollowUp({
      childSessionKey,
      sessionEntry: identity,
      runId: "resume",
      task: "continue",
    }),
  ).toBe(true);
  expect(replay()).toEqual(tools);
  await register("unrelated", childSessionKey, identity.sessionId, { sessionEntry: identity });
  expect(replay()).toBeUndefined();
});

it("ignores an unregistered emitter instead of rewriting terminal tasks sharing its session", async () => {
  const childSessionKey = "agent:main:subagent:unregistered-completion";
  const sessionId = "unregistered-completion-session";
  const previousRunId = "unregistered-completion-old";
  const nextRunId = "unregistered-completion-next";
  const emitter = "unregistered-completion-emitter";
  await writeSession(childSessionKey, sessionId);
  await writeSession("agent:main:main", "unregistered-completion-requester");
  await register(previousRunId, childSessionKey, sessionId, {
    spawnMode: "session",
    expectsCompletionMessage: true,
  });
  const freeze = (runId: string, answer: string, endedAt: number) =>
    updateRun(runId, (draft) => {
      draft.execution = {
        ...draft.execution,
        status: "terminal",
        endedAt,
        outcome: { status: "ok" },
      };
      draft.completion = { required: true, resultText: answer, capturedAt: endedAt };
      draft.cleanupHandled = true;
    });
  await freeze(previousRunId, "The predecessor answer.", 1);
  expect(
    await replaceRun(previousRunId, nextRunId, {
      expected: subagentRuns.get(previousRunId),
      allowEndedSource: true,
      preserveCompletedRun: true,
    }),
  ).toBe(true);
  await freeze(nextRunId, "The successor answer.", 2);
  await fixture.settle();
  const before = loadSubagentRegistryFromSqlite();
  const previousCompletion = structuredClone(before.get(previousRunId)?.completion);
  const nextCompletion = structuredClone(before.get(nextRunId)?.completion);
  expect(previousCompletion?.resultText).toBe("The predecessor answer.");
  expect(nextCompletion?.resultText).toBe("The successor answer.");
  fixture.capture.mockResolvedValue("An unrelated run's answer.");
  registerAgentRunContext(emitter, {
    agentId: "main",
    sessionKey: childSessionKey,
    sessionId,
    lifecycleGeneration: getAgentEventLifecycleGeneration(),
  });
  onTestFinished(() => clearAgentRunContext(emitter));
  const observed = vi.fn();
  onTestFinished(
    onAgentEvent((event) => {
      if (event.runId === emitter) {
        observed(event);
      }
    }),
  );
  emitAgentEvent({
    runId: emitter,
    stream: "lifecycle",
    data: { phase: "end", executionSettled: true, status: "ok", startedAt: 3, endedAt: 4 },
  });
  await fixture.settle();
  expect(observed).toHaveBeenCalledOnce();
  const after = loadSubagentRegistryFromSqlite();
  expect(after.get(previousRunId)?.completion).toEqual(previousCompletion);
  expect(after.get(nextRunId)?.completion).toEqual(nextCompletion);
  expect(fixture.capture).not.toHaveBeenCalled();
});

it("does not recreate a source released before replacement admission", async () => {
  await register(
    "released-source",
    "agent:main:subagent:released-source",
    "released-source-session",
    {
      retainAttachmentsOnKeep: true,
    },
  );
  const entered = createDeferred();
  const release = createDeferred();
  fixture.worker.mockImplementationOnce((context, operation, options) =>
    runSubagentStateWorkerOperation(
      context,
      (scope) =>
        operation({
          execute: async (command, executeOptions) => {
            const receipt = await scope.execute(command, executeOptions);
            entered.resolve();
            await release.promise;
            return receipt;
          },
        }),
      options,
    ),
  );
  const retiring = releaseSubagentRun("released-source");
  let replacing: Promise<boolean> | undefined;
  try {
    await awaitGateBeforeSettlement(entered.promise, retiring, "release did not reach native ACK");
    replacing = replaceRun("released-source", "must-not-revive");
    release.resolve();
    await retiring;
    expect(await replacing).toBe(false);
    expect(subagentRuns.has("released-source")).toBe(false);
    expect(subagentRuns.has("must-not-revive")).toBe(false);
    expect(loadSubagentRegistryFromSqlite().has("must-not-revive")).toBe(false);
  } finally {
    release.resolve();
    await Promise.allSettled([retiring, replacing]);
  }
});

it("does not transfer completed child control to a different session at the same key", async () => {
  const childSessionKey = "agent:main:subagent:replaced-child";
  const original = { sessionId: "original-child", lifecycleRevision: "original-revision" };
  await writeSession(childSessionKey, original.sessionId, original);
  await register("completed-original", childSessionKey, original.sessionId, {
    sessionEntry: original,
    expectsCompletionMessage: false,
  });
  await updateRun("completed-original", (row) => {
    row.execution = { status: "terminal", startedAt: 1, endedAt: 2, outcome: { status: "ok" } };
  });
  await writeSession(childSessionKey, "replacement-child", {
    sessionId: "replacement-child",
    lifecycleRevision: "replacement-revision",
  });
  const current = loadSessionEntry({ agentId: "main", sessionKey: childSessionKey })!;
  await reactivateCompletedSubagentSession({
    sessionKey: childSessionKey,
    runId: "replacement-followup",
    session: { cfg: getRuntimeConfig(), activeSessionAgentId: "main", sessionEntry: current },
  });
  const followup = subagentRuns.get("replacement-followup")!;
  let prepared: Awaited<ReturnType<typeof prepareSubagentKillSession>> | undefined;
  try {
    await expect(
      (async () => {
        prepared = await prepareSubagentKillSession(
          getRuntimeConfig(),
          childSessionKey,
          () => {},
          undefined,
          "main",
          followup.childSessionIdentity,
          followup,
        );
      })(),
    ).rejects.toThrow("original session incarnation is unresolved or changed");
  } finally {
    await prepared?.release();
  }
});

it("hydrates a cold durable source before advancing its replacement generation", async () => {
  vi.stubEnv("OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE", "1");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const childSessionKey = "agent:main:subagent:cold-replacement";
  await register("cold-original", childSessionKey, "cold-replacement-session", {
    task: "restored replacement source",
    retainAttachmentsOnKeep: true,
  });
  expect(await replaceRun("cold-original", "cold-predecessor")).toBe(true);
  await updateRun("cold-predecessor", (draft) => {
    draft.execution = {
      ...draft.execution,
      status: "terminal",
      endedAt: Date.now(),
      outcome: { status: "ok" },
    };
  });
  // Evict only the resident value; its canonical row remains the replacement source.
  subagentRuns.delete("cold-predecessor");
  expect(loadSubagentRegistryFromSqlite().get("cold-predecessor")?.generation).toBe(2);
  expect(
    await reactivateCompletedSubagentSession({
      sessionKey: childSessionKey,
      runId: "cold-successor",
    }),
  ).toBe(true);
  expect(subagentRuns.get("cold-successor")).toMatchObject({
    generation: 3,
    taskRunId: "cold-successor",
    execution: { status: "running" },
  });
  const stored = loadSubagentRegistryFromSqlite();
  expect(stored.get("cold-predecessor")?.execution.suppressSessionEffects).toBe(true);
  expect(stored.get("cold-successor")?.generation).toBe(3);
});

it.each(["transaction", "commit"] as const)(
  "rejects replacement lifecycle retirement at native %s admission",
  async (stage) => {
    await register(
      "lifecycle-predecessor",
      "agent:main:subagent:lifecycle-replacement",
      "lifecycle-replacement-session",
      { retainAttachmentsOnKeep: true },
    );
    const source = subagentRuns.get("lifecycle-predecessor")!;
    let rotated = false;
    const admission = probe.admission(operationAdmission, (request, grant, admit) => {
      if (request.stage === stage && !rotated) {
        rotated = true;
        rotateAgentEventLifecycleGeneration();
      }
      admit(request, grant);
    });
    try {
      await expect(replaceRun(source.runId, "retired-successor")).rejects.toMatchObject({
        outcome: "not-committed",
      });
      expect(rotated).toBe(true);
      expect(subagentRuns.get(source.runId)).toBe(source);
      expect(subagentRuns.has("retired-successor")).toBe(false);
      expect(loadSubagentRegistryFromSqlite().has(source.runId)).toBe(true);
      expect(loadSubagentRegistryFromSqlite().has("retired-successor")).toBe(false);
    } finally {
      admission.mockRestore();
    }
  },
);

it.each(["end", "error"] as const)(
  "keeps a timeout successor running when its exact predecessor owner publishes its first %s terminal",
  async (phase) => {
    fixture.announce.mockResolvedValue("delivered");
    const oldWait = createDeferred<AgentWaitResult>();
    const nextWait = createDeferred<AgentWaitResult>();
    const previousSettled = createDeferred();
    const successorSettled = createDeferred();
    onTestFinished(
      subscribeSubagentRunChanges("persistence", () => {
        if (typeof subagentRuns.get("timeout-predecessor")?.cleanupCompletedAt === "number") {
          previousSettled.resolve();
        }
        if (typeof subagentRuns.get("timeout-successor")?.cleanupCompletedAt === "number") {
          successorSettled.resolve();
        }
      }),
    );
    fixture.gateway.mockImplementation(async (request) => {
      expect(request.method).toBe("agent.wait");
      return (request.params as { runId: string }).runId === "timeout-predecessor"
        ? await oldWait.promise
        : await nextWait.promise;
    });
    const childSessionKey = "agent:main:subagent:late-owner-terminal";
    const sessionId = "late-owner-terminal-session";
    const storePath = await writeSession(childSessionKey, sessionId);
    // Required completion reserves its real requester before the mocked transport runs.
    await writeSession("agent:main:main", "late-owner-requester-session");
    await register("timeout-predecessor", childSessionKey, sessionId, {
      sessionEntry: loadSessionEntry({ storePath, sessionKey: childSessionKey }),
      task: "Continue bounded work",
      spawnMode: "session",
      expectsCompletionMessage: true,
      runTimeoutSeconds: 1,
    });
    const previous = subagentRuns.get("timeout-predecessor")!;
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const placementStore = createWorkerSessionPlacementStore();
    const placementIdentity = { sessionId, sessionKey: childSessionKey, agentId: "main" };
    seedAttachedPlacementEnvironment(openOpenClawStateDatabase(), {
      environmentId: "timeout-worker",
      sessionId,
      ownerEpoch: 1,
    });
    let placement = await placementStore.startDispatch(placementIdentity);
    for (const transition of [
      { from: "requested", to: "provisioning", patch: { environmentId: "timeout-worker" } },
      { from: "provisioning", to: "syncing", patch: { workerBundleHash: "b".repeat(64) } },
      {
        from: "syncing",
        to: "starting",
        patch: {
          workspaceBaseManifestRef: "fixture-manifest",
          remoteWorkspaceDir: "/workspace/fixture",
        },
      },
      { from: "starting", to: "active", patch: { activeOwnerEpoch: 1 } },
    ] as const) {
      placement = await placementStore.transition({
        sessionId,
        expectedGeneration: placement.generation,
        ...transition,
      });
    }
    const turnClaim = await placementStore.claimTurn({
      ...placementIdentity,
      claimId: "fixture-turn-claim",
      runId: previous.runId,
      owner: { kind: "worker", environmentId: "timeout-worker", ownerEpoch: 1 },
    });
    const placementGate = createWorkerSessionPlacementGate(placementStore);
    expect(placementGate.validateWorkerTurn(turnClaim)).toBe(true);
    const identity: WorkerConnectionIdentity = {
      environmentId: "timeout-worker",
      credentialHash: "fixture-worker-hash",
      bundleHash: "b".repeat(64),
      sessionId,
      runId: previous.runId,
      turnClaim,
      ownerEpoch: 1,
      rpcSetVersion: 1,
      protocolFeatures: ["worker-live-event-v1"],
      credentialExpiresAtMs: Date.now() + 60_000,
    };
    const entry = loadSessionEntry({ agentId: "main", storePath, sessionKey: childSessionKey });
    if (!entry) {
      throw new Error("expected worker session entry");
    }
    const sessionTarget = {
      ...captureSessionTranscriptTargetBinding({ ...placementIdentity, storePath }),
      expectedLifecycleRevision: entry.lifecycleRevision,
      expectedWriterRunId: entry.activeWriterRunId,
    };
    await using sourceAuthority = await prepareWorkerTurnTranscriptSource(sessionTarget);
    const source = {
      sessionTarget,
      receiptAuthority: () => {
        if (!placementGate.validateWorkerTurn(turnClaim)) {
          throw new Error("worker turn was revoked");
        }
        sourceAuthority();
      },
    };
    const receiver = createWorkerLiveEventReceiver();
    const applyEvent = async (seq: number, event: WorkerLiveEventParams["event"]) => {
      const request = {
        runId: previous.runId,
        runEpoch: identity.ownerEpoch,
        seq,
        lastAckedSeq: seq - 1,
        event,
      };
      expect(await receiver.apply({ identity, source, request, readAckedSeq: () => 0 })).toEqual({
        ok: true,
        result: { ackedSeq: seq },
      });
    };
    const terminalEvents: string[] = [];
    const stop = onAgentEvent((event) => {
      if (
        event.runId === previous.runId &&
        event.stream === "lifecycle" &&
        (event.data.phase === "end" || event.data.phase === "error")
      ) {
        terminalEvents.push(event.runId);
      }
    });
    try {
      const startedAt = Date.now();
      await applyEvent(1, { kind: "lifecycle", payload: { phase: "start", startedAt } });
      const claimId = getAgentRunContextOwnership(previous.runId)!.exclusiveClaimId!;
      const owner = getAgentRunContext(previous.runId)!;
      expect(claimId).toBeDefined();
      await applyEvent(2, {
        kind: "assistant",
        payload: { text: "Current owner progress", delta: "Current owner progress" },
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt + 1_001);
      try {
        oldWait.resolve({ status: "timeout" });
        await previousSettled.promise;
        expect(subagentRuns.get(previous.runId)?.execution.outcome?.status).toBe("timeout");
        expect(terminalEvents).toEqual([]);
        expect(getAgentRunContextOwnerStatus(previous.runId, claimId, lifecycleGeneration)).toBe(
          "active",
        );
        expect(
          await reactivateCompletedSubagentSession({
            sessionKey: childSessionKey,
            runId: "timeout-successor",
          }),
        ).toBe(true);
        const successor = subagentRuns.get("timeout-successor")!;
        expect(successor.taskRunId).toBe(successor.runId);
        expect(getAgentRunContext(previous.runId)).toBe(owner);
        expect(getAgentRunContextOwnerStatus(previous.runId, claimId, lifecycleGeneration)).toBe(
          "active",
        );
        expect(placementGate.validateWorkerTurn(turnClaim)).toBe(true);
        await applyEvent(3, {
          kind: "lifecycle",
          payload:
            phase === "end"
              ? { phase, startedAt, endedAt: Date.now() }
              : {
                  phase,
                  startedAt,
                  endedAt: Date.now(),
                  error: "predecessor failed",
                  fallbackExhaustedFailure: true,
                },
        });
        expect(terminalEvents).toEqual([previous.runId]);
        expect(subagentRuns.get(successor.runId)).toBe(successor);
        expect(successor.execution.status).toBe("running");
        nextWait.resolve({
          status: "ok",
          endedAt: Date.now(),
          terminalReply: { disposition: "visible", text: "successor completed" },
        });
        await successorSettled.promise;
      } finally {
        clock.mockRestore();
      }
    } finally {
      stop();
      receiver.clear();
    }
  },
);

it.each(["successor", "source retirement"] as const)(
  "restores a terminal predecessor when %s persistence rejects replacement",
  async (rejectedWrite) => {
    fixture.announce.mockResolvedValue("delivered");
    const childSessionKey = "agent:main:subagent:rearm-rollback";
    await writeSession(childSessionKey, "rearm-rollback-session");
    await register("rollback-predecessor", childSessionKey, "rearm-rollback-session", {
      task: "Resume interrupted work",
      spawnMode: "session",
      expectsCompletionMessage: true,
    });
    const previous = subagentRuns.get("rollback-predecessor")!;
    const error = "subagent run lost active execution context";
    await updateRun(previous.runId, (draft) => {
      draft.execution = {
        ...draft.execution,
        status: "terminal",
        endedAt: Date.now(),
        outcome: { status: "error", error },
      };
      draft.completion = { required: true, resultText: null };
    });
    await fixture.settle();
    await updateRun(previous.runId, (draft) => {
      draft.collect = true;
      draft.swarmRequesterSessionKey = "agent:main:main";
      draft.requesterAgentId = "main";
      draft.groupId = "rollback-group";
    });
    const terminal = subagentRuns.get(previous.runId)!;
    const parentEvents = vi.fn();
    const unsubscribe = onSessionLifecycleEvent((event) => {
      if (event.reason === "swarm") {
        parentEvents(event);
      }
    });
    const database = openOpenClawStateDatabase().db;
    const triggerName = "reject_native_replacement";
    database.exec(
      rejectedWrite === "successor"
        ? "CREATE TRIGGER reject_native_replacement BEFORE INSERT ON subagent_runs WHEN NEW.run_id = 'rollback-successor' BEGIN SELECT RAISE(ABORT, 'successor write rejected'); END"
        : "CREATE TRIGGER reject_native_replacement BEFORE DELETE ON subagent_runs WHEN OLD.run_id = 'rollback-predecessor' BEGIN SELECT RAISE(ABORT, 'source retirement rejected'); END",
    );
    const worker = vi.mocked(stateWorker.runOpenClawStateWorkerOperation);
    const priorOperations = worker.mock.results.length;
    try {
      expect
        .soft(
          await replaceRun(previous.runId, "rollback-successor", {
            expected: terminal,
            allowEndedSource: true,
            lifecycleGeneration: getAgentEventLifecycleGeneration(),
          }),
        )
        .toBe(false);
      const results = await Promise.allSettled(
        worker.mock.results
          .slice(priorOperations)
          .flatMap((result) => (result.type === "return" ? [result.value] : [])),
      );
      expect(results).toContainEqual({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining(
            rejectedWrite === "successor"
              ? "successor write rejected"
              : "source retirement rejected",
          ),
        }),
      });
    } finally {
      database.exec(`DROP TRIGGER ${triggerName}`);
      unsubscribe();
    }
    expect(parentEvents).not.toHaveBeenCalled();
    expect.soft(subagentRuns.get(previous.runId)).toEqual(terminal);
    expect.soft(subagentRuns.has("rollback-successor")).toBe(false);
    expect.soft(loadSubagentRegistryFromSqlite().has("rollback-successor")).toBe(false);
    expect
      .soft(loadSubagentRegistryFromSqlite().get(previous.runId)?.execution.status)
      .toBe("terminal");
  },
);

it("rearms native execution for a failed run's successor", async () => {
  fixture.announce.mockResolvedValue("delivered");
  const childSessionKey = "agent:main:subagent:interrupted-task";
  const requesterSessionKey = "agent:main:main";
  const storePath = await writeSession(childSessionKey, "interrupted-task-session");
  await register("interrupted-task-old", childSessionKey, "interrupted-task-session", {
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childSessionKey }),
    requesterSessionKey,
    task: "Resume interrupted work",
    spawnMode: "session",
    expectsCompletionMessage: true,
  });
  await updateRun("interrupted-task-old", (draft) => {
    draft.taskRunId = undefined;
  });
  const previous = subagentRuns.get("interrupted-task-old")!;
  const error = "subagent run lost active execution context";
  await updateRun(previous.runId, (draft) => {
    draft.execution = {
      ...draft.execution,
      status: "terminal",
      endedAt: Date.now(),
      outcome: { status: "error", error },
    };
    draft.completion = { required: true, resultText: null };
  });
  await fixture.settle();
  expect(loadSubagentRegistryFromSqlite().get(previous.runId)).toMatchObject({
    task: "Resume interrupted work",
    execution: { status: "terminal", outcome: { status: "error", error } },
    completion: { resultText: null },
  });

  const observerSnapshots: Array<{ run?: string }> = [];
  const unsubscribe = subscribeSubagentRunChanges("persistence", () => {
    observerSnapshots.push({
      run: subagentRuns.get("interrupted-task-new")?.execution.status,
    });
  });
  try {
    expect(
      await replaceRun(previous.runId, "interrupted-task-new", {
        expected: previous,
        allowEndedSource: true,
      }),
    ).toBe(true);
  } finally {
    unsubscribe();
  }
  expect(observerSnapshots).toEqual([{ run: "running" }]);
  const successor = subagentRuns.get("interrupted-task-new")!;
  expect(successor).toMatchObject({
    childSessionKey,
    requesterSessionKey,
    generation: previous.generation! + 1,
    execution: { status: "running" },
  });
  expect(successor.taskRunId).toBe(previous.runId);
  expect(loadSubagentRegistryFromSqlite().get(successor.runId)).toEqual(successor);
  expect(loadSessionEntry({ storePath, sessionKey: childSessionKey })?.sessionId).toBe(
    "interrupted-task-session",
  );
  expect(
    await replaceRun(previous.runId, "stale-predecessor-successor", {
      expected: previous,
      allowEndedSource: true,
    }),
  ).toBe(false);
  expect(subagentRuns.get(successor.runId)).toBe(successor);
  expect(await replaceRun(successor.runId, "interrupted-task-newer", { expected: successor })).toBe(
    true,
  );
});

it("admits a child follow-up while its predecessor's browser cleanup is still pending", async () => {
  const predecessorWait = createDeferred<AgentWaitResult>();
  const cleanupGate = createEnteredGate();
  fixture.gateway.mockImplementationOnce(async () => predecessorWait.promise);
  fixture.cleanup.mockImplementationOnce(cleanupGate.wait);
  fixture.announce.mockResolvedValue("delivered");
  const childSessionKey = "agent:main:subagent:held-browser-cleanup";
  await writeSession(childSessionKey, "held-browser-cleanup-session", {
    lifecycleRevision: "held-browser-cleanup-revision",
  });
  try {
    await register("browser-cleanup-predecessor", childSessionKey, "held-browser-cleanup-session", {
      sessionEntry: {
        sessionId: "held-browser-cleanup-session",
        lifecycleRevision: "held-browser-cleanup-revision",
      },
      task: "Finish browser work",
      expectsCompletionMessage: false,
    });
    predecessorWait.resolve({
      status: "ok",
      endedAt: Date.now(),
      terminalReply: { disposition: "visible", text: "Browser work completed" },
    });
    await cleanupGate.entered;
    await expect(
      reactivateCompletedSubagentSession({
        sessionKey: childSessionKey,
        runId: "browser-cleanup-successor",
        task: "Continue with the next task",
      }),
    ).resolves.toBe(true);
    const stored = loadSubagentRegistryFromSqlite();
    expect(stored.get("browser-cleanup-predecessor")).toMatchObject({
      task: "Finish browser work",
      execution: {
        status: "terminal",
        outcome: { status: "ok" },
        suppressSessionEffects: true,
      },
    });
    expect(stored.get("browser-cleanup-successor")).toMatchObject({
      task: "Continue with the next task",
      execution: { status: "running" },
    });
  } finally {
    cleanupGate.release();
    await fixture.settle();
  }
  expect(fixture.cleanup).toHaveBeenCalledOnce();
  expect(subagentRuns.get("browser-cleanup-successor")?.execution.status).toBe("running");
  expect(loadSubagentRegistryFromSqlite().get("browser-cleanup-successor")?.execution.status).toBe(
    "running",
  );
});

it.each([
  "committed",
  "caller retired",
  "stamp admitted during wait",
  "caller retired during late stamp",
  "cleanup admitted during wait",
] as const)(
  "settles the predecessor's admitted writes before follow-up publication (%s)",
  async (transition) => {
    const { runOpenClawStateWorkerOperation: runWorker } = await vi.importActual<
      typeof import("../../../state/openclaw-state-worker-store.js")
    >("../../../state/openclaw-state-worker-store.js");
    const childSessionKey = "agent:main:subagent:pending-ended-hook";
    await register("pending-ended-hook", childSessionKey, "pending-ended-hook-session", {
      task: "original work",
      expectsCompletionMessage: false,
    });
    await updateRun("pending-ended-hook", (draft) => {
      draft.execution = { status: "terminal", startedAt: 1, endedAt: 2, outcome: { status: "ok" } };
      draft.completion = { required: false, resultText: "done", capturedAt: 2 };
    });
    const original = subagentRuns.get("pending-ended-hook")!;
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push({
      pluginId: "test",
      hookName: "subagent_ended",
      source: "test",
      handler: async () => {},
    });
    vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(createHookRunner(registry));
    vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
    const cleanup = createSubagentRegistryContextCleanup({
      isEndedHookOwnerCurrent: (entry) =>
        isSameSubagentRunOwner(subagentRuns.get(entry.runId), entry),
    });
    const lateStamp =
      transition.includes("late stamp") || transition === "stamp admitted during wait";
    const lateCleanup = transition === "cleanup admitted during wait";
    const lateWrite = lateStamp || lateCleanup;
    const callerRetired = transition.startsWith("caller retired");
    const firstEntered = createDeferred();
    const releaseFirst = createDeferred();
    const secondAdmitted = createDeferred();
    const entered = createDeferred();
    const release = createDeferred();
    const followupEntered = createDeferred();
    let holdFirst = lateWrite;
    let holdStamp = true;
    const mutate = persistence.mutateSubagentRuns;
    let mutationCount = 0;
    const observeMutation: typeof mutate = (ids, plan, options) => {
      const result = mutate(ids, plan, options);
      if (ids.length === 1 && ids[0] === original.runId && ++mutationCount === 2) {
        secondAdmitted.resolve();
      }
      return result;
    };
    vi.spyOn(persistence, "mutateSubagentRuns").mockImplementation(observeMutation);
    probe.command(
      stateWorker,
      async (command, executeOptions, scope) => {
        if (command.type === "subagents.persistChanges") {
          if (holdFirst) {
            holdFirst = false;
            firstEntered.resolve();
            await releaseFirst.promise;
          } else if (holdStamp) {
            holdStamp = false;
            if (lateCleanup) {
              const receipt = await scope.execute(command, executeOptions);
              entered.resolve();
              await release.promise;
              return receipt;
            }
            entered.resolve();
            await release.promise;
          }
        }
        return scope.execute(command, executeOptions);
      },
      { original: runWorker },
    );
    await import("./subagent-registry.js");
    let firstWrite: Promise<void> | undefined;
    let hook: Promise<unknown> | undefined;
    let followup: Promise<unknown> | undefined;
    let callerCurrent = true;
    try {
      if (lateWrite) {
        firstWrite = updateRun(original.runId, (draft) => {
          draft.label = "prepared";
        });
        await awaitGateBeforeSettlement(
          firstEntered.promise,
          firstWrite,
          "First write never entered worker",
        );
      }
      hook = lateCleanup
        ? updateRun(original.runId, (draft) => {
            draft.cleanupCompletedAt = 3;
          })
        : cleanup.emitSubagentEndedHookForRun({ entry: original });
      if (lateWrite) {
        await awaitGateBeforeSettlement(
          secondAdmitted.promise,
          hook,
          "Predecessor write never admitted",
        );
      } else {
        await awaitGateBeforeSettlement(
          entered.promise,
          hook,
          "Predecessor write never entered worker",
        );
      }
      expect(
        loadSubagentRegistryFromSqlite().get(original.runId)?.endedHookEmittedAt,
      ).toBeUndefined();
      let settled = false;
      followup = reactivateCompletedSubagentSession({
        sessionKey: childSessionKey,
        runId: "after-ended-hook",
        task: "follow-up work",
        assertCurrent: () => {
          followupEntered.resolve();
          if (!callerCurrent) {
            throw new Error("follow-up caller retired");
          }
        },
      }).then(
        (value) => {
          settled = true;
          return { value };
        },
        (error: unknown) => {
          settled = true;
          return { error };
        },
      );
      await awaitGateBeforeSettlement(
        followupEntered.promise,
        followup,
        "Follow-up never checked its caller",
      );
      if (lateWrite) {
        releaseFirst.resolve();
        await firstWrite;
        await awaitGateBeforeSettlement(
          entered.promise,
          hook,
          "Predecessor write never reached worker",
        );
      }
      expect(settled).toBe(false);
      if (lateCleanup) {
        expect(subagentRuns.get(original.runId)?.cleanupCompletedAt).toBeUndefined();
        expect(loadSubagentRegistryFromSqlite().get(original.runId)?.cleanupCompletedAt).toBe(3);
      }
      if (callerRetired) {
        callerCurrent = false;
      }
      release.resolve();
      await hook;
      if (callerRetired) {
        expect(await followup).toMatchObject({
          error: new Error("follow-up caller retired"),
        });
        const stored = loadSubagentRegistryFromSqlite();
        expect(stored.has("after-ended-hook")).toBe(false);
        expect(stored.get(original.runId)?.task).toBe("original work");
      } else {
        expect(await followup).toEqual({ value: true });
        const stored = loadSubagentRegistryFromSqlite();
        expect(stored.get("after-ended-hook")).toMatchObject({
          task: "follow-up work",
          generation: original.generation! + 1,
          execution: { status: "running" },
        });
        expect(stored.get(original.runId)).toMatchObject({
          task: "original work",
          generation: original.generation,
          execution: { status: "terminal", suppressSessionEffects: true },
          ...(lateCleanup ? { cleanupCompletedAt: 3 } : { endedHookEmittedAt: expect.any(Number) }),
          ...(lateWrite ? { label: "prepared" } : {}),
        });
      }
    } finally {
      releaseFirst.resolve();
      release.resolve();
      await Promise.allSettled([firstWrite, hook, followup]);
    }
  },
);

it("reuses a settled terminal-error replacement run id on retry while still rejecting active or non-error collisions", async () => {
  const childSessionKey = "agent:main:subagent:retry-collision";
  const otherSessionKey = "agent:main:subagent:retry-collision-other";
  const sessionId = "retry-collision-session";
  const pausedRunId = "paused-parent-run";
  const settleRunId = `announce:requester-settle:main:${childSessionKey}:child-1:yield-1`;
  await writeSession(childSessionKey, sessionId);
  await writeSession(otherSessionKey, "retry-collision-other-session");

  await register(pausedRunId, childSessionKey, sessionId, { task: "parent task" });
  const pausedEndedAt = Date.now();
  await updateRun(pausedRunId, (draft) => {
    draft.pauseReason = "sessions_yield";
    draft.execution = { ...draft.execution, status: "terminal", endedAt: pausedEndedAt };
  });

  // Seed a settled terminal-error row at the deterministic settle run id (same child session).
  await register(settleRunId, childSessionKey, sessionId, { task: "failed attempt" });
  await updateRun(settleRunId, (draft) => {
    draft.execution = {
      ...draft.execution,
      status: "terminal",
      endedAt: pausedEndedAt + 20,
      outcome: {
        status: "error",
        error: "subagent source lifecycle changed before completion delivery",
      },
    };
    draft.endedReason = "subagent-error";
    draft.cleanupHandled = true;
  });
  const failedGeneration = subagentRuns.get(settleRunId)?.generation ?? 0;

  // Retry adopting the paused run with the same deterministic settle run id succeeds cleanly.
  await expect(
    replaceRun(pausedRunId, settleRunId, {
      allowEndedSource: true,
      preserveRequesterSettleWake: true,
      task: "retry wake",
    }),
  ).resolves.toBe(true);

  const replaced = subagentRuns.get(settleRunId);
  expect(subagentRuns.has(pausedRunId)).toBe(false);
  expect(replaced).toMatchObject({
    runId: settleRunId,
    taskRunId: pausedRunId,
    task: "retry wake",
    execution: { status: "running" },
    cleanupHandled: false,
  });
  expect(replaced?.generation).toBeGreaterThan(failedGeneration);

  // Active (running) collision must still be rejected.
  const secondPausedId = "paused-parent-run-2";
  await register(secondPausedId, childSessionKey, sessionId, { task: "second parent" });
  await updateRun(secondPausedId, (draft) => {
    draft.pauseReason = "sessions_yield";
    draft.execution = { ...draft.execution, status: "terminal", endedAt: pausedEndedAt + 30 };
  });
  await expect(replaceRun(secondPausedId, settleRunId, { allowEndedSource: true })).rejects.toThrow(
    "Replacement subagent id already exists",
  );

  // Terminal ok collision must still be rejected.
  const okCollisionId = "collision-terminal-ok";
  await register(okCollisionId, childSessionKey, sessionId, { task: "completed ok" });
  await updateRun(okCollisionId, (draft) => {
    draft.execution = {
      ...draft.execution,
      status: "terminal",
      endedAt: pausedEndedAt + 40,
      outcome: { status: "ok" },
    };
    draft.cleanupHandled = true;
  });
  await expect(
    replaceRun(secondPausedId, okCollisionId, { allowEndedSource: true }),
  ).rejects.toThrow("Replacement subagent id already exists");

  // Unsettled (cleanupHandled=false) terminal error collision must still be rejected.
  const unsettledErrorId = "collision-unsettled-error";
  await register(unsettledErrorId, childSessionKey, sessionId, { task: "unsettled error" });
  await updateRun(unsettledErrorId, (draft) => {
    draft.execution = {
      ...draft.execution,
      status: "terminal",
      endedAt: pausedEndedAt + 50,
      outcome: { status: "error", error: "transient" },
    };
    draft.endedReason = "subagent-error";
    draft.cleanupHandled = false;
  });
  await expect(
    replaceRun(secondPausedId, unsettledErrorId, { allowEndedSource: true }),
  ).rejects.toThrow("Replacement subagent id already exists");

  // Terminal error belonging to a different child session must still be rejected.
  const foreignErrorId = "collision-foreign-error";
  await register(foreignErrorId, otherSessionKey, "retry-collision-other-session", {
    task: "other session error",
  });
  await updateRun(foreignErrorId, (draft) => {
    draft.execution = {
      ...draft.execution,
      status: "terminal",
      endedAt: pausedEndedAt + 60,
      outcome: { status: "error", error: "other" },
    };
    draft.endedReason = "subagent-error";
    draft.cleanupHandled = true;
  });
  await expect(
    replaceRun(secondPausedId, foreignErrorId, { allowEndedSource: true }),
  ).rejects.toThrow("Replacement subagent id already exists");
});
