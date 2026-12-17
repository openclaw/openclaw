import "../config/sessions/session-entry-patch-delivery.test-support.js";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { buildCreatedSessionGoal } from "../config/sessions/goals-transitions.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { createSessionCompoundWorkerFixture } from "../config/sessions/session-compound-worker.test-support.js";
import type { SessionEntryPatchOperation } from "../config/sessions/session-entry-patch-operation.js";
import { captureSessionEntryReadSource } from "../config/sessions/session-entry-read-source.js";
import * as sharing from "../config/sessions/session-sharing-store.js";
import { bindTerminalCancellationTarget } from "../config/sessions/terminal-cancellation-handoff.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-error.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { AgentDeletionPendingError } from "../sessions/session-agent-work-admission.js";
import * as cancellation from "../sessions/terminal-cancellation-save.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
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

it.each([
  "overloaded",
  "unavailable",
  "timeout",
  "deleted",
  "revoked",
  "wrapped-deletion",
  "sqlite-overloaded",
  "lost-before-commit",
  "lost-publisher",
  "shared",
] as const)("keeps cancellation persistence guarded when membership eligibility is %s", (mode) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const f = createSessionCompoundWorkerFixture();
    const runId = "cancelled-membership-read";
    const entry = {
      ...f.read()!,
      lifecycleRunId: runId,
      activeWriterRunId: runId,
      startedAt: 100,
      lifecycleRevision: "r1",
    };
    replaceSessionEntrySync(f.scope, entry);
    routing.load.mockReturnValue({
      ...f.scope,
      ...f.target,
      entry,
      capturedReadSource: captureSessionEntryReadSource(f.database, undefined),
    });
    const guardError = new Error("original run claim revoked");
    const failure =
      mode === "deleted"
        ? new AgentDeletionPendingError("deletion pending")
        : mode === "wrapped-deletion"
          ? Object.assign(
              new SqliteWorkerError("reader unavailable during deletion", "unavailable"),
              { cause: new AgentDeletionPendingError("deletion pending") },
            )
          : mode === "sqlite-overloaded"
            ? new SqliteWorkerError("reader overloaded", "overloaded")
            : mode === "revoked"
              ? guardError
              : new WorkerTaskError(
                  "membership read failed",
                  mode === "timeout"
                    ? "timeout"
                    : mode === "unavailable"
                      ? "unavailable"
                      : "overloaded",
                );
    let current = true;
    const scopedGrant = vi.fn(
      (
        operation: SessionEntryPatchOperation,
        readOriginalActivity: () => Promise<number | undefined>,
        options?: { allowSessionWrite?: false },
      ) => {
        expect(options?.allowSessionWrite).toBe(false);
        bindTerminalCancellationTarget(operation, {
          runId,
          sessionId: entry.sessionId,
          sessionKey: f.scope.sessionKey,
          agentId: f.scope.agentId,
          path: f.scope.storePath,
          lifecycleGeneration: getAgentEventLifecycleGeneration(),
          lifecycleRevision: entry.lifecycleRevision,
          source: captureSessionEntryReadSource(f.database, undefined),
          readOriginalActivity,
          allowSessionWrite: options?.allowSessionWrite,
          assertCurrent() {
            if (mode === "lost-publisher" && !current) {
              throw guardError;
            }
          },
        });
      },
    );
    using capture = vi
      .spyOn(cancellation, "captureTerminalCancellationTarget")
      .mockImplementation(() => {
        if (mode === "lost-publisher" && !current) {
          throw guardError;
        }
        return scopedGrant;
      });
    using members = vi.spyOn(sharing, "readSessionMembersInWorker");
    if (mode === "shared") {
      members.mockResolvedValue({
        entry,
        members: [{ identityId: "test", access: "read", addedAt: 1, addedBy: "owner" }],
      });
    } else {
      members.mockRejectedValue(failure);
    }
    const delivery = getSessionEntryPatchDelivery();
    if (mode === "lost-before-commit" || mode === "lost-publisher") {
      delivery.beforeCommit = () => {
        delivery.beforeCommit = undefined;
        current = false;
      };
    }
    const save = persistGatewaySessionLifecycleEvent({
      sessionKey: f.scope.sessionKey,
      assertCommitAllowed: () => {
        if (mode === "lost-before-commit" && !current) {
          throw guardError;
        }
      },
      event: {
        ts: 200,
        sessionId: entry.sessionId,
        runId,
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
        preserveSessionActivity: true,
        data: {
          phase: "end",
          status: "cancelled",
          aborted: true,
          stopReason: "rpc",
          startedAt: 100,
          endedAt: 200,
        },
      },
    });
    if (
      mode === "deleted" ||
      mode === "wrapped-deletion" ||
      mode === "revoked" ||
      mode === "lost-before-commit" ||
      mode === "lost-publisher"
    ) {
      await expect(save).rejects.toThrow(
        mode === "deleted"
          ? "deletion pending"
          : mode === "wrapped-deletion"
            ? "reader unavailable during deletion"
            : "original run claim revoked",
      );
      expect(f.read()?.lastRunId).toBeUndefined();
    } else {
      await save;
      expect(f.read()).toMatchObject({
        sessionId: entry.sessionId,
        lastRunId: runId,
        status: "killed",
        endedAt: 200,
      });
      expect(delivery.commands.filter((x) => x === "session.entry.patch.commit")).toHaveLength(1);
    }
    expect(capture).toHaveBeenCalled();
    expect(members).toHaveBeenCalledOnce();
    if (mode === "deleted" || mode === "wrapped-deletion" || mode === "revoked") {
      expect(scopedGrant).not.toHaveBeenCalled();
    } else {
      expect(scopedGrant).toHaveBeenCalledOnce();
      expect(scopedGrant.mock.calls[0]?.[2]).toEqual({ allowSessionWrite: false });
    }
  }),
);

it.each(
  (["shared", "unavailable"] as const).flatMap((membership) =>
    (["current", "writer", "revision", "sharing"] as const).map((change) => ({
      membership,
      change,
    })),
  ),
)(
  "retains exact cancellation preimage through $membership fallback ($change)",
  ({ membership, change }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const f = createSessionCompoundWorkerFixture();
      const runId = "cancelled-exact-preimage";
      const entry: SessionEntry = {
        ...f.read()!,
        lifecycleRunId: runId,
        activeWriterRunId: runId,
        startedAt: 100,
        lifecycleRevision: "captured-revision",
      };
      replaceSessionEntrySync(f.scope, entry);
      const source = captureSessionEntryReadSource(f.database, undefined);
      const generation = getAgentEventLifecycleGeneration();
      routing.load.mockReturnValue({ ...f.scope, ...f.target, entry, capturedReadSource: source });
      const assertCurrent = vi.fn();
      const bind = vi.fn(
        (
          operation: SessionEntryPatchOperation,
          readOriginalActivity: () => Promise<number | undefined>,
          options?: { allowSessionWrite?: false },
        ) => {
          bindTerminalCancellationTarget(operation, {
            runId,
            sessionId: entry.sessionId,
            sessionKey: f.scope.sessionKey,
            agentId: f.scope.agentId,
            path: f.scope.storePath,
            lifecycleGeneration: generation,
            lifecycleRevision: "captured-revision",
            source,
            readOriginalActivity,
            assertCurrent,
            allowSessionWrite: options?.allowSessionWrite,
          });
        },
      );
      using capture = vi
        .spyOn(cancellation, "captureTerminalCancellationTarget")
        .mockImplementation(() => {
          assertCurrent();
          return bind;
        });
      using members = vi.spyOn(sharing, "readSessionMembersInWorker");
      if (membership === "shared") {
        members.mockResolvedValue({
          entry,
          members: [{ identityId: "test", access: "read", addedAt: 1, addedBy: "owner" }],
        });
      } else {
        members.mockRejectedValue(
          new WorkerTaskError("membership read unavailable", "unavailable"),
        );
      }
      const delivery = getSessionEntryPatchDelivery();
      const successor: SessionEntry =
        change === "writer"
          ? { ...entry, activeWriterRunId: "successor" }
          : change === "sharing"
            ? {
                ...entry,
                publicShare: {
                  id: "shared-after-capture",
                  sessionId: entry.sessionId,
                  createdAt: 150,
                },
              }
            : { ...entry, lifecycleRevision: "successor-revision" };
      if (change !== "current") {
        delivery.beforeCommit = () => {
          delivery.beforeCommit = undefined;
          replaceSessionEntrySync(f.scope, successor);
        };
      }
      const save = persistGatewaySessionLifecycleEvent({
        sessionKey: f.scope.sessionKey,
        event: {
          ts: 200,
          sessionId: entry.sessionId,
          runId,
          lifecycleGeneration: generation,
          preserveSessionActivity: true,
          data: {
            phase: "end",
            status: "cancelled",
            aborted: true,
            stopReason: "rpc",
            startedAt: 100,
            endedAt: 200,
          },
        },
      });
      if (change === "current" || change === "sharing") {
        await save;
        expect(f.read()).toMatchObject({
          sessionId: entry.sessionId,
          lastRunId: runId,
          status: "killed",
          endedAt: 200,
        });
      } else {
        await expect(save).rejects.toThrow(/Terminal cancellation/);
        expect(f.read()).toMatchObject(successor);
        expect(f.read()?.lastRunId).toBeUndefined();
        expect(f.read()?.status).not.toBe("killed");
      }
      expect(capture).toHaveBeenCalled();
      expect(members).toHaveBeenCalledOnce();
      expect(bind).toHaveBeenCalledOnce();
      expect(bind.mock.calls[0]?.[2]).toEqual({ allowSessionWrite: false });
      expect(assertCurrent).toHaveBeenCalled();
      expect(
        delivery.commands.filter((command) => command === "session.entry.patch.commit"),
      ).toHaveLength(1);
    }),
);
