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
import { prepareSessionEventInput } from "../auto-reply/reply/session-event-context.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { resolvePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { ensureSessionPendingInputsSchema } from "../state/openclaw-agent-pending-inputs-schema.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import * as queuedInputs from "./queued-chat-inputs.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";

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
    for (const event of [
      { ts: 100, data: { phase: "start", startedAt: 100 } },
      {
        ts: 120,
        data: {
          phase: "end",
          yielded: true,
          livenessState: "paused",
          stopReason: "end_turn",
        },
      },
    ]) {
      await persistGatewaySessionLifecycleEvent({
        sessionKey: target.sessionKey,
        event: { ...event, runId, sessionId: target.sessionId },
      });
    }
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
      requesterSettleWake: {
        status: "pending",
        attemptCount: 0,
        requesterYieldBatch: true,
        requesterRunId: source === "stale-requester" ? "older-root-run" : runId,
        batchRunIds: [childRunId],
      },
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
          requesterSettleWake: {
            status: "pending",
            attemptCount: 0,
            requesterYieldBatch: true,
            requesterRunId: childRunId,
            batchRunIds: [grandchildRunId],
          },
        }),
      );
      if (source === "nested-retired-message") {
        subagentRuns.retireCompletionAuthority(subagentRuns.get(grandchildRunId)!);
      }
    }
    const resumedSources: Array<QueuedOperatorRecoverySource | undefined> = [];
    const resume = vi
      .spyOn(sessionEvents, "enqueueSessionEventForHost")
      .mockImplementation((text, options) => {
        resumedSources.push(
          captureQueuedOperatorRecoverySource(
            prepareSessionEventInput(text, options).operatorAuthority,
          ),
        );
        return {
          accepted: Promise.resolve({ ok: true }),
          id: "restart-input",
          settled: Promise.resolve({
            status: "completed",
            executionStarted: true,
            delivered: false,
          }),
          cancel: () => false,
        };
      });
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
        if (recovery) {
          expect(restored.resumeAfterRestart).toBeUndefined();
        } else {
          expect(restored.resumeAfterRestart).toMatchObject({
            sourceRunId: runId,
            admittedSource: requesterSource,
          });
          expect(restored.resumeAfterRestart?.operatorSource).toBeUndefined();
        }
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

it.for(["pending-lost-exec", "owed-exec"] as const)(
  "keeps a yielded root parked when a background exec wake survives restart (%s)",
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
      for (const event of [
        { ts: 100, data: { phase: "start", startedAt: 100 } },
        {
          ts: 120,
          data: {
            phase: "end",
            yielded: true,
            livenessState: "paused",
            stopReason: "end_turn",
          },
        },
      ]) {
        await persistGatewaySessionLifecycleEvent({
          sessionKey: target.sessionKey,
          event: { ...event, runId, sessionId: target.sessionId },
        });
      }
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
      if (wakeKind === "owed-exec") {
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
      const recovery = resumeMarkedSessions({
        context: createContext([], () => cfg),
        signal: test.signal,
        log: { warn },
      });
      try {
        await withinTest(recovery, test.signal);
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

it.for(["bound", "unbound-participant"] as const)(
  "keeps only a parked root's own admitted requester across clean restarts (%s)",
  (marker) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg: OpenClawConfig = {
        agents: { entries: { main: {} } },
        commands: { ownerAllowFrom: ["discord:111", "discord:222"] },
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
      const participantSource = expectDefined(
        captureQueuedOperatorRecoverySource(
          captureChannelOperatorRunAuthority({
            ...expectDefined(
              decideChannelOwnerPrincipal(cfg, {
                channelId: "discord",
                accountId: "default",
                senderId: "222",
              }),
              "configured participant",
            ),
            getRuntimeConfig: () => cfg,
          }),
        ),
        "captured participant",
      );
      const target = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:parked-twice",
        sessionId: "parked-twice",
      };
      const lifecycleRevision = "parked-twice-revision";
      const settleRunId = `announce:requester-settle:main:${target.sessionKey}:batch-child-a:yield-1`;
      replaceSessionEntrySync(target, {
        sessionId: target.sessionId,
        lifecycleRevision,
        activeWriterRunId: settleRunId,
        updatedAt: 100,
      });
      for (const event of [
        { ts: 100, data: { phase: "start", startedAt: 100 } },
        {
          ts: 120,
          data: { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" },
        },
      ]) {
        await persistGatewaySessionLifecycleEvent({
          sessionKey: target.sessionKey,
          event: { ...event, runId: settleRunId, sessionId: target.sessionId },
        });
      }
      replaceSessionEntrySync(target, {
        ...loadExactSessionEntry(target)!.entry,
        resumeAfterRestart:
          marker === "bound"
            ? { sourceRunId: settleRunId, admittedSource: requesterSource }
            : { operatorSource: participantSource },
      });
      const children = ["batch-child-a", "batch-child-b"];
      for (const runId of children) {
        subagentRuns.set(
          runId,
          createSubagentRunRecord({
            runId,
            childSessionKey: `agent:main:dashboard:${runId}`,
            childAgentId: "main",
            requesterSessionKey: target.sessionKey,
            requesterAgentId: target.agentId,
            requesterOperatorSource: requesterSource,
            completionRequesterSessionId: target.sessionId,
            completionRequesterLifecycleRevision: lifecycleRevision,
            expectsCompletionMessage: true,
            ...(runId === "batch-child-a"
              ? { endedAt: 110, outcome: { status: "ok" }, endedReason: "subagent-complete" }
              : {
                  requesterSettleWake: {
                    status: "pending",
                    attemptCount: 0,
                    requesterYieldBatch: true,
                    requesterRunId: "original-chat-run",
                    batchRunIds: children,
                  },
                }),
          }),
        );
      }
      const resumedSources: Array<QueuedOperatorRecoverySource | undefined> = [];
      const resume = vi
        .spyOn(sessionEvents, "enqueueSessionEventForHost")
        .mockImplementation((text, options) => {
          resumedSources.push(
            captureQueuedOperatorRecoverySource(
              prepareSessionEventInput(text, options).operatorAuthority,
            ),
          );
          return {
            accepted: Promise.resolve({ ok: true }),
            id: "restart-input",
            settled: Promise.resolve({
              status: "completed",
              executionStarted: true,
              delivered: false,
            }),
            cancel: () => false,
          };
        });
      try {
        if (marker === "unbound-participant") {
          await resumeMarkedSessions({
            context: createContext([], () => cfg),
            signal: new AbortController().signal,
            log: { warn: vi.fn() },
          });
          expect(resume).not.toHaveBeenCalled();
          expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
          return;
        }
        await persistRunningSessionsForRestart({ cfg });
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toMatchObject({
          operatorSource: requesterSource,
        });
        const parkedWarn = vi.fn();
        await resumeMarkedSessions({
          context: createContext([], () => cfg),
          signal: new AbortController().signal,
          log: { warn: parkedWarn },
        });
        expect(
          parkedWarn.mock.calls.filter(([message]) => message.includes("(yield-waiting)")),
        ).toEqual([[expect.stringContaining(target.sessionKey)]]);
        expect(resume).not.toHaveBeenCalled();
        await persistRunningSessionsForRestart({ cfg });
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toMatchObject({
          operatorSource: requesterSource,
        });
        for (const runId of children) {
          subagentRuns.delete(runId);
        }
        const warn = vi.fn();
        await resumeMarkedSessions({
          context: createContext([], () => cfg),
          signal: new AbortController().signal,
          log: { warn },
        });
        expect(warn.mock.calls.filter(([message]) => message.includes("Skipped"))).toEqual([]);
        expect(resume).toHaveBeenCalledOnce();
        expect(resumedSources).toEqual([requesterSource]);
      } finally {
        resume.mockRestore();
        for (const runId of children) {
          subagentRuns.delete(runId);
        }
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
    for (const [target, runId] of [
      [parentTarget, parentRunId],
      [childTarget, childRunId],
    ] as const) {
      for (const event of [
        { ts: 100, data: { phase: "start", startedAt: 100 } },
        {
          ts: 120,
          data: {
            phase: "end",
            yielded: true,
            livenessState: "paused",
            stopReason: "end_turn",
          },
        },
      ]) {
        await persistGatewaySessionLifecycleEvent({
          sessionKey: target.sessionKey,
          event: { ...event, runId, sessionId: target.sessionId },
        });
      }
    }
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
      requesterSettleWake: {
        status: "pending",
        attemptCount: 0,
        requesterYieldBatch: true,
        requesterRunId: parentRunId,
        batchRunIds: [childRunId],
      },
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
    const resumedSessions: Array<{
      sessionKey: string;
      source?: string;
      operatorSource?: QueuedOperatorRecoverySource;
    }> = [];
    const resume = vi
      .spyOn(sessionEvents, "enqueueSessionEventForHost")
      .mockImplementation((text, options) => {
        resumedSessions.push({
          sessionKey: options.sessionKey,
          source: options.source,
          operatorSource: captureQueuedOperatorRecoverySource(
            prepareSessionEventInput(text, options).operatorAuthority,
          ),
        });
        return {
          accepted: Promise.resolve({ ok: true }),
          id: "restart-child-input",
          settled: Promise.resolve({
            status: "completed",
            executionStarted: true,
            delivered: false,
          }),
          cancel: () => false,
        };
      });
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
