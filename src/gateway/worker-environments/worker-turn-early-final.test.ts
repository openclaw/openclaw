import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.run-end.test-support.js";
import type { WorkerTunnelHandle } from "./tunnel-contract.js";
import { WorkerWorkspaceReconciliationError } from "./worker-turn-failure.js";
import * as worker from "./worker-turn-launcher.test-support.js";
import {
  WORKSPACE_CONFLICT_TRANSCRIPT_TYPE,
  WORKSPACE_RECOVERY_FAILURE_TRANSCRIPT_TYPE,
} from "./workspace-conflicts.js";

beforeEach(worker.setupWorkerTurnLauncherTest);
afterEach(worker.cleanupWorkerTurnLauncherTest);

it.for(["accepted", "conflict", "failure"] as const)(
  "persists the local reply before %s reconciliation and settles the caller after it",
  async (outcome, { signal }) => {
    const { placements, SESSION_ID, sessionTarget } = worker;
    const conflictPath = "conflicted.txt";
    const transferFailure = new Error("synthetic workspace transfer failure");
    await worker.seedActivePlacement();
    const input = worker.turn("early-final");
    const followupInput = worker.turn("after-early-final");
    const reconcileEntered = createDeferred();
    const reconcileRelease = createDeferred();
    const workspaceFile = path.join(worker.root, "accepted.txt");
    await writeFile(workspaceFile, "before reconciliation");
    let terminalId: string | undefined;
    const runLocal = vi.fn(async () => {
      const first = runLocal.mock.calls.length === 1;
      if (!first) {
        expect(await readFile(workspaceFile, "utf8")).toBe("accepted worker content");
      }
      const text = first ? "Worker reply" : "Follow-up reply";
      const leafId = await worker.appendWorkerReply(text, runLocal.mock.calls.length);
      if (first) {
        terminalId = leafId;
      }
      return { payloads: [{ text }], meta: { durationMs: 1 } };
    });
    let reconciliations = 0;
    const reconcileWorkspace: WorkerTunnelHandle["reconcileWorkspace"] = async (request) => {
      if (++reconciliations !== 2) {
        return worker.reconcileUnchangedLocalWorkspace(request);
      }
      reconcileEntered.resolve();
      await reconcileRelease.promise;
      if (outcome === "failure") {
        throw transferFailure;
      }
      await writeFile(workspaceFile, "accepted worker content");
      const result = await worker.reconcileUnchangedLocalWorkspace(request);
      if (outcome === "accepted") {
        return result;
      }
      assert(request.source.kind === "local" && request.source.stagedResult);
      await request.source.stagedResult.record(request.source.stagedResult.ref);
      return {
        ...result,
        getAppliedWorkspaceResult: () => ({
          manifestRef: result.manifestRef,
          manifest: { version: 1 as const, baseCommit: null, entries: [] },
          conflictPaths: [conflictPath],
          verifyLocalStable: async () => {},
        }),
      };
    };
    const tunnel = worker.createRemoteExecTunnel({ reconcileWorkspace });
    const reconcileActivePlacement = vi.fn(async () => {});
    const provider = worker.createWorkerSessionTurnPlacementProvider({
      placements,
      reconcileActivePlacement,
      environments: worker.workerTurnEnvironments(tunnel, {
        get: () => ({
          ...worker.attachedEnvironment(),
          nodeDeviceId: "paired-node",
          sshEndpoint: null,
        }),
      }),
    });
    const execute = (params: typeof input) =>
      provider.executeTurn({ ...sessionTarget, runId: params.runId }, params, runLocal);
    let firstSettled = false;
    const first = execute(input).finally(() => {
      firstSettled = true;
    });
    void first.catch(() => {});
    let followup: ReturnType<typeof provider.executeTurn> | undefined;
    try {
      await withinTest(reconcileEntered.promise, signal);
      expect(firstSettled).toBe(false);
      const claim = placements.get(SESSION_ID)?.turnClaim;
      expect(claim).toMatchObject({ owner: "local", runId: input.runId });
      expect(await placements.listPendingWorkspaceResultsAsync()).toEqual([
        expect.objectContaining({ runId: input.runId, workspaceAcceptedAtMs: null }),
      ]);
      const before = await worker.openSessionManager();
      assert(terminalId);
      expect(before.getEntry(terminalId)).toMatchObject({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "Worker reply" }] },
      });
      expect(before.getBranch().findLast((entry) => entry.type === "message")?.id).toBe(terminalId);
      if (outcome === "accepted") {
        followup = execute(followupInput);
        void followup.catch(() => {});
        expect(runLocal).toHaveBeenCalledOnce();
        expect(await readFile(workspaceFile, "utf8")).toBe("before reconciliation");
      }
      reconcileRelease.resolve();
      if (outcome === "failure") {
        const failure = await withinTest(
          first.then(
            () => undefined,
            (error: unknown) => error,
          ),
          signal,
        );
        expect(failure).toBeInstanceOf(WorkerWorkspaceReconciliationError);
        expect(failure).toMatchObject({
          message: expect.stringContaining(transferFailure.message),
        });
      } else {
        const result = await withinTest(first, signal);
        expect(result.payloads).toEqual(
          outcome === "conflict"
            ? [
                { text: expect.stringContaining(conflictPath), isStatusNotice: true },
                { text: "Worker reply" },
              ]
            : [{ text: "Worker reply" }],
        );
      }
      if (followup) {
        expect(await withinTest(followup, signal)).toMatchObject({
          payloads: [{ text: "Follow-up reply" }],
        });
      }
      await withinTest(waitForSessionRunEnd(SESSION_ID, null), signal);
      const pending = await placements.listPendingWorkspaceResultsAsync();
      if (outcome === "failure") {
        expect(reconcileActivePlacement).toHaveBeenCalledOnce();
        expect(pending).toEqual([]);
      } else {
        expect(reconcileActivePlacement).not.toHaveBeenCalled();
        expect(pending).toEqual([]);
      }
      expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();
      if (outcome !== "accepted") {
        const conflict = outcome === "conflict";
        const entries = (await worker.openSessionManager()).getBranch();
        const notice = entries.findIndex(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType ===
              (conflict
                ? WORKSPACE_CONFLICT_TRANSCRIPT_TYPE
                : WORKSPACE_RECOVERY_FAILURE_TRANSCRIPT_TYPE),
        );
        expect(notice).toBeGreaterThan(entries.findIndex((entry) => entry.id === terminalId));
        expect(entries[notice]).toMatchObject({
          display: true,
          content: expect.stringContaining(conflict ? conflictPath : transferFailure.message),
        });
        if (conflict) {
          expect(entries[notice]).toMatchObject({
            details: {
              paths: [conflictPath],
              stagedResultRef: expect.stringMatching(/^refs\/openclaw\/worker-results\//),
            },
          });
          expect(placements.get(SESSION_ID)?.workspaceResultConflict?.paths).toEqual([
            conflictPath,
          ]);
        }
      }
      expect(runLocal).toHaveBeenCalledTimes(outcome === "accepted" ? 2 : 1);
    } finally {
      reconcileRelease.resolve();
      await Promise.allSettled([first, followup]);
      await waitForSessionRunEnd(SESSION_ID, null);
      input.preparedRunAdmission.close();
      followupInput.preparedRunAdmission.close();
    }
  },
);
