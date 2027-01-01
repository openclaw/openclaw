import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import {
  appendTranscriptMessage,
  loadExactSessionEntry,
} from "../config/sessions/session-accessor.js";
import { stageSessionPendingInput } from "../config/sessions/session-accessor.pending-inputs.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import * as replacementProjection from "../config/sessions/session-accessor.sqlite-replacement-projection.js";
import { retainSessionColdNavigationInTransaction } from "../config/sessions/session-cold-storage-navigation.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import * as entryReads from "../config/sessions/session-entry-read-runtime.js";
import { readSessionPendingInput } from "../config/sessions/session-pending-input-history.js";
import { readSessionSubmittedInput } from "../config/sessions/session-pending-input-source.js";
import { createLiveRestartResumeMarker } from "../config/sessions/session-restart-resume-scope.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { captureSourcePolicy } from "../sessions/source-policy.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as gatewayDispatch from "./server-in-process-dispatch.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { hasInterruptedCommittedRequesterSettleInput } from "./session-restart-resume-custody.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";
import { pendingYieldWake } from "./session-restart-resume.lifecycle.test-support.js";
import * as systemTurnAuthority from "./session-sharing-authorization-async.js";

const cfg = { agents: { entries: { main: {} } } };
const setScope = (scope: string | undefined) =>
  vi.stubEnv("OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE", scope);

function markFinished(target: { agentId: string; sessionKey: string; sessionId: string }) {
  const entry = {
    sessionId: target.sessionId,
    updatedAt: 1,
    status: "done",
    lastRunId: target.sessionId,
  } as const;
  replaceSessionEntrySync(target, entry);
  replaceSessionEntrySync(target, {
    ...entry,
    resumeAfterRestart: { sourceRunId: target.sessionId },
  });
  expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeDefined();
}

it("settles finished markers in bulk without taking a per-session replacement snapshot", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const targets = Array.from({ length: 12 }, (_, index) => ({
      agentId: "main",
      sessionKey: `agent:main:finished-${index}`,
      sessionId: `finished-${index}`,
    }));
    for (const target of targets) {
      markFinished(target);
    }
    using loads = vi.spyOn(sessionAccessor, "applySessionEntryReplacements");
    const warn = vi.fn();
    await resumeMarkedSessions({
      context: createContext([], () => cfg),
      signal: new AbortController().signal,
      log: { warn },
    });
    expect(warn.mock.calls).toEqual([]);
    expect(loads).not.toHaveBeenCalled();
    for (const target of targets) {
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
    }
  }));

it("keeps committed decisions when restart recovery stops between settlement pages", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const targets = Array.from({ length: 70 }, (_, index) => ({
      agentId: "main",
      sessionKey: `agent:main:finished-${String(index).padStart(2, "0")}`,
      sessionId: `finished-${index}`,
    }));
    for (const target of targets) {
      markFinished(target);
    }
    const abort = new AbortController();
    const settle = replacementProjection.settleSessionEntryExactReplacements;
    const committed = new Set<string>();
    const secondPage = createDeferredCore();
    const stopBatch = createDeferredCore();
    using batch = vi
      .spyOn(replacementProjection, "settleSessionEntryExactReplacements")
      .mockImplementationOnce(async (params) => {
        for (const key of await settle(params)) {
          committed.add(key);
        }
        return committed;
      })
      .mockImplementationOnce(async (params) => {
        secondPage.resolve();
        await stopBatch.promise;
        return await settle(params);
      });
    const recover = (signal: AbortSignal, context = createContext([], () => cfg)) =>
      resumeMarkedSessions({
        context,
        signal,
        log: { warn: vi.fn() },
      });
    const context = createContext([], () => cfg);
    context.agentDatabaseStartup = createAgentDatabaseStartupObservation(
      new Map(),
      new AbortController().signal,
    );
    const logs = createDiagnosticLogRecordCapture();
    setLoggerOverride({ level: "info", consoleLevel: "silent" });
    const recovery = recover(abort.signal, context);
    try {
      await Promise.race([secondPage.promise, recovery]);
      const sessionKey = committed.values().next().value;
      expect(sessionKey).toBeDefined();
      const ready = vi.fn();
      const input = context.agentDatabaseStartup
        .waitForAgentPreparation("main", { sessionKey, forInput: true })
        ?.then(ready);
      expect(input).toBeDefined();
      await yieldToEventLoop();
      expect(ready).not.toHaveBeenCalled();
    } finally {
      abort.abort(new Error("Gateway stopped between restart settlement pages"));
      stopBatch.resolve();
      try {
        await expect(recovery).rejects.toThrow("Gateway stopped");
        await logs.flush();
      } finally {
        logs.cleanup();
        resetLogger();
      }
    }
    expect(committed.size).toBeGreaterThan(0);
    expect(committed.size).toBeLessThan(targets.length);
    const prefix = "startup restart resume outcome: ";
    expect(
      logs.records
        .map(({ message }) => message)
        .filter((message) => message.startsWith(prefix))
        .map((message) => JSON.parse(message.slice(prefix.length))),
    ).toEqual(
      targets.map(({ sessionKey }) => ({
        agentId: "main",
        sessionKey,
        outcome: "skipped",
        reason: committed.has(sessionKey) ? "marker-run-completed" : "resume-incomplete",
      })),
    );
    for (const target of targets) {
      expect(Boolean(loadExactSessionEntry(target)?.entry.resumeAfterRestart)).toBe(
        !committed.has(target.sessionKey),
      );
    }
    batch.mockClear();
    await recover(new AbortController().signal);
    expect(batch.mock.calls.flatMap(([params]) => params.sessionKeys).toSorted()).toEqual(
      targets.map(({ sessionKey }) => sessionKey).filter((key) => !committed.has(key)),
    );
    for (const target of targets) {
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
    }
  }));

it("rechecks changed lifecycle facts on the normal path after discovery", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const target = { agentId: "main", sessionKey: "agent:main:changed", sessionId: "changed" };
    markFinished(target);
    const read = entryReads.readSessionEntrySummariesInWorker;
    using _ = vi
      .spyOn(entryReads, "readSessionEntrySummariesInWorker")
      .mockImplementationOnce(async (params) => {
        const discovered = await read(params);
        replaceSessionEntrySync(target, {
          sessionId: target.sessionId,
          updatedAt: 2,
          status: "done",
          lastRunId: "replacement",
          resumeAfterRestart: { sourceRunId: "replacement" },
        });
        return discovered;
      });
    using loads = vi.spyOn(sessionAccessor, "applySessionEntryReplacements");
    using resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
    await resumeMarkedSessions({
      context: createContext([], () => cfg),
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    });
    expect(loads).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    expect(loadExactSessionEntry(target)?.entry).toMatchObject({ lastRunId: "replacement" });
    expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
  }));

it("settles unchanged rows when a run finishes after the replacement snapshot", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const changed = { agentId: "main", sessionKey: "agent:main:changing", sessionId: "changing" };
    const stable = { agentId: "main", sessionKey: "agent:main:finished", sessionId: "finished" };
    for (const target of [changed, stable]) {
      markFinished(target);
    }
    const settle = replacementProjection.settleSessionEntryExactReplacements;
    const committed = new Set<string>();
    using _ = vi
      .spyOn(replacementProjection, "settleSessionEntryExactReplacements")
      .mockImplementationOnce(async (params) => {
        const rows = await settle({
          ...params,
          update(current) {
            const replacements = params.update(current);
            runOpenClawAgentWriteTransaction(
              ({ db }) => {
                db.prepare(
                  "UPDATE session_nodes SET entry_json = json_patch(entry_json, ?) WHERE session_key = ?",
                ).run(
                  JSON.stringify({
                    lastRunId: "finished-later",
                    resumeAfterRestart: { sourceRunId: "finished-later" },
                  }),
                  changed.sessionKey,
                );
              },
              { agentId: "main" },
            );
            return replacements;
          },
        });
        for (const key of rows) {
          committed.add(key);
        }
        return rows;
      });
    using loads = vi.spyOn(sessionAccessor, "applySessionEntryReplacements");
    await resumeMarkedSessions({
      context: createContext([], () => cfg),
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    });
    expect([...committed]).toEqual([stable.sessionKey]);
    expect(loads.mock.calls.map(([params]) => params.sessionKeys)).toEqual([[changed.sessionKey]]);
    expect(loadExactSessionEntry(changed)?.entry).toMatchObject({ lastRunId: "finished-later" });
    expect(loadExactSessionEntry(changed)?.entry.resumeAfterRestart).toBeUndefined();
  }));

it("retains the interrupted source across shutdown only within the same pending continuation", () => {
  const previousTrace = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01";
  const currentTrace = "00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222-01";
  const entry = {
    resumeAfterRestart: { scope: "first", sourceRunId: "original", traceparent: previousTrace },
  };
  try {
    setScope("first");
    expect(createLiveRestartResumeMarker(entry, {})).toMatchObject({
      sourceRunId: "original",
      traceparent: previousTrace,
    });
    expect(
      createLiveRestartResumeMarker(entry, { sourceRunId: "original", traceparent: currentTrace })
        .traceparent,
    ).toBe(currentTrace);
    expect(
      createLiveRestartResumeMarker(entry, { sourceRunId: "unrelated", traceparent: currentTrace })
        .traceparent,
    ).toBe(previousTrace);
    const active = { ...entry, lifecycleRunId: "replacement" };
    expect(
      createLiveRestartResumeMarker(active, { sourceRunId: "original" }).sourceRunId,
    ).toBeUndefined();
    expect(
      createLiveRestartResumeMarker(active, {
        sourceRunId: "original",
        traceparent: previousTrace,
      }),
    ).not.toHaveProperty("traceparent");
    expect(
      createLiveRestartResumeMarker(active, {
        sourceRunId: "replacement",
        traceparent: currentTrace,
      }),
    ).toMatchObject({ sourceRunId: "replacement", traceparent: currentTrace });
    expect(createLiveRestartResumeMarker(active, { sourceRunId: "replacement" }).sourceRunId).toBe(
      "replacement",
    );
    const from = (senderId: string) => ({
      operatorSource: {
        kind: "channel-owner" as const,
        sender: { channelId: "telegram", accountId: "default", senderId },
      },
      sourcePolicy: { toolsAllow: [senderId], sender: { senderId } },
    });
    const ann = from("ann");
    const ben = from("ben");
    const waiting = { resumeAfterRestart: { ...entry.resumeAfterRestart, ...ann } };
    expect(createLiveRestartResumeMarker(waiting, {})).toMatchObject(ann);
    expect(createLiveRestartResumeMarker(waiting, ben)).toMatchObject(ben);
    const { sourcePolicy } = waiting.resumeAfterRestart;
    const nameless = { resumeAfterRestart: { ...entry.resumeAfterRestart, sourcePolicy } };
    expect(createLiveRestartResumeMarker(nameless, {}).sourcePolicy).toEqual(sourcePolicy);
    const unlimited = createLiveRestartResumeMarker(waiting, {
      operatorSource: ben.operatorSource,
    });
    expect(unlimited).toMatchObject({ operatorSource: ben.operatorSource });
    expect(unlimited.sourcePolicy).toBeUndefined();
    for (const operatorSource of [
      structuredClone(ann.operatorSource),
      { kind: "unavailable" as const, reason: "no-source" as const },
    ]) {
      expect(createLiveRestartResumeMarker(waiting, { operatorSource }).sourcePolicy).toEqual(
        ann.sourcePolicy,
      );
    }
    setScope("second");
    expect(createLiveRestartResumeMarker(entry, {}).sourceRunId).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

async function crashSession(
  name: string,
  run: "chat" | "requester-settle" | "ended" | "none",
  written: string | undefined,
) {
  const target = { agentId: "main", sessionKey: `agent:main:${name}`, sessionId: name };
  setScope(written);
  replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: 100 });
  const runId =
    run === "requester-settle"
      ? `announce:requester-settle:main:${target.sessionKey}:child-run`
      : `${name}-run`;
  if (run === "requester-settle") {
    await appendTranscriptMessage(target, {
      message: {
        role: "user",
        content: "Captured child result",
        timestamp: 105,
        idempotencyKey: `${runId}:user`,
        provenance: { kind: "inter_session", sourceTool: "subagent_settle" },
      },
    });
  }
  const events =
    run === "none"
      ? []
      : [
          { ts: 110, data: { phase: "start", startedAt: 110 } },
          ...(run === "ended" ? [{ ts: 120, data: { phase: "end", stopReason: "end_turn" } }] : []),
        ];
  for (const event of events) {
    await persistGatewaySessionLifecycleEvent({
      sessionKey: target.sessionKey,
      event: { ...event, runId, sessionId: target.sessionId },
    });
  }
  expect(loadExactSessionEntry(target)?.entry.lifecycleRestartScope).toBe(
    run === "none" ? undefined : written,
  );
  const queued = await stageSessionPendingInput(target, {
    runId: `${name}-queued`,
    message: {
      role: "user",
      content: "Queued before process loss",
      timestamp: 111,
      idempotencyKey: `${name}-queued:user`,
    },
    assertCurrent() {},
  });
  expect(queued).toBeDefined();
  queued!.finish("interrupted", "failed");
  await queued!.settled?.();
  openOpenClawAgentDatabase({ agentId: "main" })
    .db.prepare(
      "UPDATE session_pending_inputs SET state = 'queued', lifecycle_generation = 'previous-process' WHERE input_id = ?",
    )
    .run(queued!.inputId);
  return { target, inputId: queued!.inputId };
}

function observeAdmission() {
  const admission = vi
    .spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority")
    .mockRejectedValue(new Error("Stop after observing crash recovery admission"));
  const dispatch = vi
    .spyOn(gatewayDispatch, "dispatchGatewayRequestInProcess")
    .mockResolvedValue({});
  return { admission, dispatch };
}

it.for([
  { run: "chat", written: "token-a", startup: "token-a", resumes: true },
  { run: "chat", written: "token-a", startup: "token-b", resumes: false },
  { run: "chat", written: undefined, startup: "token-b", resumes: false },
  { run: "chat", written: "token-a", startup: undefined, resumes: false },
  { run: "chat", written: undefined, startup: undefined, resumes: true },
  { run: "requester-settle", written: "token-a", startup: "token-a", resumes: true },
  { run: "requester-settle", written: "token-a", startup: "token-b", resumes: false },
  { run: "ended", written: "token-a", startup: "token-a", resumes: true },
  { run: "ended", written: "token-a", startup: "token-b", resumes: false },
  { run: "none", written: undefined, startup: "token-b", resumes: false },
  { run: "none", written: undefined, startup: undefined, resumes: true },
] as const)(
  "recovers a $run crash interrupted under scope $written only at startup scope $startup",
  ({ run, written, startup, resumes }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot(cfg);
      const name = `crash-${run}-${written ?? "none"}-${startup ?? "none"}`;
      const { target, inputId } = await crashSession(name, run, written);
      const { admission, dispatch } = observeAdmission();
      try {
        setScope(startup);
        const context = createContext([], () => cfg);
        context.restartResumeWindows = { main: [{ startedAt: 100, endedAt: 200 }] };
        await resumeMarkedSessions({
          context,
          signal: new AbortController().signal,
          log: { warn: vi.fn() },
        });
        const interrupted = run === "chat" || run === "requester-settle";
        expect(admission.mock.calls.length > 0).toBe(resumes && interrupted);
        expect(dispatch).not.toHaveBeenCalled();
        expect(loadExactSessionEntry(target)?.entry.lifecycleRunId).toBeUndefined();
        expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
        expect(
          vi
            .mocked(context.logGateway.warn)
            .mock.calls.some(([line]) => line.includes("was not sent after restart")),
        ).toBe(resumes);
        expect(await readSessionPendingInput(target, inputId)).toMatchObject({
          state: "cancelled",
          endCause: "restart-unrecoverable",
          message: { content: "Queued before process loss" },
        });
      } finally {
        admission.mockRestore();
        dispatch.mockRestore();
      }
    }),
);

it("keeps a recovered crash marker in scope across a second restart", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const { target } = await crashSession("crash-twice", "chat", "token-a");
    const { admission, dispatch } = observeAdmission();
    try {
      const first = new AbortController();
      admission.mockImplementationOnce(async () => {
        first.abort(new Error("Gateway stopped during restart admission"));
        throw new Error("Stopped");
      });
      const context = createContext([], () => cfg);
      context.restartResumeWindows = { main: [{ startedAt: 100, endedAt: 200 }] };
      await expect(
        resumeMarkedSessions({ context, signal: first.signal, log: { warn: vi.fn() } }),
      ).rejects.toThrow();
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual({
        scope: "token-a",
        sourceRunId: "crash-twice-run",
      });
      await resumeMarkedSessions({
        context: createContext([], () => cfg),
        signal: new AbortController().signal,
        log: { warn: vi.fn() },
      });
      expect(admission).toHaveBeenCalledTimes(2);
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toBeUndefined();
    } finally {
      admission.mockRestore();
      dispatch.mockRestore();
    }
  }));

it.for(["archived", "done", "killed", "failed", "unset", "child-wake"] as const)(
  "handles a cold %s restart twice without restoring the transcript",
  (kind) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot(cfg);
      const target = { agentId: "main", sessionKey: "agent:main:cold-restart" };
      const sessionId = "cold-restart";
      const runId = "announce:requester-settle:old-child";
      replaceSessionEntrySync(target, {
        sessionId,
        updatedAt: 1,
        ...(kind === "archived"
          ? { archivedAt: 2, status: "done" as const }
          : kind === "unset"
            ? {}
            : { status: kind === "child-wake" ? "done" : kind }),
        lastRunId: runId,
      });
      await appendTranscriptMessage(
        { ...target, sessionId },
        {
          message: {
            role: "user",
            content: "Old child result",
            timestamp: 1,
            idempotencyKey: `${runId}:user`,
            provenance: { kind: "inter_session", sourceTool: "subagent_settle" },
          },
        },
      );
      const marker =
        kind === "child-wake"
          ? undefined
          : kind === "archived"
            ? { resumeAfterRestart: {} }
            : { mainRestartRecovery: { cycleId: "old-cycle" } };
      runOpenClawAgentWriteTransaction(
        (database) => {
          const { db } = database;
          if (marker) {
            db.prepare(
              "UPDATE session_nodes SET entry_json = json_patch(entry_json, ?) WHERE session_key = ?",
            ).run(JSON.stringify(marker), target.sessionKey);
          }
          db.prepare(`INSERT INTO session_transcript_cold_archives
        (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes,
         archive_bytes, last_seq, archived_at, storage, archive_blob)
        VALUES (?, 'generation', 'unavailable.zst', ?, 1, 1, 1, 0, 1, 'file', NULL)`).run(
            sessionId,
            "0".repeat(64),
          );
          retainSessionColdNavigationInTransaction(database, sessionId, -1, 100);
        },
        { agentId: "main" },
      );
      const warn = vi.fn();
      const resume = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
      const childRunId = "cold-restart-child";
      try {
        if (marker) {
          expect(await readSessionEntryReadOnlyInWorker(target)).toMatchObject(marker);
        } else {
          subagentRuns.set(
            childRunId,
            createSubagentRunRecord({
              runId: childRunId,
              childSessionKey: "agent:main:subagent:cold-restart-child",
              requesterAgentId: target.agentId,
              requesterSessionKey: target.sessionKey,
              requesterSettleWake: pendingYieldWake(runId, childRunId),
            }),
          );
          const scope = { ...target, sessionId };
          await expect(
            hasInterruptedCommittedRequesterSettleInput(scope, {
              status: "done",
              lastRunId: runId,
            }),
          ).resolves.toBe(true);
          await expect(readSessionSubmittedInput(scope, `${runId}:user`)).rejects.toMatchObject({
            code: "TRANSCRIPT_COLD",
          });
        }
        for (let restart = 0; restart < 2; restart++) {
          await resumeMarkedSessions({
            context: createContext([], () => cfg),
            signal: new AbortController().signal,
            log: { warn },
          });
          const entry = (await readSessionEntryReadOnlyInWorker(target))!;
          expect(entry.resumeAfterRestart).toBeUndefined();
          expect(entry.mainRestartRecovery).toBeUndefined();
          expect(resume).not.toHaveBeenCalled();
          expect(
            warn.mock.calls.some(([message]) => message.includes("SessionTranscriptColdError")),
          ).toBe(false);
          if (restart === 0) {
            warn.mockClear();
          }
        }
        expect(warn).not.toHaveBeenCalled();
        expect(
          openOpenClawAgentDatabase({ agentId: "main" })
            .db.prepare(
              "SELECT archive_name FROM session_transcript_cold_archives WHERE session_id = ?",
            )
            .get(sessionId),
        ).toEqual({ archive_name: "unavailable.zst" });
      } finally {
        if (!marker) {
          subagentRuns.delete(childRunId);
        }
        resume.mockRestore();
      }
    }),
);

it("saves only the listed facts about who a turn ran for", () => {
  const known: Required<Omit<RequesterOrigin, "asker">> = {
    sessionKey: "agent:main:main",
    operatorProfileId: "profile",
    delegatedCreatorProfileId: "creator",
    messageThreadId: "thread",
    messageProvider: "discord",
    accountId: "default",
    chatType: "group",
    conversationId: "chat",
    groupId: "group",
    groupParentId: "parent",
    groupChannel: "#ops",
    groupSpace: "server",
    senderId: "111",
    senderAliases: ["alias"],
    senderName: "Anna",
    senderUsername: "anna",
    senderE164: "+15551234567",
  };
  expect(Object.keys(captureSourcePolicy({}, known).sender ?? {}).toSorted()).toEqual([
    "accountId",
    "chatType",
    "conversationId",
    "groupChannel",
    "groupId",
    "groupParentId",
    "groupSpace",
    "messageProvider",
    "senderAliases",
    "senderE164",
    "senderId",
    "senderName",
    "senderUsername",
  ]);
});
