import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../packages/gateway-protocol/src/startup-unavailable.js";
import { withinTest } from "../../test/helpers/promise.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../agents/run-termination.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  loadExactSessionEntry,
  loadTranscriptEvents,
  readLatestSessionTranscriptReport,
} from "../config/sessions/session-accessor.js";
import { stageSessionPendingInput } from "../config/sessions/session-accessor.pending-inputs.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  captureSessionQueuedInputsForRestart,
  listSessionPendingInputs,
  readSessionPendingInput,
} from "../config/sessions/session-pending-input-history.js";
import * as pendingInputWithdrawal from "../config/sessions/session-pending-input-withdrawal.js";
import * as storeTargets from "../config/sessions/session-store-target-runtime.js";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { rotateAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { attachSessionControllerInputOperation } from "../sessions/session-controller.mailbox-claim.js";
import {
  bindSessionControllerSource,
  releaseSessionControllerClaim,
} from "../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import { captureWaitingRestartTurns } from "../sessions/session-restart-waiting-turns.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  readAgentDatabaseAdmissionRefusal,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import { withAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
} from "./operator-run-recovery.test-support.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import * as gatewayDispatch from "./server-in-process-dispatch.js";
import { registerRpcSourceForTest } from "./server-methods/rpc-source-fixtures.test-support.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import * as restartSelection from "./session-restart-resume-selection.js";
import {
  persistRunningSessionsForRestart,
  prepareAgentRestartRecovery,
  resumeMarkedSessions,
} from "./session-restart-resume.js";
import * as systemTurnAuthority from "./session-sharing-authorization-async.js";

const MISSING_REQUESTER_REASON =
  "The original requester's sign-in was not saved, so its permissions cannot be checked.";

it("requests original recorded custody only at the actual marked restart admission", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const person = ensureProfileForEmail("restart-source-intent@example.test");
    const target = {
      agentId: "main",
      sessionKey: "agent:main:restart-source-intent",
      sessionId: "restart-source-intent",
    };
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      updatedAt: Date.now(),
      createdActor: { type: "human", source: "profile", id: person.id },
    });
    await persistGatewaySessionLifecycleEvent({
      sessionKey: target.sessionKey,
      event: {
        runId: "restart-source-run",
        sessionId: target.sessionId,
        ts: Date.now(),
        data: { phase: "start", startedAt: Date.now() },
      },
    });
    const claim = claimAgentRunContext("restart-source-live", target, {
      trackOwner: true,
      ownsContext: true,
    });
    await persistRunningSessionsForRestart({ cfg });
    releaseAgentRunContext("restart-source-live", claim);
    expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual({});
    const context = createContext([], () => cfg);
    const admission = vi
      .spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority")
      .mockRejectedValue(new Error("Stop after observing restart admission intent"));
    try {
      await resumeMarkedSessions({
        context,
        signal: new AbortController().signal,
        log: { warn() {} },
      });
      expect(admission).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: target.sessionKey,
          sessionId: target.sessionId,
          preserveRecordedSource: true,
        }),
      );
    } finally {
      admission.mockRestore();
    }
  }));

it.each(["original", "captured before outage", "replacement", "replacement before retry"] as const)(
  "checks the committed restart marker when Stop follows an access outage (%s)",
  (scenario) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const context = createContext([], () => cfg);
      context.resolveGatewayContext = () => context;
      const target = {
        agentId: "main",
        sessionKey: "agent:main:projected-marker",
        sessionId: "projected-marker",
      };
      const runId = "interrupted";
      const marker = { sourcePolicy: { context: "x".repeat(9000) } };
      const running = {
        sessionId: target.sessionId,
        updatedAt: 1,
        lifecycleRunId: runId,
        activeWriterRunId: runId,
      };
      replaceSessionEntrySync(target, running);
      replaceSessionEntrySync(target, { ...running, resumeAfterRestart: marker });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual(marker);
      const controller = new AbortController();
      const capture = () =>
        captureWaitingRestartTurns(
          {
            sessionKeys: [target.sessionKey],
            sessionId: target.sessionId,
            agentId: target.agentId,
            runId,
          },
          context.resolveGatewayContext,
        );
      let prepared: ReturnType<typeof capture> | undefined;
      using authority = vi
        .spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority")
        .mockImplementation(async () => {
          prepared ??= capture();
          throw new GatewayOperatorAccessUnavailableError();
        });
      try {
        await resumeMarkedSessions({ context, signal: controller.signal, log: { warn: vi.fn() } });
        expect(authority).toHaveBeenCalled();
        const entry = loadExactSessionEntry(target)!.entry;
        expect(entry.lifecycleRunId).toBeUndefined();
        expect(entry.lastRunId).toBe(runId);
        expect(entry.resumeAfterRestart).toEqual(marker);
        const replacement = { sourcePolicy: { context: "new" } };
        const replaced = scenario === "replacement" || scenario === "replacement before retry";
        if (replaced) {
          replaceSessionEntrySync(target, { ...entry, resumeAfterRestart: replacement });
        }
        const stop = scenario === "captured before outage" ? prepared! : capture();
        if (scenario === "replacement before retry") {
          expect(stop.turns).toHaveLength(1);
          authority.mockClear();
          await vi.waitFor(() => expect(capture().turns).toHaveLength(0));
          expect(authority).not.toHaveBeenCalled();
          expect(stop.stop()).toBe(false);
        } else {
          expect(stop.stop()).toBe(true);
          await stop.settle();
        }
        expect(loadExactSessionEntry(target)!.entry.resumeAfterRestart).toEqual(
          replaced ? replacement : undefined,
        );
      } finally {
        controller.abort();
      }
    }),
);

it("limits restart discovery to the default store being admitted", ({ signal }) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {}, other: {} } } };
    setRuntimeConfigSnapshot(cfg);
    using inventory = vi.spyOn(storeTargets, "prepareSessionStoreTargetInventoryRead");
    await prepareAgentRestartRecovery({
      context: createContext([], () => cfg),
      signal,
      log: { warn: vi.fn() },
      agentId: "main",
      env: process.env,
      assertCurrent: () => signal.throwIfAborted(),
    });
    expect(inventory.mock.calls.map(([request]) => request.agentIds)).toEqual([["main"]]);
  }));

it("retires refused publication before stopping the same prepared turn on retry", (test) =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const target = { agentId: "main", sessionKey: "agent:main:publication" };
    const sessionId = "publication";
    const runId = "saved-run";
    const finished = { ...target, sessionKey: "agent:main:finished" };
    const completed = {
      sessionId: "finished",
      updatedAt: 100,
      status: "done",
      lastRunId: "completed-run",
    } as const;
    replaceSessionEntrySync(finished, completed);
    replaceSessionEntrySync(finished, {
      ...completed,
      resumeAfterRestart: { sourceRunId: completed.lastRunId },
    });
    const requester = await createOperatorRecoveryFixture({
      stateDir,
      profileId: ensureProfileForEmail("publication@example.test").id,
      context: createContext([], () => cfg),
      config: cfg,
      device: pairedOperator(),
      sessionKey: target.sessionKey,
      sessionId,
    });
    replaceSessionEntrySync(target, {
      ...loadExactSessionEntry(target)!.entry,
      sessionId,
      updatedAt: 110,
      resumeAfterRestart: {
        sourceRunId: runId,
        operatorSource: captureQueuedOperatorRecoverySource(requester.sourceAuthority),
      },
    });
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    const context = createContext([], () => cfg);
    context.resolveGatewayContext = () => context;
    const capture = () =>
      captureWaitingRestartTurns(
        { sessionKeys: [target.sessionKey], agentId: "main", sessionId, runId },
        context.resolveGatewayContext,
      );
    using handoff = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
    for (const refuse of [true, false]) {
      await withAgentDatabaseStartupAdmission(async (admission) => {
        context.agentDatabaseStartup = admission.observation;
        const params = { context, signal: admission.signal, log: { warn: vi.fn() } };
        const refusals = admission.defer({
          env: process.env,
          reason: "Controlled publication",
          inspections: [
            {
              target: { agentId: "main", path: database.path },
              result: Promise.resolve({ incompatible: [], indeterminate: [] }),
            },
          ],
        });
        recordAgentDatabaseAdmissions(refusals, { source: "startup" });
        const owner = admission.adopt();
        let captured: ReturnType<typeof capture> | undefined;
        let completedTurns: number | undefined;
        let stopped = false;
        try {
          admission.activate({
            isCurrent: () => true,
            preparationReady: Promise.resolve(),
            openAgent: async () => {},
            migrateAgent: async ({ assertCurrent }) => ({
              recoverInputs: await prepareAgentRestartRecovery({
                ...params,
                agentId: "main",
                env: process.env,
                assertCurrent,
              }),
            }),
            publishAgent: async () => {
              captured = capture();
              completedTurns = captureWaitingRestartTurns(
                { sessionKeys: [finished.sessionKey], agentId: "main" },
                context.resolveGatewayContext,
              ).turns.length;
              if (refuse) {
                throw new Error("Controlled publication refusal");
              }
              stopped = captured.stop();
            },
          });
          await withinTest(
            Promise.all([admission.pendingPreparation, resumeMarkedSessions(params)]),
            test.signal,
          );
          expect(completedTurns).toBe(0);
          expect(
            captured?.runIds,
            JSON.stringify({ refuse, warnings: params.log.warn.mock.calls }),
          ).toEqual([runId]);
          expect(capture().turns).toHaveLength(0);
          if (refuse) {
            expect(readAgentDatabaseAdmissionRefusal("main")?.reason).toContain(
              "Controlled publication refusal",
            );
          } else {
            expect(stopped).toBe(true);
            await withinTest(captured!.settle(), test.signal);
            expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
          }
          expect(handoff).not.toHaveBeenCalled();
        } finally {
          await owner.stop();
        }
      });
    }
  }));

it.for(["prepared", "managed", "crash", "slow-crash", "failed"] as const)(
  "retains restart work across readable but write-pending preparation (%s)",
  (mode, test) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const crash = mode === "crash" || mode === "slow-crash" || mode === "failed";
      const target = { agentId: "main", sessionKey: "agent:main:prepared" };
      const requester = !crash
        ? await createOperatorRecoveryFixture({
            stateDir,
            profileId: ensureProfileForEmail("prepared-restart@example.test").id,
            context: createContext([], () => cfg),
            config: cfg,
            device: pairedOperator(),
            sessionKey: target.sessionKey,
            sessionId: "prepared",
          })
        : undefined;
      const source = requester
        ? captureQueuedOperatorRecoverySource(requester.sourceAuthority)
        : undefined;
      if (crash) {
        replaceSessionEntrySync(target, { sessionId: "prepared", updatedAt: 110 });
      } else {
        expect(source?.kind).toBe("gateway");
      }
      replaceSessionEntrySync(target, {
        ...loadExactSessionEntry(target)!.entry,
        ...(crash
          ? { lifecycleRunId: "predecessor", startedAt: 110 }
          : {
              resumeAfterRestart: {
                ...(mode === "prepared" ? { sourceRunId: "retained-run" } : {}),
                memoryImport:
                  mode === "managed"
                    ? { kind: "memory", sources: ["memory-md", "dreams"] }
                    : undefined,
                operatorSource: source,
              },
            }),
      });
      if (mode === "managed") {
        for (const message of [
          {
            role: "user",
            content: "Only import decisions.",
            __openclaw: { knowledgeMemorySources: ["memory-md"] },
          },
          { role: "user", content: "Earlier restart notice." },
        ]) {
          await appendTranscriptMessage({ ...target, sessionId: "prepared" }, { message });
        }
      }
      const database = openOpenClawAgentDatabase({ agentId: "main" });
      const open = createDeferredCore();
      const opened = createDeferredCore();
      const waiting = createDeferredCore();
      const accepted = createDeferredCore<{ ok: true }>();
      const enqueued = createDeferredCore();
      const resume = vi
        .spyOn(sessionEvents, "enqueueSessionEventForHost")
        .mockImplementation(() => {
          enqueued.resolve();
          return {
            accepted: accepted.promise,
            id: "prepared-resume",
            settled: Promise.resolve({
              status: "completed",
              executionStarted: true,
              delivered: false,
            }),
            cancel: () => false,
          };
        });
      const discover = vi.spyOn(pendingInputWithdrawal, "listOrphanedSessionPendingInputTargets");
      let startup: Promise<void> | undefined;
      try {
        await withAgentDatabaseStartupAdmission(async (admission) => {
          const context = createContext([], () => cfg);
          context.agentDatabaseStartup = admission.observation;
          context.resolveGatewayContext = () => context;
          if (crash) {
            context.restartResumeWindows = { main: [{ startedAt: 100, endedAt: 200 }] };
          }
          const params = { context, signal: admission.signal, log: { warn: vi.fn() } };
          const wait = admission.observation.waitForAgentPreparation;
          const preparationWait = vi
            .spyOn(admission.observation, "waitForAgentPreparation")
            .mockImplementation((id, options) => {
              if (options?.forWrite !== false) {
                waiting.resolve();
              }
              return wait(id, options);
            });
          const refusals = admission.defer({
            env: process.env,
            reason: "Controlled write preparation",
            inspections: [
              {
                target: { agentId: "main", path: database.path },
                result: Promise.resolve({
                  incompatible: [],
                  indeterminate: [],
                  readReadyAgentPaths: [database.path],
                }),
              },
            ],
          });
          recordAgentDatabaseAdmissions(refusals, { source: "startup" });
          const owner = admission.adopt();
          admission.activate({
            isCurrent: () => true,
            preparationReady: Promise.resolve(),
            captureReadAdmission: ({ assertCurrent }) => assertCurrent,
            publishAgent: async () => {},
            openAgent: async () => {
              opened.resolve();
              await open.promise;
              if (mode === "failed") {
                throw new Error("Controlled preparation failure");
              }
            },
            migrateAgent: async ({ assertCurrent }) => ({
              recoverInputs: await prepareAgentRestartRecovery({
                ...params,
                agentId: "main",
                env: process.env,
                assertCurrent,
              }),
            }),
          });
          try {
            await withinTest(opened.promise, test.signal);
            expect(await readSessionEntryReadOnlyInWorker(target)).toMatchObject(
              crash ? { lifecycleRunId: "predecessor" } : { resumeAfterRestart: {} },
            );
            expect(admission.observation.isAgentInputRecoveryPending("main")).toBe(false);
            expect(
              admission.observation.isAgentInputRecoveryPending("main", "agent:main:main"),
            ).toBe(true);
            if (mode === "prepared") {
              open.resolve();
              await withinTest(
                Promise.resolve(admission.waitForAgentPreparation("main")),
                test.signal,
              );
              expect(admission.observation.isAgentInputRecoveryPending("main")).toBe(true);
            }
            if (mode === "slow-crash") {
              vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            }
            let startupFinished = false;
            startup = resumeMarkedSessions(params).then(() => {
              startupFinished = true;
            });
            await withinTest(Promise.race([waiting.promise, startup]), test.signal);
            expect(resume).not.toHaveBeenCalled();
            if (mode === "slow-crash") {
              await vi.advanceTimersByTimeAsync(GATEWAY_STARTUP_ADMISSION_WAIT_MS + 60_001);
              vi.useRealTimers();
            }
            const recovering = admission.pendingPreparation!;
            let recovered = false;
            void recovering.then(() => {
              recovered = true;
            });
            open.resolve();
            if (!crash) {
              await withinTest(Promise.race([enqueued.promise, recovering]), test.signal);
              expect(
                resume,
                JSON.stringify({
                  warnings: params.log.warn.mock.calls,
                  entry: loadExactSessionEntry(target)?.entry,
                }),
              ).toHaveBeenCalledOnce();
              expect(resume.mock.calls[0]?.[1].sourceRunId).toBe(
                mode === "prepared" ? "retained-run" : undefined,
              );
              expect(recovered).toBe(false);
              if (mode === "prepared") {
                expect(startupFinished).toBe(false);
              } else {
                expect(resume.mock.calls[0]?.[0]).toBe("Only import decisions.");
                expect(resume.mock.calls[0]?.[1].memoryImport).toEqual({
                  kind: "memory",
                  sources: ["memory-md"],
                });
              }
              accepted.resolve({ ok: true });
            }
            await withinTest(Promise.all([startup, recovering]), test.signal);
            if (mode === "managed") {
              await expect
                .poll(() => loadExactSessionEntry(target)?.entry.resumeAfterRestart)
                .toBeUndefined();
            }
            await resumeMarkedSessions(params);
            expect(resume).toHaveBeenCalledTimes(crash ? 0 : 1);
            if (mode === "failed") {
              expect(readAgentDatabaseAdmissionRefusal("main")).toMatchObject({
                code: "agent-database-inspection-failed",
                reason: "Controlled preparation failure",
              });
            } else {
              const warnings = params.log.warn.mock.calls.flat();
              expect(warnings.filter((line) => !line.includes("Skipped restart resume"))).toEqual(
                mode === "prepared"
                  ? []
                  : [
                      "Agent main resume deferred: agent database unavailable (agent-database-inspection-pending)",
                    ],
              );
              if (crash) {
                expect(warnings.filter((line) => line.includes("Skipped restart resume"))).toEqual([
                  expect.stringContaining(MISSING_REQUESTER_REASON),
                ]);
                const report = await readLatestSessionTranscriptReport(
                  { ...target, sessionId: "prepared" },
                  ["run-failed-before-reply"],
                );
                expect(report.ok && report.value?.content).toContain(MISSING_REQUESTER_REASON);
              } else {
                expect(warnings.some((line) => line.includes("Skipped restart resume"))).toBe(
                  false,
                );
              }
              expect(discover).toHaveBeenCalledOnce();
              expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
              expect(loadExactSessionEntry(target)?.entry.lifecycleRunId).toBeUndefined();
            }
          } finally {
            vi.useRealTimers();
            open.resolve();
            accepted.resolve({ ok: true });
            await owner.stop();
            await Promise.allSettled(startup ? [startup] : []);
            preparationWait.mockRestore();
          }
        });
      } finally {
        resume.mockRestore();
        discover.mockRestore();
      }
    }),
);

it.each(["crash", "markers", "failed-preparation", "clean-or-unknown"] as const)(
  "bounds orphan recovery to the predecessor and settles abandoned runs (%s)",
  (mode) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const cfg = { agents: { entries: { main: {}, other: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const sessionTarget = (name: string) => {
        const agentId = name === "marked" ? "other" : "main";
        return { agentId, sessionKey: `agent:${agentId}:${name}` };
      };
      const markedRequester =
        mode === "markers"
          ? await createOperatorRecoveryFixture({
              stateDir,
              profileId: ensureProfileForEmail("marked-restart@example.test").id,
              context: createContext([], () => cfg),
              config: cfg,
              device: pairedOperator(),
              ...sessionTarget("marked"),
              sessionId: "marked",
            })
          : undefined;
      const markedSource = markedRequester
        ? captureQueuedOperatorRecoverySource(markedRequester.sourceAuthority)
        : undefined;
      if (mode === "markers") {
        expect(markedSource?.kind).toBe("gateway");
      }
      const cases: Array<[string, Partial<InternalSessionEntry>, boolean]> = [
        ["crash", {}, mode !== "clean-or-unknown"],
        ["yielded", { endedAt: 120 }, true],
        ["stale", { startedAt: 1, updatedAt: 999 }, false],
        ["missing-start", { startedAt: undefined }, false],
        ["new-incarnation", { startedAt: 200 }, false],
        ["completed", { status: "done" }, false],
        ["stopped", { status: "killed", abortedLastRun: true }, false],
        ["archived", { archivedAt: 2 }, false],
        ["external", { modelSelectionLocked: true }, false],
        ["cron:job", {}, false],
        ["subagent:child", {}, false],
        ["dashboard:spawned", { createdVia: "spawn" }, false],
        [
          "dashboard:independent",
          { createdVia: "spawn", createdIndependently: true },
          mode !== "clean-or-unknown",
        ],
        ["live", {}, false],
        ...(mode === "markers"
          ? [
              ["marked", { resumeAfterRestart: { operatorSource: markedSource } }, true] as [
                string,
                Partial<InternalSessionEntry>,
                boolean,
              ],
            ]
          : []),
      ];
      for (const [name, patch] of cases) {
        const target = sessionTarget(name);
        const { sessionKey } = target;
        const initial = {
          ...(name === "marked" ? markedRequester?.entry : undefined),
          sessionId: name,
          updatedAt: 110,
          createdVia: patch.createdVia,
          createdIndependently: patch.createdIndependently,
        };
        replaceSessionEntrySync(target, initial);
        await persistGatewaySessionLifecycleEvent({
          sessionKey,
          event: {
            runId: name,
            sessionId: name,
            ts: 110,
            data: { phase: "start", startedAt: 110 },
          },
        });
        const entry = loadExactSessionEntry(target)!.entry;
        expect(entry.lifecycleRunId).toBe(name);
        replaceSessionEntrySync(target, { ...entry, ...patch });
        if (name === "marked") {
          expect(entry.lifecycleRevision).toBe(markedRequester?.entry.lifecycleRevision);
          expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual(
            patch.resumeAfterRestart,
          );
        }
      }
      if (mode === "failed-preparation") {
        recordAgentDatabaseAdmissions(
          [
            {
              agentId: "other",
              paths: [],
              code: "agent-database-inspection-failed",
              reason: "Synthetic completed inspection failure",
              repairHint: "Repair the synthetic database",
            },
          ],
          { source: "startup" },
        );
      }
      const claim = claimAgentRunContext(
        "live",
        { agentId: "main", sessionKey: "agent:main:live", sessionId: "live" },
        { trackOwner: true, ownsContext: true },
      );
      const resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
        accepted: Promise.resolve({ ok: true }),
        id: "restart-input",
        settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: false }),
        cancel: () => false,
      });
      const warn = vi.fn();
      try {
        for (let boot = 0; boot < 2; boot++) {
          const context = createContext([], () => cfg);
          context.resolveGatewayContext = () => context;
          if (mode === "failed-preparation") {
            context.agentDatabaseStartup = createAgentDatabaseStartupObservation(
              new Map(),
              new AbortController().signal,
            );
          }
          if (mode !== "clean-or-unknown") {
            context.restartResumeWindows = { main: [{ startedAt: 100, endedAt: 200 }] };
          }
          await resumeMarkedSessions({
            context,
            signal: new AbortController().signal,
            log: { warn },
          });
        }
        expect(
          resume.mock.calls.map(([, options]) => options.sessionKey).toSorted(),
          JSON.stringify({ warnings: warn.mock.calls }),
        ).toEqual(
          cases
            .filter(([name]) => name === "marked")
            .map(([name]) => sessionTarget(name).sessionKey)
            .toSorted(),
        );
        for (const [name, , eligible] of cases) {
          if (!eligible || name === "marked") {
            continue;
          }
          const report = await readLatestSessionTranscriptReport(
            { ...sessionTarget(name), sessionId: name },
            ["run-failed-before-reply"],
          );
          expect(report.ok && report.value?.content, name).toContain(MISSING_REQUESTER_REASON);
        }
        expect(
          loadExactSessionEntry({ agentId: "main", sessionKey: "agent:main:stale" })?.entry,
        ).toMatchObject({
          status: "killed",
          abortedLastRun: true,
          lastRunId: "stale",
        });
        expect(
          loadExactSessionEntry({ agentId: "main", sessionKey: "agent:main:stale" })?.entry
            .lifecycleRunId,
        ).toBeUndefined();
        expect(
          loadExactSessionEntry({ agentId: "main", sessionKey: "agent:main:live" })?.entry,
        ).toHaveProperty("lifecycleRunId", "live");
        const yielded = loadExactSessionEntry(sessionTarget("yielded"))!.entry;
        expect(yielded.status).toBe("killed");
        expect(yielded.lastRunError).toBeUndefined();
        expect(yielded.lifecycleRunId).toBeUndefined();
      } finally {
        resume.mockRestore();
        releaseAgentRunContext("live", claim);
      }
    }),
);

it.for(["archived", "incognito"] as const)("does not mark a %s hidden message wait", (kind) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const target = { agentId: "main", sessionKey: `agent:main:subagent:${kind}` };
    const runId = `parked-${kind}`;
    replaceSessionEntrySync(target, {
      sessionId: runId,
      updatedAt: 1,
      lifecycleRunId: runId,
      activeWriterRunId: runId,
      ...(kind === "archived" ? { archivedAt: 1 } : { incognito: true }),
    });
    subagentRuns.set(
      runId,
      createSubagentRunRecord({
        runId,
        childSessionKey: target.sessionKey,
        childAgentId: target.agentId,
        childSessionIdentity: { sessionId: runId },
        endedAt: 1,
        pauseReason: "sessions_yield",
        waitForMessage: true,
      }),
    );
    try {
      await persistRunningSessionsForRestart({ cfg: {} });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
    } finally {
      subagentRuns.delete(runId);
    }
  }),
);

it.each([false, true])(
  "selects only an unambiguous live execution alongside an older wait (concurrent: %s)",
  (concurrent) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const target = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:replaced-message-wait",
        sessionId: "replaced-message-wait",
      };
      const runId = "current-execution";
      replaceSessionEntrySync(target, {
        sessionId: target.sessionId,
        updatedAt: 1,
        lifecycleRunId: runId,
        activeWriterRunId: runId,
      });
      const oldRunId = "old-message-wait";
      subagentRuns.set(
        oldRunId,
        createSubagentRunRecord({
          runId: oldRunId,
          childSessionKey: target.sessionKey,
          childAgentId: target.agentId,
          childSessionIdentity: { sessionId: target.sessionId },
          endedAt: 1,
          pauseReason: "sessions_yield",
          waitForMessage: true,
        }),
      );
      const claim = claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true });
      const other = concurrent
        ? claimAgentRunContext("another-live-root", target, { trackOwner: true, ownsContext: true })
        : undefined;
      try {
        await persistRunningSessionsForRestart({ cfg: {} });
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual(
          concurrent ? {} : { sourceRunId: runId },
        );
      } finally {
        if (other) {
          releaseAgentRunContext("another-live-root", other);
        }
        releaseAgentRunContext(runId, claim);
        subagentRuns.delete(oldRunId);
      }
    }),
);

it.each([
  "before",
  "during",
  "independent",
  "independent-during",
  "child",
  "staged-child",
  "finished-child",
  "staged-nonchild",
  "retired-child",
  "reset-child",
  "new-arrival",
  "retired",
  "replaced",
  "unrelated-nonwriter",
] as const)("does not resume a reset backend while preserving other work (%s)", (timing) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const staged = timing === "staged-child" || timing === "staged-nonchild";
    const finished = timing === "finished-child";
    const resetChild = timing === "reset-child";
    const child =
      timing === "child" || timing === "retired-child" || timing === "staged-child" || finished;
    const target = {
      agentId: "main",
      sessionKey:
        child || resetChild
          ? "agent:main:subagent:reset-at-shutdown"
          : "agent:main:dashboard:reset-at-shutdown",
      sessionId: "reset-at-shutdown",
    };
    const runId = "reset-backend";
    const otherId = "independent-backend";
    const independent =
      staged || child || timing === "independent" || timing === "independent-during";
    const requester = {
      kind: "channel-owner",
      sender: { channelId: "discord", accountId: "default", senderId: "111" },
    } as const;
    const late = timing === "new-arrival";
    const retired = timing === "retired" || timing === "replaced";
    const writer = independent || retired ? otherId : runId;
    replaceSessionEntrySync(target, {
      lifecycleRevision: "current",
      sessionId: target.sessionId,
      updatedAt: 1,
      lifecycleRunId: staged || finished ? undefined : writer,
      ...(finished ? { lastRunId: writer, status: "done" as const } : {}),
      activeWriterRunId: writer,
    });
    const { operation, release } = await withSessionTurn(target, async (active) => {
      assert(active);
      active.attachBackend({ kind: "embedded", runId, cancel() {} });
      return { operation: active, release: active.retainExecution() };
    });
    const claim = claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true });
    let other =
      independent || retired || timing === "unrelated-nonwriter"
        ? claimAgentRunContext(otherId, target, { trackOwner: true, ownsContext: true })
        : undefined;
    let queued: Awaited<ReturnType<typeof stageSessionPendingInput>> | undefined;
    try {
      if (child || resetChild) {
        subagentRuns.set(
          writer,
          createSubagentRunRecord({
            runId: writer,
            childSessionKey: target.sessionKey,
            childAgentId: target.agentId,
            childSessionIdentity: { sessionId: target.sessionId, lifecycleRevision: "current" },
            requesterOperatorSource: requester,
          }),
        );
      }
      const reset = () => {
        expect(
          operation.abort(
            resetChild
              ? createAgentRunDirectAbortError("reset")
              : Object.assign(createAgentRunRestartAbortError(), { abortCause: "reset" }),
          ),
        ).toBe(true);
      };
      const select = restartSelection.selectLiveRestartResumeSessions;
      using selection = vi.spyOn(restartSelection, "selectLiveRestartResumeSessions");
      if (
        staged ||
        child ||
        timing === "during" ||
        timing === "independent-during" ||
        late ||
        retired
      ) {
        selection.mockImplementationOnce(async (...args) => {
          const selected = await select(...args);
          expect([...selected.values()]).toContainEqual(
            expect.objectContaining({
              ...(!independent && !retired ? { sourceRunId: runId } : {}),
              interruptedOperation: operation,
              needsResume: true,
            }),
          );
          reset();
          if (timing === "retired-child") {
            subagentRuns.retireCompletionAuthority(subagentRuns.get(otherId)!);
          }
          if (late) {
            other = claimAgentRunContext(otherId, target, { trackOwner: true, ownsContext: true });
            replaceSessionEntrySync(target, {
              ...loadExactSessionEntry(target)!.entry,
              lifecycleRunId: otherId,
              activeWriterRunId: otherId,
            });
          }
          if (retired) {
            releaseAgentRunContext(otherId, other);
            other =
              timing === "replaced"
                ? claimAgentRunContext(otherId, target, { trackOwner: true, ownsContext: true })
                : undefined;
            if (timing === "replaced") {
              expect(other).toBeDefined();
            }
          }
          return selected;
        });
      } else {
        reset();
      }
      queued = await stageSessionPendingInput(target, {
        runId: "waiting-message",
        message: {
          role: "user",
          content: "New request",
          timestamp: 2,
          idempotencyKey: "waiting-message:user",
        },
        assertCurrent() {},
      });
      assert(queued);
      await persistRunningSessionsForRestart({ cfg: {} });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual(
        timing === "child" || timing === "staged-child"
          ? { sourceRunId: otherId, operatorSource: requester }
          : independent && !child && !staged
            ? { sourceRunId: otherId }
            : undefined,
      );
      queued.finish("interrupted", "failed");
      await queued.settled?.();
      expect(await readSessionPendingInput(target, queued.inputId)).toMatchObject({
        state: "queued",
      });
    } finally {
      queued?.finish("interrupted", "failed");
      await queued?.settled?.();
      if (child || resetChild) {
        subagentRuns.delete(writer);
      }
      if (other) {
        releaseAgentRunContext(otherId, other);
      }
      releaseAgentRunContext(runId, claim);
      release();
      await operation.ownerSettlement;
    }
  }),
);

it.each([false, true])(
  "recovers an unstarted WebChat turn only from its queue (prior writer: %s)",
  (prior) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const scope = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:before-writer",
        sessionId: "before-writer",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      };
      const runId = "waiting-chat";
      const entry = {
        sessionId: scope.sessionId,
        updatedAt: 100,
        ...(prior
          ? {
              status: "done" as const,
              lastRunId: "previous",
              activeWriterRunId: "previous",
              endedAt: 100,
            }
          : {}),
      };
      replaceSessionEntrySync(scope, entry);
      const recorder = createUserTurnTranscriptRecorder({
        input: { text: "Follow up", timestamp: 200, idempotencyKey: runId + ":user" },
        target: { ...scope, sessionEntry: entry },
      });
      const target = captureSessionTarget({
        ...scope,
        incarnation: scope.sessionId,
        storeScope: scope.storePath,
      });
      const operation = createReplyOperation({ ...scope, target, resetTriggered: false });
      const registration = registerRpcSourceForTest({
        ...scope,
        runId,
        storeScope: scope.storePath,
      });
      const { input, adapter } = registration.entry;
      adapter.kind = "chat-send";
      const source = createQueueTestRun(
        { prompt: "Follow up", userTurnTranscriptRecorder: recorder },
        scope,
      );
      bindSessionControllerSource(input, source);
      attachSessionControllerInputOperation(source, operation);
      const claim = input.claim!;
      try {
        expect(await recorder.stageApproved!({ runId, assertCurrent() {} })).toBe(true);
        await persistRunningSessionsForRestart({ cfg: {} });
        expect(loadExactSessionEntry(scope)?.entry.resumeAfterRestart).toBeUndefined();
        recorder.finishPendingInput?.("interrupted", "failed");
        await recorder.waitForPendingInputSettlement?.();
        expect((await listSessionPendingInputs(scope)).items).toMatchObject([
          { runId, state: "queued" },
        ]);
      } finally {
        recorder.finishPendingInput?.("cancelled", "failed");
        await recorder.waitForPendingInputSettlement?.();
        operation.complete();
        releaseSessionControllerClaim(claim);
        await claim.settlement.promise;
        registration.cleanup();
      }
    }),
);

it("clears a staged turn's restart marker without replacing the previous result", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:staged-reset",
      sessionId: "staged-reset",
    };
    const runId = "staged-turn";
    const previous = { status: "done", lastRunId: "previous", endedAt: 100 } as const;
    replaceSessionEntrySync(target, {
      ...previous,
      sessionId: target.sessionId,
      updatedAt: 100,
      activeWriterRunId: runId,
    });
    const { operation, release } = await withSessionTurn(target, async (active) => {
      assert(active);
      active.attachBackend({ kind: "embedded", runId, cancel() {} });
      return { operation: active, release: active.retainExecution() };
    });
    const claim = claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true });
    try {
      await persistRunningSessionsForRestart({ cfg: {} });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart?.sourceRunId).toBe(runId);
      expect(
        operation.abort(Object.assign(createAgentRunRestartAbortError(), { abortCause: "reset" })),
      ).toBe(true);
      await persistGatewaySessionLifecycleEvent({
        sessionKey: target.sessionKey,
        event: {
          runId,
          sessionId: target.sessionId,
          ts: 200,
          data: { phase: "end", aborted: true, stopReason: "aborted", executionStarted: false },
        },
      });
      const entry = loadExactSessionEntry(target)?.entry;
      expect(entry).toMatchObject(previous);
      expect(entry?.resumeAfterRestart).toBeUndefined();
    } finally {
      releaseAgentRunContext(runId, claim);
      release();
      await operation.ownerSettlement;
    }
  }));

it.each(["restart", "user", "completed"] as const)(
  "selects retained %s work at the restart marker snapshot",
  (ending) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const target = {
        agentId: "main",
        sessionKey: `agent:main:before-markers-${ending}`,
        sessionId: `before-markers-${ending}`,
      };
      replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: 1 });
      const { operation, release } = await withSessionTurn(target, async (active) => {
        assert(active);
        if (ending === "completed") {
          active.freezeAbort();
        }
        return { operation: active, release: active.retainExecution() };
      });
      try {
        if (ending !== "completed") {
          expect(ending === "restart" ? operation.abortForRestart() : operation.abortByUser()).toBe(
            true,
          );
        }
        await persistRunningSessionsForRestart({ cfg: {} });
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual(
          ending === "restart"
            ? { operatorSource: { kind: "unavailable", reason: "no-source" } }
            : undefined,
        );
      } finally {
        release();
        await operation.ownerSettlement;
      }
    }),
);

it("keeps completed reply roots unmarked while accepted inputs remain durable", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionKey: "agent:main:completed-before-restart",
      sessionId: "completed-before-restart",
    };
    replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: 1 });
    const runId = "completed-worker-reply";
    const { operation, releaseExecution } = await withSessionTurn(target, async (active) => {
      assert(active, "Expected a real reply operation");
      active.attachBackend({ kind: "embedded", runId, cancel() {} });
      active.freezeAbort();
      return { operation: active, releaseExecution: active.retainExecution() };
    });
    const runClaim = claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true });
    let queued: Awaited<ReturnType<typeof stageSessionPendingInput>> | undefined;
    try {
      await persistRunningSessionsForRestart({ cfg: {} });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();

      queued = await stageSessionPendingInput(target, {
        runId: "queued-behind-completed-reply",
        message: {
          role: "user",
          content: "Continue after the completed reply",
          timestamp: 2,
          idempotencyKey: "queued-behind-completed-reply:user",
        },
        assertCurrent() {},
      });
      assert(queued, "Queued fixture input was not admitted");
      await persistRunningSessionsForRestart({ cfg: {} });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
      const captured = await captureSessionQueuedInputsForRestart(target, [target]);
      expect(captured.queuedInputIds).toEqual([queued.inputId]);
    } finally {
      queued?.finish("interrupted", "failed");
      await queued?.settled?.();
      releaseExecution();
      await operation.ownerSettlement;
      releaseAgentRunContext(runId, runClaim);
    }
  }));

it("marks ordinary conversations without inheriting cron or external execution ownership", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const cases: Array<{
      sessionKey: string;
      resumable?: true;
      automation?: true;
      entry?: Partial<SessionEntry>;
    }> = [
      { sessionKey: "agent:other:main", resumable: true },
      { sessionKey: "agent:other:main:thread:123.456", resumable: true },
      { sessionKey: "agent:main:cron:scheduled:run:occurrence" },
      { sessionKey: "agent:main:dashboard-automation", automation: true },
      { sessionKey: "agent:main:acp:external" },
      {
        sessionKey: "agent:main:external-acp-binding",
        entry: {
          acp: {
            backend: "fixture",
            agent: "main",
            runtimeSessionName: "external-runtime",
            mode: "persistent",
            state: "running",
            lastActivityAt: 1,
          },
        },
      },
      { sessionKey: "agent:main:external-harness", entry: { modelSelectionLocked: true } },
    ];
    const claims: Array<[string, string | undefined]> = [];
    try {
      for (const { sessionKey, entry, resumable, automation } of cases) {
        const agentId = resumable ? "other" : "main";
        replaceSessionEntrySync(
          { agentId, sessionKey },
          { sessionId: sessionKey, updatedAt: 1, ...entry },
        );
        if (resumable) {
          subagentRuns.set(
            sessionKey,
            createSubagentRunRecord({
              runId: sessionKey,
              childSessionKey: sessionKey,
              childAgentId: agentId,
              requesterSessionKey: "agent:main:cron:scheduled:run:occurrence",
              endedAt: sessionKey.endsWith(":main") ? 1 : undefined,
            }),
          );
        }
        const runId = `live:${sessionKey}`;
        claims.push([
          runId,
          claimAgentRunContext(
            runId,
            {
              agentId,
              sessionKey,
              sessionId: sessionKey,
              ...(automation
                ? { cronRunsByJobId: new Map([["scheduled-job", { nextCheckEnabled: false }]]) }
                : {}),
            },
            { trackOwner: true, ownsContext: true },
          ),
        ]);
      }
      await persistRunningSessionsForRestart({ cfg: {} });
      for (const { sessionKey, resumable } of cases) {
        const entry = loadExactSessionEntry({
          agentId: resumable ? "other" : "main",
          sessionKey,
        })?.entry;
        expect(entry).toBeDefined();
        expect(entry?.resumeAfterRestart, sessionKey).toEqual(resumable ? {} : undefined);
      }
    } finally {
      for (const [runId, claim] of claims) {
        releaseAgentRunContext(runId, claim);
      }
      for (const { sessionKey, resumable } of cases) {
        if (resumable) {
          subagentRuns.delete(sessionKey);
        }
      }
    }
  }));

it("records a visible refusal for consumed and queued inputs when their owner cannot resume", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    const cfg: OpenClawConfig = {
      gateway: {
        roles: {
          default: "writer",
          definitions: {
            writer: { scopes: ["operator.write"], agents: "*", sessions: { others: "none" } },
            reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const profile = ensureProfileForEmail("queued-before-revocation@example.test");
    const target = {
      agentId: "main",
      sessionKey: "agent:main:revoked-queued-owner",
      sessionId: "revoked-queued-owner",
    };
    const requester = await createOperatorRecoveryFixture({
      stateDir,
      profileId: profile.id,
      context: createContext([], () => cfg),
      config: cfg,
      device: pairedOperator(),
      scopes: ["operator.write"],
      ...target,
    });
    expect(captureQueuedOperatorRecoverySource(requester.sourceAuthority)?.kind).toBe("gateway");
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      updatedAt: 1,
      createdActor: { type: "human", source: "profile", id: profile.id },
    });
    const receipt = await stageSessionPendingInput(target, {
      runId: "queued-before-revocation",
      message: {
        role: "user",
        content: "Accepted before restart",
        timestamp: 1,
        idempotencyKey: "queued-before-revocation:user",
        __openclaw: { senderIdentity: { type: "profile", id: profile.id } },
      },
      assertCurrent() {},
    });
    assert(receipt, "Queued fixture input was not admitted");
    const consumed = await stageSessionPendingInput(target, {
      runId: "consumed-before-revocation",
      message: { ...receipt.message, idempotencyKey: "consumed-before-revocation:user" },
      assertCurrent() {},
    });
    assert(consumed, "Consumed fixture input was not admitted");
    const claim = claimAgentRunContext("revoked-owner-work", target, {
      trackOwner: true,
      ownsContext: true,
    });
    try {
      const admittedRequester = await requester.restore();
      try {
        await withSessionTurn(target, async (active) => {
          assert(active, "Expected the accepted requester's turn");
          await active.bindToolAuthoritySnapshotAsync({
            personalToolOwner: { operatorAuthority: admittedRequester.authority },
            fingerprint: () => "queued-restart-policy",
            fingerprintAsync: async () => "queued-restart-policy",
            project: () => "queued-restart-policy",
            projectAsync: async () => "queued-restart-policy",
          });
          await persistRunningSessionsForRestart({ cfg });
        });
      } finally {
        admittedRequester.release();
      }
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart?.operatorSource?.kind).toBe(
        "gateway",
      );
      await consumed.runAsync!(() =>
        appendTranscriptMessage(target, { message: consumed.message }),
      );
      receipt.finish("interrupted", "failed");
      await receipt.settled?.();
      rotateAgentEventLifecycleGeneration();
      setUserProfileRole(profile.id, "reader");
      const warn = vi.fn();
      await resumeMarkedSessions({
        context: createContext([], () => cfg),
        signal: new AbortController().signal,
        log: { warn },
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Skipped restart resume"));
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
      expect(await readSessionPendingInput(target, receipt.inputId)).toMatchObject({
        state: "cancelled",
        endCause: "restart-unrecoverable",
        message: { content: "Accepted before restart" },
      });
      expect(await readSessionPendingInput(target, consumed.inputId)).toBeUndefined();
      expect(await loadTranscriptEvents(target)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "custom_message",
            customType: "run-failed-before-reply",
            display: true,
            content: expect.stringContaining("resume this run after the Gateway restarted"),
          }),
        ]),
      );
    } finally {
      receipt?.finish("interrupted", "failed");
      await receipt?.settled?.();
      consumed.finish("interrupted", "failed");
      await consumed.settled?.();
      releaseAgentRunContext("revoked-owner-work", claim);
    }
  }));

it("fails a captured browser-copilot send instead of running without its live binding", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const profile = ensureGatewayOwnerProfile("Browser owner");
    const target = {
      agentId: "main",
      sessionKey: "agent:main:bound-browser-queue",
      sessionId: "bound-browser-queue",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      updatedAt: 1,
      createdActor: { type: "human", source: "profile", id: profile.id },
    });
    const receipt = await stageSessionPendingInput(target, {
      runId: "bound-browser-send",
      message: {
        role: "user",
        content: "Inspect the selected tab",
        timestamp: 1,
        idempotencyKey: "bound-browser-send:user",
        __openclaw: {
          senderIdentity: { type: "profile", id: profile.id },
          transport: {
            clients: [{ id: GATEWAY_CLIENT_IDS.BROWSER_COPILOT, mode: GATEWAY_CLIENT_MODES.UI }],
          },
        },
      },
      assertCurrent() {},
    });
    assert(receipt, "Queued fixture input was not admitted");
    const send = vi.spyOn(gatewayDispatch, "dispatchGatewayRequestInProcess").mockResolvedValue({});
    const context = createContext();
    try {
      const captured = await captureSessionQueuedInputsForRestart(target, [target]);
      captured.preserve();
      receipt.finish("interrupted", "failed");
      await receipt.settled?.();
      await continueSessionQueuedInputs(context, target, {
        signal: new AbortController().signal,
        assertCurrent() {},
      });
      expect(send.mock.calls.length).toBe(0);
      expect(await readSessionPendingInput(target, receipt.inputId)).toMatchObject({
        state: "cancelled",
        endCause: "restart-unrecoverable",
        message: { content: "Inspect the selected tab" },
      });
      expect(context.logGateway.warn).toHaveBeenCalledWith(
        expect.stringContaining("Browser-bound queued input requires a fresh browser send"),
      );
    } finally {
      send.mockRestore();
      receipt.finish("cancelled", "failed");
      await receipt.settled?.();
    }
  }));

it("refuses recent source-less legacy cycles once and settles crash inputs", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const target = { agentId: "main", sessionKey: "agent:main:crashed", sessionId: "crashed" };
    replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: 1 });
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    for (const [name, hoursAgo, status, abortedLastRun, tombstone] of [
      ["legacy", 1, "interrupted", true, undefined],
      ["stale", 7, "interrupted", true, undefined],
      ["done", 1, "done", true, undefined],
      ["completed-marker", 1, "done", false, undefined],
      ["killed", 1, "killed", true, undefined],
      ["future", -1, "interrupted", true, undefined],
      ["settled", 1, "interrupted", false, undefined],
      ["retired", 1, "interrupted", true, { reason: "stopped" }],
    ] as const) {
      const entry = {
        sessionId: name,
        updatedAt: Math.floor(performance.timeOrigin) - hoursAgo * 60 * 60 * 1000,
        status,
        abortedLastRun,
        ...(name === "completed-marker"
          ? { lastRunId: "completed-run", resumeAfterRestart: { sourceRunId: "completed-run" } }
          : { mainRestartRecovery: { cycleId: name, revision: 1, chargedAttempts: 0, tombstone } }),
      };
      database.db
        .prepare(
          "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, entry_valid) VALUES (?, ?, ?, ?, 1)",
        )
        .run(`agent:main:${name}`, name, JSON.stringify(entry), entry.updatedAt);
    }
    const resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
      accepted: Promise.resolve({ ok: true }),
      id: "upgrade-resume",
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: false }),
      cancel: () => false,
    });
    const discover = vi.spyOn(pendingInputWithdrawal, "listOrphanedSessionPendingInputTargets");
    const receipts = [];
    for (const runId of ["crashed", "live"]) {
      const receipt = await stageSessionPendingInput(target, {
        runId,
        assertCurrent() {},
        message: { role: "user", content: runId, timestamp: 1, idempotencyKey: `${runId}:user` },
      });
      assert(receipt, "Expected accepted input");
      receipts.push(receipt);
    }
    const [crashed, live] = receipts;
    const dispatch = vi.spyOn(gatewayDispatch, "dispatchGatewayRequestInProcess");
    try {
      crashed!.finish("interrupted", "failed");
      await crashed!.settled?.();
      database.db
        .prepare(
          "UPDATE session_pending_inputs SET state = 'queued', lifecycle_generation = 'previous-process' WHERE input_id = ?",
        )
        .run(crashed!.inputId);
      const warn = vi.fn();
      for (let boot = 0; boot < 2; boot++) {
        await resumeMarkedSessions({
          context: createContext(),
          signal: new AbortController().signal,
          log: { warn },
        });
        expect(discover).toHaveBeenCalledTimes(boot + 1);
        expect((await listSessionPendingInputs(target)).items).toMatchObject([
          {
            runId: "crashed",
            state: "cancelled",
            endCause: "restart-unrecoverable",
            message: { content: "crashed" },
          },
          { runId: "live", state: "queued" },
        ]);
      }
      expect(resume).not.toHaveBeenCalled();
      const report = await readLatestSessionTranscriptReport(
        { agentId: "main", sessionKey: "agent:main:legacy", sessionId: "legacy" },
        ["run-failed-before-reply"],
      );
      expect(report.ok && report.value?.content).toContain(MISSING_REQUESTER_REASON);
      for (const name of [
        "legacy",
        "stale",
        "done",
        "completed-marker",
        "killed",
        "future",
        "settled",
      ]) {
        const persisted = database.db
          .prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?")
          .get(`agent:main:${name}`);
        const entry = JSON.parse(String(persisted?.entry_json));
        expect(entry).not.toHaveProperty("mainRestartRecovery");
        expect(entry).not.toHaveProperty("resumeAfterRestart");
      }
      expect(dispatch).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("Skipped restart resume for agent:main:legacy"),
      );
    } finally {
      resume.mockRestore();
      discover.mockRestore();
      dispatch.mockRestore();
      live!.finish("cancelled", "failed");
      await live!.settled?.();
    }
  }));

it.for([
  { live: "run", written: "token-a", startup: "token-a", resumes: true },
  { live: "turn", written: "token-a", startup: "token-a", resumes: true },
  { live: "run", written: "token-a", startup: "token-b", resumes: false },
  { live: "turn", written: "token-a", startup: "token-b", resumes: false },
  { live: "run", written: undefined, startup: "token-b", resumes: false },
  { live: "run", written: "token-a", startup: undefined, resumes: false },
  { live: "run", written: undefined, startup: undefined, resumes: true },
  { live: "turn", written: undefined, startup: undefined, resumes: true },
] as const)(
  "resumes a $live interrupted under scope $written only at startup scope $startup",
  ({ live, written, startup, resumes }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(cfg);
      const name = `scoped-${live}-${written ?? "none"}-${startup ?? "none"}`;
      const target = { agentId: "main", sessionKey: `agent:main:${name}`, sessionId: name };
      replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: Date.now() });
      const setScope = (scope: string | undefined) =>
        vi.stubEnv("OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE", scope);
      const runId = `${name}-run`;
      const claim =
        live === "run"
          ? claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true })
          : undefined;
      const turn =
        live === "turn"
          ? await withSessionTurn(target, async (active) => {
              assert(active, "Expected a real session turn");
              return { operation: active, release: active.retainExecution() };
            })
          : undefined;
      const queued = await stageSessionPendingInput(target, {
        runId: `${name}-queued`,
        message: {
          role: "user",
          content: "Sent while the turn was running",
          timestamp: Date.now(),
          idempotencyKey: `${name}-queued:user`,
        },
        assertCurrent() {},
      });
      assert(queued, "Queued fixture input was not admitted");
      const admission = vi
        .spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority")
        .mockRejectedValue(new Error("Stop after observing restart admission"));
      const resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
      const dispatch = vi
        .spyOn(gatewayDispatch, "dispatchGatewayRequestInProcess")
        .mockResolvedValue({});
      try {
        setScope(written);
        await persistRunningSessionsForRestart({ cfg });
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual({
          ...(written ? { scope: written } : {}),
          ...(live === "turn"
            ? { operatorSource: { kind: "unavailable", reason: "no-source" } }
            : {}),
        });
        if (claim !== undefined) {
          releaseAgentRunContext(runId, claim);
        }
        turn?.release();
        await turn?.operation.ownerSettlement;
        queued.finish("interrupted", "failed");
        await queued.settled?.();
        openOpenClawAgentDatabase({ agentId: "main" })
          .db.prepare(
            "UPDATE session_pending_inputs SET state = 'queued', lifecycle_generation = 'previous-process' WHERE input_id = ?",
          )
          .run(queued.inputId);

        setScope(startup);
        const context = createContext([], () => cfg);
        await resumeMarkedSessions({
          context,
          signal: new AbortController().signal,
          log: { warn: vi.fn() },
        });
        expect(admission.mock.calls.length > 0).toBe(resumes);
        expect(resume).not.toHaveBeenCalled();
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
        expect(dispatch).not.toHaveBeenCalled();
        expect(
          vi
            .mocked(context.logGateway.warn)
            .mock.calls.some(([line]) => line.includes("was not sent after restart")),
        ).toBe(resumes);
        expect(await readSessionPendingInput(target, queued.inputId)).toMatchObject({
          state: "cancelled",
          endCause: "restart-unrecoverable",
          message: { content: "Sent while the turn was running" },
        });
      } finally {
        vi.unstubAllEnvs();
        admission.mockRestore();
        resume.mockRestore();
        dispatch.mockRestore();
        queued.finish("interrupted", "failed");
        await queued.settled?.();
      }
    }),
);
