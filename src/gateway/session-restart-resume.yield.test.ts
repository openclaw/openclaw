import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import {
  addSession,
  createProcessSession,
  setExitWakeRecorder,
} from "../agents/bash-process-registry.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  settleRestartInterruptedSubagentRun,
  settleUnreachableYieldedSubagentRun,
} from "../agents/subagents/registry/subagent-registry-sweep-settle.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as entries from "../config/sessions/session-accessor.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { readSessionSubmittedInput } from "../config/sessions/session-pending-input-source.js";
import * as restartRecovery from "../config/sessions/session-restart-recovery.js";
import { resolvePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { captureWaitingRestartTurns } from "../sessions/session-restart-waiting-turns.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { ensureSessionPendingInputsSchema } from "../state/openclaw-agent-pending-inputs-schema.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import * as queuedInputs from "./queued-chat-inputs.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";
import {
  pendingYieldWake,
  persistYieldedRun,
  spyOnResumeSources,
} from "./session-restart-resume.lifecycle.test-support.js";

it.for([
  "message",
  "retired-message",
  "nested-message",
  "nested-retired-message",
  "nested-lost",
  "lost",
  "stale-requester",
  "current-completed",
  "retired-completed",
  "stopped",
  "interrupted",
] as const)("recovers a parked dashboard root from its recorded wake source (%s)", (source) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      commands: { ownerAllowFrom: ["discord:111"] },
    };
    setRuntimeConfigSnapshot(cfg);
    const principal = expectDefined(
      decideChannelOwnerPrincipal(cfg, {
        channelId: "discord",
        accountId: "default",
        senderId: "111",
      }),
      "configured requester",
    );
    const requesterSource = expectDefined(
      captureQueuedOperatorRecoverySource(
        captureChannelOperatorRunAuthority({ ...principal, getRuntimeConfig: () => cfg }),
      ),
      "captured requester",
    );
    const target = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:parked-root",
      sessionId: "parked-root",
    };
    const runId =
      source === "message"
        ? `announce:requester-settle:main:${target.sessionKey}:parked-child-run`
        : "parked-root-run";
    const lifecycleRevision = "parked-root-revision";
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      lifecycleRevision,
      activeWriterRunId: runId,
      updatedAt: 100,
    });
    if (source === "message") {
      await appendTranscriptMessage(target, {
        message: {
          role: "user",
          content: "Captured child result",
          timestamp: 90,
          idempotencyKey: `${runId}:user`,
          provenance: { kind: "inter_session", sourceTool: "subagent_settle" },
        },
      });
    }
    await persistYieldedRun(target, runId);
    replaceSessionEntrySync(target, {
      ...loadExactSessionEntry(target)!.entry,
      resumeAfterRestart: { sourceRunId: runId, operatorSource: requesterSource },
    });
    const childRunId = "parked-child-run";
    const childSessionKey = "agent:main:dashboard:parked-child";
    const childSessionId = "parked-child";
    const childRevision = "parked-child-revision";
    const recovery = [
      "retired-completed",
      "retired-message",
      "nested-retired-message",
      "stopped",
      "lost",
    ].includes(source);
    const completed = source === "current-completed" || source === "retired-completed";
    const child = createSubagentRunRecord({
      runId: childRunId,
      childSessionKey,
      childAgentId: "main",
      childSessionIdentity: { sessionId: childSessionId, lifecycleRevision: childRevision },
      requesterSessionKey: target.sessionKey,
      requesterAgentId: target.agentId,
      requesterOperatorSource: requesterSource,
      completionRequesterSessionId: target.sessionId,
      completionRequesterLifecycleRevision: lifecycleRevision,
      expectsCompletionMessage: true,
      endedAt: source === "interrupted" ? undefined : 110,
      outcome: completed ? { status: "ok" } : undefined,
      endedReason:
        source === "stopped" ? "subagent-killed" : completed ? "subagent-complete" : undefined,
      pauseReason:
        completed || source === "stopped" || source === "interrupted"
          ? undefined
          : "sessions_yield",
      waitForMessage: ["message", "retired-message", "stale-requester"].includes(source)
        ? true
        : undefined,
      requesterSettleWake: pendingYieldWake(
        source === "stale-requester" ? "older-root-run" : runId,
        childRunId,
      ),
    });
    subagentRuns.set(childRunId, child);
    if (source === "retired-completed" || source === "retired-message") {
      subagentRuns.retireCompletionAuthority(child);
    }
    const grandchildRunId = "parked-grandchild-run";
    if (source === "nested-message" || source === "nested-retired-message") {
      subagentRuns.set(
        grandchildRunId,
        createSubagentRunRecord({
          runId: grandchildRunId,
          childSessionKey: "agent:main:dashboard:parked-grandchild",
          childAgentId: "main",
          requesterSessionKey: childSessionKey,
          requesterAgentId: "main",
          requesterOperatorSource: requesterSource,
          completionRequesterSessionId: childSessionId,
          completionRequesterLifecycleRevision: childRevision,
          expectsCompletionMessage: true,
          endedAt: 105,
          pauseReason: "sessions_yield",
          waitForMessage: true,
          requesterSettleWake: pendingYieldWake(childRunId, grandchildRunId),
        }),
      );
      if (source === "nested-retired-message") {
        subagentRuns.retireCompletionAuthority(subagentRuns.get(grandchildRunId)!);
      }
    }
    const { resume, resumedSources } = spyOnResumeSources("restart-input");
    try {
      await persistRunningSessionsForRestart({ cfg });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual({
        sourceRunId: runId,
        operatorSource: requesterSource,
      });
      if (source === "lost") {
        subagentRuns.delete(childRunId);
      }
      for (let boot = 0; boot < 2; boot++) {
        const warn = vi.fn();
        await resumeMarkedSessions({
          context: createContext([], () => cfg),
          signal: new AbortController().signal,
          log: { warn },
        });
        const parked = warn.mock.calls.filter(([message]) => message.includes("(yield-waiting)"));
        expect(parked).toEqual(
          [
            "message",
            "nested-message",
            "nested-lost",
            "stale-requester",
            "current-completed",
            "interrupted",
          ].includes(source)
            ? [[expect.stringContaining(target.sessionKey)]]
            : [],
        );
        const restored = (await readSessionEntryReadOnlyInWorker(target))!;
        expect(restored.resumeAfterRestart).toBeUndefined();
        expect(restored.activeWriterRunId).toBe(runId);
        if (recovery) {
          expect(restored.lifecycleRunId).toBeUndefined();
          expect(restored.status).toBe("killed");
        } else {
          expect(restored.lifecycleRunId).toBe(runId);
          expect(restored.status).toBeUndefined();
          expect(restored.endedAt).toBe(120);
        }
        expect(restored.lastRunError).toBeUndefined();
      }
      if (source === "interrupted") {
        const complete = vi.fn(async () => {});
        await expect(
          settleRestartInterruptedSubagentRun({
            runId: childRunId,
            entry: subagentRuns.get(childRunId)!,
            complete,
            processStartedAt: Number.POSITIVE_INFINITY,
          }),
        ).resolves.toBe(true);
        expect(complete).toHaveBeenCalledOnce();
      }
      expect(resume).toHaveBeenCalledTimes(recovery ? 1 : 0);
      expect(resumedSources).toEqual(recovery ? [requesterSource] : []);
      if (recovery) {
        expect(resume.mock.calls[0]?.[1]).toMatchObject({
          sessionKey: target.sessionKey,
          source: "restart",
        });
      }
    } finally {
      resume.mockRestore();
      subagentRuns.delete(childRunId);
      subagentRuns.delete(grandchildRunId);
    }
  }),
);

const rootWakeCases = [
  "pending-lost-exec",
  "owed-exec",
  "clear at commit",
  "named at commit then clear",
  "writer changed at commit",
  "clear after parking",
] as const;

it.for(rootWakeCases)(
  "settles a yielded root when a background exec wake survives restart (%s)",
  (wakeKind, test) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {} } },
        commands: { ownerAllowFrom: ["telegram:111"] },
      };
      setRuntimeConfigSnapshot(cfg);
      const target = {
        agentId: "main",
        sessionKey: "agent:main:telegram:group:-1001:topic:42",
        sessionId: "exec-yield-root",
      };
      const runId = "exec-yield-run";
      replaceSessionEntrySync(target, {
        sessionId: target.sessionId,
        lifecycleRevision: "exec-yield-rev",
        activeWriterRunId: runId,
        updatedAt: 100,
      });
      await persistYieldedRun(target, runId);
      if (wakeKind === "pending-lost-exec") {
        setExitWakeRecorder({
          backgrounded: () => {},
          exited: () => {},
          hasPendingWake: (chat) =>
            chat.agentId === target.agentId && chat.sessionKey === target.sessionKey,
        });
      } else {
        const database = openOpenClawAgentDatabase({ agentId: target.agentId });
        ensureSessionPendingInputsSchema(database.db);
        database.db
          .prepare(`INSERT INTO session_pending_inputs (
            input_id, session_key, session_id, idempotency_key, run_id, request_hash,
            message_json, lifecycle_generation, state, accepted_at, consumed_event_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL)`)
          .run(
            "owed-exec-input",
            target.sessionKey,
            target.sessionId,
            "exec:owed-after-yield",
            "exec:owed-after-yield",
            "owed:exec:owed-after-yield",
            JSON.stringify({
              role: "user",
              content: "Exec failed (owed): stopped on shutdown",
              timestamp: 130,
              idempotencyKey: "exec:owed-after-yield",
              provenance: { kind: "internal_system", sourceTool: "exec" },
              kind: "exec",
            }),
            "previous-process",
            130,
          );
      }
      const logs = createDiagnosticLogRecordCapture();
      setLoggerOverride({ level: "info", consoleLevel: "silent" });
      using replay = vi.spyOn(queuedInputs, "continueSessionQueuedInputs");
      const resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
      const warn = vi.fn();
      const completedKey = "agent:main:completed-before-startup";
      const legacyKey = "agent:main:ineligible-legacy-recovery";
      const broaden = wakeKind === "named at commit then clear";
      const clearing =
        broaden ||
        wakeKind === "clear at commit" ||
        wakeKind === "writer changed at commit" ||
        wakeKind === "clear after parking";
      if (wakeKind !== "pending-lost-exec") {
        const completed = { agentId: "main", sessionKey: completedKey };
        replaceSessionEntrySync(completed, {
          sessionId: "completed-before-startup",
          updatedAt: 125,
          status: "done",
          lastRunId: "completed-run",
        });
        replaceSessionEntrySync(completed, {
          ...loadExactSessionEntry(completed)!.entry,
          resumeAfterRestart: { sourceRunId: "completed-run" },
        });
        const legacy = { agentId: "main", sessionKey: legacyKey };
        replaceSessionEntrySync(legacy, {
          sessionId: "ineligible-legacy-recovery",
          updatedAt: 125,
          status: "interrupted",
          abortedLastRun: true,
        });
        replaceSessionEntrySync(legacy, {
          ...loadExactSessionEntry(legacy)!.entry,
          mainRestartRecovery: { cycleId: "old-cycle" },
        });
        replaceSessionEntrySync(target, {
          ...loadExactSessionEntry(target)!.entry,
          resumeAfterRestart: { sourceRunId: runId },
        });
      }
      const context = createContext([], () => cfg);
      context.resolveGatewayContext = () => context;
      const write = entries.applySessionEntryReplacements;
      using writes = vi.spyOn(entries, "applySessionEntryReplacements");
      let stopping: Promise<void> | undefined;
      const clear = (named = false) => {
        const entry = loadExactSessionEntry(target)!.entry;
        expect(entry.resumeAfterRestart).toBeUndefined();
        const stop = captureWaitingRestartTurns(
          {
            sessionKeys: [target.sessionKey],
            sessionId: target.sessionId,
            runId: named ? runId : undefined,
          },
          context.resolveGatewayContext,
        );
        if (wakeKind === "writer changed at commit") {
          replaceSessionEntrySync(target, { ...entry, activeWriterRunId: "new-writer" });
        }
        expect(named ? stop.stop("preserve", runId) : stop.stop("clear")).toBe(true);
        const previous = stopping;
        stopping = Promise.all([previous, stop.settle()]).then(() => undefined);
      };
      const acknowledge = restartRecovery.acknowledgeRestartResumeMarker;
      using marker = broaden
        ? vi.spyOn(restartRecovery, "acknowledgeRestartResumeMarker")
        : undefined;
      marker?.mockImplementation(async (...args) => {
        const committed = await acknowledge(...args);
        if (args[0].sessionKey === target.sessionKey) {
          expect(committed).toBe(true);
          expect(loadExactSessionEntry(target)!.entry.namedRestartStopRunId).toBe(runId);
          clear();
        }
        return committed;
      });
      if (wakeKind === "clear after parking") {
        warn.mockImplementation((message: string) => {
          if (message.includes("(yield-waiting)") && message.includes(target.sessionKey)) {
            clear();
          }
        });
      } else if (clearing) {
        writes.mockImplementation(async (params) => {
          const result = await write(params);
          if (!stopping && params.sessionKeys?.includes(target.sessionKey)) {
            clear(broaden);
          }
          return result;
        });
      }
      const recovery = resumeMarkedSessions({
        context,
        signal: test.signal,
        log: { warn },
      });
      try {
        await withinTest(recovery, test.signal);
        if (clearing) {
          expect(stopping).toBeDefined();
          await stopping;
          expect(replay).toHaveBeenCalledOnce();
          const restored = await readSessionEntryReadOnlyInWorker(target);
          if (marker) {
            expect(
              marker.mock.calls.filter(([scope]) => scope.sessionKey === target.sessionKey),
            ).toHaveLength(1);
            expect(restored?.namedRestartStopRunId).toBeUndefined();
          }
          if (wakeKind === "writer changed at commit") {
            expect(restored?.activeWriterRunId).toBe("new-writer");
            expect(replay.mock.calls[0]?.[2]?.endCause).not.toBe("user-stop");
          } else {
            if (wakeKind === "clear after parking") {
              expect(replay.mock.calls[0]?.[2]?.endCause).toBe("user-stop");
            } else {
              expect(restored?.status).toBe("killed");
            }
            expect(
              await readSessionSubmittedInput(
                { ...target, storePath: resolvePhysicalSessionStorePath(target, cfg) },
                "exec:owed-after-yield",
                { includeSource: true },
              ),
            ).toMatchObject({ source: "pending", state: "cancelled", endCause: "user-stop" });
          }
          return;
        }
        if (wakeKind === "owed-exec") {
          expect(replay).toHaveBeenCalledOnce();
          await logs.flush();
          const messages = logs.records.map(({ message }) => message);
          const summaries = messages
            .filter((message) => message.startsWith("startup restart resume: "))
            .map((message) => JSON.parse(message.slice("startup restart resume: ".length)));
          expect.soft(summaries).toEqual([
            [
              {
                agentId: "main",
                resumed: 0,
                parked: 1,
                skipped: 2,
                reasons: {
                  parked: 1,
                  "marker-run-completed": 1,
                  "legacy-interrupted-ineligible": 1,
                },
              },
            ],
          ]);
          expect
            .soft(
              messages.filter((message) => message.startsWith("startup restart resume outcome: ")),
            )
            .toEqual(
              expect.arrayContaining([
                `startup restart resume outcome: ${JSON.stringify({ agentId: "main", sessionKey: completedKey, outcome: "skipped", reason: "marker-run-completed" })}`,
                `startup restart resume outcome: ${JSON.stringify({ agentId: "main", sessionKey: legacyKey, outcome: "skipped", reason: "legacy-interrupted-ineligible" })}`,
                `startup restart resume outcome: ${JSON.stringify({ agentId: "main", sessionKey: target.sessionKey, outcome: "parked", reason: "yield-waiting" })}`,
              ]),
            );
        }
        expect(resume).not.toHaveBeenCalled();
        expect(
          warn.mock.calls.filter(([message]) => String(message).includes("Skipped restart resume")),
        ).toEqual([]);
        expect(
          warn.mock.calls.filter(([message]) => String(message).includes("(yield-waiting)")),
        ).toEqual([[expect.stringContaining(target.sessionKey)]]);
        const restored = (await readSessionEntryReadOnlyInWorker(target))!;
        expect(restored.lifecycleRunId).toBe(runId);
        expect(restored.status).toBeUndefined();
        expect(restored.lastRunError).toBeUndefined();
      } finally {
        await Promise.allSettled([recovery]);
        logs.cleanup();
        setLoggerOverride(null);
        resetLogger();
        setExitWakeRecorder(undefined);
        resume.mockRestore();
      }
    }),
);

it("preserves requester custody and resumes a subagent yielded on a background exec after graceful restart", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg: OpenClawConfig = {
      agents: { entries: { main: {} } },
      commands: { ownerAllowFrom: ["telegram:111"] },
    };
    setRuntimeConfigSnapshot(cfg);
    const principal = expectDefined(
      decideChannelOwnerPrincipal(cfg, {
        channelId: "telegram",
        accountId: "default",
        senderId: "111",
      }),
      "configured owner",
    );
    const requesterSource = expectDefined(
      captureQueuedOperatorRecoverySource(
        captureChannelOperatorRunAuthority({ ...principal, getRuntimeConfig: () => cfg }),
      ),
      "captured owner source",
    );
    const parentTarget = {
      agentId: "main",
      sessionKey: "agent:main:telegram:group:-1001:topic:99",
      sessionId: "parent-session",
    };
    const childTarget = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:exec-yield-child",
      sessionId: "child-session",
    };
    const parentRunId = "parent-run";
    const childRunId = "child-run";
    replaceSessionEntrySync(parentTarget, {
      sessionId: parentTarget.sessionId,
      lifecycleRevision: "parent-rev",
      activeWriterRunId: parentRunId,
      updatedAt: 100,
    });
    replaceSessionEntrySync(childTarget, {
      sessionId: childTarget.sessionId,
      lifecycleRevision: "child-rev",
      activeWriterRunId: childRunId,
      spawnedBy: parentTarget.sessionKey,
      updatedAt: 100,
    });
    await persistYieldedRun(parentTarget, parentRunId);
    await persistYieldedRun(childTarget, childRunId);
    const child = createSubagentRunRecord({
      runId: childRunId,
      childSessionKey: childTarget.sessionKey,
      childAgentId: childTarget.agentId,
      childSessionIdentity: { sessionId: childTarget.sessionId, lifecycleRevision: "child-rev" },
      requesterSessionKey: parentTarget.sessionKey,
      requesterAgentId: parentTarget.agentId,
      requesterOperatorSource: requesterSource,
      completionRequesterSessionId: parentTarget.sessionId,
      completionRequesterLifecycleRevision: "parent-rev",
      expectsCompletionMessage: true,
      createdAt: Math.floor(performance.timeOrigin) - 60_000,
      startedAt: Math.floor(performance.timeOrigin) - 60_000,
      endedAt: 120,
      pauseReason: "sessions_yield",
      requesterSettleWake: pendingYieldWake(parentRunId, childRunId),
    });
    subagentRuns.set(childRunId, child);
    const proc = createProcessSession({
      id: "child-exec:test",
      command: "python3 sweep.py",
      agentId: childTarget.agentId,
      sessionKey: childTarget.sessionKey,
      startedAt: Date.now(),
      cwd: "/tmp",
      cleanupMs: 60_000,
      maxOutputChars: 1000,
      totalOutputChars: 0,
      pendingStdoutChars: 0,
      pendingStderrChars: 0,
      pendingOutputDropped: false,
      exited: false,
      truncated: false,
      backgrounded: true,
      cursorKeyMode: "normal",
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
      exitWakeAfterYield: true,
      resumesYieldedRun: true,
      notifySessionTarget: {
        agentId: childTarget.agentId,
        sessionKey: childTarget.sessionKey,
        sessionId: childTarget.sessionId,
        storePath: resolvePhysicalSessionStorePath(childTarget, cfg),
        generation: "test-gen",
      },
      processActivity: {
        deadlineAtMs: Date.now() + 60_000,
        resultSettled: false,
        lastOutputAtMs: Date.now(),
      },
    });
    addSession(proc);
    const { resume, resumedSources } = spyOnResumeSources("restart-child-input");
    try {
      await persistRunningSessionsForRestart({ cfg });
      expect(loadExactSessionEntry(childTarget)?.entry.resumeAfterRestart).toEqual({
        sourceRunId: childRunId,
        operatorSource: requesterSource,
      });

      proc.exited = true;
      proc.notifyOnExit = false;
      resetProcessRegistryForTests();
      child.execution.lifecycleGeneration = "previous-gateway";
      subagentRuns.retireCompletionAuthority(child);

      const earlyComplete = vi.fn(async () => {});
      await expect(
        settleUnreachableYieldedSubagentRun({
          runId: childRunId,
          entry: child,
          complete: earlyComplete,
          detachRequester: vi.fn(async () => {}),
        }),
      ).resolves.toBe(false);
      expect(earlyComplete).not.toHaveBeenCalled();

      const warn = vi.fn();
      const context = createContext([], () => cfg);
      context.resolveGatewayContext = () => context;
      await resumeMarkedSessions({
        context,
        signal: new AbortController().signal,
        log: { warn },
      });

      expect(subagentRuns.isCompletionAuthorityRetired(child)).toBe(false);
      expect(
        warn.mock.calls.filter(([message]) => String(message).includes("Skipped restart resume")),
      ).toEqual([]);
      const resumedSessions = resume.mock.calls.map(([, { sessionKey, source }], index) => ({
        sessionKey,
        source,
        operatorSource: resumedSources[index],
      }));
      expect(resumedSessions).toEqual([
        {
          sessionKey: childTarget.sessionKey,
          source: "restart",
          operatorSource: requesterSource,
        },
      ]);
      expect(
        warn.mock.calls.filter(([message]) => String(message).includes("(yield-waiting)")),
      ).toEqual([[expect.stringContaining(parentTarget.sessionKey)]]);
    } finally {
      proc.exited = true;
      proc.notifyOnExit = false;
      resetProcessRegistryForTests();
      resume.mockRestore();
      subagentRuns.delete(childRunId);
    }
  }));
