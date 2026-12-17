import assert from "node:assert/strict";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";
import * as logs from "../../trajectory/runtime-log.js";
import { loadSqliteTrajectoryRuntimeEvents } from "../../trajectory/runtime-store.sqlite.js";
import { createWorkerLiveTrajectoryRecorder } from "./live-event-projection.js";
import { getWorkerTurnExecutionIdentityCapability } from "./placement-turn-claim-events.js";
import { WorkerRunnerCapacityError, type WorkerTunnelHandle } from "./tunnel-contract.js";
import {
  cleanupWorkerTurnLauncherTest,
  createWorkerSessionTurnPlacementProvider,
  createWorkerTurnTunnel,
  placements,
  reconcileUnchangedLocalWorkspace,
  root,
  seedActivePlacement,
  sessionTarget,
  setupWorkerTurnLauncherTest,
  turn,
  workerTurnEnvironments,
} from "./worker-turn-launcher.test-support.js";

describe("worker turn trajectory authority", () => {
  beforeEach(setupWorkerTurnLauncherTest);
  afterEach(cleanupWorkerTurnLauncherTest);

  it.each(["current", "revoked-at-commit", "ambient-state-change", "disabled"] as const)(
    "keeps worker trajectory storage and authority bound (%s)",
    async (authority) => {
      expect(isMainThread).toBe(true);
      await seedActivePlacement();
      const input = turn(`trajectory-${authority}`);
      const abort = new AbortController();
      const revoked = new Error("turn revoked before trajectory commit");
      const stop = new WorkerRunnerCapacityError();
      let flushFailure: unknown;
      const launchTurn = vi.fn<NonNullable<WorkerTunnelHandle["launchTurn"]>>(
        async ({ turnClaim }) => {
          const source = getWorkerTurnExecutionIdentityCapability(placements, turnClaim);
          assert(source, "expected the launcher to bind its real receipt authority");
          const recorder = await withEnvAsync(
            {
              OPENCLAW_TRAJECTORY: authority === "disabled" ? "0" : "1",
              ...(authority === "ambient-state-change"
                ? { OPENCLAW_STATE_DIR: path.join(root, "simulated-worker") }
                : {}),
            },
            () => createWorkerLiveTrajectoryRecorder({ runId: input.runId, source }),
          );
          if (authority === "disabled") {
            expect(recorder).toBeNull();
            throw stop;
          }
          assert(recorder, "expected a durable live trajectory recorder");
          recorder.recordEvent("session.started", { backend: "cloud-worker" });
          const publish = logs.publishTrajectoryLog;
          const publishing = vi
            .spyOn(logs, "publishTrajectoryLog")
            .mockImplementationOnce((file, log, assertCurrent) =>
              publish(file, log, () => {
                if (authority === "revoked-at-commit") {
                  abort.abort(revoked);
                }
                assertCurrent();
              }),
            );
          try {
            await recorder.flush().catch((error: unknown) => {
              flushFailure = error;
            });
          } finally {
            publishing.mockRestore();
          }
          throw stop;
        },
      );
      const tunnel = createWorkerTurnTunnel({
        launchTurn,
        syncWorkspace: vi.fn(),
        reconcileWorkspace: reconcileUnchangedLocalWorkspace,
      });
      const provider = createWorkerSessionTurnPlacementProvider({
        placements,
        environments: workerTurnEnvironments(tunnel),
      });
      const runLocal = vi.fn();
      try {
        await expect(
          provider.executeTurn(
            { ...sessionTarget, runId: input.runId },
            { ...input, abortSignal: abort.signal },
            runLocal,
          ),
        ).rejects.toBe(stop);
        expect(launchTurn).toHaveBeenCalledOnce();
        expect(runLocal).not.toHaveBeenCalled();
        const events = await loadSqliteTrajectoryRuntimeEvents(sessionTarget);
        if (authority !== "revoked-at-commit") {
          expect(flushFailure).toBeUndefined();
          expect(events.map((event) => event.type)).toEqual(
            authority === "disabled" ? [] : ["session.started"],
          );
        } else {
          expect(
            collectNestedErrorCandidates(flushFailure).map((error) =>
              error instanceof Error ? error.message : error,
            ),
          ).toContain(revoked.message);
          expect(events).toEqual([]);
        }
      } finally {
        input.preparedRunAdmission.close();
      }
    },
  );
});
