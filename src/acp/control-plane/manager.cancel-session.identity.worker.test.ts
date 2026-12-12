import { createIdentityFromStatus } from "@openclaw/acp-core/runtime/session-identity";
import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  deleteSessionEntryLifecycle,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import {
  readAcpSessionEntry,
  readAcpSessionEntryAsync,
  resolveSessionStorePathForAcp,
  upsertAcpSessionMeta,
} from "../runtime/session-meta.js";
import {
  readDurableAcpSignals,
  withAcpCancellationFixture,
} from "./manager.cancel-session.worker.test-support.js";
import {
  createGate,
  replaceRuntime,
  runtimeHandle,
  startTurn,
  untilAborted,
} from "./manager.cancellation-locator.test-support.js";
import { stopAcpControllerTurns } from "./manager.controller-test-support.js";

it.each(["owner", "lifecycle"] as const)(
  "preserves successor metadata after %s replacement during cancelled-turn identity reconciliation",
  (replacement) =>
    withAcpCancellationFixture(async (f) => {
      const entered = createDeferred();
      const status = createGate("Cancellation ended before final identity observation.");
      let signal: AbortSignal | undefined;
      f.runTurn.mockImplementationOnce(async function* (input) {
        signal = input.signal;
        entered.resolve();
        await untilAborted(input.signal);
        yield { type: "done", stopReason: "cancel" };
      });
      f.getStatus.mockImplementation(async () => {
        if (signal?.aborted) {
          await status.wait();
          return { agentSessionId: "old-runtime-observation" };
        }
        return { summary: "ready" };
      });
      const turnResult = Promise.allSettled([startTurn(f, "identity-worker", { text: "first" })]);
      await awaitGateBeforeSettlement(entered.promise, turnResult, "Turn ended before entry.");
      let sql = observeHostDataSql();
      const result = Promise.allSettled([stopAcpControllerTurns(f.target), turnResult]);
      try {
        await status.reached(result);
        sql.restore();
        expect(sql.queries).toEqual([]);
        await replaceSessionEntry(f.target, {
          sessionId: "cancellation-session",
          lifecycleRevision:
            replacement === "lifecycle" ? "successor-lifecycle" : "cancellation-lifecycle",
          updatedAt: 200,
          spawnedBy: replacement === "owner" ? "agent:other:parent" : "agent:main:main",
        });
        await upsertAcpSessionMeta({
          ...f.target,
          skipMaintenance: true,
          mutate: () => ({
            backend: "cancellation-proof",
            agent: "main",
            runtimeSessionName: "successor-runtime",
            mode: "persistent",
            state: "running",
            lastActivityAt: 200,
            identity: createIdentityFromStatus({
              status: { agentSessionId: "successor-agent" },
              now: 200,
            }),
          }),
        });
        sql = observeHostDataSql();
        status.open();
        await result;
        sql.restore();
        expect(readAcpSessionEntry(f.target)?.acp).toMatchObject({
          runtimeSessionName: "successor-runtime",
          state: "running",
          identity: { agentSessionId: "successor-agent" },
        });
        expect(readDurableAcpSignals(f, "identity-worker")).toMatchObject([{ kind: "run_failed" }]);
        expect(f.cancel).toHaveBeenCalledOnce();
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
        status.open();
        await result;
      }
    }),
);

it.each(["trigger", "deleted"] as const)(
  "fails closed and closes uncached handle when SQLite identity persistence hits %s",
  (mode) =>
    withAcpCancellationFixture(async (f) => {
      await replaceRuntime(f, {
        identity: createIdentityFromStatus({ status: { backendSessionId: "sid-stale" }, now: 1 }),
      });
      const close = vi.spyOn(f.runtime, "close");
      if (mode === "trigger") {
        openOpenClawStateDatabase({ env: f.state.env }).db.exec(
          "CREATE TRIGGER block_acp_identity_update BEFORE UPDATE ON acp_sessions BEGIN SELECT RAISE(ABORT, 'acp identity persist unavailable'); END;",
        );
      }
      f.ensureSession
        .mockRejectedValueOnce(new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "stale resume"))
        .mockImplementationOnce(async () => {
          if (mode === "deleted") {
            const key = f.target.sessionKey;
            await upsertAcpSessionMeta({
              ...f.target,
              skipMaintenance: true,
              mutate: () => null,
            });
            await deleteSessionEntryLifecycle({
              agentId: f.target.agentId,
              archiveTranscript: false,
              env: f.state.env,
              storePath: resolveSessionStorePathForAcp(f.target).storePath,
              target: { canonicalKey: key, storeKeys: [key] },
            });
          }
          return { ...runtimeHandle(f, "fresh-runtime"), backendSessionId: "acpx-sid-fresh" };
        });
      await expect(startTurn(f, mode)).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
      expect(f.runTurn).not.toHaveBeenCalled();
      const fresh = expect.objectContaining({ backendSessionId: "acpx-sid-fresh" });
      expect(close.mock.calls).toEqual([[{ handle: fresh, reason: "ensure-meta-failed" }]]);
      expect(f.manager.getObservabilitySnapshot().runtimeCache.activeSessions).toBe(0);
      const stored = (await readAcpSessionEntryAsync(f.target))?.acp;
      expect(stored?.identity?.acpxSessionId).toBe(mode === "trigger" ? "sid-stale" : undefined);
      expect(stored === undefined).toBe(mode === "deleted");
    }),
);
