import "../config/sessions/session-entry-patch-delivery.test-support.js";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { buildCreatedSessionGoal } from "../config/sessions/goals-transitions.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { deleteSessionEntryRows } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { createSessionCompoundWorkerFixture } from "../config/sessions/session-compound-worker.test-support.js";
import { acceptLaterSave, offerLaterSave } from "../config/sessions/storage-wait.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import {
  emitAgentEventForRunContext,
  getAgentEventLifecycleGeneration,
  rotateAgentEventLifecycleGeneration,
} from "../infra/agent-events.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import { heartbeatNotifications } from "../infra/heartbeat-events.js";
import { wrapSqliteWorkerError } from "../infra/sqlite-worker-error.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { startGatewayEventSubscriptions } from "./server-runtime-subscriptions.js";
import {
  createSubscriptionTestFixture,
  registerSubscriptionChatRun,
} from "./server-runtime-subscriptions.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";

const { getSessionEntryPatchDelivery } =
  await import("../config/sessions/session-entry-patch-delivery.test-support.js");

const routing = vi.hoisted(() => ({ load: vi.fn() }));
// mock-isolation: Fix routing while lifecycle projection, worker commit, and failure appends stay real.
vi.mock("./session-utils-store-worker.js", () => ({
  loadGatewaySessionEntryReadOnlyInWorker: async () => routing.load(),
}));

it("commits lifecycle in one request while preserving a queued goal update", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const f = createSessionCompoundWorkerFixture();
    const delivery = getSessionEntryPatchDelivery();
    const generation = getAgentEventLifecycleGeneration();
    const runId = "terminal-run";
    const initial: SessionEntry = {
      ...f.read()!,
      lifecycleRunId: runId,
      startedAt: 1_000,
      updatedAt: 1_000,
    };
    replaceSessionEntrySync(f.scope, initial);
    routing.load.mockReturnValue({ ...f.scope, ...f.target, entry: initial });
    const goal = {
      ...buildCreatedSessionGoal(initial, { objective: "Finish the work" }, 1_000),
      updatedAt: 3_000,
      tokensUsed: 12,
    };
    const queued: SessionEntry = { ...initial, goal, label: "concurrent metadata" };
    delivery.beforeCommit = () => {
      delivery.beforeCommit = undefined;
      replaceSessionEntrySync(f.scope, queued);
    };
    const event = {
      ts: 2_000,
      sessionId: initial.sessionId,
      runId,
      data: {
        phase: "error",
        startedAt: 1_000,
        endedAt: 2_000,
        error: "Provider disconnected",
        desktopErrorNotice: "Provider disconnected. Try again shortly.",
      },
    };
    Object.defineProperty(event, "lifecycleGeneration", { value: generation });
    await persistGatewaySessionLifecycleEvent({ sessionKey: f.scope.sessionKey, event });
    expect(
      delivery.commands.filter((command) => command.startsWith("session.entry.patch.")),
    ).toEqual(["session.entry.patch.commit"]);
    expect(f.read()).toMatchObject({ goal, label: "concurrent metadata" });
    expect(f.read()).toMatchObject({ status: "failed", lastRunId: runId });
    expect(f.events()).toContainEqual(
      expect.objectContaining({
        type: "custom_message",
        customType: "run-failed-before-reply",
        content: "Your request couldn't be completed.",
        details: {
          runId,
          error: "Provider disconnected",
          desktopNotice: "Provider disconnected. Try again shortly.",
        },
      }),
    );
  }));

it.each([
  "same run",
  "same run, orderly restart",
  "next run",
  "next run, same start time",
  "reused run ID",
  "reused run ID, start never saved",
  "reset chat",
  "deleted chat",
  "new Gateway lifecycle",
] as const)("saves a stop once the disk has space only for its own run (%s)", (change) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const f = createSessionCompoundWorkerFixture();
    const entry = {
      ...f.read()!,
      lifecycleRunId: "stopped-run",
      startedAt: change === "reused run ID, start never saved" ? undefined : 100,
    };
    replaceSessionEntrySync(f.scope, entry);
    routing.load.mockReturnValue({ ...f.scope, ...f.target, entry });
    const delivery = getSessionEntryPatchDelivery();
    let full = true;
    let attempts = 0;
    delivery.beforeCommit = () => {
      attempts += 1;
      if (full) {
        throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      }
    };
    const stop = () =>
      persistGatewaySessionLifecycleEvent({
        sessionKey: f.scope.sessionKey,
        event: {
          ts: 200,
          sessionId: entry.sessionId,
          runId: "stopped-run",
          lifecycleGeneration: getAgentEventLifecycleGeneration(),
          data: {
            phase: "end",
            status: "cancelled",
            aborted: true,
            stopReason: "rpc",
            startedAt: 100,
            endedAt: 200,
          },
        },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
    const controller = new AbortController();
    const { signal } = controller;
    try {
      const first = await stop();
      const second = await stop();
      expect(first).toMatchObject({ code: "SQLITE_FULL" });
      expect(attempts).toBe(2);
      expect(acceptLaterSave(new Error("disk full"), signal)).toBeUndefined();
      const saved = acceptLaterSave(first, signal);
      await acceptLaterSave(first, signal);
      await acceptLaterSave(second, signal);
      await vi.waitFor(() => expect(attempts).toBe(3));
      const replacement =
        change === "next run"
          ? { ...entry, lifecycleRunId: "next-run", startedAt: 300 }
          : change === "next run, same start time"
            ? { ...entry, lifecycleRunId: "next-run" }
            : change === "reused run ID" || change === "reused run ID, start never saved"
              ? { ...entry, startedAt: 300 }
              : change === "reset chat"
                ? { sessionId: "reset", updatedAt: 300 }
                : undefined;
      if (replacement) {
        replaceSessionEntrySync(f.scope, replacement);
      } else if (change === "deleted chat") {
        runOpenClawAgentWriteTransaction(
          (database) => deleteSessionEntryRows(database, f.scope.sessionKey),
          { agentId: "main" },
        );
      } else if (change === "new Gateway lifecycle") {
        rotateAgentEventLifecycleGeneration();
      }
      full = false;
      if (change === "same run, orderly restart") {
        controller.abort();
      }
      if (change === "new Gateway lifecycle") {
        await expect(saved).rejects.toMatchObject({ code: "ERR_STALE_GATEWAY_LIFECYCLE" });
      } else {
        await saved;
      }
      const settledAttempts = attempts;
      await acceptLaterSave(first, signal);
      expect(attempts).toBe(settledAttempts);
      if (change.startsWith("same run")) {
        expect(f.read()).toMatchObject({
          status: "killed",
          abortedLastRun: true,
          lastRunId: "stopped-run",
        });
        expect(f.read()?.lifecycleRunId).toBeUndefined();
      } else if (change === "deleted chat") {
        expect(f.read()).toBeUndefined();
      } else {
        expect(f.read()).toMatchObject(replacement ?? { lifecycleRunId: "stopped-run" });
        expect(f.read()?.status).toBeUndefined();
        expect(f.read()?.lastRunId).toBeUndefined();
      }
    } finally {
      controller.abort();
      delivery.beforeCommit = undefined;
    }
  }),
);

it.each(["a channel", "web chat"])(
  "saves a channel stop of work started in %s once the disk has space",
  (origin) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const f = createSessionCompoundWorkerFixture();
      const runId = "channel-run";
      const entry = { ...f.read()!, lifecycleRunId: runId, startedAt: 100 };
      replaceSessionEntrySync(f.scope, entry);
      routing.load.mockReturnValue({ ...f.scope, ...f.target, entry });
      const delivery = getSessionEntryPatchDelivery();
      let full = true;
      let failures = 0;
      delivery.beforeCommit = () => {
        if (full) {
          failures += 1;
          throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
        }
      };
      const run = { agentId: "main", sessionKey: f.scope.sessionKey, sessionId: entry.sessionId };
      registerAgentRunContext(runId, { ...run, projectSessionActive: true });
      const params = createSubscriptionTestFixture().createParams();
      if (origin === "web chat") {
        registerSubscriptionChatRun(params, {
          ...run,
          runId,
          target: captureSessionTarget({
            storeScope: f.scope.storePath,
            sessionKey: run.sessionKey,
            agentId: run.agentId,
            incarnation: run.sessionId,
          }),
        });
      }
      const subscription = startGatewayEventSubscriptions(params);
      try {
        emitAgentEventForRunContext(
          {
            ...run,
            runId,
            stream: "lifecycle",
            data: {
              phase: "error",
              error: "stopped",
              aborted: true,
              stopReason: "stop",
              executionSettled: true,
              startedAt: 100,
              endedAt: 200,
            },
          },
          getAgentRunContext(runId)!,
        );
        await vi.waitFor(() => expect(failures).toBeGreaterThan(0), { timeout: 5_000 });
        expect(f.read()?.status).toBeUndefined();
        full = false;
        await vi.waitFor(
          () =>
            expect(f.read()).toMatchObject({
              status: "killed",
              abortedLastRun: true,
              lastRunId: runId,
            }),
          { timeout: 10_000 },
        );
      } finally {
        full = false;
        await subscription.agentUnsub();
        heartbeatNotifications.onEvent = () => {};
        subscription.transcriptUnsub();
        subscription.lifecycleUnsub();
        clearAgentRunContext(runId);
        delivery.beforeCommit = undefined;
      }
    }),
);

it("never repeats a stop whose first save may have been written", () => {
  const error = wrapSqliteWorkerError(
    "lost acknowledgment",
    "outcome-unknown",
    Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }),
  );
  const save = vi.fn(async () => {});
  offerLaterSave(error, "stopped-run", save);
  expect(acceptLaterSave(error, new AbortController().signal)).toBeUndefined();
  expect(save).not.toHaveBeenCalled();
});

it("does not finish a replacement session while the terminal write is pending", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const f = createSessionCompoundWorkerFixture();
    const entry = { ...f.read()!, lifecycleRunId: "original-run", startedAt: 100 };
    replaceSessionEntrySync(f.scope, entry);
    routing.load.mockReturnValue({ ...f.scope, ...f.target, entry });
    const replacement = { sessionId: "replacement", updatedAt: 300, lifecycleRunId: "next-run" };
    const delivery = getSessionEntryPatchDelivery();
    delivery.beforeCommit = () => {
      delivery.beforeCommit = undefined;
      replaceSessionEntrySync(f.scope, replacement);
    };
    await persistGatewaySessionLifecycleEvent({
      sessionKey: f.scope.sessionKey,
      event: {
        ts: 200,
        sessionId: entry.sessionId,
        runId: entry.lifecycleRunId,
        data: { phase: "end", startedAt: 100, endedAt: 200, stopReason: "stop" },
      },
    });
    expect(f.read()).toMatchObject(replacement);
    expect(f.read()?.status).toBeUndefined();
    expect(f.read()?.lastRunId).toBeUndefined();
  }));

it("retains missed shutdown markers in terminal writes without marking resets or other owners", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const f = createSessionCompoundWorkerFixture();
    const savedSource = {
      kind: "channel-owner",
      sender: { channelId: "discord", accountId: "default", senderId: "111" },
    } as const;
    const retained = {
      sourceRunId: "previous",
      operatorSource: savedSource,
      directChat: true,
    } as const;
    const sameRun = { ...retained, sourceRunId: "running" };
    const cases: Array<{
      name: string;
      key?: string;
      shutdown?: boolean;
      stopReason?: string;
      stale?: boolean;
      unstarted?: boolean;
      unstartedRunId?: string;
      entry?: Partial<SessionEntry>;
      marker?: SessionEntry["resumeAfterRestart"];
    }> = [
      { name: "missing", shutdown: true, marker: { sourceRunId: "running" } },
      {
        name: "replaced-execution",
        shutdown: true,
        entry: { resumeAfterRestart: retained },
        marker: { sourceRunId: "running" },
      },
      {
        name: "same-execution",
        shutdown: true,
        entry: { resumeAfterRestart: sameRun },
        marker: sameRun,
      },
      {
        name: "same-execution-cancellation",
        shutdown: true,
        unstarted: true,
        unstartedRunId: "running",
        entry: { resumeAfterRestart: sameRun },
        marker: sameRun,
      },
      { name: "reset" },
      { name: "stop", shutdown: true, stopReason: "aborted" },
      {
        name: "cancelled-after-direct-close-marker",
        stopReason: "aborted",
        entry: { resumeAfterRestart: sameRun },
      },
      {
        name: "direct-close-restart",
        entry: { resumeAfterRestart: sameRun },
        marker: sameRun,
      },
      {
        name: "cancelled-after-marker-save",
        shutdown: true,
        stopReason: "aborted",
        entry: { resumeAfterRestart: sameRun },
      },
      {
        name: "cancelled-with-another-marker",
        shutdown: true,
        stopReason: "aborted",
        entry: { resumeAfterRestart: retained },
        marker: retained,
      },
      {
        name: "cancelled-staged-writer",
        unstarted: true,
        unstartedRunId: "running",
        stopReason: "aborted",
        entry: {
          lifecycleRunId: undefined,
          activeWriterRunId: "running",
          resumeAfterRestart: sameRun,
        },
      },
      {
        name: "cancelled-staged-other-writer",
        unstarted: true,
        unstartedRunId: "running",
        stopReason: "aborted",
        entry: {
          lifecycleRunId: undefined,
          activeWriterRunId: "another",
          resumeAfterRestart: sameRun,
        },
        marker: sameRun,
      },
      { name: "stale", shutdown: true, stale: true },
      { name: "unstarted", shutdown: true, unstarted: true },
      {
        name: "accepted-before-execution",
        shutdown: true,
        unstarted: true,
        unstartedRunId: "running",
        marker: {},
      },
      {
        name: "pending-continuation",
        shutdown: true,
        unstarted: true,
        entry: { lifecycleRunId: undefined, resumeAfterRestart: retained },
        marker: retained,
      },
      { name: "cron", shutdown: true, key: "agent:main:cron:scheduled" },
      { name: "child", shutdown: true, key: "agent:main:subagent:child" },
      { name: "external", shutdown: true, entry: { modelSelectionLocked: true } },
      { name: "archived", shutdown: true, entry: { archivedAt: 1_500 } },
    ];
    try {
      for (const test of cases) {
        resetGatewayWorkAdmission();
        const scope = { ...f.scope, sessionKey: test.key ?? `agent:main:${test.name}` };
        const initial: SessionEntry = {
          sessionId: scope.sessionId,
          lifecycleRunId: "running",
          startedAt: 1_000,
          updatedAt: 1_000,
          ...test.entry,
        };
        replaceSessionEntrySync(scope, initial);
        if (test.entry?.resumeAfterRestart) {
          replaceSessionEntrySync(scope, initial);
          expect(loadExactSessionEntry(scope)?.entry.resumeAfterRestart).toEqual(
            test.entry.resumeAfterRestart,
          );
        }
        routing.load.mockReturnValue({
          ...scope,
          canonicalKey: scope.sessionKey,
          storeKeys: [scope.sessionKey],
          entry: initial,
        });
        if (test.shutdown) {
          markGatewayRestartDraining();
        }
        await persistGatewaySessionLifecycleEvent({
          sessionKey: scope.sessionKey,
          event: {
            runId: test.unstarted ? (test.unstartedRunId ?? "queued") : "running",
            sessionId: test.stale ? "replaced-session" : scope.sessionId,
            ts: 2_000,
            data: {
              phase: "end",
              aborted: true,
              stopReason: test.stopReason ?? "restart",
              executionStarted: !test.unstarted,
            },
          },
        });
        expect(loadExactSessionEntry(scope)?.entry.resumeAfterRestart, test.name).toEqual(
          test.marker,
        );
      }
    } finally {
      resetGatewayWorkAdmission();
    }
  }));
